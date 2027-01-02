import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { writeNativeDraftDelivery, type NativeDraftLink } from '../src/server/production/native-draft-delivery.ts';
import { packageNativeDraft } from '../src/server/production/package-native-draft.ts';
import { persistProfileFile } from '../src/server/production/profile-files.ts';
import { recoverNativeCopy } from '../src/server/production/recover-native-copy.ts';
import { convertReference } from '../src/server/production/reference-template.ts';
import { restoreDownloadedDelivery } from '../src/server/native-issue-delivery.ts';
import {
  acquireProjectWriterLease,
  getLeaseWriterFenceToken,
  tryAcquireProjectWriterLease,
  type WriterFencePolicy,
} from '../src/server/writer-authority.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function lockPathFor(root: string): string {
  return path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
}

async function replaceLockFile(root: string): Promise<void> {
  const lockPath = lockPathFor(root);
  await unlink(lockPath);
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
}

async function makeTempRoot(t: TestContext, prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => unlink(lockPathFor(root)).catch(() => undefined));
  return root;
}

async function assertLeaseFree(root: string): Promise<void> {
  const probe = await tryAcquireProjectWriterLease(root, { createRoot: false });
  assert.equal(probe.acquired, true, 'expected ProjectWriterLease to be released');
  if (probe.acquired) await probe.lease.release();
}

async function makeSyntheticDraftFixture(t: TestContext) {
  const root = await makeTempRoot(t, 'fw-aux-draft-');
  const runRef = sha256('aux-draft-run');
  const dir = path.join(root, '.local', 'artifacts', 'publishing', 'run-' + runRef.slice(0, 16));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const attempt = runRef.slice(0, 12) + '-' + randomUUID();
  const indd = path.join(dir, 'derivative-' + attempt + '.indd');
  const pdf = path.join(dir, 'proof-' + attempt + '.pdf');
  const inddBytes = Buffer.from('synthetic indd fixture');
  const pdfBytes = Buffer.from('synthetic pdf fixture');
  await writeFile(indd, inddBytes, { mode: 0o600 });
  await writeFile(pdf, pdfBytes, { mode: 0o600 });
  await mkdir(path.join(dir, 'Links'), { mode: 0o700 });
  const linkBytes = Buffer.from('synthetic image');
  const linkSha = sha256(linkBytes);
  const linkName = `Links/fw-${linkSha}.jpg`;
  const mtimeMs = 1_700_000_000_000;
  await writeFile(path.join(dir, linkName), linkBytes, { mode: 0o400 });
  await utimes(path.join(dir, linkName), new Date(mtimeMs), new Date(mtimeMs));
  const links: NativeDraftLink[] = [{ name: linkName, sha256: linkSha, sizeBytes: linkBytes.length, mtimeMs }];
  const placements = links.map(({ name, sha256: hash, sizeBytes }) => ({ name, sha256: hash, sizeBytes }));
  const proof = {
    stage: 'native_proof_render' as const,
    status: 'completed' as const,
    updatedAt: new Date().toISOString(),
    digest: sha256('synthetic-stage'),
    derivativeInddPath: indd,
    derivativeInddSha256: sha256(inddBytes),
    reopenVerified: true as const,
    pdfProofPath: pdf,
    pdfProofSha256: sha256(pdfBytes),
    pageCount: 1,
    draftLinksSha256: sha256(JSON.stringify(['native-draft-links-v1', placements, links])),
    proofPages: [{ pageNumber: 1, pageLabel: null, pngSha256: sha256('page-1'), widthPx: 1, heightPx: 1, dpi: 150 }],
  };
  return { root, dir, runRef, proof, links, placementNames: [linkName] };
}

function makeExportRunner(
  idmlBytes: Buffer,
  options: {
    recoveredInddBytes?: Buffer;
    onRun?: (runDir: string) => Promise<void> | void;
    failWith?: Error;
    recoveryVerified?: boolean;
    totalLinks?: number;
  } = {},
): AppleEventScriptRunner {
  return async (request) => {
    const startedAt = new Date().toISOString();
    if (options.onRun) await options.onRun(request.runDir);
    if (options.failWith) throw options.failWith;
    const destPath = String(request.params.destinationIdmlPath);
    await writeFile(destPath, idmlBytes, { mode: 0o600 });
    if (options.recoveredInddBytes) {
      await writeFile(path.join(request.runDir, 'recovered.indd'), options.recoveredInddBytes, { mode: 0o600 });
    }
    const parsedResult = {
      ok: true,
      ...(options.recoveryVerified ? { recoveryVerified: true } : {}),
      operation: 'export-idml-from-indd',
      documentId: 'doc-1',
      exportedIdmlPath: destPath,
      pageCount: 1,
      spreadCount: 1,
      storyCount: 1,
      missingFonts: [],
      linkSummary: { total: options.totalLinks ?? 0, missing: 0 },
    };
    const stdout = JSON.stringify(parsedResult);
    return {
      ok: true,
      exitCode: 0,
      stdout,
      stderr: '',
      durationMs: 1,
      startedAt,
      finishedAt: new Date().toISOString(),
      command: ['synthetic'],
      parsedResult,
      resultJson: stdout,
      paramsPath: path.join(request.runDir, 'params.json'),
      resultPath: path.join(request.runDir, 'result.json'),
      bootstrapPath: path.join(request.runDir, 'bootstrap.jsx'),
      heartbeatPath: path.join(request.runDir, 'heartbeat.json'),
    };
  };
}

test('persistProfileFile requires a valid WriterFencePolicy and aborts before link on fence revocation', async (t) => {
  const root = await makeTempRoot(t, 'fw-aux-profile-');
  const storage = { root, writable: true };

  // 1. Released lease token fails closed before creating publication-profiles-v1
  const lease1 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const releasedPolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease1) };
  await lease1.release();
  await assert.rejects(
    persistProfileFile(storage, 'profile', { schemaVersion: '1.0.0', ok: true }, releasedPolicy),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  assert.deepEqual(await readdir(root), []);

  // 2. Pre-link fence revocation aborts before link() and cleans up temp file
  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const livePolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease2) };
  await assert.rejects(
    persistProfileFile(storage, 'profile', { schemaVersion: '1.0.0', rev: 1 }, livePolicy, {
      onBeforeLink: () => replaceLockFile(root),
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(path.join(root, 'publication-profiles-v1')), []);
  await lease2.release();
  await unlink(lockPathFor(root)).catch(() => undefined);

  // 3. Valid lease succeeds and writes the content-addressed JSON
  const lease3 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease3.releaseSync());
  const saved = await persistProfileFile(storage, 'profile', { schemaVersion: '1.0.0', rev: 2 }, {
    mode: 'fenced',
    token: getLeaseWriterFenceToken(lease3),
  });
  assert.match(saved.fileName, /^profile-[0-9a-f]{64}\.json$/);
  await lease3.release();
  await assertLeaseFree(root);
});

test('MCP stdio profile writes fail closed with WORKSPACE_WRITER_BUSY on lease contention and release lease on success', async (t) => {
  const root = await makeTempRoot(t, 'fw-aux-mcp-profile-');
  const inbox = await makeTempRoot(t, 'fw-aux-mcp-inbox-');
  const repo = await createLeasedTestProjectRepository(root);
  const { projectId } = repo.createProject({ name: 'Synthetic', publicationTitle: 'Dergi', issnOrCode: 'F01' });
  for (const variant of ['minimal-valid', 'three-active-stories', 'turkish-multipage-base'] as const) {
    await repo.ingestBuffer(projectId, variant + '.idml', await buildSyntheticIdmlBuffer(variant), false);
  }
  const dna = repo.getDesignDnaSummary(projectId)!;
  await releaseLeasedTestProjectRepository(repo);

  const client = new Client({ name: 'aux-fence-client', version: '1' });
  const [local, host] = InMemoryTransport.createLinkedPair();
  const { server } = await startStdioMcpServer({
    transport: host,
    env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_INBOX_DIR: inbox, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
  });
  await client.connect(local);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const selection = { projectId, eraId: dna.activeEraId, expectedVersion: dna.stateVersion };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: { ...selection, ...args } });
    const text = (result.content as Array<{ text: string }>)[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };

  const live = await call('inspect_publication_profile');

  // Hold the writer lease (simulating an active server or cold backup)
  const blocker = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => blocker.releaseSync());
  await assert.rejects(
    call('export_publication_profile', { expectedDigest: live.expectedDigest }),
    /WORKSPACE_WRITER_BUSY/,
  );
  assert.equal((await readdir(root)).includes('publication-profiles-v1'), false);

  // Release the lease and confirm export + import succeed and release their short-lived leases
  await blocker.release();
  const exported = await call('export_publication_profile', { expectedDigest: live.expectedDigest });
  await assertLeaseFree(root);

  const blocker2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => blocker2.releaseSync());
  await assert.rejects(
    call('import_publication_profile', { bundleSha256: exported.bundleSha256 }),
    /WORKSPACE_WRITER_BUSY/,
  );
  await blocker2.release();

  const imported = await call('import_publication_profile', { bundleSha256: exported.bundleSha256 });
  assert.equal(imported.status, 'imported-draft');
  await assertLeaseFree(root);
});

test('writeNativeDraftDelivery and packageNativeDraft enforce WriterFencePolicy and fail closed on lease contention or pre-link revocation', async (t) => {
  const fixture = await makeSyntheticDraftFixture(t);

  // 1. Released lease token fails closed in writeNativeDraftDelivery
  const lease1 = await acquireProjectWriterLease(fixture.root, { adjustRootPermissions: false });
  const releasedPolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease1) };
  await lease1.release();
  await assert.rejects(
    writeNativeDraftDelivery({ ...fixture, fencePolicy: releasedPolicy }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  assert.equal((await readdir(fixture.dir)).some((f) => f.endsWith('.zip')), false);

  // 2. Pre-link fence revocation in writeNativeDraftDelivery aborts before link() and cleans up temp file
  const lease2 = await acquireProjectWriterLease(fixture.root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  await assert.rejects(
    writeNativeDraftDelivery({
      ...fixture,
      fencePolicy: { mode: 'fenced', token: getLeaseWriterFenceToken(lease2) },
      onBeforeLink: () => replaceLockFile(fixture.root),
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.equal((await readdir(fixture.dir)).some((f) => f.endsWith('.zip') || f.startsWith('.')), false);
  await lease2.release();
  await unlink(lockPathFor(fixture.root)).catch(() => undefined);

  // 3. packageNativeDraft fails closed with WORKSPACE_WRITER_BUSY when lease is held
  const blocker = await acquireProjectWriterLease(fixture.root, { adjustRootPermissions: false });
  t.after(() => blocker.releaseSync());
  await assert.rejects(
    packageNativeDraft(
      fixture.root,
      { projectId: 'proj-1', runRef: fixture.runRef },
      {
        expectedPdfSha256: fixture.proof.pdfProofSha256,
        expectedInddSha256: fixture.proof.derivativeInddSha256,
      },
      { FOLIOWEAVE_LOCAL_MODE: 'auto' },
    ),
    /WORKSPACE_WRITER_BUSY/,
  );
  await blocker.release();

  // 4. Valid lease succeeds in writeNativeDraftDelivery
  const lease3 = await acquireProjectWriterLease(fixture.root, { adjustRootPermissions: false });
  t.after(() => lease3.releaseSync());
  const published = await writeNativeDraftDelivery({
    ...fixture,
    fencePolicy: { mode: 'fenced', token: getLeaseWriterFenceToken(lease3) },
  });
  assert.match(path.basename(published.path), /^draft-[0-9a-f]{64}\.zip$/);
  await lease3.release();
  await assertLeaseFree(fixture.root);
});

test('convertReference acquires writer lease, verifies fence before write and read, and always removes reference-* in finally', async (t) => {
  const root = await makeTempRoot(t, 'fw-aux-ref-');
  const hostLockPath = path.join(await makeTempRoot(t, 'fw-aux-hostlock-'), 'host.lock');
  const sourceBytes = Buffer.from('synthetic-source-indd');
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');

  // 1. Fails closed with WORKSPACE_WRITER_BUSY when lease is held, creating no reference-* dir
  const blocker = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => blocker.releaseSync());
  await assert.rejects(
    convertReference(sourceBytes, root, {}, false, {
      runner: makeExportRunner(idmlBytes),
      syntheticHostLockPath: hostLockPath,
    }),
    /WORKSPACE_WRITER_BUSY/,
  );
  assert.deepEqual(await readdir(root), []);
  await blocker.release();

  // 2. Fails closed on pre-write fence revocation, removes reference-* dir, and releases lease
  await assert.rejects(
    convertReference(sourceBytes, root, {}, false, {
      runner: makeExportRunner(idmlBytes),
      syntheticHostLockPath: hostLockPath,
      onBeforeWrite: () => replaceLockFile(root),
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(root), []);
  await unlink(lockPathFor(root)).catch(() => undefined);
  await assertLeaseFree(root);

  // 3. Fails closed on pre-read fence revocation (lock replaced during runner), removes reference-* dir
  await assert.rejects(
    convertReference(sourceBytes, root, {}, false, {
      runner: makeExportRunner(idmlBytes, { onRun: () => replaceLockFile(root) }),
      syntheticHostLockPath: hostLockPath,
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(root), []);
  await unlink(lockPathFor(root)).catch(() => undefined);
  await assertLeaseFree(root);

  // 4. Cleans up reference-* dir and releases lease on runner error
  await assert.rejects(
    convertReference(sourceBytes, root, {}, false, {
      runner: makeExportRunner(idmlBytes, { failWith: new Error('SYNTHETIC_RUNNER_FAILURE') }),
      syntheticHostLockPath: hostLockPath,
    }),
    /SYNTHETIC_RUNNER_FAILURE/,
  );
  assert.deepEqual(await readdir(root), []);
  await assertLeaseFree(root);
  // A mid-dispatch runner failure leaves the durable host lock in reconciliation-required state by design.
  await unlink(hostLockPath).catch(() => undefined);

  // 5. Succeeds, cleans up reference-* dir before returning, and releases lease
  const output = await convertReference(sourceBytes, root, {}, false, {
    runner: makeExportRunner(idmlBytes),
    syntheticHostLockPath: hostLockPath,
  });
  assert.deepEqual(output, idmlBytes);
  assert.deepEqual(await readdir(root), []);
  await assertLeaseFree(root);
});

test('recoverNativeCopy acquires writer lease, verifies fence before staging and reading, cleans up on error, and keeps recovered-* on success', async (t) => {
  const fixture = await makeSyntheticDraftFixture(t);
  const dataRoot = await makeTempRoot(t, 'fw-aux-recover-data-');
  const hostLockPath = path.join(await makeTempRoot(t, 'fw-aux-recover-lock-'), 'host.lock');
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const recoveredInddBytes = Buffer.from('synthetic-recovered-indd');

  // Build and extract a valid v1.1.0 native draft package
  const delivery = await writeNativeDraftDelivery({
    ...fixture,
    fencePolicy: { mode: 'explicit-unfenced', reason: 'unit-test' },
  });
  const extractParent = await makeTempRoot(t, 'fw-aux-extract-');
  const extracted = await restoreDownloadedDelivery(delivery.path, delivery.sha256, {
    destinationParent: extractParent,
  });

  const previousDataDir = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataRoot;
  t.after(() => {
    if (previousDataDir === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = previousDataDir;
  });

  // 1. Fails closed with WORKSPACE_WRITER_BUSY when lease is held, creating no recovered-* dir
  const blocker = await acquireProjectWriterLease(dataRoot, { adjustRootPermissions: false });
  t.after(() => blocker.releaseSync());
  await assert.rejects(
    recoverNativeCopy(
      { root: extracted.root, manifestSha256: extracted.manifestSha256 },
      false,
      {
        runner: makeExportRunner(idmlBytes, { recoveredInddBytes, recoveryVerified: true, totalLinks: 1 }),
        syntheticHostLockPath: hostLockPath,
      },
    ),
    /WORKSPACE_WRITER_BUSY/,
  );
  assert.deepEqual(await readdir(dataRoot), []);
  await blocker.release();

  // 2. Fails closed on pre-staging fence revocation, removes recovered-* dir, and releases lease
  await assert.rejects(
    recoverNativeCopy(
      { root: extracted.root, manifestSha256: extracted.manifestSha256 },
      false,
      {
        runner: makeExportRunner(idmlBytes, { recoveredInddBytes, recoveryVerified: true, totalLinks: 1 }),
        syntheticHostLockPath: hostLockPath,
        onBeforeStageLinks: () => replaceLockFile(dataRoot),
      },
    ),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(dataRoot), []);
  await unlink(lockPathFor(dataRoot)).catch(() => undefined);
  await assertLeaseFree(dataRoot);

  // 3. Fails closed on pre-read fence revocation (lock replaced during runner), removes recovered-* dir
  await assert.rejects(
    recoverNativeCopy(
      { root: extracted.root, manifestSha256: extracted.manifestSha256 },
      false,
      {
        runner: makeExportRunner(idmlBytes, {
          recoveredInddBytes,
          recoveryVerified: true,
          totalLinks: 1,
          onRun: () => replaceLockFile(dataRoot),
        }),
        syntheticHostLockPath: hostLockPath,
      },
    ),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(dataRoot), []);
  await unlink(lockPathFor(dataRoot)).catch(() => undefined);
  await assertLeaseFree(dataRoot);

  // 4. Removes recovered-* dir on verification failure and releases lease
  await assert.rejects(
    recoverNativeCopy(
      { root: extracted.root, manifestSha256: extracted.manifestSha256 },
      false,
      {
        runner: makeExportRunner(idmlBytes, { recoveredInddBytes, recoveryVerified: false, totalLinks: 1 }),
        syntheticHostLockPath: hostLockPath,
      },
    ),
    /RESTORED_DRAFT_NOT_VERIFIED/,
  );
  assert.deepEqual(await readdir(dataRoot), []);
  await assertLeaseFree(dataRoot);

  // 5. Succeeds, keeps recovered-* dir with recovered.indd, and releases lease
  const recovered = await recoverNativeCopy(
    { root: extracted.root, manifestSha256: extracted.manifestSha256 },
    false,
    {
      runner: makeExportRunner(idmlBytes, { recoveredInddBytes, recoveryVerified: true, totalLinks: 1 }),
      syntheticHostLockPath: hostLockPath,
    },
  );
  assert.equal(recovered.sha256, sha256(recoveredInddBytes));
  assert.equal(recovered.idmlSha256, sha256(idmlBytes));
  assert.deepEqual(await readFile(recovered.path), recoveredInddBytes);
  const dirs = await readdir(dataRoot);
  assert.equal(dirs.length, 1);
  assert.match(dirs[0], /^recovered-/);
  await assertLeaseFree(dataRoot);
});
