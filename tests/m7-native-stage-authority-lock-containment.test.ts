import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  acquireDurableHostLock,
  COORDINATED_HOST_LOCK_PATH,
  HostLockConflictError,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { advanceNativeStage } from '../src/server/production/run.ts';
import {
  ensurePrivateRunDir,
} from '../src/server/production/neon106/native-stage-executor.ts';
import { readNativeStageLedger, writeNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  cleanupCoordinatedHostLock,
  provisionNativeStageGrant,
  withSerializedNativeHostTestLock,
} from './helpers/m7-native-authority-fixture.ts';
import { createMockNativeRunner } from './helpers/m7-native-mock.ts';
import { createPopplerFixture } from './helpers/m7-poppler-fixture.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function callMcp<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const reply = await client.callTool({ name, arguments: args });
  assert.notEqual(reply.isError, true, (reply.content as Array<{ text: string }>)[0]?.text);
  return JSON.parse((reply.content as Array<{ text: string }>)[0]!.text) as T;
}

async function setupComposedRun(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-native-auth-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const rwRepo = await createLeasedTestProjectRepository(root);
  await rwRepo.ensureInitialized();
  const project = rwRepo.createProject({ name: 'Authority Suite', publicationTitle: 'Authority Pub' });
  const { file: word } = await rwRepo.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  const { file: idml } = await rwRepo.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('two-stories-with-orphan'), false);
  await releaseLeasedTestProjectRepository(rwRepo);

  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
    transport: sTransport,
  });
  const client = new Client({ name: 'native-auth-test-client', version: '1.0.0' });
  await client.connect(cTransport);
  t.after(async () => {
    await client.close();
    await started.server.close();
  });

  const startedRun = await callMcp<{ runRef: string }>(client, 'start_issue_run', {
    requestKey: randomUUID(),
    layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
    source: {
      kind: 'new',
      projectId: project.projectId,
      issueTitle: 'Security Issue',
      issueNumber: '7',
      targetPageBudget: 12,
      manuscripts: [{ fileId: word.fileId, sourceSha256: word.sha256, section: 'Main' }],
    },
  });
  const runRef = startedRun.runRef;
  await callMcp(client, 'run_controlled_issue', {
    projectId: project.projectId,
    runRef,
    allowedStages: ['create_issue'],
    maxProposals: 1,
    waitSeconds: 0,
  });
  const planId = (await callMcp<{ planId: string }>(client, 'resume_issue_run', { projectId: project.projectId, runRef })).planId;
  const targets = await callMcp<{ items: Array<{ storyRef: string }> }>(client, 'inspect_layout_targets', {
    projectId: project.projectId,
    planId,
    expectedVersion: 1,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    view: 'stories',
  });
  await callMcp(client, 'propose_story_bindings', {
    requestKey: randomUUID(),
    projectId: project.projectId,
    planId,
    expectedVersion: 1,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    assignments: [{ fileId: word.fileId, sourceSha256: word.sha256, storyRef: targets.items[0]!.storyRef }],
  });
  const msStyles = await callMcp<{ items: Array<{ sourceRef: string; kind: string }> }>(client, 'inspect_manuscript_styles', {
    projectId: project.projectId,
    planId,
    expectedVersion: 2,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    fileId: word.fileId,
    sourceSha256: word.sha256,
  });
  const layoutStyles = await callMcp<{ items: Array<{ reference: string }> }>(client, 'inspect_layout_targets', {
    projectId: project.projectId,
    planId,
    expectedVersion: 2,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    view: 'paragraph',
  });
  const paraRef = layoutStyles.items[0]!.reference;
  const styleMappings = msStyles.items
    .filter((s) => s.kind === 'paragraph')
    .map((s) => ({ sourceRef: s.sourceRef, paragraphRef: paraRef }));
  const run2 = await callMcp<{ runRef: string }>(client, 'start_issue_run', {
    requestKey: randomUUID(),
    layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
    source: { kind: 'existing', projectId: project.projectId, planId, expectedVersion: 2 },
    overrides: { styles: styleMappings },
  });
  await callMcp(client, 'run_controlled_issue', {
    projectId: project.projectId,
    runRef: run2.runRef,
    allowedStages: ['compose_idml'],
    maxProposals: 1,
    waitSeconds: 0,
  });

  const roRepo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await roRepo.ensureInitialized();
  return { root, client, repo: roRepo, selection: { projectId: project.projectId, runRef: run2.runRef } };
}

test('Authority enforcement: missing IDs, invalid HMAC, wrong stage, and replay all fail closed before any AppleEvent even with injected runner', async (t) => withSerializedNativeHostTestLock(async () => {
  const ctx = await setupComposedRun(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  let runnerCalls = 0;
  const baseRunner = createMockNativeRunner();
  const countingRunner: AppleEventScriptRunner = async (req) => {
    runnerCalls += 1;
    return baseRunner(req);
  };

  // 1. Missing authority identifiers must fail closed even when runner is injected
  await assert.rejects(
    () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, { popplerSearchDirs, runner: countingRunner }),
    /NATIVE_EXECUTION_AUTHORITY_REQUIRED/,
  );
  assert.equal(runnerCalls, 0);

  // 2. Non-existent executionRunId fails closed
  await assert.rejects(
    () =>
      advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        executionRunId: 'run-missing',
        admissionId: 'adm-missing',
        actorId: 'operator-local',
        popplerSearchDirs,
        runner: countingRunner,
      }),
    /EXECUTION_AUTHORITY_RUN_NOT_FOUND|NATIVE_STAGE_AUTHORITY_NOT_INITIALIZED|NATIVE_APPROVAL_KEY_MISSING/,
  );
  assert.equal(runnerCalls, 0);

  // 3. Invalid HMAC approvalSignature fails closed before any AppleEvent
  const validGrant = await provisionNativeStageGrant({
    root: ctx.root,
    repo: ctx.repo,
    selection: ctx.selection,
    stage: 'native_compose',
  });
  await assert.rejects(
    () =>
      advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        ...validGrant,
        approvalSignature: '0'.repeat(64),
        popplerSearchDirs,
        runner: countingRunner,
      }),
    /NATIVE_APPROVAL_SIGNATURE_INVALID/,
  );
  assert.equal(runnerCalls, 0);

  // 4. Mismatched stage grant (grant for native_reflow used to execute native_compose) fails closed
  const wrongStageGrant = await provisionNativeStageGrant({
    root: ctx.root,
    repo: ctx.repo,
    selection: ctx.selection,
    stage: 'native_reflow',
  });
  await assert.rejects(
    () =>
      advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        ...wrongStageGrant,
        stage: 'native_compose',
        popplerSearchDirs,
        runner: countingRunner,
      }),
    /NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH/,
  );
  assert.equal(runnerCalls, 0);

  // 5. Valid grant executes and persists executionRunId + jobId
  const completed = await advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
    ...validGrant,
    popplerSearchDirs,
    runner: countingRunner,
  });
  assert.equal(completed.record.status, 'completed');
  assert.equal(completed.record.executionRunId, validGrant.executionRunId);
  assert.equal(completed.record.nativeJobId, validGrant.nativeJobId);
  assert.ok(completed.record.jobId);
  const callsAfterFirst = runnerCalls;
  assert.ok(callsAfterFirst > 0);

  // 6. Replaying the consumed admissionId/executionRunId fails closed before any AppleEvent:
  //    first at sequential stage order (STEP_CHANGED_RESUME_FIRST), and even if the stage
  //    ledger is rolled back, ExecutionCoordinator still refuses the consumed authority grant.
  await assert.rejects(
    () =>
      advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        ...validGrant,
        stage: 'native_compose',
        popplerSearchDirs,
        runner: countingRunner,
      }),
    /STEP_CHANGED_RESUME_FIRST/,
  );
  await writeNativeStageLedger(ctx.root, { ...completed.ledger, stages: {} });
  await assert.rejects(
    () =>
      advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        ...validGrant,
        stage: 'native_compose',
        popplerSearchDirs,
        runner: countingRunner,
      }),
    /ERR_DURABLE_JOB_NOT_ADMITTED|replay refused/i,
  );
  assert.equal(runnerCalls, callsAfterFirst);
}));

test('Durable host lock: concurrent holder on COORDINATED_HOST_LOCK_PATH blocks advanceNativeStage with HostLockConflictError before any AppleEvent', async (t) => withSerializedNativeHostTestLock(async () => {
  const ctx = await setupComposedRun(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  const grant = await provisionNativeStageGrant({
    root: ctx.root,
    repo: ctx.repo,
    selection: ctx.selection,
    stage: 'native_compose',
  });

  let runnerCalls = 0;
  const countingRunner: AppleEventScriptRunner = async (req) => {
    runnerCalls += 1;
    return createMockNativeRunner()(req);
  };

  const competingLock = await acquireDurableHostLock('competing-host-holder', {
    lockFilePath: COORDINATED_HOST_LOCK_PATH,
  });
  try {
    await assert.rejects(
      () =>
        advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
          ...grant,
          popplerSearchDirs,
          runner: countingRunner,
        }),
      (err: unknown) => err instanceof HostLockConflictError,
    );
    assert.equal(runnerCalls, 0);
  } finally {
    await competingLock.release();
  }
}));

test('Path containment: nativeDocumentPath outside runDir or via symlinks is rejected before verifyAndHashRegularFile or AppleEvent', async (t) => withSerializedNativeHostTestLock(async () => {
  const outsideDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-outside-')));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outsideDoc = path.join(outsideDir, 'escape.idml');
  await writeFile(outsideDoc, 'not-in-run-dir');

  const baseRunner = createMockNativeRunner();
  for (const mode of ['outside-file', 'symlink-inside-to-outside', 'symlink-outside-to-inside'] as const) {
    const ctx = await setupComposedRun(t);
    const popplerSearchDirs = await createPopplerFixture(ctx.root);
    const runDir = await ensurePrivateRunDir(ctx.root, ctx.selection.runRef);
    const validWorkingPath = path.join(runDir, 'valid-working.idml');
    await writeFile(validWorkingPath, 'inside-run-dir');

    let badPath: string;
    if (mode === 'outside-file') {
      badPath = outsideDoc;
    } else if (mode === 'symlink-inside-to-outside') {
      badPath = path.join(runDir, 'symlink-escape.idml');
      await symlink(outsideDoc, badPath);
    } else {
      badPath = path.join(outsideDir, `symlink-into-run-${randomUUID().slice(0, 6)}.idml`);
      await symlink(validWorkingPath, badPath);
    }

    let runnerCalls = 0;
    const countingRunner: AppleEventScriptRunner = async (req) => {
      runnerCalls += 1;
      return baseRunner(req);
    };
    const composeGrant = await provisionNativeStageGrant({
      root: ctx.root,
      repo: ctx.repo,
      selection: ctx.selection,
      stage: 'native_compose',
    });
    await assert.rejects(
      () =>
        advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
          ...composeGrant,
          nativeDocumentId: 42,
          nativeDocumentPath: badPath,
          popplerSearchDirs,
          runner: countingRunner,
        }),
      /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/,
    );
    assert.equal(runnerCalls, 0);
    await cleanupCoordinatedHostLock();
  }
}));

test('Source immutability protection: proof render locks protected source files read-only and blocks rogue writes', async (t) => withSerializedNativeHostTestLock(async () => {
  const ctx = await setupComposedRun(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  const baseRunner = createMockNativeRunner();

  for (const stage of ['native_compose', 'native_reflow', 'native_image_qc', 'native_toc_convergence'] as const) {
    const grant = await provisionNativeStageGrant({ root: ctx.root, repo: ctx.repo, selection: ctx.selection, stage });
    await advanceNativeStage(ctx.root, ctx.repo, ctx.selection, { ...grant, popplerSearchDirs, runner: baseRunner });
  }

  const ledgerBefore = await readNativeStageLedger(ctx.root, ctx.selection);
  const workingPath = ledgerBefore!.stages.native_compose!.workingDocumentPath!;

  const tamperingRunner: AppleEventScriptRunner = async (req) => {
    const res = await baseRunner(req);
    if (req.params.operation === 'export-pdf-proof') {
      await writeFile(workingPath, Buffer.from('TAMPERED-COMPOSED-SOURCE'));
    }
    return res;
  };

  const proofGrant = await provisionNativeStageGrant({
    root: ctx.root,
    repo: ctx.repo,
    selection: ctx.selection,
    stage: 'native_proof_render',
  });
  await assert.rejects(
    () =>
      advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        ...proofGrant,
        popplerSearchDirs,
        runner: tamperingRunner,
      }),
    /EACCES|SOURCE_FILE_MUTATED|SOURCE_IMMUTABILITY|HASH_MISMATCH|IMMUTABLE/i,
  );
}));

test('Private run dir hardening: ensurePrivateRunDir rejects symlinks and overly permissive modes', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-private-dir-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-private-escape-')));
  t.after(() => rm(outside, { recursive: true, force: true }));

  // 1. Symlinked .local segment rejected
  await symlink(outside, path.join(root, '.local'));
  await assert.rejects(() => ensurePrivateRunDir(root, 'run-symlink-test'), /RUN_DIR_NOT_PRIVATE|RUN_DIR_SYMLINK_FORBIDDEN/);
  await rm(path.join(root, '.local'), { force: true });

  // 2. Permissive 0o755 segment rejected
  await mkdir(path.join(root, '.local'), { mode: 0o700 });
  await mkdir(path.join(root, '.local', 'artifacts'), { mode: 0o700 });
  await chmod(path.join(root, '.local', 'artifacts'), 0o755);
  await assert.rejects(() => ensurePrivateRunDir(root, 'run-mode-test'), /RUN_DIR_NOT_PRIVATE/);
  await chmod(path.join(root, '.local', 'artifacts'), 0o700);

  // 3. Clean hierarchy succeeds and stays contained under root
  const created = await ensurePrivateRunDir(root, 'run-clean-test');
  assert.ok(created.startsWith(`${root}${path.sep}`));
});

test('Auto-local mode gate: run_controlled_issue stops cleanly with native-execution-approval-required instead of running unapproved native stages', async (t) => {
  const prevLocalMode = process.env.FOLIOWEAVE_LOCAL_MODE;
  process.env.FOLIOWEAVE_LOCAL_MODE = 'auto';
  t.after(() => {
    if (prevLocalMode === undefined) {
      delete process.env.FOLIOWEAVE_LOCAL_MODE;
    } else {
      process.env.FOLIOWEAVE_LOCAL_MODE = prevLocalMode;
    }
  });

  const ctx = await setupComposedRun(t);
  const autoRes = await callMcp<{
    view: {
      reason?: string;
      stage?: string;
      next?: string;
      approvalRequired?: boolean;
      publicationApproved?: boolean;
      printReady?: boolean;
    };
    publicationApproved: boolean;
  }>(ctx.client, 'run_controlled_issue', {
    projectId: ctx.selection.projectId,
    runRef: ctx.selection.runRef,
    allowedStages: ['native_compose'],
    maxProposals: 1,
    waitSeconds: 0,
  });

  assert.equal(autoRes.publicationApproved, false);
  assert.equal(autoRes.view.reason, 'native-execution-approval-required');
  assert.equal(autoRes.view.stage, 'native_compose');
  assert.equal(autoRes.view.next, 'advance_native_stage');
  assert.equal(autoRes.view.approvalRequired, true);
  assert.equal(autoRes.view.publicationApproved, false);
  assert.equal(autoRes.view.printReady, false);

  const ledger = await readNativeStageLedger(ctx.root, ctx.selection);
  assert.equal(ledger?.stages.native_compose, undefined);
});
