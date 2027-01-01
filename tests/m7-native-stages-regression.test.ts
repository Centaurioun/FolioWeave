import { createPopplerFixture } from './helpers/m7-poppler-fixture.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer, FIXED_ZIP_DATE } from '../packages/fixtures/src/index.ts';
import { NativeHostLock } from '../packages/native-bridge/src/host-lock.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import {
  advanceNativeStage,
  inspectNativeStages,
  previewAdjustment,
  runHistory,
} from '../src/server/production/run.ts';
import { currentNativeProof, currentNativeOverset, hasVerifiedNativeLayout, readNativeStageLedger, writeNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
import { callManualNativeStage } from './helpers/m7-manual-stage.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { buildValidTwoPagePdfBuffer, createMockNativeRunner } from './helpers/m7-native-mock.ts';
import { issueApprovalForNextNativeStage, withNativeStageTestTurn } from './helpers/m7-native-approval.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function buildMinimalDocx(paragraphs: readonly string[]): Promise<Buffer> {
  const zip = new JSZip();
  const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('');
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-packageprocessing.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
    { date: FIXED_ZIP_DATE },
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
    { date: FIXED_ZIP_DATE },
  );
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8"?>' +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    { date: FIXED_ZIP_DATE },
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildRetouchedIdmlFromBase(
  baseIdmlBytes: Buffer,
  storyFilePath: string,
  paragraphs: readonly string[],
  tag: string,
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(baseIdmlBytes);
  const storyXml = await zip.file(storyFilePath)!.async('string');
  const styleMatch = /AppliedParagraphStyle="([^"]+)"/.exec(storyXml);
  const styleRef = styleMatch ? styleMatch[1] : 'ParagraphStyle/$ID/NormalParagraphStyle';
  const ranges = paragraphs
    .map(
      (text, idx) =>
        `<ParagraphStyleRange AppliedParagraphStyle="${styleRef}"><CharacterStyleRange><Content>${text}</Content>${idx < paragraphs.length - 1 ? '<Br/>' : ''}</CharacterStyleRange></ParagraphStyleRange>`,
    )
    .join('\n    ');
  const finalStory = storyXml
    .replace(/<Story([^>]*)>[\s\S]*<\/Story>/, `<Story$1>\n    ${ranges}\n  </Story>`)
    .replace(/StoryTitle="[^"]*"/, `StoryTitle="${tag}"`);
  zip.file(storyFilePath, finalStory, { date: FIXED_ZIP_DATE });
  return zip.generateAsync({ type: 'nodebuffer' });
}

function runCliCommand<T = { ok: boolean; data: Record<string, unknown> }>(root: string, args: string[], stdinPayload?: unknown) {
  const res = spawnSync(process.execPath, ['--import', 'tsx', 'tools/folioweave.ts', ...args], {
    cwd: process.cwd(),
    ...(stdinPayload !== undefined ? { input: JSON.stringify(stdinPayload) } : {}),
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  return JSON.parse(res.stdout) as T;
}

async function callMcp<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const reply = await client.callTool({ name, arguments: args });
  assert.notEqual(reply.isError, true, (reply.content as Array<{ text: string }>)[0]?.text);
  return JSON.parse((reply.content as Array<{ text: string }>)[0]!.text) as T;
}

async function resolveStyleMappingsForWord(params: {
  client: Client;
  projectId: string;
  planId: string;
  expectedVersion: number;
  word: { fileId: string; sha256: string };
  idml: { fileId: string; sha256: string };
}) {
  const msStyles = await callMcp<{ items: Array<{ sourceRef: string; kind: string }> }>(params.client, 'inspect_manuscript_styles', {
    projectId: params.projectId,
    planId: params.planId,
    expectedVersion: params.expectedVersion,
    layoutFileId: params.idml.fileId,
    layoutSha256: params.idml.sha256,
    fileId: params.word.fileId,
    sourceSha256: params.word.sha256,
  });
  const layoutStyles = await callMcp<{ items: Array<{ reference: string }> }>(params.client, 'inspect_layout_targets', {
    projectId: params.projectId,
    planId: params.planId,
    expectedVersion: params.expectedVersion,
    layoutFileId: params.idml.fileId,
    layoutSha256: params.idml.sha256,
    view: 'paragraph',
  });
  const paraRef = layoutStyles.items[0]!.reference;
  return msStyles.items.filter((s) => s.kind === 'paragraph').map((s) => ({ sourceRef: s.sourceRef, paragraphRef: paraRef }));
}

async function bindStartAndComposeRun(params: {
  root: string;
  client: Client;
  projectId: string;
  planId: string;
  word: { fileId: string; sha256: string };
  idml: { fileId: string; sha256: string };
}) {
  const { root, client, projectId, planId, word, idml } = params;
  const targets = await callMcp<{ items: Array<{ storyRef: string }> }>(client, 'inspect_layout_targets', {
    projectId,
    planId,
    expectedVersion: 1,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    view: 'stories',
  });
  await callMcp(client, 'propose_story_bindings', {
    requestKey: randomUUID(),
    projectId,
    planId,
    expectedVersion: 1,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    assignments: [{ fileId: word.fileId, sourceSha256: word.sha256, storyRef: targets.items[0]!.storyRef }],
  });
  const styleMappings = await resolveStyleMappingsForWord({ client, projectId, planId, expectedVersion: 2, word, idml });
  const run = await callMcp<{ runRef: string }>(client, 'start_issue_run', {
    requestKey: randomUUID(),
    layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
    source: { kind: 'existing', projectId, planId, expectedVersion: 2 },
    overrides: { styles: styleMappings },
  });
  const composed = runCliCommand(root, ['issue', 'auto', '-'], {
    projectId,
    runRef: run.runRef,
    allowedStages: ['compose_idml'],
    maxProposals: 1,
  });
  assert.equal(composed.data.proposed, 1);
  return { runRef: run.runRef, styleMappings };
}

async function composeRunViaMcpAndCli(t: test.TestContext, customWordBytes?: Buffer) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m7-reg-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'M7 Regression', publicationTitle: 'Regression Pub' });
  const wordBytes = customWordBytes ?? (await buildSyntheticDocxBuffer('plain-article'));
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const { file: word } = await repo.ingestBuffer(project.projectId, 'article.docx', wordBytes, false);
  const { file: idml } = await repo.ingestBuffer(project.projectId, 'template.idml', idmlBytes, false);
  const activeStory = repo.getIdmlReport(idml.fileId)!.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  await releaseLeasedTestProjectRepository(repo);

  const produced = runCliCommand(root, ['issue', 'produce', '-'], {
    recipe: {
      requestKey: randomUUID(),
      layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
      source: {
        kind: 'new',
        projectId: project.projectId,
        issueTitle: 'Reg Issue',
        issueNumber: '12',
        targetPageBudget: 8,
        manuscripts: [{ fileId: word.fileId, sourceSha256: word.sha256, section: 'Main' }],
      },
    },
    allowedStages: ['create_issue'],
    maxProposals: 1,
  });
  const planId = (produced.data.view as { planId: string }).planId;

  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  const mcpServer = await startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' }, transport: sTransport });
  const client = new Client({ name: 'm7-reg-client', version: '1.0.0' });
  await client.connect(cTransport);
  t.after(async () => {
    await client.close();
    await mcpServer.server.close();
  });

  const { runRef, styleMappings } = await bindStartAndComposeRun({ root, client, projectId: project.projectId, planId, word, idml });
  const roRepo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await roRepo.ensureInitialized();
  return { root, client, repo: roRepo, projectId: project.projectId, planId, runRef, word, idml, activeStory, styleMappings };
}

test('native stage rejects linked private directories before creating descendants or dispatching', async t => {
  const ctx = await composeRunViaMcpAndCli(t);
  const selection = { projectId: ctx.projectId, runRef: ctx.runRef };
  const runner = t.mock.fn(createMockNativeRunner());
  const external = await mkdtemp(path.join(ctx.root, 'untouched-'));
  let parent = ctx.root;
  for (const part of ['.local', 'artifacts', 'publishing', 'run-' + ctx.runRef.slice(0, 16)]) {
    const target = path.join(parent, part);
    await symlink(external, target);
    await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, { runner }), /RUN_DIR_NOT_PRIVATE/);
    assert.deepEqual(await readdir(external), []);
    assert.equal(runner.mock.callCount(), 0);
    assert.equal(await readNativeStageLedger(ctx.root, selection), null);
    await unlink(target);
    await mkdir(target, { mode: 0o700 });
    parent = target;
  }
});

test('native stages bind the applied run receipt and reject out-of-order or repeated dispatches', async (t) => {
  const ctx = await composeRunViaMcpAndCli(t);
  const selection = { projectId: ctx.projectId, runRef: ctx.runRef };
  const [original] = ctx.repo.listIssueCompositions(ctx.projectId);
  assert.ok(original && 'planVersion' in original);
  const other = { ...original, compositionId: 'different-composition', derivativeSha256: 'a'.repeat(64) };
  t.mock.method(ctx.repo, 'listIssueCompositions', () => [original, other]);
  const view = await inspectNativeStages(ctx.root, ctx.repo, selection);
  assert.equal(view.compositionId, original.compositionId);
  const noOutput = await callMcp<{ runRef: string }>(ctx.client, 'start_issue_run', {
    requestKey: randomUUID(),
    layout: { layoutFileId: ctx.idml.fileId, layoutSha256: ctx.idml.sha256 },
    source: { kind: 'existing', projectId: ctx.projectId, planId: ctx.planId, expectedVersion: 2 },
  });
  const missing = { ...selection, runRef: noOutput.runRef };
  const runner = t.mock.fn(createMockNativeRunner());
  assert.equal((await inspectNativeStages(ctx.root, ctx.repo, missing)).nextNativeStage, null);
  await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, missing, { runner }), /APPLIED_COMPOSITION_REQUIRED/);

  for (const change of [
    { compositionId: 'other' }, { derivativeSha256: '0'.repeat(64) },
    { projectId: 'other' }, { planId: 'other' }, { planVersion: 3 },
  ]) {
    const override = t.mock.method(ctx.repo, 'getIssueComposition', () => ({ ...original, ...change }));
    await assert.rejects(inspectNativeStages(ctx.root, ctx.repo, selection), /NATIVE_STAGE_SCOPE_CHANGED/);
    await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, { runner }), /NATIVE_STAGE_SCOPE_CHANGED/);
    override.mock.restore();
  }
  for (const stage of ['native_reflow', 'native_proof_render', 'three_way_revision'] as const) {
    await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, { runner, stage }), /STEP_CHANGED_RESUME_FIRST/);
  }
  assert.equal(runner.mock.callCount(), 0);
  assert.equal(await readNativeStageLedger(ctx.root, selection), null);

  const lockPath = path.join(ctx.root, 'shared-host', 'indesign.lock');
  const lock = new NativeHostLock({ lockFilePath: lockPath, heartbeatIntervalMs: 0 });
  const unrelated = await lock.acquire('another-workspace');
  const options = { runner, syntheticHostLockPath: lockPath };
  const busyClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  try {
    await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, { ...options, ...busyClaim }), /NATIVE_HOST_BUSY/);
    assert.equal((await lock.inspect()).payload?.jobId, 'another-workspace');
    assert.equal(await readNativeStageLedger(ctx.root, selection), null);
    assert.equal(runner.mock.callCount(), 0);
  } finally {
    await unrelated.release();
  }

  const composed = await advanceNativeStage(ctx.root, ctx.repo, selection, { ...options, expectedDigest: view.expectedDigest!, ...busyClaim });
  assert.equal(composed.ledger.compositionId, original.compositionId);
  assert.equal((await lock.inspect()).locked, false);
  const calls = runner.mock.callCount();
  await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, { ...options, stage: 'native_compose' }), /STEP_CHANGED_RESUME_FIRST/);
  for (const change of [{ nativeDocumentId: 43 }, { nativeDocumentPath: null }, { nativeDocumentPath: '/wrong' }]) {
    await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, { ...options, ...change }), /NATIVE_TARGET_DOCUMENT_CHANGED/);
  }
  assert.equal(runner.mock.callCount(), calls);
  assert.deepEqual(await readNativeStageLedger(ctx.root, selection), composed.ledger);
  const changedHost = { ...composed.record, hostIdentity: 'another host' };
  await writeNativeStageLedger(ctx.root, { ...composed.ledger, stages: { native_compose: changedHost } });
  const hostIdClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, { ...options, ...hostIdClaim }), /NATIVE_HOST_IDENTITY_CHANGED/);
  for (const status of ['running', 'completed'] as const) {
    const outOfOrder = { ...composed.record, stage: 'native_proof_render' as const, status };
    await writeNativeStageLedger(ctx.root, { ...composed.ledger, stages: { ...composed.ledger.stages, native_proof_render: outOfOrder } });
    if (status === 'running') {
      assert.equal((await inspectNativeStages(ctx.root, ctx.repo, selection)).blocked, true);
      await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, options), /RECONCILE_NATIVE_STAGE_FIRST/);
    } else {
      await assert.rejects(inspectNativeStages(ctx.root, ctx.repo, selection), /NATIVE_STAGE_SCOPE_CHANGED/);
      await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, options), /NATIVE_STAGE_SCOPE_CHANGED/);
    }
  }
  assert.equal(runner.mock.callCount(), calls);
  await writeNativeStageLedger(ctx.root, { ...composed.ledger, compositionId: 'other' });
  await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, selection, options), /NATIVE_STAGE_SCOPE_CHANGED/);
  const stale = await callMcp<Record<string, unknown>>(ctx.client, 'resume_issue_run', selection);
  assert.equal(stale.reason, 'reconcile-native-stage');
  assert.equal(stale.errorCode, 'NATIVE_STAGE_SCOPE_CHANGED');
  assert.equal(stale.readyForNativeStage, false);
  assert.equal(stale.nativeLayoutVerified, false);
  assert.equal(stale.expectedDigest, undefined);
  assert.equal(stale.next, 'get_issue_run_history');
  assert.equal((await readNativeStageLedger(ctx.root, selection))?.compositionId, 'other');
});

test('M7 Defect 1 & 2: materializes/opens composed IDML, persists running -> reconciliation-required on error, and blocks blind re-dispatch', async (t) => {
  const ctx = await composeRunViaMcpAndCli(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  const seenOps: Array<{ op: string; params: Record<string, unknown> }> = [];
  const baseRunner = createMockNativeRunner();
  const recordingRunner: AppleEventScriptRunner = async (req) => {
    seenOps.push({ op: String(req.params.operation), params: req.params });
    return baseRunner(req);
  };

  const selection = { projectId: ctx.projectId, runRef: ctx.runRef };
  const composeClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const composeOut = await withNativeStageTestTurn(() =>
    advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: recordingRunner, ...composeClaim }),
  );
  assert.equal(composeOut.record.status, 'completed');
  assert.equal(composeOut.record.jobId, composeClaim.jobId);
  assert.equal(composeOut.record.documentId, '42');
  assert.ok(composeOut.record.workingDocumentPath?.endsWith('.idml'));
  assert.ok((await stat(composeOut.record.workingDocumentPath!)).isFile());
  assert.equal(seenOps[0]?.op, 'open-target-document');
  assert.equal(seenOps[1]?.op, 'compose-multi-article');
  assert.equal(seenOps[1]?.params.expectedNativeDocumentId, '42');

  const current = await inspectNativeStages(ctx.root, ctx.repo, selection);
  const unapprovedMcpCheck = await callManualNativeStage(ctx.root, {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
    expectedDigest: current.expectedDigest,
    nativeDocumentId: 42,
    nativeDocumentPath: composeOut.record.workingDocumentPath,
  });
  assert.equal(unapprovedMcpCheck.isError, true);
  assert.match((unapprovedMcpCheck.content as Array<{ text: string }>)[0]!.text, /NATIVE_STAGE_APPROVAL_REQUIRED/);

  const reflowHostCheckClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const mcpHostCheck = await callManualNativeStage(ctx.root, {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
    expectedDigest: current.expectedDigest,
    nativeDocumentId: 42,
    nativeDocumentPath: composeOut.record.workingDocumentPath,
    approvalId: reflowHostCheckClaim.approvalId,
    claimId: reflowHostCheckClaim.claimId,
    actorId: reflowHostCheckClaim.actorId,
    approvalSignature: reflowHostCheckClaim.approvalSignature,
  });
  assert.equal(mcpHostCheck.isError, true);
  assert.match((mcpHostCheck.content as Array<{ text: string }>)[0]!.text, /NATIVE_HOST_UNAVAILABLE/);

  const syntheticHostLockPath = path.join(ctx.root, 'shared-host', 'test.lock');
  const host = new NativeHostLock({ lockFilePath: syntheticHostLockPath });
  let sawRunningStatus = false;
  const crashingRunner: AppleEventScriptRunner = async () => {
    const midLedger = await readNativeStageLedger(ctx.root, selection);
    assert.equal((await host.inspect()).payload?.state, 'dispatched');
    if (midLedger?.stages.native_reflow?.status === 'running') sawRunningStatus = true;
    throw new Error('INDESIGN_TIMED_OUT');
  };
  const crashClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await assert.rejects(
    () => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: crashingRunner, syntheticHostLockPath, ...crashClaim }),
    /INDESIGN_TIMED_OUT/,
  );
  assert.equal(sawRunningStatus, true);
  assert.equal((await host.inspect()).payload?.state, 'reconciliation-required');
  const calls = seenOps.length;
  for (const stage of ['native_compose', 'native_proof_render', 'three_way_revision'] as const) {
    await assert.rejects(advanceNativeStage(ctx.root, ctx.repo, { projectId: ctx.projectId, runRef: ctx.runRef },
      { stage, runner: recordingRunner }), /RECONCILE_NATIVE_STAGE_FIRST/);
  }
  assert.equal(seenOps.length, calls);

  const afterCrash = await readNativeStageLedger(ctx.root, selection);
  assert.equal(afterCrash?.stages.native_reflow?.status, 'reconciliation-required');
  assert.equal(afterCrash?.stages.native_reflow?.jobId, crashClaim.jobId);
  assert.match(afterCrash?.stages.native_reflow?.reason ?? '', /INDESIGN_TIMED_OUT/);
  await assert.rejects(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: recordingRunner }), /RECONCILE_NATIVE_STAGE_FIRST/);

  const resumeView = await callMcp<{ reason: string; readyForNativeStage: boolean; state: string }>(ctx.client, 'resume_issue_run', { projectId: ctx.projectId, runRef: ctx.runRef });
  assert.equal(resumeView.reason, 'reconcile-native-stage');
  assert.equal(resumeView.readyForNativeStage, false);
  assert.equal(resumeView.state, 'reconciliation-required');
  assert.equal((await runHistory(ctx.root, { projectId: ctx.projectId, runRef: ctx.runRef })).blocked, true);

  const inspected = await inspectNativeStages(ctx.root, ctx.repo, { projectId: ctx.projectId, runRef: ctx.runRef });
  assert.equal(inspected.blocked, true);
  assert.equal(inspected.nextNativeStage, null);
  await assert.rejects(
    () => previewAdjustment(ctx.root, ctx.repo, { projectId: ctx.projectId, runRef: ctx.runRef, requestKey: randomUUID(), planId: ctx.planId, expectedVersion: 2, changes: {} }),
    /RECONCILE_NATIVE_STAGE_FIRST/,
  );
});

function createFailingImageQcRunner(baseRunner: AppleEventScriptRunner): AppleEventScriptRunner {
  return async (req) => {
    const res = await baseRunner(req);
    if (req.params.operation === 'inspect-composed-document') {
      return {
        ...res,
        parsedResult: {
          ...res.parsedResult,
          fonts: [{ name: 'MissingFont', fontFamily: 'MissingFont', postScriptName: 'MissingFont', status: 'missing-or-uninstalled', rawStatus: 'SUBSTITUTED' }],
          linkSummary: { roots: { inside: 1, outside: 2, unresolved: 0 }, total: 4, normal: 1, embedded: 0, missing: 1, modified: 0, unknown: 0 },
          graphicMeasurements: [{ pageId: 'pg-1', bounds: [0, 0, 100, 100], effectivePpi: [72, 72] }],
          preflightSummary: { hasOverset: false, oversetStoryIds: [], oversetFrameIds: [], hasMissingFonts: true, missingFonts: ['MissingFont'] },
        },
      };
    }
    return res;
  };
}

function createBrokenPdfRunner(baseRunner: AppleEventScriptRunner, pdfBytes: Buffer): AppleEventScriptRunner {
  return async (req) => {
    const res = await baseRunner(req);
    if (req.params.operation === 'export-pdf-proof') {
      await writeFile(String(req.params.destinationPath), pdfBytes);
    }
    return res;
  };
}

test('M7 Defect 3 & 4: native_image_qc queries inspect-composed-document & fails on unverified fonts/links/PPI; native_proof_render rejects unembedded fonts & corrupt PDF', async (t) => {
  const ctx = await composeRunViaMcpAndCli(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  const selection = { projectId: ctx.projectId, runRef: ctx.runRef };
  const baseRunner = createMockNativeRunner();
  const c1 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: baseRunner, ...c1 }));
  const c2 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: baseRunner, ...c2 }));

  const c3 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const qcFail = await withNativeStageTestTurn(() =>
    advanceNativeStage(
      ctx.root,
      ctx.repo,
      selection,
      { popplerSearchDirs, runner: createFailingImageQcRunner(baseRunner), minimumPpi: 300, ...c3 },
    ),
  );
  assert.equal(qcFail.record.status, 'failed');
  assert.equal(qcFail.record.imageQc?.outsideRootLinks, 2);
  assert.equal(qcFail.record.imageQc?.belowMinimumPpi, 1);
  assert.equal(qcFail.record.imageQc?.brokenLinks, 1);
  assert.equal(qcFail.record.fontReconciliation?.[0]?.documentStatus, 'substituted');
  assert.equal(qcFail.nextStage, 'native_image_qc');

  await assert.rejects(
    advanceNativeStage(ctx.root, ctx.repo, selection, { stage: 'native_proof_render', runner: baseRunner }),
    /STEP_CHANGED_RESUME_FIRST/,
  );
  const c4 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const qcPass = await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: baseRunner, ...c4 }));
  assert.equal(qcPass.record.status, 'completed');
  const c5 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: baseRunner, ...c5 }));

  const reopeningRunner: AppleEventScriptRunner = async request => {
    const response = await baseRunner(request);
    return request.stepName === 'reopen-indd-derivative'
      ? { ...response, parsedResult: { ...response.parsedResult, documentId: 77 } }
      : response;
  };
  const unembeddedRunner = createBrokenPdfRunner(reopeningRunner, buildValidTwoPagePdfBuffer({ includeUnembeddedFont: true }));
  const c6 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const proofFontFail = await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: unembeddedRunner, ...c6 }));
  assert.equal(proofFontFail.record.status, 'failed');
  assert.equal(proofFontFail.record.errorCode, 'PROOF_UNEMBEDDED_FONTS');
  assert.equal(proofFontFail.record.pdfFontSummary?.notEmbedded, 1);
  assert.equal((await inspectNativeStages(ctx.root, ctx.repo, selection)).nativeLayoutVerified, false);

  assert.equal(proofFontFail.record.documentId, '77');
  const saveTargets: unknown[] = [];
  const corruptRunner = createBrokenPdfRunner(async request => {
    if (request.params.operation === 'save-indd-derivative') {
      saveTargets.push([request.params.expectedNativeDocumentId, request.params.expectedPath]);
      assert.notEqual(request.params.destinationPath, proofFontFail.record.derivativeInddPath);
    }
    return reopeningRunner(request);
  }, Buffer.from('%PDF-1.4\ncorrupt\n%%EOF\n'));
  const c7 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const corruptLockPath = path.join(ctx.root, 'shared-host', 'corrupt-proof.lock');
  await assert.rejects(() =>
    advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: corruptRunner, syntheticHostLockPath: corruptLockPath, ...c7 }),
  );
  const corruptLedger = await readNativeStageLedger(ctx.root, selection);
  assert.deepEqual(saveTargets, [[77, proofFontFail.record.derivativeInddPath]]);
  assert.equal(corruptLedger?.stages.native_proof_render?.status, 'reconciliation-required');
  assert.equal(corruptLedger?.stages.native_proof_render?.documentId, '77');
});

function createThreeWayRevisionRunner(params: {
  storyId: string;
  frameIds: string[];
  initialParagraphs: readonly string[];
  onEdits: (edits: unknown[]) => void;
}): AppleEventScriptRunner {
  let storyContents = params.initialParagraphs.join('\r');
  const baseRunner = createMockNativeRunner();
  return async (req) => {
    const op = String(req.params.operation);
    if (op === 'inspect-composed-document') {
      const res = await baseRunner(req);
      return {
        ...res,
        parsedResult: {
          ...res.parsedResult,
          textFrames: (res.parsedResult.textFrames as Record<string, unknown>[]).map(frame => ({
            ...frame, id: params.frameIds[0], storyId: params.storyId,
          })),
          stories: [
            {
              id: params.storyId,
              index: 0,
              name: params.storyId,
              context: 'document-active',
              frameIds: params.frameIds,
              containerFrameIds: params.frameIds,
              overset: false,
              characterCount: storyContents.length,
              paragraphCount: 3,
              paragraphs: [0, 1, 2].map((i) => ({ index: i, styleName: 'Body', fontName: 'Minion Pro', pointSize: 11, leading: 14, textLength: 20 })),
              contents: storyContents,
            },
          ],
        },
      };
    }
    if (op === 'apply-selective-story-revision') {
      const edits = req.params.edits as Array<{ expectedCurrentText: string; replacementText: string }>;
      params.onEdits(edits);
      for (const e of edits) {
        storyContents = storyContents.replace(e.expectedCurrentText, e.replacementText);
      }
      return {
        ...(await baseRunner({ ...req, params: { operation: 'close-target-document' } })),
        parsedResult: {
          ok: true,
          operation: 'apply-selective-story-revision',
          documentId: String(req.params.expectedNativeDocumentId ?? 42),
          targetStoryId: String(req.params.targetStoryId),
          updatedParagraphIndices: [0, 2],
          preservedParagraphCount: 1,
          paragraphCountAfter: 3,
          overflows: false,
        },
      };
    }
    return baseRunner(req);
  };
}

async function prepareThreeWayRun(t: test.TestContext) {
  const oldParagraphs = ['First paragraph old', 'Second paragraph kept', 'Third paragraph old'];
  const newParagraphs = ['First paragraph revised', 'Second paragraph kept', 'Third paragraph revised'];
  const ctx = await composeRunViaMcpAndCli(t, await buildMinimalDocx(oldParagraphs));
  const popplerSearchDirs = await createPopplerFixture(ctx.root, newParagraphs);

  const rwRepo = await createLeasedTestProjectRepository(ctx.root);
  await rwRepo.ensureInitialized();
  const { file: revWord } = await rwRepo.ingestBuffer(ctx.projectId, 'revised.docx', await buildMinimalDocx(newParagraphs), false);
  const retouchedIdml = await buildRetouchedIdmlFromBase(rwRepo.getFileBuffer(ctx.idml.fileId)!, ctx.activeStory.filePath, oldParagraphs, 'retouched-copy');
  const { file: retouchedFile } = await rwRepo.ingestBuffer(ctx.projectId, 'retouched.idml', retouchedIdml, false);
  await releaseLeasedTestProjectRepository(rwRepo);

  const replacements = [{ position: 1, originalSha256: ctx.word.sha256, fileId: revWord.fileId, sourceSha256: revWord.sha256 }];
  const impact = await callMcp<{ expectedDigest: string }>(ctx.client, 'preview_revision_impact', { projectId: ctx.projectId, planId: ctx.planId, expectedVersion: 2, replacements });
  const revOut = await callMcp<{ planId: string; state: string }>(ctx.client, 'propose_issue_revision', {
    requestKey: randomUUID(),
    expectedDigest: impact.expectedDigest,
    projectId: ctx.projectId,
    planId: ctx.planId,
    expectedVersion: 2,
    replacements,
  });
  assert.equal(revOut.state, 'applied');

  const { runRef: run3Ref } = await bindStartAndComposeRun({
    root: ctx.root,
    client: ctx.client,
    projectId: ctx.projectId,
    planId: revOut.planId,
    word: revWord,
    idml: ctx.idml,
  });

  const roRepo = new ProjectRepository(path.join(ctx.root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await roRepo.ensureInitialized();
  let capturedSelectiveEdits: unknown[] = [];
  const revRunner = createThreeWayRevisionRunner({
    storyId: ctx.activeStory.storyId,
    frameIds: ctx.activeStory.referencedByFrameIds,
    initialParagraphs: oldParagraphs,
    onEdits: (edits) => {
      capturedSelectiveEdits = edits;
    },
  });

  const sel3 = { projectId: ctx.projectId, runRef: run3Ref };
  for (let i = 0; i < 5; i += 1) {
    const claim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: roRepo, selection: sel3 });
    await withNativeStageTestTurn(() =>
      advanceNativeStage(ctx.root, roRepo, sel3, { popplerSearchDirs, runner: revRunner, ...claim }),
    );
  }
  const selection = { projectId: ctx.projectId, runRef: run3Ref };
  return { ctx, roRepo, selection, retouchedFile, popplerSearchDirs, revRunner, edits: () => capturedSelectiveEdits };
}

for (const fault of ['malformed-inspection', 'mismatched-write'] as const) {
  test(`three-way revision retains the reconciliation lock after ${fault}`, async t => {
    const { ctx, roRepo, selection, retouchedFile, revRunner, edits } = await prepareThreeWayRun(t);
    const syntheticHostLockPath = path.join(ctx.root, 'revision-host', 'test.lock');
    const runner: AppleEventScriptRunner = async request => {
      const result = await revRunner(request);
      if (fault === 'malformed-inspection') {
        return { ...result, parsedResult: { ok: true, operation: 'inspect-composed-document' } };
      }
      if (request.params.operation !== 'apply-selective-story-revision') return result;
      return { ...result, parsedResult: { ...result.parsedResult, updatedParagraphIndices: [1, 2] } };
    };
    const faultClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: roRepo, selection });
    await assert.rejects(advanceNativeStage(ctx.root, roRepo, selection, {
      runner, syntheticHostLockPath, ...faultClaim,
      retouchedLayoutFileId: retouchedFile.fileId, retouchedLayoutSha256: retouchedFile.sha256,
    }), fault === 'malformed-inspection' ? /Invalid inspect-composed-document/ : /NATIVE_REVISION_RECEIPT_MISMATCH/);
    assert.equal(edits().length, fault === 'malformed-inspection' ? 0 : 2);
    const host = new NativeHostLock({ lockFilePath: syntheticHostLockPath });
    assert.equal((await host.inspect()).payload?.state, 'reconciliation-required');
    assert.equal((await readNativeStageLedger(ctx.root, selection))?.stages.three_way_revision?.status, 'reconciliation-required');
  });
}

test('M7 Defect 5 & 6: three_way_revision applies all edits, verifies live story text parity, saves/reopens revised INDD, and CLI issue findings alias works', async (t) => {
  const { ctx, roRepo, selection, retouchedFile, popplerSearchDirs, revRunner, edits } = await prepareThreeWayRun(t);
  const before = await readNativeStageLedger(ctx.root, selection);
  assert.equal((await inspectNativeStages(ctx.root, roRepo, selection)).nativeLayoutVerified, false);
  await assert.rejects(advanceNativeStage(ctx.root, roRepo, selection, { runner: revRunner }), /DISTINCT_RETOUCHED_LAYOUT_REQUIRED/);
  assert.deepEqual(await readNativeStageLedger(ctx.root, selection), before);
  const syntheticHostLockPath = path.join(ctx.root, 'revision-host', 'test.lock');
  const host = new NativeHostLock({ lockFilePath: syntheticHostLockPath });
  const calls: string[] = [];
  const dirtyDocument: AppleEventScriptRunner = async request => {
    calls.push(request.stepName);
    const result = await revRunner(request);
    const parsedResult = { ...result.parsedResult, document: { ...result.parsedResult.document, modified: true } };
    return { ...result, parsedResult };
  };
  const dirtyClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: roRepo, selection });
  await assert.rejects(advanceNativeStage(ctx.root, roRepo, selection, {
    runner: dirtyDocument, syntheticHostLockPath, ...dirtyClaim,
    retouchedLayoutFileId: retouchedFile.fileId, retouchedLayoutSha256: retouchedFile.sha256,
  }), /NATIVE_TARGET_DOCUMENT_CHANGED/);
  assert.deepEqual(calls, ['three-way-pre-inspect']);
  assert.equal((await host.inspect()).locked, false);
  assert.equal((await readNativeStageLedger(ctx.root, selection))?.stages.three_way_revision?.status, 'failed');
  const threeWayClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: roRepo, selection });
  const threeWayOut = await advanceNativeStage(
    ctx.root,
    roRepo,
    selection,
    { popplerSearchDirs, runner: revRunner, syntheticHostLockPath, ...threeWayClaim, retouchedLayoutFileId: retouchedFile.fileId, retouchedLayoutSha256: retouchedFile.sha256 },
  );
  assert.equal(threeWayOut.stage, 'three_way_revision');
  assert.equal(threeWayOut.record.status, 'completed');
  assert.equal(threeWayOut.record.threeWayRevision?.editedBlocks, 2);
  assert.equal(threeWayOut.record.threeWayRevision?.retouchedLayoutFileId, retouchedFile.fileId);
  assert.equal(threeWayOut.record.threeWayRevision?.retouchedLayoutSha256, retouchedFile.sha256);
  assert.equal(edits().length, 2);
  assert.equal(threeWayOut.record.reopenVerified, true);
  assert.equal(threeWayOut.record.threeWayRevision?.revisedInddSha256, sha256(Buffer.from('SYNTHETIC-INDD-DERIVATIVE')));
  assert.deepEqual(threeWayOut.ledger.stages.native_proof_render, before?.stages.native_proof_render);
  assert.notEqual(threeWayOut.record.derivativeInddPath, before?.stages.native_proof_render?.derivativeInddPath);
  assert.notEqual(threeWayOut.record.pdfProofPath, before?.stages.native_proof_render?.pdfProofPath);
  assert.ok(threeWayOut.record.pdfProofSha256);
  assert.equal(threeWayOut.record.proofPages?.length, 2);
  assert.equal(threeWayOut.record.imageQc?.totalImages, 0);
  const { data: packaged } = runCliCommand(ctx.root, ['issue', 'package-draft', '-'], {
    ...selection, expectedInddSha256: threeWayOut.record.derivativeInddSha256,
    expectedPdfSha256: threeWayOut.record.pdfProofSha256,
  });
  assert.equal(packaged.placementInventoryVerified, true);
  assert.equal(packaged.placementCount, 0);
  assert.equal(packaged.verifiedEntries, 3);
  const restored = runCliCommand<{ root: string; manifestSha256: string; relocationVerified: boolean; projectRestoreCompleted: boolean }>(
    ctx.root, ['issue', 'restore', '-'], { path: packaged.path, sha256: packaged.sha256, manifestSha256: packaged.manifestSha256 },
  );
  assert.equal(path.dirname(restored.root), await realpath(os.tmpdir()));
  assert.match(path.basename(restored.root), /^fw-delivery-[a-zA-Z0-9]+$/);
  t.after(() => rm(restored.root, { recursive: true, force: true }));
  assert.equal(restored.manifestSha256, packaged.manifestSha256);
  assert.equal(restored.relocationVerified, false);
  assert.equal(restored.projectRestoreCompleted, false);
  for (const [file, digest] of [
    [threeWayOut.record.derivativeInddPath, threeWayOut.record.derivativeInddSha256],
    [threeWayOut.record.pdfProofPath, threeWayOut.record.pdfProofSha256],
  ]) {
    assert.ok(file);
    assert.equal(sha256(await readFile(path.join(restored.root, path.basename(file)))), digest);
  }
  const after = await inspectNativeStages(ctx.root, roRepo, selection);
  assert.equal(currentNativeProof(threeWayOut.ledger, true)?.pdfProofSha256, threeWayOut.record.pdfProofSha256);
  assert.equal(threeWayOut.record.hostIdentity, 'synthetic-runner');
  assert.equal(after.nativeLayoutVerified, false);
  // Verify classification against a model of a full Adobe ledger, never persist it.
  const adobe = structuredClone(threeWayOut.ledger);
  for (const row of Object.values(adobe.stages)) row.hostIdentity = 'Adobe InDesign 2026';
  assert.equal(hasVerifiedNativeLayout(adobe, true), true);
  assert.equal(currentNativeOverset(adobe, true), 'measured-clear');
  adobe.stages.native_reflow!.executionRunId = adobe.stages.native_compose!.executionRunId;
  assert.equal(hasVerifiedNativeLayout(adobe, true), false);
  adobe.stages.native_reflow!.executionRunId = randomUUID();
  adobe.stages.native_reflow!.hostIdentity = 'synthetic-runner';
  assert.equal(hasVerifiedNativeLayout(adobe, true), false);
  const summary = await callMcp<Record<string, unknown>>(ctx.client, 'resume_issue_run', selection);
  assert.equal(summary.reason, 'native-workflow-complete');
  assert.equal(summary.nativeLayoutVerified, false);
  assert.equal(summary.derivativeInddSha256, threeWayOut.record.derivativeInddSha256);
  assert.equal(summary.pdfProofSha256, threeWayOut.record.pdfProofSha256);
  assert.equal(summary.tocConverged, true);
  assert.equal(summary.tocContentVerified, false);
  assert.equal(summary.overset, 'not-measured');
  // Old ledgers recorded a revised INDD with no corresponding second proof.
  const legacy = structuredClone(threeWayOut.ledger);
  delete legacy.stages.three_way_revision!.pdfProofSha256;
  delete legacy.stages.three_way_revision!.pdfProofPath;
  delete legacy.stages.three_way_revision!.proofPages;
  await writeNativeStageLedger(ctx.root, legacy);
  const unproven = await callMcp<Record<string, unknown>>(ctx.client, 'resume_issue_run', selection);
  assert.equal(unproven.reason, 'revised-proof-required');
  assert.equal(unproven.next, 'start_issue_run');
  assert.equal(unproven.nativeLayoutVerified, false);
  assert.equal(unproven.derivativeInddSha256, threeWayOut.record.derivativeInddSha256);
  assert.equal(unproven.pdfProofSha256, undefined);
  assert.equal(unproven.tocConverged, undefined);
  assert.equal(unproven.overset, 'not-measured');
  assert.equal((await inspectNativeStages(ctx.root, roRepo, selection)).nativeLayoutVerified, false);
  const scope = {
    ...selection, planId: after.planId, expectedVersion: after.planVersion, compositionId: after.compositionId,
  };
  const brief = await callMcp<Record<string, unknown>>(ctx.client, 'get_issue_progress', scope);
  const content = await callMcp<Record<string, unknown>>(ctx.client, 'get_issue_content_ledger', {
    ...scope, derivativeSha256: after.derivativeSha256,
  });
  assert.equal(brief.nativeLayoutVerified, false);
  assert.equal(content.nativeLayoutVerified, false);

  for (const cmd of ['word', 'issue']) {
    const out = runCliCommand(ctx.root, [cmd, 'findings', JSON.stringify({ projectId: ctx.projectId, fileId: ctx.word.fileId, sourceSha256: ctx.word.sha256 })]);
    assert.equal(out.ok, true);
  }
});

test('production proof rejects an exported PDF when manuscript paragraphs are missing', async (t) => {
  const ctx = await composeRunViaMcpAndCli(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root, ['Unrelated printable text']);
  const options = { popplerSearchDirs, runner: createMockNativeRunner() };
  const selection = { projectId: ctx.projectId, runRef: ctx.runRef };
  for (let index = 0; index < 4; index += 1) {
    const claim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
    const result = await withNativeStageTestTurn(() =>
      advanceNativeStage(ctx.root, ctx.repo, selection, { ...options, ...claim }),
    );
    assert.equal(result.record.status, 'completed');
  }

  const proofClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const coverageLockPath = path.join(ctx.root, 'shared-host', 'coverage-fail.lock');
  await assert.rejects(
    () => advanceNativeStage(ctx.root, ctx.repo, selection, { ...options, syntheticHostLockPath: coverageLockPath, ...proofClaim }),
    { code: 'PDF_TEXT_COVERAGE_FAILED' },
  );
  const state = await readNativeStageLedger(ctx.root, selection);
  assert.equal(state?.stages.native_proof_render?.status, 'reconciliation-required');
});
