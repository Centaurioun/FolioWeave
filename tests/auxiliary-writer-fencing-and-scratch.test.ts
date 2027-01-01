import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { restoreDownloadedDelivery } from '../src/server/native-issue-delivery.ts';
import { writeNativeDraftDelivery, type NativeDraftLink } from '../src/server/production/native-draft-delivery.ts';
import type { NativeStageRecord } from '../src/server/production/neon106/native-run-stages.ts';
import { packageNativeDraft } from '../src/server/production/package-native-draft.ts';
import { persistProfileFile } from '../src/server/production/profile-files.ts';
import { recoverNativeCopy } from '../src/server/production/recover-native-copy.ts';
import { convertReference } from '../src/server/production/reference-template.ts';
import {
  acquireProjectWriterLease,
  getLeaseWriterFenceToken,
  type WriterFencePolicy,
  type WriterFenceToken,
} from '../src/server/writer-authority.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function makeDispatchOutput(runDir: string, parsedResult: Record<string, unknown>) {
  return {
    ok: true as const,
    parsedResult,
    resultJson: JSON.stringify(parsedResult),
    paramsPath: path.join(runDir, 'params.json'),
    resultPath: path.join(runDir, 'result.json'),
    bootstrapPath: path.join(runDir, 'bootstrap.jsx'),
    heartbeatPath: path.join(runDir, 'heartbeat.json'),
    stdout: '',
    stderr: '',
    durationMs: 1,
  };
}

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function replaceLockFile(root: string): Promise<void> {
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  await unlink(lockPath);
  const payload = JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() });
  await writeFile(lockPath, payload, { mode: 0o600 });
}

async function makeSyntheticDraftFixture(t: TestContext) {
  const root = await makeTempDir(t, 'fw-draft-fence-');
  const runRef = sha('fenced-draft-run');
  const dir = path.join(root, '.local', 'artifacts', 'publishing', 'run-' + runRef.slice(0, 16));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const attempt = runRef.slice(0, 12) + '-' + randomUUID();
  const indd = path.join(dir, 'derivative-' + attempt + '.indd');
  const pdf = path.join(dir, 'proof-' + attempt + '.pdf');
  const inddBytes = Buffer.from('synthetic-indd-for-fence-test');
  const pdfBytes = Buffer.from('synthetic-pdf-for-fence-test');
  await writeFile(indd, inddBytes, { mode: 0o600 });
  await writeFile(pdf, pdfBytes, { mode: 0o600 });
  await mkdir(path.join(dir, 'Links'), { mode: 0o700 });
  const imgBytes = Buffer.from('synthetic-image-link');
  const imgSha = sha(imgBytes);
  const linkName = `Links/fw-${imgSha}.jpg`;
  const mtimeMs = 1_700_000_000_000;
  await writeFile(path.join(dir, linkName), imgBytes, { mode: 0o400 });
  await utimes(path.join(dir, linkName), new Date(mtimeMs), new Date(mtimeMs));
  const links: NativeDraftLink[] = [{ name: linkName, sha256: imgSha, sizeBytes: imgBytes.length, mtimeMs }];
  const placements = [{ name: linkName, sha256: imgSha, sizeBytes: imgBytes.length }];
  const proof: NativeStageRecord = {
    stage: 'native_proof_render',
    status: 'completed',
    updatedAt: new Date().toISOString(),
    digest: sha('stage-digest'),
    derivativeInddPath: indd,
    derivativeInddSha256: sha(inddBytes),
    reopenVerified: true,
    pdfProofPath: pdf,
    pdfProofSha256: sha(pdfBytes),
    pageCount: 1,
    draftLinksSha256: sha(JSON.stringify(['native-draft-links-v1', placements, links])),
    proofPages: [{ pageNumber: 1, pageLabel: null, pngSha256: sha('page-1'), widthPx: 1, heightPx: 1, dpi: 150 }],
  };
  return { root, dir, runRef, proof, links, placementNames: [linkName] };
}

test('persistProfileFile rejects missing, forged, released, and invalidated fence tokens without leaving files behind', async (t) => {
  const root = await makeTempDir(t, 'fw-profile-fence-');
  const storage = { root, writable: true };
  const record = { schemaVersion: '1.0.0', sample: 'fenced-profile' };

  await assert.rejects(
    persistProfileFile(storage, 'profile', record, undefined as unknown as WriterFencePolicy),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  const forged = { assertWritable() {}, leaseEpoch: 1 } as unknown as WriterFenceToken;
  await assert.rejects(
    persistProfileFile(storage, 'profile', record, { mode: 'fenced', token: forged }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  assert.deepEqual(await readdir(root), []);

  const lease1 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const token1 = getLeaseWriterFenceToken(lease1);
  const saved = await persistProfileFile(storage, 'profile', record, { mode: 'fenced', token: token1 });
  const profilesDir = path.join(root, 'publication-profiles-v1');
  assert.equal((await lstat(path.join(profilesDir, saved.fileName))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(profilesDir), [saved.fileName]);

  await lease1.release();
  const second = { schemaVersion: '1.0.0', sample: 'after-release' };
  await assert.rejects(
    persistProfileFile(storage, 'profile', second, { mode: 'fenced', token: token1 }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  assert.deepEqual(await readdir(profilesDir), [saved.fileName]);

  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const token2 = getLeaseWriterFenceToken(lease2);
  await replaceLockFile(root);
  await assert.rejects(
    persistProfileFile(storage, 'draft', second, { mode: 'fenced', token: token2 }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(profilesDir), [saved.fileName]);
});

test('MCP stdio profile writes fail closed when another writer holds ProjectWriterLease and release lease after success', async (t) => {
  const root = await makeTempDir(t, 'fw-mcp-profile-lease-');
  const inbox = await makeTempDir(t, 'fw-mcp-profile-inbox-');
  const repo = await createLeasedTestProjectRepository(root);
  let projectId!: string;
  let selection!: { projectId: string; eraId: string; expectedVersion: number };
  try {
    ({ projectId } = repo.createProject({ name: 'FencePub', publicationTitle: 'Dergi', issnOrCode: 'F01' }));
    for (const variant of ['minimal-valid', 'three-active-stories'] as const) {
      await repo.ingestBuffer(projectId, variant + '.idml', await buildSyntheticIdmlBuffer(variant), false);
    }
    const dna = repo.getDesignDnaSummary(projectId)!;
    selection = { projectId, eraId: dna.activeEraId, expectedVersion: dna.stateVersion };
  } finally {
    await releaseLeasedTestProjectRepository(repo);
  }

  const client = new Client({ name: 'fence-client', version: '1' });
  const [local, host] = InMemoryTransport.createLinkedPair();
  const { server } = await startStdioMcpServer({
    transport: host,
    env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_INBOX_DIR: inbox, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
  });
  await client.connect(local);
  t.after(async () => { await client.close(); await server.close(); });

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: { ...selection, ...args } });
    const text = (res.content as Array<{ text: string }>)[0].text;
    return { isError: Boolean(res.isError), value: JSON.parse(text) };
  };

  const inspected = await callTool('inspect_publication_profile');
  assert.equal(inspected.isError, false);

  const competingLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  try {
    const blockedExport = await callTool('export_publication_profile', { expectedDigest: inspected.value.expectedDigest });
    assert.equal(blockedExport.isError, true);
    assert.equal(blockedExport.value, 'WORKSPACE_WRITER_BUSY');
  } finally {
    await competingLease.release();
  }

  const exported = await callTool('export_publication_profile', { expectedDigest: inspected.value.expectedDigest });
  assert.equal(exported.isError, false);
  const { bundleSha256 } = exported.value;

  const competingLease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  try {
    const blockedImport = await callTool('import_publication_profile', { bundleSha256 });
    assert.equal(blockedImport.isError, true);
    assert.equal(blockedImport.value, 'WORKSPACE_WRITER_BUSY');
  } finally {
    await competingLease2.release();
  }

  const imported = await callTool('import_publication_profile', { bundleSha256 });
  assert.equal(imported.isError, false);

  const verifyReleased = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  await verifyReleased.release();
});

test('writeNativeDraftDelivery and packageNativeDraft enforce writer lease fencing before link()', async (t) => {
  const fixture = await makeSyntheticDraftFixture(t);
  const baseInput = {
    root: fixture.root,
    runRef: fixture.runRef,
    proof: fixture.proof,
    links: fixture.links,
    placementNames: fixture.placementNames,
  };

  await assert.rejects(
    writeNativeDraftDelivery({ ...baseInput, fencePolicy: undefined as unknown as WriterFencePolicy }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );

  const lease1 = await acquireProjectWriterLease(fixture.root, { adjustRootPermissions: false });
  const token1 = getLeaseWriterFenceToken(lease1);
  await lease1.release();
  await assert.rejects(
    writeNativeDraftDelivery({ ...baseInput, fencePolicy: { mode: 'fenced', token: token1 } }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );

  const lease2 = await acquireProjectWriterLease(fixture.root, { adjustRootPermissions: false });
  const token2 = getLeaseWriterFenceToken(lease2);
  await replaceLockFile(fixture.root);
  await assert.rejects(
    writeNativeDraftDelivery({ ...baseInput, fencePolicy: { mode: 'fenced', token: token2 } }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  lease2.releaseSync();
  const entriesAfterAbort = await readdir(fixture.dir);
  assert.equal(entriesAfterAbort.some((name) => name.endsWith('.zip') || name.startsWith('.')), false);

  const lockPath = path.join(path.dirname(fixture.root), `.${path.basename(fixture.root)}.folioweave-active.lock`);
  await unlink(lockPath);
  const lease3 = await acquireProjectWriterLease(fixture.root, { adjustRootPermissions: false });
  t.after(() => lease3.releaseSync());
  const delivered = await writeNativeDraftDelivery({
    ...baseInput,
    fencePolicy: { mode: 'fenced', token: getLeaseWriterFenceToken(lease3) },
  });
  assert.equal((await lstat(delivered.path)).mode & 0o777, 0o600);

  await assert.rejects(
    packageNativeDraft(
      fixture.root,
      { projectId: 'proj-1', runRef: fixture.runRef },
      { expectedPdfSha256: fixture.proof.pdfProofSha256!, expectedInddSha256: fixture.proof.derivativeInddSha256! },
      { FOLIOWEAVE_LOCAL_MODE: 'auto' },
    ),
    /WORKSPACE_WRITER_BUSY/,
  );
});

test('convertReference stages scratch in private 0o700 dir under os.tmpdir() and cleans up on success and failure', async (t) => {
  const dataRoot = await makeTempDir(t, 'fw-conv-root-');
  const lockDir = await makeTempDir(t, 'fw-conv-lock-');
  const hostLockPath = path.join(lockDir, 'host.lock');
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const inddBytes = Buffer.from('synthetic-reference-indd');
  let capturedSuccessDir = '';

  const okRunner: AppleEventScriptRunner = async (request) => {
    capturedSuccessDir = request.runDir;
    const info = await lstat(request.runDir);
    assert.equal(info.mode & 0o777, 0o700);
    assert.equal(request.runDir.startsWith(dataRoot + path.sep), false);
    const dest = String(request.params.destinationIdmlPath);
    await writeFile(dest, idmlBytes, { mode: 0o600 });
    return makeDispatchOutput(request.runDir, {
      ok: true,
      operation: 'export-idml-from-indd',
      exportedIdmlPath: dest,
      pageCount: 1,
      spreadCount: 1,
      storyCount: 1,
      missingFonts: [],
      linkSummary: { total: 0, missing: 0 },
    });
  };

  const output = await convertReference(inddBytes, dataRoot, {}, { allowLaunch: false, runner: okRunner, hostLockPath });
  assert.deepEqual(output, idmlBytes);
  assert.ok(capturedSuccessDir.length > 0);
  await assert.rejects(access(capturedSuccessDir), { code: 'ENOENT' });
  assert.deepEqual(await readdir(dataRoot), []);

  let capturedFailDir = '';
  const failingRunner: AppleEventScriptRunner = async (request) => {
    capturedFailDir = request.runDir;
    assert.equal(request.runDir.startsWith(dataRoot + path.sep), false);
    throw new Error('SYNTHETIC_INDESIGN_FAILURE');
  };

  await assert.rejects(
    convertReference(inddBytes, dataRoot, {}, { allowLaunch: false, runner: failingRunner, hostLockPath }),
    /SYNTHETIC_INDESIGN_FAILURE/,
  );
  assert.ok(capturedFailDir.length > 0);
  await assert.rejects(access(capturedFailDir), { code: 'ENOENT' });
  assert.deepEqual(await readdir(dataRoot), []);
});

async function makeExtractedDraft(t: TestContext) {
  const fixture = await makeSyntheticDraftFixture(t);
  const delivered = await writeNativeDraftDelivery({
    root: fixture.root,
    runRef: fixture.runRef,
    proof: fixture.proof,
    links: fixture.links,
    placementNames: fixture.placementNames,
    fencePolicy: { mode: 'explicit-unfenced', reason: 'unit-test' },
  });
  const extractParent = await makeTempDir(t, 'fw-recover-extract-');
  const extracted = await restoreDownloadedDelivery(delivered.path, delivered.sha256, { destinationParent: extractParent });
  const dataRoot = await makeTempDir(t, 'fw-recover-data-');
  const lockDir = await makeTempDir(t, 'fw-recover-lock-');
  return { extracted, dataRoot, hostLockPath: path.join(lockDir, 'host.lock') };
}

test('recoverNativeCopy stages scratch outside FOLIOWEAVE_DATA_DIR and cleans up partial scratch on failure', async (t) => {
  const { extracted, dataRoot, hostLockPath } = await makeExtractedDraft(t);
  let capturedFailDir = '';
  const failingRunner: AppleEventScriptRunner = async (request) => {
    capturedFailDir = request.runDir;
    assert.equal(request.runDir.startsWith(dataRoot + path.sep), false);
    throw new Error('SYNTHETIC_RECOVERY_FAILURE');
  };
  await assert.rejects(
    recoverNativeCopy(extracted, {
      allowLaunch: false,
      runner: failingRunner,
      hostLockPath,
      env: { FOLIOWEAVE_DATA_DIR: dataRoot },
    }),
    /SYNTHETIC_RECOVERY_FAILURE/,
  );
  assert.ok(capturedFailDir.length > 0);
  await assert.rejects(access(capturedFailDir), { code: 'ENOENT' });
  assert.deepEqual(await readdir(dataRoot), []);
});

test('recoverNativeCopy stages scratch outside FOLIOWEAVE_DATA_DIR with 0o700 mode and preserves verified output on success', async (t) => {
  const { extracted, dataRoot, hostLockPath } = await makeExtractedDraft(t);
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const recoveredInddBytes = Buffer.from('recovered-indd-bytes');
  const okRunner: AppleEventScriptRunner = async (request) => {
    const info = await lstat(request.runDir);
    assert.equal(info.mode & 0o777, 0o700);
    assert.equal(request.runDir.startsWith(dataRoot + path.sep), false);
    const dest = String(request.params.destinationIdmlPath);
    await writeFile(dest, idmlBytes, { mode: 0o600 });
    await writeFile(path.join(request.runDir, 'recovered.indd'), recoveredInddBytes, { mode: 0o600 });
    return makeDispatchOutput(request.runDir, {
      ok: true,
      recoveryVerified: true,
      operation: 'export-idml-from-indd',
      exportedIdmlPath: dest,
      pageCount: 1,
      spreadCount: 1,
      storyCount: 1,
      missingFonts: [],
      linkSummary: { total: 1, missing: 0 },
    });
  };
  const result = await recoverNativeCopy(extracted, {
    allowLaunch: false,
    runner: okRunner,
    hostLockPath,
    env: { FOLIOWEAVE_DATA_DIR: dataRoot },
  });
  const recoveredDir = path.dirname(result.path);
  t.after(() => rm(recoveredDir, { recursive: true, force: true }));
  assert.equal(result.sha256, sha(recoveredInddBytes));
  assert.equal(result.validationStatus, 'native-app-verified');
  assert.equal(recoveredDir.startsWith(dataRoot + path.sep), false);
  assert.deepEqual(await readFile(result.path), recoveredInddBytes);
  assert.deepEqual(await readdir(dataRoot), []);
});
