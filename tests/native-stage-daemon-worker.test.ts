import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  FIXED_ZIP_DATE,
} from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  HostLockConflictError,
  acquireDurableHostLock,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import { finishProposal } from '../src/server/agent-proposal-store.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import {
  advanceNativeStage,
  ensurePrivateRunDir,
} from '../src/server/production/neon106/native-stage-executor.ts';
import {
  resolveContainedRunDocumentPath,
  resolveOrOpenComposeTargetDocument,
  resolveTargetDocumentForStage,
} from '../src/server/production/neon106/native-stage-document.ts';
import { inspectNativeStages } from '../src/server/production/neon106/native-stage-inspector.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createMockNativeRunner } from './helpers/m7-native-mock.ts';
import { createPopplerFixture } from './helpers/m7-poppler-fixture.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

function runCliCommand(root: string, args: string[], stdinPayload?: unknown): { ok: boolean; data: Record<string, unknown> } {
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.resolve('tools/folioweave.ts'), ...args],
    {
      input: stdinPayload !== undefined ? JSON.stringify(stdinPayload) : undefined,
      encoding: 'utf8',
      env: { ...process.env, FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
    },
  );
  assert.equal(res.status, 0, `CLI failed: ${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout) as { ok: boolean; data: Record<string, unknown> };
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
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    { date: FIXED_ZIP_DATE },
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildRetouchedIdmlFromBase(baseIdml: Buffer, storyFilePath: string, paragraphs: readonly string[]): Promise<Buffer> {
  const zip = await JSZip.loadAsync(baseIdml);
  const storyXml = await zip.file(storyFilePath)!.async('string');
  const firstStyle = storyXml.match(/AppliedParagraphStyle="([^"]+)"/)?.[1] ?? 'ParagraphStyle/$ID/NormalParagraphStyle';
  const body = paragraphs
    .map(
      (p, idx) =>
        `<ParagraphStyleRange AppliedParagraphStyle="${firstStyle}"><CharacterStyleRange><Content>${p}</Content>${idx < paragraphs.length - 1 ? '<Br/>' : ''}</CharacterStyleRange></ParagraphStyleRange>`,
    )
    .join('\n    ');
  const updatedStory = storyXml
    .replace(/<Story([^>]*)>[\s\S]*<\/Story>/, `<Story$1>\n    ${body}\n  </Story>`)
    .replace(/StoryTitle="[^"]*"/, 'StoryTitle="retouched-copy"');
  zip.file(storyFilePath, updatedStory, { date: FIXED_ZIP_DATE });
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function callMcp<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  assert.notEqual(res.isError, true, `${name} failed: ${JSON.stringify(res.content)}`);
  return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as T;
}

async function bindStoryAndResolveStyleMappings(params: {
  client: Client;
  projectId: string;
  planId: string;
  word: { fileId: string; sha256: string };
  idml: { fileId: string; sha256: string };
}) {
  const { client, projectId, planId, word, idml } = params;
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
  const msStyles = await callMcp<{ items: Array<{ kind: string; sourceRef: string }> }>(client, 'inspect_manuscript_styles', {
    projectId,
    planId,
    expectedVersion: 2,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    fileId: word.fileId,
    sourceSha256: word.sha256,
  });
  const layoutStyles = await callMcp<{ items: Array<{ reference: string }> }>(client, 'inspect_layout_targets', {
    projectId,
    planId,
    expectedVersion: 2,
    layoutFileId: idml.fileId,
    layoutSha256: idml.sha256,
    view: 'paragraph',
  });
  const paraRef = layoutStyles.items[0]!.reference;
  return msStyles.items
    .filter((s) => s.kind === 'paragraph')
    .map((s) => ({ sourceRef: s.sourceRef, paragraphRef: paraRef }));
}

async function bindStartAndComposeRun(params: {
  root: string;
  client: Client;
  projectId: string;
  planId: string;
  word: { fileId: string; sha256: string };
  idml: { fileId: string; sha256: string };
}) {
  const { root, client, projectId, planId, idml } = params;
  const styleMappings = await bindStoryAndResolveStyleMappings(params);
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
  assert.equal(composed.ok, true);
  return run.runRef;
}

async function seedProjectAndCreatePlan(root: string, customWordBytes?: Buffer) {
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Daemon Worker Test', publicationTitle: 'Daemon Pub' });
  const wordBytes = customWordBytes ?? (await buildSyntheticDocxBuffer('plain-article'));
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const { file: word } = await repo.ingestBuffer(project.projectId, 'article.docx', wordBytes, false);
  const { file: idml } = await repo.ingestBuffer(project.projectId, 'template.idml', idmlBytes, false);
  const activeStory = repo
    .getIdmlReport(idml.fileId)!
    .stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  await releaseLeasedTestProjectRepository(repo);

  const produced = runCliCommand(root, ['issue', 'produce', '-'], {
    recipe: {
      requestKey: randomUUID(),
      layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
      source: {
        kind: 'new',
        projectId: project.projectId,
        issueTitle: 'Daemon Issue',
        issueNumber: '7',
        targetPageBudget: 8,
        manuscripts: [{ fileId: word.fileId, sourceSha256: word.sha256, section: 'Main' }],
      },
    },
    allowedStages: ['create_issue'],
    maxProposals: 1,
  });
  const planId = (produced.data.view as { planId: string }).planId;
  return { projectId: project.projectId, planId, word, idml, activeStory };
}

async function setupComposedRun(t: test.TestContext, customWordBytes?: Buffer) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-native-daemon-'));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const seeded = await seedProjectAndCreatePlan(root, customWordBytes);
  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  const mcpServer = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
    transport: sTransport,
  });
  const client = new Client({ name: 'daemon-worker-test-client', version: '1.0.0' });
  await client.connect(cTransport);
  t.after(async () => {
    await client.close();
    await mcpServer.server.close();
  });

  const runRef = await bindStartAndComposeRun({
    root,
    client,
    projectId: seeded.projectId,
    planId: seeded.planId,
    word: seeded.word,
    idml: seeded.idml,
  });
  const roRepo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await roRepo.ensureInitialized();
  return { root, client, repo: roRepo, runRef, ...seeded };
}

function setAutoLocalModeForTest(t: test.TestContext): void {
  const prevLocalMode = process.env.FOLIOWEAVE_LOCAL_MODE;
  process.env.FOLIOWEAVE_LOCAL_MODE = 'auto';
  t.after(() => {
    if (prevLocalMode === undefined) delete process.env.FOLIOWEAVE_LOCAL_MODE;
    else process.env.FOLIOWEAVE_LOCAL_MODE = prevLocalMode;
  });
}

function createContainmentStageContext(root: string, runDir: string, runRef: string) {
  return {
    root,
    runDir,
    repo: {} as ProjectRepository,
    selection: {
      projectId: 'proj',
      runRef,
      planId: 'plan',
      expectedVersion: 1,
      layoutFileId: 'idml',
      layoutSha256: '0'.repeat(64),
    },
    plan: { planId: 'plan', projectId: 'proj', version: 1, articles: [] } as never,
    composition: {
      compositionId: 'comp-1',
      derivativeArtifactId: 'art-1',
      derivativeSha256: '1'.repeat(64),
    } as never,
    ledger: {
      format: 1 as const,
      projectId: 'proj',
      runRef,
      planId: 'plan',
      planVersion: 1,
      compositionId: 'comp-1',
      derivativeSha256: '1'.repeat(64),
      updatedAt: new Date().toISOString(),
      publicationApproved: false as const,
      printReady: false as const,
      stages: {},
    },
    runner: createMockNativeRunner(),
    options: {},
  };
}

function buildMockInspectedStories(
  activeStory: { storyId: string; referencedByFrameIds: string[] },
  oldParagraphs: readonly string[],
  storyContents: string,
) {
  return [
    {
      id: activeStory.storyId,
      index: 0,
      name: activeStory.storyId,
      context: 'document-active',
      frameIds: activeStory.referencedByFrameIds,
      containerFrameIds: activeStory.referencedByFrameIds,
      overset: false,
      characterCount: storyContents.length,
      paragraphCount: oldParagraphs.length,
      paragraphs: oldParagraphs.map((_, i) => ({
        index: i,
        styleName: 'Body',
        fontName: 'Minion Pro',
        pointSize: 11,
        leading: 14,
        textLength: 20,
      })),
      contents: storyContents,
    },
  ];
}

function createRevisionInspectingRunner(
  activeStory: { storyId: string; referencedByFrameIds: string[] },
  oldParagraphs: readonly string[],
  onProofExport: () => void,
): AppleEventScriptRunner {
  const baseRunner = createMockNativeRunner();
  let storyContents = oldParagraphs.join('\r');

  return async (req) => {
    const op = String(req.params.operation);
    if (op === 'export-pdf-proof') onProofExport();
    if (op === 'inspect-composed-document') {
      const res = await baseRunner(req);
      return {
        ...res,
        parsedResult: {
          ...res.parsedResult,
          stories: buildMockInspectedStories(activeStory, oldParagraphs, storyContents),
          textFrames: (res.parsedResult.textFrames as Record<string, unknown>[]).map((frame) => ({
            ...frame,
            id: activeStory.referencedByFrameIds[0],
            storyId: activeStory.storyId,
          })),
        },
      };
    }
    if (op === 'apply-selective-story-revision') {
      const edits = req.params.edits as Array<{ expectedCurrentText: string; replacementText: string }>;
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
          updatedParagraphIndices: [0],
          preservedParagraphCount: 1,
          paragraphCountAfter: oldParagraphs.length,
          overflows: false,
        },
      };
    }
    return baseRunner(req);
  };
}

async function prepareRevisedRunForProtectionTest(
  ctx: Awaited<ReturnType<typeof setupComposedRun>>,
  oldParagraphs: readonly string[],
  newParagraphs: readonly string[],
) {
  const rwRepo = await createLeasedTestProjectRepository(ctx.root);
  await rwRepo.ensureInitialized();
  const { file: revWord } = await rwRepo.ingestBuffer(
    ctx.projectId,
    'revised.docx',
    await buildMinimalDocx(newParagraphs),
    false,
  );
  const retouchedIdml = await buildRetouchedIdmlFromBase(
    rwRepo.getFileBuffer(ctx.idml.fileId)!,
    ctx.activeStory.filePath,
    oldParagraphs,
  );
  const { file: retouchedFile } = await rwRepo.ingestBuffer(ctx.projectId, 'retouched.idml', retouchedIdml, false);
  await releaseLeasedTestProjectRepository(rwRepo);

  const replacements = [
    { position: 1, originalSha256: ctx.word.sha256, fileId: revWord.fileId, sourceSha256: revWord.sha256 },
  ];
  const impact = await callMcp<{ expectedDigest: string }>(ctx.client, 'preview_revision_impact', {
    projectId: ctx.projectId,
    planId: ctx.planId,
    expectedVersion: 2,
    replacements,
  });
  const revOut = await callMcp<{ planId: string; state: string }>(ctx.client, 'propose_issue_revision', {
    requestKey: randomUUID(),
    expectedDigest: impact.expectedDigest,
    projectId: ctx.projectId,
    planId: ctx.planId,
    expectedVersion: 2,
    replacements,
  });
  assert.equal(revOut.state, 'applied');

  const revRunRef = await bindStartAndComposeRun({
    root: ctx.root,
    client: ctx.client,
    projectId: ctx.projectId,
    planId: revOut.planId,
    word: revWord,
    idml: ctx.idml,
  });
  return { revRunRef, retouchedFile };
}

test('MCP advance_native_stage rejects out-of-root and traversal nativeDocumentPath values', async (t) => {
  setAutoLocalModeForTest(t);
  const ctx = await setupComposedRun(t);

  for (const badPath of ['/etc/passwd', '../escape.indd', 'nested/file.indd', '..']) {
    const rejected = await ctx.client.callTool({
      name: 'advance_native_stage',
      arguments: {
        projectId: ctx.projectId,
        runRef: ctx.runRef,
        nativeDocumentPath: badPath,
      },
    });
    assert.equal(rejected.isError, true, `expected ${badPath} to be rejected`);
  }
});

test('MCP advance_issue_run, run_controlled_issue, and advance_native_stage only submit pending proposals in auto mode', async (t) => {
  setAutoLocalModeForTest(t);
  const ctx = await setupComposedRun(t);

  const resumed = await callMcp<{ expectedDigest: string }>(ctx.client, 'resume_issue_run', {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
  });
  const advancedRun = await callMcp<{ reason: string }>(ctx.client, 'advance_issue_run', {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
    expectedDigest: resumed.expectedDigest,
  });
  assert.equal(advancedRun.reason, 'native-stage-ready');

  const controlledRun = await callMcp<{
    proposed: number;
    view: { reason?: string; requestId?: string; requiresOperatorApproval?: boolean; publicationApproved?: boolean; printReady?: boolean };
  }>(ctx.client, 'run_controlled_issue', {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
    allowedStages: ['native_compose'],
    maxProposals: 1,
  });
  assert.equal(controlledRun.proposed, 1);
  assert.equal(controlledRun.view.reason, 'await-editor');
  assert.equal(controlledRun.view.requiresOperatorApproval, true);
  assert.equal(controlledRun.view.publicationApproved, false);
  assert.equal(controlledRun.view.printReady, false);
  assert.ok(controlledRun.view.requestId);
  await finishProposal(ctx.root, { requestId: controlledRun.view.requestId, state: 'declined' });

  const beforeStageProposal = await inspectNativeStages(ctx.root, ctx.repo, {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
  });
  assert.equal(beforeStageProposal.nextNativeStage, 'native_compose');
  assert.ok(beforeStageProposal.expectedDigest);

  const submitted = await callMcp<{
    state: string;
    stage: string;
    requiresOperatorApproval: boolean;
    publicationApproved: boolean;
    printReady: boolean;
  }>(ctx.client, 'advance_native_stage', {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
    expectedDigest: beforeStageProposal.expectedDigest,
    nativeDocumentPath: 'composed-working.idml',
  });
  assert.equal(submitted.state, 'pending');
  assert.equal(submitted.stage, 'native_compose');
  assert.equal(submitted.requiresOperatorApproval, true);
  assert.equal(submitted.publicationApproved, false);
  assert.equal(submitted.printReady, false);

  const inspection = await inspectNativeStages(ctx.root, ctx.repo, {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
  });
  assert.equal(inspection.nextNativeStage, null);
  assert.equal(inspection.reason, 'await-editor');
  assert.equal(inspection.nativeLayoutVerified, false);
});

test('Daemon worker blocks execution with HostLockConflictError when COORDINATED_HOST_LOCK_PATH is held', async (t) => {
  const conflictCtx = await setupComposedRun(t);
  const conflictPoppler = await createPopplerFixture(conflictCtx.root);
  let blockedRunnerCalls = 0;
  const baseRunner = createMockNativeRunner();
  const blockedRunner: AppleEventScriptRunner = async (req) => {
    blockedRunnerCalls += 1;
    return baseRunner(req);
  };

  const externalLock = await acquireDurableHostLock('external-competing-job', {
    lockFilePath: COORDINATED_HOST_LOCK_PATH,
    workspaceRoot: conflictCtx.root,
  });
  try {
    await assert.rejects(
      () =>
        advanceNativeStage(
          conflictCtx.root,
          conflictCtx.repo,
          { projectId: conflictCtx.projectId, runRef: conflictCtx.runRef },
          { popplerSearchDirs: conflictPoppler, runner: blockedRunner },
        ),
      HostLockConflictError,
    );
    assert.equal(blockedRunnerCalls, 0, 'host lock conflict must block before any AppleEvent runner runs');
  } finally {
    await externalLock.release();
  }
});

test('Daemon worker persists ExecutionAuthorityStore & NativeJobStore records and surfaces IDs in inspect_native_stages', async (t) => {
  const ctx = await setupComposedRun(t);
  const popplerSearchDirs = await createPopplerFixture(ctx.root);
  const baseRunner = createMockNativeRunner();
  let runnerCalls = 0;
  const countingRunner: AppleEventScriptRunner = async (req) => {
    runnerCalls += 1;
    return baseRunner(req);
  };
  const out = await advanceNativeStage(
    ctx.root,
    ctx.repo,
    { projectId: ctx.projectId, runRef: ctx.runRef },
    { popplerSearchDirs, runner: countingRunner, actorId: 'operator:daemon-test' },
  );
  assert.equal(out.record.status, 'completed');
  assert.ok(out.record.executionRunId, 'executionRunId must be persisted on NativeStageRecord');
  assert.ok(out.record.jobId, 'jobId must be persisted on NativeStageRecord');
  assert.ok(runnerCalls > 0);

  const authority = openExecutionAuthority({ dataRoot: path.join(ctx.root, 'execution-authority-v1') });
  try {
    const run = authority.getRun(out.record.executionRunId!, 'operator:daemon-test');
    assert.equal(run.state, 'succeeded');
  } finally {
    authority.close();
  }

  const jobStore = new NativeJobStore(path.join(ctx.root, 'native-jobs-v1'));
  await jobStore.load();
  const job = await jobStore.get(out.record.jobId!);
  assert.equal(job?.state, 'succeeded');

  const inspected = await inspectNativeStages(ctx.root, ctx.repo, {
    projectId: ctx.projectId,
    runRef: ctx.runRef,
  });
  const composeEntry = inspected.stages.find((s) => s.kind === 'native' && s.stage === 'native_compose');
  assert.equal(composeEntry?.kind, 'native');
  if (composeEntry?.kind === 'native') {
    assert.equal(composeEntry.executionRunId, out.record.executionRunId);
    assert.equal(composeEntry.jobId, out.record.jobId);
  }
});

test('ensurePrivateRunDir rejects invalid runRefs, permissive modes, and symlinks', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-containment-'));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const validRunRef = 'a'.repeat(64);
  const runDir = await ensurePrivateRunDir(root, validRunRef);
  assert.ok(runDir.endsWith(`run-${validRunRef.slice(0, 16)}`));

  await assert.rejects(() => ensurePrivateRunDir(root, '../escape'), /RUN_DIR_NOT_PRIVATE/);

  const permissiveRef = 'b'.repeat(64);
  const permissiveDir = path.join(root, '.local', 'artifacts', 'publishing', `run-${permissiveRef.slice(0, 16)}`);
  await mkdir(permissiveDir, { recursive: true, mode: 0o755 });
  await chmod(permissiveDir, 0o755);
  await assert.rejects(() => ensurePrivateRunDir(root, permissiveRef), /RUN_DIR_NOT_PRIVATE/);

  const symlinkRef = 'c'.repeat(64);
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'fw-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  await symlink(outsideDir, path.join(root, '.local', 'artifacts', 'publishing', `run-${symlinkRef.slice(0, 16)}`));
  await assert.rejects(() => ensurePrivateRunDir(root, symlinkRef), /RUN_DIR_NOT_PRIVATE/);
});

test('resolveContainedRunDocumentPath and stage document resolvers reject out-of-root paths and symlinks', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-doc-containment-'));
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'fw-doc-outside-'));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));

  const validRunRef = 'd'.repeat(64);
  const runDir = await ensurePrivateRunDir(root, validRunRef);
  const outsideDoc = path.join(outsideDir, 'secret.indd');
  await writeFile(outsideDoc, 'secret');
  await symlink(outsideDoc, path.join(runDir, 'escape-link.indd'));

  await assert.rejects(() => resolveContainedRunDocumentPath(runDir, outsideDoc), /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/);
  await assert.rejects(() => resolveContainedRunDocumentPath(runDir, 'escape-link.indd'), /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/);

  const baseCtx = createContainmentStageContext(root, runDir, validRunRef);
  await assert.rejects(
    () => resolveTargetDocumentForStage({ ...baseCtx, options: { nativeDocumentId: 42, nativeDocumentPath: outsideDoc } }),
    /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/,
  );
  await assert.rejects(
    () => resolveTargetDocumentForStage({ ...baseCtx, options: { nativeDocumentId: 42, nativeDocumentPath: 'escape-link.indd' } }),
    /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/,
  );
  await assert.rejects(
    () => resolveOrOpenComposeTargetDocument({ ...baseCtx, options: { nativeDocumentId: 42, nativeDocumentPath: '../escape.indd' } }, []),
    /NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR/,
  );
});

test('runNativeProofRenderStage and executeAllSelectiveRevisions populate canonical sourceFilesToProtect', async (t) => {
  const oldParagraphs = ['First paragraph old', 'Second paragraph kept'];
  const newParagraphs = ['First paragraph revised', 'Second paragraph kept'];
  const ctx = await setupComposedRun(t, await buildMinimalDocx(oldParagraphs));
  const popplerSearchDirs = await createPopplerFixture(ctx.root, newParagraphs);
  const { revRunRef, retouchedFile } = await prepareRevisedRunForProtectionTest(ctx, oldParagraphs, newParagraphs);

  const roRepo = new ProjectRepository(path.join(ctx.root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await roRepo.ensureInitialized();

  let proofExported = false;
  const inspectingRunner = createRevisionInspectingRunner(ctx.activeStory, oldParagraphs, () => {
    proofExported = true;
  });
  const testHostLock = path.join(ctx.root, 'test-host.lock');
  for (let i = 0; i < 5; i += 1) {
    await advanceNativeStage(
      ctx.root,
      roRepo,
      { projectId: ctx.projectId, runRef: revRunRef },
      { popplerSearchDirs, runner: inspectingRunner, hostLockPath: testHostLock },
    );
  }
  assert.equal(proofExported, true);

  const threeWayOut = await advanceNativeStage(
    ctx.root,
    roRepo,
    { projectId: ctx.projectId, runRef: revRunRef },
    {
      popplerSearchDirs,
      runner: inspectingRunner,
      retouchedLayoutFileId: retouchedFile.fileId,
      retouchedLayoutSha256: retouchedFile.sha256,
      hostLockPath: testHostLock,
    },
  );
  assert.equal(threeWayOut.record.status, 'completed');
  assert.ok(threeWayOut.record.executionRunId);
  assert.ok(threeWayOut.record.jobId);

  const runDir = await ensurePrivateRunDir(ctx.root, revRunRef);
  const runFiles = await readdir(runDir);
  assert.ok(runFiles.some((f) => f.endsWith('.idml')), 'composed IDML must be materialized in runDir');
  const protectedFiles = await readdir(path.join(runDir, 'protected-sources'));
  assert.ok(protectedFiles.some((f) => f.endsWith('.docx')), 'canonical source DOCX must be materialized for sourceFilesToProtect');
});
