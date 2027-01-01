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
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { readNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
import {
  collectProtectedSourceFiles,
  resolveContainedRunDocumentPath,
} from '../src/server/production/neon106/native-stage-document.ts';
import {
  advanceNativeStage,
  ensurePrivateRunDir,
} from '../src/server/production/neon106/native-stage-executor.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createPopplerFixture } from './helpers/m7-poppler-fixture.ts';
import {
  ensureTestNativeApprovalKey,
  issueApprovalForNextNativeStage,
  withNativeStageTestTurn,
} from './helpers/m7-native-approval.ts';
import { createMockNativeRunner } from './helpers/m7-native-mock.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { spawnSync } from 'node:child_process';

function runCli(root: string, args: string[], stdinPayload?: unknown) {
  const res = spawnSync(process.execPath, ['--import', 'tsx', 'tools/folioweave.ts', ...args], {
    cwd: process.cwd(),
    ...(stdinPayload !== undefined ? { input: JSON.stringify(stdinPayload) } : {}),
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  return JSON.parse(res.stdout) as { ok: boolean; data: Record<string, unknown> };
}

async function callMcp<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const reply = await client.callTool({ name, arguments: args });
  assert.notEqual(reply.isError, true, (reply.content as Array<{ text: string }>)[0]?.text);
  return JSON.parse((reply.content as Array<{ text: string }>)[0]!.text) as T;
}

async function setupComposedNativeRun(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-nstage-sec-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Native Stage Security', publicationTitle: 'Sec Pub' });
  const wordBytes = await buildSyntheticDocxBuffer('plain-article');
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const { file: word } = await repo.ingestBuffer(project.projectId, 'article.docx', wordBytes, false);
  const { file: idml } = await repo.ingestBuffer(project.projectId, 'template.idml', idmlBytes, false);
  await releaseLeasedTestProjectRepository(repo);

  const produced = runCli(root, ['issue', 'produce', '-'], {
    recipe: {
      requestKey: randomUUID(),
      layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
      source: {
        kind: 'new',
        projectId: project.projectId,
        issueTitle: 'Security Issue',
        issueNumber: '12',
        targetPageBudget: 8,
        manuscripts: [{ fileId: word.fileId, sourceSha256: word.sha256, section: 'Main' }],
      },
    },
    allowedStages: ['create_issue'],
    maxProposals: 1,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced));
  assert.ok(produced.data.view, JSON.stringify(produced));
  const planId = (produced.data.view as { planId: string }).planId;

  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  const mcpServer = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
    transport: sTransport,
  });
  const client = new Client({ name: 'sec-test-client', version: '1.0.0' });
  await client.connect(cTransport);
  t.after(async () => {
    await client.close();
    await mcpServer.server.close();
  });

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
  const styleMappings = msStyles.items
    .filter((s) => s.kind === 'paragraph')
    .map((s) => ({ sourceRef: s.sourceRef, paragraphRef: layoutStyles.items[0]!.reference }));
  const run = await callMcp<{ runRef: string }>(client, 'start_issue_run', {
    requestKey: randomUUID(),
    layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
    source: { kind: 'existing', projectId: project.projectId, planId, expectedVersion: 2 },
    overrides: { styles: styleMappings },
  });
  const composed = runCli(root, ['issue', 'auto', '-'], {
    projectId: project.projectId,
    runRef: run.runRef,
    allowedStages: ['compose_idml'],
    maxProposals: 1,
  });
  assert.equal(composed.data.proposed, 1);

  const roRepo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await roRepo.ensureInitialized();
  return {
    root,
    client,
    repo: roRepo,
    selection: { projectId: project.projectId, runRef: run.runRef },
    planId,
    word,
    idml,
  };
}

test('AC1 & AC2: advanceNativeStage fails closed without valid HMAC approval claim, blocks replay, and records NativeJobStore jobId', async (t) => {
  const ctx = await setupComposedNativeRun(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  let runnerCalls = 0;
  const baseRunner = createMockNativeRunner();
  const countingRunner: AppleEventScriptRunner = async (req) => {
    runnerCalls += 1;
    return baseRunner(req);
  };

  await rm(path.join(ctx.root, 'native-approval-hmac.key'), { force: true });
  await assert.rejects(
    () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, { popplerSearchDirs, runner: countingRunner }),
    /NATIVE_APPROVAL_KEY_MISSING/,
  );
  await ensureTestNativeApprovalKey(ctx.root);
  await assert.rejects(
    () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, { popplerSearchDirs, runner: countingRunner }),
    /NATIVE_STAGE_APPROVAL_REQUIRED/,
  );

  const validClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection: ctx.selection });
  const tamperedSig = `${validClaim.approvalSignature.slice(0, -1)}${validClaim.approvalSignature.endsWith('0') ? '1' : '0'}`;
  await assert.rejects(
    () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
      popplerSearchDirs,
      runner: countingRunner,
      ...validClaim,
      approvalSignature: tamperedSig,
    }),
    /NATIVE_STAGE_APPROVAL_SIGNATURE_INVALID/,
  );
  assert.equal(runnerCalls, 0);

  const out = await withNativeStageTestTurn(() =>
    advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
      popplerSearchDirs,
      runner: countingRunner,
      ...validClaim,
    }),
  );
  assert.equal(out.record.status, 'completed');
  assert.equal(out.record.jobId, validClaim.jobId);
  assert.ok(runnerCalls > 0);

  const jobStore = new NativeJobStore(path.join(ctx.root, 'native-jobs-v1'));
  await jobStore.load();
  const persistedJob = await jobStore.get(validClaim.jobId);
  assert.equal(persistedJob?.state, 'succeeded');

  const savedLedger = await readNativeStageLedger(ctx.root, ctx.selection);
  assert.equal(savedLedger?.stages.native_compose?.jobId, validClaim.jobId);

  const callsBeforeReplay = runnerCalls;
  await assert.rejects(
    () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
      popplerSearchDirs,
      runner: countingRunner,
      approvalId: validClaim.approvalId,
      claimId: validClaim.claimId,
      actorId: validClaim.actorId,
      approvalSignature: validClaim.approvalSignature,
    }),
    /NATIVE_STAGE_APPROVAL_SIGNATURE_INVALID|ERR_DURABLE_CLAIM_STATE_INVALID|NATIVE_STAGE_APPROVAL_DIGEST_MISMATCH/,
  );
  assert.equal(runnerCalls, callsBeforeReplay);
});

test('AC3: advanceNativeStage acquires COORDINATED_HOST_LOCK_PATH and fails closed when another process holds it', async (t) => {
  const ctx = await setupComposedNativeRun(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  let runnerCalls = 0;
  const baseRunner = createMockNativeRunner();
  const countingRunner: AppleEventScriptRunner = async (req) => {
    runnerCalls += 1;
    return baseRunner(req);
  };
  const claim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection: ctx.selection });
  await withNativeStageTestTurn(async () => {
    const externalLock = await acquireDurableHostLock('external-holder-job', {
      lockFilePath: COORDINATED_HOST_LOCK_PATH,
      workspaceRoot: ctx.root,
    });
    t.after(async () => {
      await externalLock.release().catch(() => {});
    });

    await assert.rejects(
      () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        popplerSearchDirs,
        runner: countingRunner,
        ...claim,
      }),
      /NATIVE_HOST_BUSY/,
    );
    assert.equal(runnerCalls, 0);

    await externalLock.release();
    const out = await advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
      popplerSearchDirs,
      runner: countingRunner,
      ...claim,
    });
    assert.equal(out.record.status, 'completed');
    assert.ok(runnerCalls > 0);
  });
});

test('AC4: resolveContainedRunDocumentPath and stage document resolution reject external paths, traversal, and symlinks', async (t) => {
  const ctx = await setupComposedNativeRun(t);
  const runDir = await ensurePrivateRunDir(ctx.root, ctx.selection.runRef);
  const outsideFile = path.join(ctx.root, 'outside.indd');
  await writeFile(outsideFile, 'outside-bytes');
  const insideFile = path.join(runDir, 'inside.indd');
  await writeFile(insideFile, 'inside-bytes');
  const symlinkLeaf = path.join(runDir, 'link-inside.indd');
  await symlink(insideFile, symlinkLeaf);
  const realSubdir = path.join(runDir, 'real-sub');
  await mkdir(realSubdir, { mode: 0o700 });
  const nestedFile = path.join(realSubdir, 'nested.indd');
  await writeFile(nestedFile, 'nested-bytes');
  const symlinkDir = path.join(runDir, 'link-sub');
  await symlink(realSubdir, symlinkDir);

  assert.equal(await resolveContainedRunDocumentPath(runDir, insideFile), await realpath(insideFile));
  await assert.rejects(() => resolveContainedRunDocumentPath(runDir, outsideFile), /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/);
  await assert.rejects(() => resolveContainedRunDocumentPath(runDir, path.join(runDir, '..', '..', '..', '..', 'outside.indd')), /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/);
  await assert.rejects(() => resolveContainedRunDocumentPath(runDir, symlinkLeaf), /NATIVE_DOCUMENT_PATH_SYMLINK_REJECTED/);
  await assert.rejects(() => resolveContainedRunDocumentPath(runDir, path.join(symlinkDir, 'nested.indd')), /NATIVE_DOCUMENT_PATH_SYMLINK_REJECTED/);

  const claim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection: ctx.selection });
  await withNativeStageTestTurn(() =>
    assert.rejects(
      () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, {
        runner: createMockNativeRunner(),
        nativeDocumentId: 42,
        nativeDocumentPath: outsideFile,
        ...claim,
      }),
      /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/,
    ),
  );
});

test('AC5: native_proof_render passes non-empty canonical sourceFilesToProtect and fails closed if a source file is mutated', async (t) => {
  const ctx = await setupComposedNativeRun(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  const baseRunner = createMockNativeRunner();
  for (let i = 0; i < 4; i += 1) {
    const claim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection: ctx.selection });
    await withNativeStageTestTurn(() =>
      advanceNativeStage(ctx.root, ctx.repo, ctx.selection, { popplerSearchDirs, runner: baseRunner, ...claim }),
    );
  }
  const ledger = (await readNativeStageLedger(ctx.root, ctx.selection))!;
  const runDir = await ensurePrivateRunDir(ctx.root, ctx.selection.runRef);
  const plan = ctx.repo.getIssuePlan(ctx.planId)!;
  const rawComposition = ctx.repo.listIssueCompositions(ctx.selection.projectId).at(-1) as
    | (import('../packages/contracts/src/index.ts').IssueCompositionRecordV2 & { derivativeSha256?: string })
    | undefined;
  assert.ok(rawComposition?.derivativeSha256);
  const composition = { ...rawComposition, derivativeSha256: rawComposition.derivativeSha256 };
  const protectedFiles = await collectProtectedSourceFiles(
    {
      root: ctx.root,
      repo: ctx.repo,
      selection: ctx.selection,
      plan,
      composition,
      ledger,
      runDir,
      runner: baseRunner,
      options: {},
    },
    { nativeDocumentId: '42', filePath: ledger.stages.native_compose?.workingDocumentPath ?? null },
  );
  assert.ok(protectedFiles.length >= 3);
  assert.ok(protectedFiles.some((p) => p.endsWith(`${ctx.word.fileId}.blob`)));
  assert.ok(protectedFiles.some((p) => p.endsWith(`${ctx.idml.fileId}.blob`)));
  assert.ok(protectedFiles.some((p) => p.endsWith('.idml')));

  const wordBlobPath = protectedFiles.find((p) => p.endsWith(`${ctx.word.fileId}.blob`))!;
  const mutatingRunner: AppleEventScriptRunner = async (req) => {
    const res = await baseRunner(req);
    if (req.params.operation === 'save-indd-derivative') {
      await writeFile(wordBlobPath, Buffer.from('TAMPERED-SOURCE-BYTES'));
    }
    return res;
  };
  const proofClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection: ctx.selection });
  await withNativeStageTestTurn(async () => {
    try {
      await assert.rejects(
        () => advanceNativeStage(ctx.root, ctx.repo, ctx.selection, { popplerSearchDirs, runner: mutatingRunner, ...proofClaim }),
        /KAYNAK_DEGISTI/,
      );
    } finally {
      await rm(COORDINATED_HOST_LOCK_PATH, { force: true });
    }
  });
});

test('AC6: ensurePrivateRunDir rejects symlinked directories, wrong UID, and permissive modes', async (t) => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-rundir-sec-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runRef = 'a'.repeat(64);

  const permissiveRoot = path.join(base, 'perm');
  await mkdir(path.join(permissiveRoot, '.local', 'artifacts', 'publishing'), { recursive: true, mode: 0o700 });
  await chmod(path.join(permissiveRoot, '.local', 'artifacts', 'publishing'), 0o755);
  await assert.rejects(() => ensurePrivateRunDir(permissiveRoot, runRef), /RUN_DIR_NOT_PRIVATE/);

  const symlinkRoot = path.join(base, 'sym');
  const outsideTarget = path.join(base, 'outside-target');
  await mkdir(symlinkRoot, { mode: 0o700 });
  await mkdir(outsideTarget, { mode: 0o700 });
  await symlink(outsideTarget, path.join(symlinkRoot, '.local'));
  await assert.rejects(() => ensurePrivateRunDir(symlinkRoot, runRef), /RUN_DIR_NOT_PRIVATE/);

  const uidRoot = path.join(base, 'uid');
  await mkdir(uidRoot, { mode: 0o700 });
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : 0;
  await assert.rejects(() => ensurePrivateRunDir(uidRoot, runRef, currentUid + 1), /RUN_DIR_NOT_PRIVATE/);

  const validRoot = path.join(base, 'valid');
  await mkdir(validRoot, { mode: 0o700 });
  const createdDir = await ensurePrivateRunDir(validRoot, runRef);
  assert.ok(createdDir.startsWith(validRoot));
});

test('AC7: run_controlled_issue in auto local mode refuses to execute native stages without an approval claim', async (t) => {
  const prevMode = process.env.FOLIOWEAVE_LOCAL_MODE;
  process.env.FOLIOWEAVE_LOCAL_MODE = 'auto';
  t.after(() => {
    if (prevMode === undefined) delete process.env.FOLIOWEAVE_LOCAL_MODE;
    else process.env.FOLIOWEAVE_LOCAL_MODE = prevMode;
  });
  const ctx = await setupComposedNativeRun(t);
  const res = await callMcp<Record<string, unknown>>(ctx.client, 'run_controlled_issue', {
    projectId: ctx.selection.projectId,
    runRef: ctx.selection.runRef,
    allowedStages: ['native_compose'],
    maxProposals: 1,
  });
  const view = (res.view ?? res) as Record<string, unknown>;
  assert.equal(view.reason, 'native-stage-approval-required');
  assert.equal(view.stage, 'native_compose');
  assert.equal(view.next, 'advance_native_stage');
  assert.equal(view.publicationApproved, false);
  assert.equal(view.printReady, false);

  const ledgerAfter = await readNativeStageLedger(ctx.root, ctx.selection);
  assert.equal(ledgerAfter, null);
});
