import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildSampleSourceProofPdfBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  AtomicStageError,
  ensurePrivateStagingDirectory,
  stageImmutableFile,
} from '../packages/native-bridge/src/atomic-stage-file.ts';
import {
  imageName,
  ImageInstruction,
  stageImages,
  type NativeImages,
} from '../packages/native-bridge/src/issue-images.ts';
import {
  fixedPageName,
  resolveFixedPageAssets,
  stageFixedPageAssets,
} from '../src/server/production/fixed-page-assets.ts';
import { resolveOrOpenComposeTargetDocument } from '../src/server/production/neon106/native-stage-document.ts';
import type { NativeStageContext } from '../src/server/production/neon106/native-stage-executor.ts';
import { PagePolicy } from '../src/server/production/pages.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function createTempRunDir(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-atomic-stage-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function buildImageFixture(content: string): { row: ImageInstruction; images: NativeImages } {
  const bytes = Buffer.from(content);
  const sha256 = sha256Hex(bytes);
  const row = ImageInstruction.parse({
    frameRef: sha256Hex(Buffer.from(`frame-${content}`)),
    sha256,
    ext: 'png',
    fit: 'cover',
    pageIndex: 0,
    originalName: 'asset.png',
    rect: [0, 0, 10, 10],
  });
  return { row, images: { instructions: [row], assets: new Map([[sha256, bytes]]) } };
}

function hasPopplerBinaries(): boolean {
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  return ['pdfinfo', 'pdftotext'].every((bin) => dirs.some((dir) => existsSync(join(dir, bin))));
}

test('stageImmutableFile cleans up temp file on simulated write failure and recovers on retry', async (t) => {
  const runDir = await createTempRunDir(t);
  const linksDir = await ensurePrivateStagingDirectory(join(runDir, 'Links'));
  const bytes = Buffer.from('atomic-payload-bytes');
  const expectedSha256 = sha256Hex(bytes);
  const targetPath = join(linksDir, 'payload.bin');

  await assert.rejects(
    stageImmutableFile({
      targetPath,
      bytes,
      expectedSha256,
      writeFile: async (handle, data) => {
        await handle.writeFile(data.subarray(0, 6));
        throw new Error('SIMULATED_WRITE_CRASH');
      },
    }),
    /SIMULATED_WRITE_CRASH/,
  );

  assert.deepEqual(await readdir(linksDir), []);
  const verified = await stageImmutableFile({
    targetPath,
    bytes,
    expectedSha256,
    alignTwoSecondMtime: true,
  });
  const st = await stat(targetPath);
  assert.equal(verified.sha256, expectedSha256);
  assert.equal(st.mode & 0o777, 0o400);
  assert.equal(st.mtimeMs % 2000, 0);
  assert.deepEqual(await readdir(linksDir), ['payload.bin']);
});

test('stageImmutableFile is idempotent on retry and rejects tampered or symlink targets', async (t) => {
  const runDir = await createTempRunDir(t);
  const linksDir = await ensurePrivateStagingDirectory(join(runDir, 'Links'));
  const bytes = Buffer.from('verified-immutable-content');
  const expectedSha256 = sha256Hex(bytes);
  const targetPath = join(linksDir, 'asset.bin');

  await stageImmutableFile({ targetPath, bytes, expectedSha256 });
  const initialIno = (await stat(targetPath)).ino;
  await stageImmutableFile({ targetPath, bytes, expectedSha256 });
  assert.equal((await stat(targetPath)).ino, initialIno);

  await unlink(targetPath);
  await writeFile(targetPath, Buffer.from('tampered'), { mode: 0o400 });
  await assert.rejects(
    stageImmutableFile({ targetPath, bytes, expectedSha256 }),
    (error: unknown) => error instanceof AtomicStageError && error.code === 'STAGED_FILE_MISMATCH',
  );

  const outsidePath = join(runDir, 'outside.bin');
  await writeFile(outsidePath, bytes, { mode: 0o400 });
  await unlink(targetPath);
  await symlink(outsidePath, targetPath);
  await assert.rejects(stageImmutableFile({ targetPath, bytes, expectedSha256 }));
});

test('ensurePrivateStagingDirectory is idempotent and rejects symlinks and broad permissions', async (t) => {
  const runDir = await createTempRunDir(t);
  const linksDir = join(runDir, 'Links');
  const created = await ensurePrivateStagingDirectory(linksDir);
  assert.equal(created, linksDir);
  assert.equal(await ensurePrivateStagingDirectory(linksDir), linksDir);
  assert.equal((await stat(linksDir)).mode & 0o777, 0o700);

  const openDir = join(runDir, 'PublicLinks');
  await mkdir(openDir, { mode: 0o755 });
  await chmod(openDir, 0o755);
  await assert.rejects(
    ensurePrivateStagingDirectory(openDir),
    (error: unknown) => error instanceof AtomicStageError && error.code === 'UNSAFE_STAGING_DIRECTORY',
  );

  const symDir = join(runDir, 'SymlinkLinks');
  await symlink(linksDir, symDir);
  await assert.rejects(
    ensurePrivateStagingDirectory(symDir),
    (error: unknown) => error instanceof AtomicStageError && error.code === 'UNSAFE_STAGING_DIRECTORY',
  );
});

test('stageImages supports idempotent retries and preserves UNSAFE_IMAGE_DIRECTORY and IMAGE_BYTES_CHANGED', async (t) => {
  const runDir = await createTempRunDir(t);
  const { row, images } = buildImageFixture('image-retry-fixture');
  const stagedPath = join(runDir, 'Links', imageName(row));

  await stageImages(runDir, images);
  const initialIno = (await stat(stagedPath)).ino;
  await stageImages(runDir, images);
  assert.equal((await stat(stagedPath)).ino, initialIno);

  await unlink(stagedPath);
  await writeFile(stagedPath, Buffer.from('corrupt-image'), { mode: 0o400 });
  await assert.rejects(stageImages(runDir, images), /IMAGE_BYTES_CHANGED/);

  const symRunDir = await createTempRunDir(t);
  const external = join(symRunDir, 'External');
  await mkdir(external, { mode: 0o700 });
  await symlink(external, join(symRunDir, 'Links'));
  await assert.rejects(stageImages(symRunDir, images), /UNSAFE_IMAGE_DIRECTORY/);
});

async function setupFixedPageSelection(t: TestContext) {
  const repoDir = await createTempRunDir(t);
  const repo = await createLeasedTestProjectRepository(repoDir);
  t.after(() => releaseLeasedTestProjectRepository(repo));
  await repo.ensureInitialized();
  const { projectId } = repo.createProject({ name: 'CoStage', publicationTitle: 'Synthetic' });
  const { file } = await repo.ingestBuffer(projectId, 'cover.pdf', buildSampleSourceProofPdfBuffer(), false);
  const policy = PagePolicy.parse({
    reservedPages: [4, 8],
    fixedPageAssets: [{ page: 8, pageAnchor: 'last-page', fileId: file.fileId, sourceSha256: file.sha256, role: 'cover' }],
  });
  return { selection: resolveFixedPageAssets(repo, projectId, policy), pdfSha256: file.sha256 };
}

test('stageFixedPageAssets and stageImages co-stage in one runDir and reject tampered or symlinked Links', async (t) => {
  const { selection, pdfSha256 } = await setupFixedPageSelection(t);
  const emptySelection = { ...selection, assets: [] };
  const { row, images } = buildImageFixture('co-stage-image');
  const runDir = await createTempRunDir(t);

  const external = join(runDir, 'External');
  await mkdir(external, { mode: 0o700 });
  await symlink(external, join(runDir, 'Links'));
  await assert.rejects(stageFixedPageAssets(runDir, selection), /FIXED_PAGE_LINK_DIRECTORY_UNSAFE/);

  const tamperedRunDir = await createTempRunDir(t);
  const tamperedLinks = await ensurePrivateStagingDirectory(join(tamperedRunDir, 'Links'));
  await writeFile(join(tamperedLinks, fixedPageName(pdfSha256)), Buffer.from('tampered-pdf'), { mode: 0o400 });
  await assert.rejects(stageFixedPageAssets(tamperedRunDir, selection), /FIXED_PAGE_SOURCE_CHANGED/);

  const dirA = await createTempRunDir(t);
  await stageFixedPageAssets(dirA, emptySelection);
  await stageImages(dirA, images);
  await stageFixedPageAssets(dirA, emptySelection);
  assert.equal(existsSync(join(dirA, 'Links', imageName(row))), true);

  const dirB = await createTempRunDir(t);
  await stageImages(dirB, images);
  await stageFixedPageAssets(dirB, emptySelection);
  await stageImages(dirB, images);
  assert.equal(existsSync(join(dirB, 'Links', imageName(row))), true);
});

test('stageFixedPageAssets and stageImages co-stage PDF and image files when Poppler is available', async (t) => {
  if (!hasPopplerBinaries()) {
    t.skip('Poppler unavailable for single-page PDF inspection');
    return;
  }
  const { selection, pdfSha256 } = await setupFixedPageSelection(t);
  const { row, images } = buildImageFixture('co-stage-pdf-image');

  const dirA = await createTempRunDir(t);
  await stageFixedPageAssets(dirA, selection);
  await stageImages(dirA, images);
  await stageFixedPageAssets(dirA, selection);
  assert.equal(existsSync(join(dirA, 'Links', fixedPageName(pdfSha256))), true);
  assert.equal(existsSync(join(dirA, 'Links', imageName(row))), true);

  const dirB = await createTempRunDir(t);
  await stageImages(dirB, images);
  await stageFixedPageAssets(dirB, selection);
  await stageImages(dirB, images);
  assert.equal(existsSync(join(dirB, 'Links', fixedPageName(pdfSha256))), true);
  assert.equal(existsSync(join(dirB, 'Links', imageName(row))), true);
});

test('resolveOrOpenComposeTargetDocument stages derivative IDML idempotently and rejects tampered or symlink targets', async (t) => {
  const runDir = await createTempRunDir(t);
  const idmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const derivativeSha256 = sha256Hex(idmlBytes);
  const runner: AppleEventScriptRunner = async ({ params }) => ({
    parsedResult: { ok: true, operation: 'open-target-document', documentId: '7', filePath: params.filePath },
    stdout: '',
    resultJson: '{}',
    durationMs: 1,
    paramsPath: '',
    resultPath: '',
    bootstrapPath: '',
    heartbeatPath: '',
  });
  const ctx = {
    root: runDir,
    runDir,
    runner,
    options: {},
    repo: { getFileBuffer: () => idmlBytes },
    plan: { plannedImages: [] },
    composition: { inputKind: 'bound-template', idmlSourceFileId: 'idml-1', derivativeSha256 },
    ledger: { stages: {} },
  } as unknown as NativeStageContext;

  const first = await resolveOrOpenComposeTargetDocument(ctx, ['u201']);
  assert.ok(first.filePath);
  const initialIno = (await stat(first.filePath)).ino;
  assert.equal((await stat(first.filePath)).mode & 0o777, 0o400);

  const second = await resolveOrOpenComposeTargetDocument(ctx, ['u201']);
  assert.equal(second.filePath, first.filePath);
  assert.equal((await stat(first.filePath)).ino, initialIno);

  await unlink(first.filePath);
  await writeFile(first.filePath, Buffer.from('corrupt-idml'), { mode: 0o400 });
  await assert.rejects(resolveOrOpenComposeTargetDocument(ctx, ['u201']), /COMPOSITION_DERIVATIVE_CORRUPT/);

  const outsideIdml = join(runDir, 'outside.idml');
  await writeFile(outsideIdml, idmlBytes, { mode: 0o400 });
  await unlink(first.filePath);
  await symlink(outsideIdml, first.filePath);
  await assert.rejects(resolveOrOpenComposeTargetDocument(ctx, ['u201']));
});
