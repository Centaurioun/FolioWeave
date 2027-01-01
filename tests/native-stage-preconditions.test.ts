import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { paragraphRef, prepareBindings, storyRef, styleRef } from '../src/server/agent-layout.ts';
import { buildIssueDraft, proposalBaseline } from '../src/server/agent-proposal-actions.ts';
import { claimProposal, enqueueProposal } from '../src/server/agent-proposal-store.ts';
import { createAppServer, listenLocalOnly } from '../server.ts';
import { startHostReadIpc } from '../src/server/mcp/host-read-ipc.ts';
import { readNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
import { advanceNativeStage, inspectNativeStages, nextRunStep, Recipe, saveRecipe } from '../src/server/production/run.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';
import { callManualNativeStage } from './helpers/m7-manual-stage.ts';
import { createMockNativeRunner } from './helpers/m7-native-mock.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const env = { FOLIOWEAVE_LOCAL_MODE: 'auto' };

async function boundTemplate(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-stage-policy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writer = await createLeasedTestProjectRepository(root);
  await writer.ensureInitialized();
  const { projectId } = writer.createProject({ name: 'Policy fixture', publicationTitle: 'Fixture' });
  const { file } = await writer.ingestBuffer(projectId, 'layout.idml', await buildSyntheticIdmlBuffer('turkish-multipage-base'), false);
  const { file: word } = await writer.ingestBuffer(projectId, 'article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  const layout = { layoutFileId: file.fileId, layoutSha256: file.sha256 };
  const report = writer.getIdmlReport(file.fileId)!;
  const source = { fileId: word.fileId, sourceSha256: word.sha256 };
  const draft = {
    kind: 'create_issue' as const, projectId, issueTitle: 'Synthetic', issueNumber: '1',
    targetPageBudget: 16, manuscripts: [{ ...source, section: 'Section' }],
  };
  const { plan } = buildIssueDraft(writer, draft);
  writer.saveIssuePlan(plan);
  const { plan: bound } = prepareBindings(writer, {
    projectId, planId: plan.planId, expectedVersion: plan.version, ...layout,
    assignments: [{ ...source, storyRef: storyRef(report, 'u201') }],
  }, true);
  writer.saveIssuePlan(bound);
  const article = writer.getArticle(bound.articles[0]!.articleId)!;
  const target = styleRef(report, report.styles.find(style => style.name === 'Govde_Metin')!);
  const styles = [...new Set(article.segments.map(paragraphRef))].map(sourceRef => ({ sourceRef, paragraphRef: target }));
  await releaseLeasedTestProjectRepository(writer);
  const repo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await repo.ensureInitialized();
  async function start(policy: Record<string, unknown>) {
    const { runRef } = await saveRecipe(root, repo, Recipe.parse({
      requestKey: randomUUID(), layout, policy, nativeWordStructures: true, overrides: { styles },
      source: { kind: 'existing', projectId, planId: plan.planId, expectedVersion: bound.version },
    }));
    return { projectId, runRef };
  }
  return { root, repo, start, draft };
}

test('native inspection and dispatch enforce the schedule, reserved pages and fixed starts of a pinned template', async t => {
  const { root, repo, start } = await boundTemplate(t);
  const runner = t.mock.fn(createMockNativeRunner());
  for (const [reason, policy] of [
    ['review-fixed-starts', { fixedStarts: [{ position: 1, page: 2 }] }],
    ['review-frame-pages', { reservedPages: [1] }],
    ['review-template-pages', { reservedPages: [2] }],
    ['review-page-schedule', { fixedStarts: [{ position: 1, page: 17 }] }],
  ] as const) {
    const selection = await start(policy);
    const step = await nextRunStep(root, repo, selection, env);
    assert.equal(step.view.reason, reason);
    const inspection = await inspectNativeStages(root, repo, selection);
    assert.equal(inspection.blocked, true, reason);
    assert.equal(inspection.reason, reason);
    assert.equal(inspection.resumable, false);
    assert.equal(inspection.expectedDigest, null);
    assert.equal(inspection.nextNativeStage, null);
    await assert.rejects(advanceNativeStage(root, repo, selection, { env, runner }), /STEP_CHANGED_RESUME_FIRST/);
    assert.equal(runner.mock.callCount(), 0);
    assert.equal(await readNativeStageLedger(root, selection), null);
  }
});

test('a pending or interrupted proposal invalidates a previously inspected stage before dispatch', async t => {
  const { root, repo, start, draft } = await boundTemplate(t);
  const selection = await start({ fixedStarts: [{ position: 1, page: 1 }] });
  const { expectedDigest } = await inspectNativeStages(root, repo, selection);
  assert.ok(expectedDigest);
  assert.equal((await nextRunStep(root, repo, selection, env)).view.expectedDigest, expectedDigest);
  const runner = t.mock.fn(createMockNativeRunner());
  await assert.rejects(advanceNativeStage(root, repo, selection, { env, runner, expectedDigest: '0'.repeat(64) }),
    /STEP_CHANGED_RESUME_FIRST/);
  assert.equal(runner.mock.callCount(), 0);
  assert.equal(await readNativeStageLedger(root, selection), null);
  const action = { ...draft, issueNumber: '2' };
  const { requestId } = await enqueueProposal(root, {
    version: 1, created: Date.now(), requestKey: randomUUID(), before: proposalBaseline(repo, action), action,
  });
  for (const reason of ['await-editor', 'reconcile-request']) {
    if (reason === 'reconcile-request') await claimProposal(root, requestId, 'editor', 'approve');
    assert.equal((await nextRunStep(root, repo, selection, env)).view.reason, reason);
    const inspection = await inspectNativeStages(root, repo, selection);
    assert.equal(inspection.reason, reason);
    assert.equal(inspection.expectedDigest, null);
    await assert.rejects(advanceNativeStage(root, repo, selection, { env, runner, expectedDigest }), /STEP_CHANGED_RESUME_FIRST/);
    assert.equal(runner.mock.callCount(), 0);
    assert.equal(await readNativeStageLedger(root, selection), null);
  }
});

test('explicit MCP native execution requires the digest returned by inspection', async t => {
  const { root, start } = await boundTemplate(t);
  const selection = await start({});
  const lease = await acquireProjectWriterLease(root);
  const hostRepo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, hostRepo);
  await hostRepo.ensureInitialized();
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: hostRepo,
    agentProposalsEnabled: true,
    localMode: 'manual',
  });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const hostIpc = await startHostReadIpc({
    dataRoot: root,
    repository: hostRepo,
    port,
    agentProposalsEnabled: true,
    proposalSessionToken: app.locals.proposalSessionToken as string | undefined,
  });
  t.after(async () => {
    await hostIpc.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await lease.release();
  });
  const reply = await callManualNativeStage(root, { ...selection, stage: 'native_compose' });
  assert.equal(reply.isError, true);
  assert.match((reply.content as Array<{ text: string }>)[0]!.text, /expectedDigest/);
  assert.equal(await readNativeStageLedger(root, selection), null);
});
