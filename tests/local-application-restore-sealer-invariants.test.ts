import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import {
  RestorePostPublishVerificationError,
  createApplicationBackup as createApplicationBackupRaw,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

interface AppFixture {
  dataRoot: string;
  bundle: string;
  projectId: string;
  sourceBlobRelPath?: string;
}

interface DeltaBundleFixture extends AppFixture {
  artManifestRel: string;
  journalRel: string;
}

interface TamperCase {
  name: string;
  tamper: (stagedDir: string) => Promise<void>;
  expected: RegExp;
}

interface PostPublishCase {
  name: string;
  mutate: (restored: string, parentDir: string) => Promise<void>;
  pattern: RegExp;
}

interface TamperCaseContext {
  root: string;
  blobRelPath: string;
}

interface InodeReplaceTarget {
  filePath: string;
  tmpFile: string;
}

interface BackupSetupOptions {
  root: string;
  includeDocx: boolean;
}

interface NormalizationDeltaSpec {
  bundle: string;
  projectId: string;
  sourceId: string;
  sourceSha: string;
  jobId: string;
  derivId: string;
  derivSha: string;
  derivSize: number;
}

interface PostPublishRunContext {
  root: string;
  bundle: string;
  testCase: PostPublishCase;
}

const hash = (letter: string): string => letter.repeat(64);

function flipFirstByteSync(filePath: string): void {
  const original = readFileSync(filePath);
  const tampered = Buffer.from(original);
  tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
  writeFileSync(filePath, tampered, { mode: 0o600 });
}

async function flipFirstByte(filePath: string): Promise<void> {
  const original = await readFile(filePath);
  const tampered = Buffer.from(original);
  tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
  await writeFile(filePath, tampered, { mode: 0o600 });
}

function replaceInodeIdenticalSync(target: InodeReplaceTarget): void {
  writeFileSync(target.tmpFile, readFileSync(target.filePath), { mode: 0o600 });
  renameSync(target.tmpFile, target.filePath);
}

async function findStagedDir(parentDir: string): Promise<string> {
  const name = (await readdir(parentDir)).find((entry) => entry.includes('.restore-'));
  assert.ok(name, 'expected staged restore directory');
  return path.join(parentDir, name);
}

async function createBasicAppBackup(options: BackupSetupOptions): Promise<AppFixture> {
  const dataRoot = path.join(options.root, 'data');
  const bundle = path.join(options.root, 'bundle');
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic', publicationTitle: 'Test Journal' });
  let sourceBlobRelPath: string | undefined;
  if (options.includeDocx) {
    const docx = await buildSyntheticDocxBuffer('simple-article');
    const sourceFile = await repository.ingestBuffer(project.projectId, 'seal.docx', docx, false);
    sourceBlobRelPath = `projects-v1/source-bytes/${sourceFile.file.fileId}.blob`;
  }
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('app restore seal source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  await releaseLeasedTestProjectRepository(repository);
  await createApplicationBackupRaw(dataRoot, bundle);
  return { dataRoot, bundle, projectId: project.projectId, sourceBlobRelPath };
}

async function injectNormalizationDeltas(
  spec: NormalizationDeltaSpec,
): Promise<{ artManifestRel: string; journalRel: string }> {
  const manifestPath = path.join(spec.bundle, 'application-backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    totalBytes: number;
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  const artManifestRel = 'artifacts-v1/artifact-manifest-v1.json';
  const artManifestFile = path.join(spec.bundle, 'payload', ...artManifestRel.split('/'));
  const artJson = JSON.parse(await readFile(artManifestFile, 'utf8')) as {
    schemaVersion: number;
    artifacts: Array<Record<string, unknown>>;
  };
  artJson.artifacts[0]!.materializations = [{
    materializationId: 'mat_12345678-1234-1234-1234-123456789012',
    projectId: spec.projectId,
    sourceArtifactId: spec.sourceId,
    derivativeArtifactId: spec.derivId,
    jobId: spec.jobId,
    fileName: '12345678-1234-1234-1234-123456789012.idml',
    format: 'idml',
    sourceSha256: spec.sourceSha,
    sha256: spec.derivSha,
    sizeBytes: spec.derivSize,
    device: 1,
    inode: 1,
    linkCount: 1,
    createdAt: new Date().toISOString(),
    state: 'ready',
    cleanupEligible: false,
  }];
  const artBytes = Buffer.from(JSON.stringify(artJson));
  await writeFile(artManifestFile, artBytes, { mode: 0o600 });

  const journalRel = 'native-jobs-v1/jobs.journal';
  const journalFile = path.join(spec.bundle, 'payload', ...journalRel.split('/'));
  const journalBytes = Buffer.concat([await readFile(journalFile), Buffer.from('{"torn":true')]);
  await writeFile(journalFile, journalBytes, { mode: 0o600 });

  for (const [relPath, bytes] of [[artManifestRel, artBytes], [journalRel, journalBytes]] as const) {
    const entry = manifest.files.find((file) => file.path === relPath)!;
    manifest.totalBytes += bytes.length - entry.sizeBytes;
    entry.sizeBytes = bytes.length;
    entry.sha256 = createHash('sha256').update(bytes).digest('hex');
  }
  await writeFile(manifestPath, Buffer.from(JSON.stringify(manifest)), { mode: 0o600 });
  return { artManifestRel, journalRel };
}

async function createDeltaNormalizationBundle(root: string): Promise<DeltaBundleFixture> {
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic', publicationTitle: 'Test Journal' });
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('restore delta source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const doneJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'restore-delta-done',
    requestDigest: hash('b'),
    mode: 'inspect',
    documentId: 'synthetic-doc',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan',
    issuePlanVersion: 1,
  });
  const derivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: doneJob.jobId,
    bytes: Buffer.from('restore delta derivative'),
  });
  await jobs.transition(doneJob.jobId, 'running');
  await jobs.transition(doneJob.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
  await releaseLeasedTestProjectRepository(repository);
  await createApplicationBackupRaw(dataRoot, bundle);

  const rels = await injectNormalizationDeltas({
    bundle,
    projectId: project.projectId,
    sourceId: source.artifactId,
    sourceSha: source.sha256,
    jobId: doneJob.jobId,
    derivId: derivative.artifactId,
    derivSha: derivative.sha256,
    derivSize: derivative.sizeBytes,
  });
  return { dataRoot, bundle, projectId: project.projectId, ...rels };
}

function buildBlobTamperCases(ctx: TamperCaseContext): TamperCase[] {
  const blobPath = (stagedDir: string): string => path.join(stagedDir, ...ctx.blobRelPath.split('/'));
  return [
    {
      name: 'same-size-blob-mutation',
      tamper: async (stagedDir) => { await flipFirstByte(blobPath(stagedDir)); },
      expected: /final pre-publication integrity check failed/i,
    },
    {
      name: 'inode-replacement-identical-bytes',
      tamper: async (stagedDir) => {
        replaceInodeIdenticalSync({ filePath: blobPath(stagedDir), tmpFile: path.join(ctx.root, 'app-restore-inode.tmp') });
      },
      expected: /final pre-publication integrity check failed/i,
    },
    {
      name: 'symlink-replacement',
      tamper: async (stagedDir) => {
        const target = blobPath(stagedDir);
        const outside = path.join(ctx.root, 'app-restore-outside.blob');
        writeFileSync(outside, readFileSync(target), { mode: 0o600 });
        unlinkSync(target);
        symlinkSync(outside, target);
      },
      expected: /unsafe|final pre-publication integrity check failed/i,
    },
    {
      name: 'hardlink-replacement',
      tamper: async (stagedDir) => {
        const target = blobPath(stagedDir);
        const outside = path.join(ctx.root, 'app-restore-hardlink.blob');
        writeFileSync(outside, readFileSync(target), { mode: 0o600 });
        unlinkSync(target);
        linkSync(outside, target);
      },
      expected: /unsafe|final pre-publication integrity check failed/i,
    },
  ];
}

function buildStateTamperCases(ctx: TamperCaseContext): TamperCase[] {
  const statePath = (stagedDir: string): string => path.join(stagedDir, 'application-restore-state-v1.json');
  return [
    {
      name: 'untracked-staged-store-file',
      tamper: async (stagedDir) => {
        await writeFile(path.join(stagedDir, 'projects-v1', 'source-bytes', 'file-deadbeef.blob'), 'stray', { mode: 0o600 });
      },
      expected: /changed unexpectedly|untracked|final pre-publication integrity check failed/i,
    },
    {
      name: 'restore-state-tamper',
      tamper: async (stagedDir) => {
        const filePath = statePath(stagedDir);
        const original = await readFile(filePath, 'utf8');
        const replacement = '"authorizationResetRequired":false'.slice(0, '"authorizationResetRequired":true'.length);
        await writeFile(filePath, original.replace('"authorizationResetRequired":true', replacement), { mode: 0o600 });
      },
      expected: /final pre-publication integrity check failed.*application-restore-state-v1\.json/i,
    },
    {
      name: 'restore-state-inode-replace',
      tamper: async (stagedDir) => {
        replaceInodeIdenticalSync({ filePath: statePath(stagedDir), tmpFile: path.join(ctx.root, 'restore-state-inode.tmp') });
      },
      expected: /final pre-publication integrity check failed.*application-restore-state-v1\.json/i,
    },
    {
      name: 'restore-state-deletion',
      tamper: async (stagedDir) => { unlinkSync(statePath(stagedDir)); },
      expected: /final pre-publication integrity check failed.*unexpected or missing root entries/i,
    },
  ];
}

function buildPostPublishCases(): PostPublishCase[] {
  return [
    {
      name: 'root-inode-swap',
      mutate: async (restored, parentDir) => {
        await rename(restored, path.join(parentDir, 'displaced'));
        await mkdir(restored, { mode: 0o700 });
      },
      pattern: /live root identity or permissions changed/i,
    },
    {
      name: 'root-permission-drift',
      mutate: async (restored) => { await chmod(restored, 0o755); },
      pattern: /live root identity or permissions changed/i,
    },
    {
      name: 'restore-state-deleted',
      mutate: async (restored) => { unlinkSync(path.join(restored, 'application-restore-state-v1.json')); },
      pattern: /ENOENT|application-restore-state-v1\.json/i,
    },
    {
      name: 'artifact-manifest-tampered',
      mutate: async (restored) => {
        await flipFirstByte(path.join(restored, 'artifacts-v1', 'artifact-manifest-v1.json'));
      },
      pattern: /anchor mismatch for artifacts-v1\/artifact-manifest-v1\.json/i,
    },
  ];
}

async function runPostPublishCase(ctx: PostPublishRunContext): Promise<void> {
  const { root, bundle, testCase } = ctx;
  const parentDir = path.join(root, `parent-${testCase.name}`);
  await mkdir(parentDir, { mode: 0o700 });
  const restored = path.join(parentDir, 'restored');
  let caught: unknown;
  try {
    await restoreApplicationBackup(bundle, restored, {
      fault: async (point) => {
        if (point === 'after-publish-parent-sync-before-verify') {
          await testCase.mutate(restored, parentDir);
        }
      },
    });
    assert.fail(`expected RestorePostPublishVerificationError for ${testCase.name}`);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RestorePostPublishVerificationError, `expected RestorePostPublishVerificationError for ${testCase.name}`);
  assert.equal(caught.published, true);
  assert.equal(caught.target, path.join(await realpath(parentDir), 'restored'));
  assert.match(caught.message, testCase.pattern);
  assert.ok((await lstat(restored)).isDirectory(), `expected published target preserved for ${testCase.name}`);
  await assert.rejects(lstat(path.join(parentDir, '.restored.folioweave-active.lock')), { code: 'ENOENT' });
}

test('restoreApplicationBackup delta-rehashes normalized and added files without callbacks during seal', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-delta-clean-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createDeltaNormalizationBundle(root);
  const restored = path.join(root, 'restored-clean');
  const deltaRehashed: string[] = [];
  let sealStarted = false;
  let callbacksAfterSeal = 0;

  await restoreApplicationBackup(fixture.bundle, restored, {
    onFileHashed: (event) => {
      if (sealStarted) callbacksAfterSeal += 1;
      if (event.phase === 'delta-rehash') deltaRehashed.push(event.path);
    },
    onRepositoryDryRun: () => { if (sealStarted) callbacksAfterSeal += 1; },
    fault: (point) => { if (point === 'before-pre-publish-seal') sealStarted = true; },
  });

  assert.equal(sealStarted, true);
  assert.equal(callbacksAfterSeal, 0);
  assert.ok(deltaRehashed.includes(fixture.artManifestRel), 'expected artifact manifest delta-rehash');
  assert.ok(deltaRehashed.includes(fixture.journalRel), 'expected jobs journal delta-rehash');
  assert.ok(deltaRehashed.some((p) => p.startsWith('native-jobs-v1/jobs.recovery-tail.')), 'expected recovery-tail delta-rehash');
  assert.ok((await lstat(path.join(restored, 'application-restore-state-v1.json'))).isFile());
});

test('restoreApplicationBackup fails closed on post-delta-rehash same-size mutation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-delta-tamper-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createDeltaNormalizationBundle(root);
  const parentDir = path.join(root, 'parent-delta-tamper');
  await mkdir(parentDir, { mode: 0o700 });
  const restored = path.join(parentDir, 'restored');
  let mutated = false;

  await assert.rejects(
    restoreApplicationBackup(fixture.bundle, restored, {
      onFileHashed: (event) => {
        if (mutated) return;
        if (event.phase !== 'delta-rehash') return;
        if (event.path !== fixture.artManifestRel) return;
        const stagedName = readdirSync(parentDir).find((entry) => entry.includes('.restore-'))!;
        flipFirstByteSync(path.join(parentDir, stagedName, ...event.path.split('/')));
        mutated = true;
      },
    }),
    /final pre-publication integrity check failed/i,
  );
  assert.equal(mutated, true);
  await assert.rejects(lstat(restored), { code: 'ENOENT' });
  assert.deepEqual(await readdir(parentDir), []);
});

test('restoreApplicationBackup fails closed on post-verification mutation, replacement, untracked files, and restore-state tampering', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-seal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createBasicAppBackup({ root, includeDocx: true });
  const tamperCtx: TamperCaseContext = { root, blobRelPath: fixture.sourceBlobRelPath! };
  const allCases = [...buildBlobTamperCases(tamperCtx), ...buildStateTamperCases(tamperCtx)];

  for (const testCase of allCases) {
    const parentDir = path.join(root, `parent-${testCase.name}`);
    await mkdir(parentDir, { mode: 0o700 });
    const restored = path.join(parentDir, 'restored');
    await assert.rejects(
      restoreApplicationBackup(fixture.bundle, restored, {
        fault: async (point) => {
          if (point === 'before-pre-publish-seal') {
            await testCase.tamper(await findStagedDir(parentDir));
          }
        },
      }),
      testCase.expected,
    );
    await assert.rejects(lstat(restored), { code: 'ENOENT' });
    assert.deepEqual(await readdir(parentDir), []);
  }
});

test('restoreApplicationBackup rejects empty-directory target creation before rename and leaves target untouched', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-empty-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createBasicAppBackup({ root, includeDocx: false });
  const parentDir = path.join(root, 'parent');
  const restored = path.join(parentDir, 'restored');
  await mkdir(parentDir, { mode: 0o700 });

  let racedIno: number | undefined;
  await assert.rejects(
    restoreApplicationBackup(fixture.bundle, restored, {
      fault: async (point) => {
        if (point === 'before-publish-rename') {
          await mkdir(restored, { mode: 0o700 });
          racedIno = (await lstat(restored)).ino;
        }
      },
    }),
    /already exists before rename/i,
  );
  assert.ok(racedIno !== undefined);
  assert.equal((await lstat(restored)).ino, racedIno);
  assert.deepEqual(await readdir(restored), []);
  assert.deepEqual(await readdir(parentDir), ['restored']);
});

test('restoreApplicationBackup throws RestorePostPublishVerificationError with published=true on post-rename root or anchor mismatch without deleting target', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-post-verify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createBasicAppBackup({ root, includeDocx: false });

  for (const testCase of buildPostPublishCases()) {
    await runPostPublishCase({ root, bundle: fixture.bundle, testCase });
  }
});
