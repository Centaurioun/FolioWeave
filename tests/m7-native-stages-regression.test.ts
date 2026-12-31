import { createPopplerFixture } from './helpers/m7-poppler-fixture.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer, FIXED_ZIP_DATE } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import {
  advanceNativeStage,
  inspectNativeStages,
  previewAdjustment,
  runHistory,
} from '../src/server/production/run.ts';
import { readNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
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

function runCliCommand(root: string, args: string[], stdinPayload?: unknown) {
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

  const unapprovedMcpCheck = await ctx.client.callTool({
    name: 'advance_native_stage',
    arguments: { projectId: ctx.projectId, runRef: ctx.runRef, nativeDocumentId: 42, nativeDocumentPath: composeOut.record.workingDocumentPath },
  });
  assert.equal(unapprovedMcpCheck.isError, true);
  assert.match((unapprovedMcpCheck.content as Array<{ text: string }>)[0]!.text, /NATIVE_STAGE_APPROVAL_REQUIRED/);

  const reflowHostCheckClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const mcpHostCheck = await ctx.client.callTool({
    name: 'advance_native_stage',
    arguments: {
      projectId: ctx.projectId,
      runRef: ctx.runRef,
      nativeDocumentId: 42,
      nativeDocumentPath: composeOut.record.workingDocumentPath,
      approvalId: reflowHostCheckClaim.approvalId,
      claimId: reflowHostCheckClaim.claimId,
      actorId: reflowHostCheckClaim.actorId,
      approvalSignature: reflowHostCheckClaim.approvalSignature,
    },
  });
  assert.equal(mcpHostCheck.isError, true);
  assert.match((mcpHostCheck.content as Array<{ text: string }>)[0]!.text, /NATIVE_HOST_UNAVAILABLE/);

  let sawRunningStatus = false;
  const crashingRunner: AppleEventScriptRunner = async () => {
    const midLedger = await readNativeStageLedger(ctx.root, selection);
    if (midLedger?.stages.native_reflow?.status === 'running') sawRunningStatus = true;
    throw new Error('INDESIGN_TIMED_OUT');
  };
  const crashClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await withNativeStageTestTurn(() =>
    assert.rejects(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: crashingRunner, ...crashClaim }), /INDESIGN_TIMED_OUT/),
  );
  assert.equal(sawRunningStatus, true);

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

  const c4 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const qcPass = await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: baseRunner, ...c4 }));
  assert.equal(qcPass.record.status, 'completed');
  const c5 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: baseRunner, ...c5 }));

  const unembeddedRunner = createBrokenPdfRunner(baseRunner, buildValidTwoPagePdfBuffer({ includeUnembeddedFont: true }));
  const c6 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  const proofFontFail = await withNativeStageTestTurn(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: unembeddedRunner, ...c6 }));
  assert.equal(proofFontFail.record.status, 'failed');
  assert.equal(proofFontFail.record.errorCode, 'PROOF_UNEMBEDDED_FONTS');
  assert.equal(proofFontFail.record.pdfFontSummary?.notEmbedded, 1);
  assert.equal((await inspectNativeStages(ctx.root, ctx.repo, selection)).nativeLayoutVerified, false);

  const corruptRunner = createBrokenPdfRunner(baseRunner, Buffer.from('%PDF-1.4\ncorrupt\n%%EOF\n'));
  const c7 = await issueApprovalForNextNativeStage({ root: ctx.root, repo: ctx.repo, selection });
  await withNativeStageTestTurn(() =>
    assert.rejects(() => advanceNativeStage(ctx.root, ctx.repo, selection, { popplerSearchDirs, runner: corruptRunner, ...c7 })),
  );
  const corruptLedger = await readNativeStageLedger(ctx.root, selection);
  assert.equal(corruptLedger?.stages.native_proof_render?.status, 'reconciliation-required');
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

test('M7 Defect 5 & 6: three_way_revision applies all edits, verifies live story text parity, saves/reopens revised INDD, and CLI issue findings alias works', async (t) => {
  const oldParagraphs = ['First paragraph old', 'Second paragraph kept', 'Third paragraph old'];
  const newParagraphs = ['First paragraph revised', 'Second paragraph kept', 'Third paragraph revised'];
  const ctx = await composeRunViaMcpAndCli(t, await buildMinimalDocx(oldParagraphs));
  const popplerSearchDirs = await createPopplerFixture(ctx.root);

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
  const threeWayClaim = await issueApprovalForNextNativeStage({ root: ctx.root, repo: roRepo, selection: sel3 });
  const threeWayOut = await withNativeStageTestTurn(() =>
    advanceNativeStage(
      ctx.root,
      roRepo,
      sel3,
      { popplerSearchDirs, runner: revRunner, retouchedLayoutFileId: retouchedFile.fileId, retouchedLayoutSha256: retouchedFile.sha256, ...threeWayClaim },
    ),
  );
  assert.equal(threeWayOut.stage, 'three_way_revision');
  assert.equal(threeWayOut.record.status, 'completed');
  assert.equal(threeWayOut.record.threeWayRevision?.editedBlocks, 2);
  assert.equal(capturedSelectiveEdits.length, 2);
  assert.equal(threeWayOut.record.reopenVerified, true);
  assert.equal(threeWayOut.record.threeWayRevision?.revisedInddSha256, sha256(Buffer.from('SYNTHETIC-INDD-DERIVATIVE')));

  for (const cmd of ['word', 'issue']) {
    const out = runCliCommand(ctx.root, [cmd, 'findings', JSON.stringify({ projectId: ctx.projectId, fileId: ctx.word.fileId, sourceSha256: ctx.word.sha256 })]);
    assert.equal(out.ok, true);
  }
});
