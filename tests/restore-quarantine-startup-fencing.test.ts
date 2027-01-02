import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initializeAutoModeAuthority } from '../r01/server-startup-helpers.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import {
  APP_DISPOSITIONS,
  LEGACY_APP_DISPOSITIONS_V1,
  completeRestoreReprovision,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { initializeNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { encodeApprovalClaimEvent, ZERO_DIGEST } from '../src/server/r02/claim-journal-codec.ts';
import { CLAIM_JOURNAL_FILENAME, CLAIM_WRITER_LOCK_FILENAME } from '../src/server/r02/claim-journal-io.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { executeStandaloneAutoDraft } from '../src/server/mcp/standalone-auto-writer.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { createAppServer, listenLocalOnly } from '../server.ts';
import { initializeWorkspaceOnDisk, parseSetupArgs, runSetup } from '../tools/setup-cli.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function buildQuiescedDataRoot(baseDir: string) {
  const dataRoot = path.join(baseDir, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repo = await createLeasedTestProjectRepository(dataRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Quarantine Test', publicationTitle: 'Folio Journal' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  await repo.ingestBuffer(project.projectId, 'story.docx', docx, false);
  await releaseLeasedTestProjectRepository(repo);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: docx });

  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();

  return { dataRoot, project };
}

function buildClaimLine(params: {
  sequence: number;
  previousDigest: string;
  claimId: string;
  approvalId: string;
  projectId: string;
  state: 'claim_pending' | 'rejected_before_consume';
}) {
  return encodeApprovalClaimEvent({
    sequence: params.sequence,
    previousDigest: params.previousDigest,
    occurredAtMs: 1_760_000_000_000 + params.sequence * 1000,
    input: {
      claimId: params.claimId,
      approvalId: params.approvalId,
      actorId: 'operator-1',
      projectId: params.projectId,
      idempotencyKey: `idem-${params.claimId}`,
      requestDigest: sha(`req-${params.claimId}`),
      bindingDigest: sha(`bind-${params.claimId}`),
      operationDigest: sha(`op-${params.claimId}`),
      resolvedTargetDigest: sha(`target-${params.claimId}`),
      sourceArtifactId: 'art-1',
      expiresAt: new Date(1_760_000_600_000).toISOString(),
      state: params.state,
    },
  });
}

test('APP_DISPOSITIONS explicitly classifies execution-authority, approval-claims, and approval-hmac-key while restore accepts legacy 10-entry v1 manifests', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-dispositions-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildQuiescedDataRoot(root);

  assert.ok(APP_DISPOSITIONS.some((entry) => entry.id === 'execution-authority' && entry.disposition === 'excluded-reprovision-offline'));
  assert.ok(APP_DISPOSITIONS.some((entry) => entry.id === 'approval-claims' && entry.disposition === 'excluded-reconcile-before-backup'));
  assert.ok(APP_DISPOSITIONS.some((entry) => entry.id === 'approval-hmac-key' && entry.disposition === 'excluded-reprovision-offline'));
  assert.equal(LEGACY_APP_DISPOSITIONS_V1.length, 10);

  const bundle = path.join(root, 'bundle');
  const result = await createApplicationBackup(dataRoot, bundle);
  const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
    stores: Array<{ id: string; disposition: string }>;
    files: Array<{ path: string }>;
  };
  assert.deepEqual(manifest.stores, [...APP_DISPOSITIONS]);
  assert.equal(manifest.files.some((f) => f.path.startsWith('execution-authority-v1/')), false);
  assert.equal(manifest.files.some((f) => f.path.startsWith('approval-claims-v1/')), false);
  assert.equal(manifest.files.some((f) => f.path.includes('native-approval-hmac.key')), false);

  // Rewrite manifest to legacy 10-entry stores list and verify restore still succeeds
  const legacyManifest = { ...manifest, stores: [...LEGACY_APP_DISPOSITIONS_V1] };
  await writeFile(result.manifestPath, JSON.stringify(legacyManifest), { mode: 0o600 });
  const restoredLegacy = path.join(root, 'restored-legacy');
  await restoreApplicationBackup(bundle, restoredLegacy);
  assert.ok((await lstat(path.join(restoredLegacy, 'application-restore-state-v1.json'))).isFile());

  // Arbitrary/tampered stores list is rejected
  const tamperedManifest = {
    ...manifest,
    stores: [...LEGACY_APP_DISPOSITIONS_V1.slice(0, 9), { id: 'tampered', disposition: 'excluded-unclassified' }],
  };
  await writeFile(result.manifestPath, JSON.stringify(tamperedManifest), { mode: 0o600 });
  await assert.rejects(
    restoreApplicationBackup(bundle, path.join(root, 'restored-tampered')),
    /manifest is inconsistent/i,
  );
});

test('createApplicationBackup enforces read-only quiescence on execution-authority-v1 and approval-claims-v1 without mutating locks', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quiescence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildQuiescedDataRoot(root);

  // 1. Non-terminal execution-authority-v1 run blocks backup
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  const authStore = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  const created = authStore.createRun({ actorId: 'operator-1', scope: { productionRunId: 'prod-run-1', projectId: project.projectId } });
  const issued = authStore.issueApproval({ runId: created.runId, actorId: 'operator-1', expiresAt: Date.now() + 60_000 });
  authStore.close();

  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle-nonterminal-run')),
    /non-terminal run/i,
  );

  // Retire the run so execution-authority-v1 runs/reservations are terminal
  const authStore2 = openExecutionAuthority({ dataRoot: authorityRoot });
  authStore2.revokeApproval({ runId: created.runId, actorId: 'operator-1', approvalId: issued.approvalId });
  authStore2.close();

  // 2. Pending recovery-receipts/ files block backup
  const receiptDigest = sha('receipt-barrier-1');
  const inProgressReceipt = path.join(authorityRoot, 'recovery-receipts', `${receiptDigest}.in-progress`);
  await writeFile(inProgressReceipt, 'operator reconciliation in progress\n', { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle-receipt-in-progress')),
    /recovery receipt is in progress/i,
  );
  await rm(inProgressReceipt);

  const preparedReceipt = path.join(authorityRoot, 'recovery-receipts', `${receiptDigest}.prepared`);
  await writeFile(preparedReceipt, '{"payload":"{}","mac":"0"}', { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle-receipt-prepared')),
    /prepared coordinated recovery receipt has not been released/i,
  );

  // Pairing with .released satisfies recovery-receipts quiescence
  const releasedReceipt = path.join(authorityRoot, 'recovery-receipts', `${receiptDigest}.released`);
  await writeFile(releasedReceipt, '{"payload":"{}","mac":"0"}', { mode: 0o600 });

  // 3. approval-claims-v1 writer lock blocks backup and is NEVER auto-broken
  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });
  const lockPath = path.join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME);
  await writeFile(lockPath, '999999\n', { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle-claims-lock')),
    /approval-claims-v1 writer lock is present/i,
  );
  assert.ok((await lstat(lockPath)).isFile(), 'backup preflight must never auto-break claims.writer-lock');
  await rm(lockPath);

  // 4. Unreconciled approval-claims.journal entry blocks backup
  const journalPath = path.join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  const firstEvent = buildClaimLine({
    sequence: 1,
    previousDigest: ZERO_DIGEST,
    claimId: 'claim-1',
    approvalId: 'appr-1',
    projectId: project.projectId,
    state: 'claim_pending',
  });
  await writeFile(journalPath, firstEvent.line, { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle-claims-unreconciled')),
    /unreconciled claim/i,
  );

  // 5. Torn tail blocks backup without mutating the journal
  const secondEvent = buildClaimLine({
    sequence: 2,
    previousDigest: firstEvent.event.digest,
    claimId: 'claim-1',
    approvalId: 'appr-1',
    projectId: project.projectId,
    state: 'rejected_before_consume',
  });
  const tornContent = `${firstEvent.line}${secondEvent.line}{"partial":true`;
  await writeFile(journalPath, tornContent, { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle-claims-torn')),
    /torn tail/i,
  );
  assert.equal(await readFile(journalPath, 'utf8'), tornContent, 'backup preflight must not truncate torn tail');

  // 6. Clean terminal journal + released receipts + terminal authority allows backup
  await writeFile(journalPath, `${firstEvent.line}${secondEvent.line}`, { mode: 0o600 });
  const cleanBundle = path.join(root, 'bundle-clean');
  const backup = await createApplicationBackup(dataRoot, cleanBundle);
  assert.ok(backup.fileCount >= 2);
});

test('completeRestoreReprovision rejects carried-over approval-claims-v1 journals and writer locks before removing marker', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-claims-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildQuiescedDataRoot(root);

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);

  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');
  const claimsRoot = path.join(restoredRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });

  // Plant claims.writer-lock -> reprovision refuses & preserves marker
  const lockPath = path.join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME);
  await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: true }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*writer lock/i,
  );
  assert.ok((await lstat(markerPath)).isFile());
  await rm(lockPath);

  // Plant approval-claims.journal -> reprovision refuses & preserves marker
  const journalPath = path.join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  await writeFile(journalPath, '{"stale":true}\n', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*approval claims journal/i,
  );
  assert.ok((await lstat(markerPath)).isFile());
  await rm(journalPath);

  // Once approval-claims-v1 is clean, reprovision succeeds and unlinks marker
  const result = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
});

test('createAppServer enforces strict restore quarantine on read-write startup and permits safe read-only inspection until reprovisioned', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-server-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildQuiescedDataRoot(root);

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);

  // Provision an external executionAuthorityRoot and external HMAC key file to prove quarantine fences them
  const externalAuthorityRoot = path.join(root, 'external-authority');
  await mkdir(externalAuthorityRoot, { mode: 0o700 });
  openExecutionAuthority({ dataRoot: externalAuthorityRoot, initialize: true }).close();
  await mkdir(path.join(externalAuthorityRoot, 'recovery-receipts'), { mode: 0o700 });

  const externalKeyDir = path.join(root, 'external-key-dir');
  await mkdir(externalKeyDir, { mode: 0o700 });
  await initializeNativeApprovalKey(externalKeyDir);
  const externalKeyFile = path.join(externalKeyDir, 'native-approval-hmac.key');

  const prevKeyEnv = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const prevKeyFileEnv = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = 'a'.repeat(64);
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = externalKeyFile;
  t.after(() => {
    if (prevKeyEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevKeyEnv;
    if (prevKeyFileEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = prevKeyFileEnv;
  });

  // 1. Read-write startup fails closed with RESTORE_REPROVISION_REQUIRED even with external authority + HMAC key
  const rwRepo = await createLeasedTestProjectRepository(restoredRoot);
  try {
    await assert.rejects(
      createAppServer({
        dataRoot: restoredRoot,
        projectRepository: rwRepo,
        executionAuthorityRoot: externalAuthorityRoot,
        approvalHmacKey: 'b'.repeat(64),
        automaticLocal: true,
      }),
      /RESTORE_REPROVISION_REQUIRED/,
    );
  } finally {
    await releaseLeasedTestProjectRepository(rwRepo);
  }

  // Must NOT have created approval-records-restored-*.json
  const entriesAfterFailedRw = await readdir(restoredRoot);
  assert.equal(
    entriesAfterFailedRw.some((name) => name.startsWith('approval-records-restored-')),
    false,
    'failed read-write startup must not create approval-records-restored-*.json',
  );

  // 2. Read-only startup succeeds in quarantine inspection mode without loading external authority or HMAC keys
  const roRepo = new ProjectRepository(path.join(restoredRoot, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const roToken = 'q'.repeat(43);
  const roApp = await createAppServer({
    dataRoot: restoredRoot,
    projectRepository: roRepo,
    executionAuthorityRoot: externalAuthorityRoot,
    approvalHmacKey: 'b'.repeat(64),
    readOnly: true,
    localApiToken: roToken,
  });
  assert.equal(roApp.locals.readOnly, true);
  assert.equal(roApp.locals.restoreQuarantine, true);

  const roServer = listenLocalOnly(roApp, 0);
  await new Promise<void>((resolve) => roServer.once('listening', resolve));
  const roPort = (roServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>((resolve) => roServer.close(() => resolve())));

  const healthRes = await fetch(`http://127.0.0.1:${roPort}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json() as Record<string, unknown>;
  assert.equal(health.restoreQuarantine, true);
  assert.equal(health.executionAuthorityProvisioned, false);
  assert.equal(health.approvalKeyConfigured, false);
  assert.equal(health.nativeMutationEnabled, false);

  const projectsRes = await fetch(`http://127.0.0.1:${roPort}/api/projects`, {
    headers: { 'X-FolioWeave-Local-Token': roToken },
  });
  assert.equal(projectsRes.status, 200);
  const projectsPayload = await projectsRes.json() as { projects: Array<{ projectId: string }> };
  assert.ok(projectsPayload.projects.some((p) => p.projectId === project.projectId));

  // 3. After offline completeRestoreReprovision, normal read-write startup succeeds
  await new Promise<void>((resolve) => roServer.close(() => resolve()));
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  await chmod(restoredRoot, 0o700);
  const reprovision = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: true });
  assert.equal(reprovision.markerRemoved, true);

  const postRepo = await createLeasedTestProjectRepository(restoredRoot);
  t.after(() => releaseLeasedTestProjectRepository(postRepo));
  const postApp = await createAppServer({
    dataRoot: restoredRoot,
    projectRepository: postRepo,
    automaticLocal: true,
  });
  assert.equal(postApp.locals.restoreQuarantine, false);

  const postServer = listenLocalOnly(postApp, 0);
  await new Promise<void>((resolve) => postServer.once('listening', resolve));
  const postPort = (postServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>((resolve) => postServer.close(() => resolve())));

  const postHealthRes = await fetch(`http://127.0.0.1:${postPort}/api/health`);
  assert.equal(postHealthRes.status, 200);
  const postHealth = await postHealthRes.json() as Record<string, unknown>;
  assert.equal(postHealth.restoreQuarantine, false);
  assert.equal(postHealth.executionAuthorityProvisioned, true);
  assert.equal(postHealth.approvalKeyConfigured, true);
});

test('non-HTTP entrypoints enforce restore quarantine without mutating stores and preserve clean reprovisioning', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-non-http-quarantine-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildQuiescedDataRoot(root);

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);

  const workspacePath = path.join(restoredRoot, 'projects-v1', 'workspace-v1.json');
  const workspaceBytesBefore = await readFile(workspacePath);
  const initialMode = (await lstat(restoredRoot)).mode & 0o777;

  // 1. setup-cli initializeWorkspaceOnDisk and runSetup abort with RESTORE_REPROVISION_REQUIRED before chmod or lease acquisition
  await assert.rejects(
    initializeWorkspaceOnDisk({
      dataDir: restoredRoot,
      mode: 'auto',
      withSample: true,
    }),
    /RESTORE_REPROVISION_REQUIRED[\s\S]*tools\/local-backup\.ts reprovision-restored/,
  );
  const fakeHome = path.join(root, 'home');
  await mkdir(fakeHome, { mode: 0o700 });
  await assert.rejects(
    runSetup(parseSetupArgs([
      'setup',
      '--home', fakeHome,
      '--data-dir', restoredRoot,
      '--client', 'none',
      '--skip-build',
      '--with-sample',
      '--node', process.execPath,
    ])),
    /RESTORE_REPROVISION_REQUIRED[\s\S]*tools\/local-backup\.ts reprovision-restored/,
  );
  assert.equal(
    (await lstat(restoredRoot)).mode & 0o777,
    initialMode,
    'initializeWorkspaceOnDisk and runSetup must not alter permissions on a quarantined root',
  );

  // 2. executeStandaloneAutoDraft fails closed with RESTORE_REPROVISION_REQUIRED before lease acquisition
  await assert.rejects(
    executeStandaloneAutoDraft(restoredRoot, 'req-quarantined-1', { FOLIOWEAVE_LOCAL_MODE: 'auto' }),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  // 3. Direct initializeAutoModeAuthority call without restoreQuarantine flag still refuses provisioning
  await chmod(restoredRoot, 0o700);
  const leasedRepo = await createLeasedTestProjectRepository(restoredRoot);
  try {
    const key = await initializeAutoModeAuthority({
      dataRoot: restoredRoot,
      executionAuthorityRoot: path.join(restoredRoot, 'execution-authority-v1'),
      explicitAuthorityRoot: false,
      automaticLocal: true,
      readOnly: false,
      repository: leasedRepo,
    });
    assert.equal(key, undefined, 'initializeAutoModeAuthority must return undefined on a quarantined root');
  } finally {
    await releaseLeasedTestProjectRepository(leasedRepo);
  }

  // 4. startStdioMcpServer downgrades to strictly read-only even when FOLIOWEAVE_AGENT_PROPOSALS=1 and auto mode are set
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const session = await startStdioMcpServer({
    env: {
      FOLIOWEAVE_DATA_DIR: restoredRoot,
      FOLIOWEAVE_AGENT_PROPOSALS: '1',
      FOLIOWEAVE_LOCAL_MODE: 'auto',
    },
    transport: serverTransport,
  });
  const client = new Client({ name: 'quarantine-stdio-test', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await session.server.close();
  });

  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'list_projects'));
  assert.ok(tools.some((tool) => tool.name === 'get_project_overview'));
  for (const tool of tools) {
    assert.equal(
      tool.annotations?.readOnlyHint,
      true,
      `quarantined STDIO MCP must only register read-only tools (found ${tool.name})`,
    );
  }
  assert.equal(
    tools.some((tool) => tool.name.startsWith('propose_')),
    false,
    'quarantined STDIO MCP must not register proposal write tools',
  );

  const listResult = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.ok(!listResult.isError);
  const listedText = (listResult.content as Array<{ text: string }>)[0]?.text ?? '';
  assert.ok(listedText.includes(project.projectId));

  await client.close();
  await session.server.close();

  // 5. Verify zero writes occurred to protected stores or authority files while quarantined
  assert.deepEqual(
    await readFile(workspacePath),
    workspaceBytesBefore,
    'projects-v1/workspace-v1.json must remain untouched while quarantined',
  );
  const entriesAfterNonHttpCalls = await readdir(restoredRoot);
  assert.equal(entriesAfterNonHttpCalls.includes('execution-authority-v1'), false);
  assert.equal(entriesAfterNonHttpCalls.includes('native-approval-hmac.key'), false);
  assert.equal(entriesAfterNonHttpCalls.includes('agent-proposals-v1'), false);
  assert.equal(
    entriesAfterNonHttpCalls.some((name) => name.startsWith('approval-records-restored-')),
    false,
  );

  // 6. Offline completeRestoreReprovision succeeds cleanly after all attempted non-HTTP calls
  const reprovision = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: true });
  assert.equal(reprovision.markerRemoved, true);
  await assert.rejects(lstat(path.join(restoredRoot, 'application-restore-state-v1.json')), { code: 'ENOENT' });
});

