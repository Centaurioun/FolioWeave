import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import type { VersionedIssuePlan } from '../packages/contracts/src/issue-plan.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { planWholeIssue } from '../packages/issue-planner/src/index.ts';
import { projectSavedPlanSchedule, SavedPlanProjectionError } from '../packages/story-flow/src/index.ts';
import { PagePolicy, planPages } from '../src/server/production/pages.ts';
import { evaluateJointIssuePlan, JointPlannerError } from '../src/server/production/joint-planner.ts';
import { createAppServer } from '../server.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

function makeCustomizedPlan(): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'joint-plan-1',
    projectId: 'proj-joint',
    publicationId: 'pub-joint',
    issueTitle: 'Özel Düzenli Sayı',
    issueNumber: '42',
    version: 3,
    updatedAt: '2026-12-01T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 16,
    sectionConstraints: [
      {
        sectionId: 'sec-opening',
        sectionLabel: 'Özel Açılış',
        sectionRole: 'essay',
        orderIndex: 0,
        startPageParity: 'recto',
      },
      {
        sectionId: 'sec-dossier',
        sectionLabel: 'Dosya Özel',
        sectionRole: 'poetry',
        orderIndex: 1,
        startPageParity: 'verso',
      },
    ],
    articles: [
      {
        articleId: 'art-custom-2',
        position: 1,
        sectionId: 'sec-opening',
        sectionLabel: 'Özel Açılış',
        archetypeCandidates: ['custom-opening-archetype'],
        estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: 'art-custom-1',
        position: 2,
        sectionId: 'sec-dossier',
        sectionLabel: 'Dosya Özel',
        archetypeCandidates: ['custom-dossier-archetype'],
        estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
  };
}

test('projectSavedPlanSchedule accepts editor-customized article order, section labels & archetypes (#371/#378) while rejecting tampered estimates', () => {
  const customized = makeCustomizedPlan();
  const projected = projectSavedPlanSchedule(customized);

  assert.equal(projected.plan.planId, customized.planId);
  assert.equal(projected.placements.length, 2);
  assert.equal(projected.placements[0]!.articleId, 'art-custom-2');
  assert.equal(projected.placements[0]!.sectionLabel, 'Özel Açılış');
  assert.deepEqual(projected.placements[0]!.archetypeCandidates, ['custom-opening-archetype']);
  assert.equal(projected.placements[0]!.startPageMin % 2, 1); // recto
  assert.equal(projected.placements[1]!.startPageMin % 2, 0); // verso
  assert.equal(projected.budgetReport.valid, true);
  assert.equal(projected.budgetReport.feasible, true);

  const reversed = makeCustomizedPlan();
  reversed.articles[0]!.estimatedPages.min = 5;
  assert.throws(() => projectSavedPlanSchedule(reversed), SavedPlanProjectionError);
});

test('planPages emits detailed impossible-constraint diagnostics explaining conflicting rules', () => {
  const conflicting: VersionedIssuePlan = {
    ...makeCustomizedPlan(),
    targetPageBudget: 12,
    sectionConstraints: [
      {
        sectionId: 'sec-opening',
        sectionLabel: 'Özel Açılış',
        orderIndex: 0,
        lockedStartPage: 4, // even (verso)
        startPageParity: 'recto', // odd!
      },
    ],
    articles: [
      {
        ...makeCustomizedPlan().articles[0]!,
        sectionId: 'sec-opening',
      },
    ],
  };
  const result = planPages(conflicting, PagePolicy.parse({ reservedPages: [4, 5] }));
  assert.equal(result.complete, false);
  assert.equal(result.conflicts[0]!.code, 'NO_CONTIGUOUS_SLOT');
  assert.ok(result.conflicts[0]!.conflictingRules?.some((r) => r.includes('lockedStartPage=4 conflicts with startPageParity=recto')));
  assert.ok(result.conflicts[0]!.message?.includes('No contiguous slot'));
});

test('evaluateJointIssuePlan enforces expectedVersion, Design DNA cross-era guard (#379), alternative costs, and /joint-schedule route', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-m4-joint-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();

  const project = repository.createProject({ name: 'Joint Planner Dergi', publicationTitle: 'Ortak Plan Dergisi' });
  const idml = await repository.ingestBuffer(
    project.projectId,
    'layout.idml',
    await buildSyntheticIdmlBuffer('three-active-stories'),
    false,
  );
  const docx1 = await repository.ingestBuffer(project.projectId, 'art1.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  const docx2 = await repository.ingestBuffer(project.projectId, 'art2.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  assert.ok(idml.idmlReport && docx1.article && docx2.article);

  const snap = repository.getWorkspaceSnapshot(project.projectId)!;
  const planned = planWholeIssue({
    planId: 'joint-live-plan',
    projectId: project.projectId,
    publicationId: 'pub-live',
    issueTitle: 'Sayı 10',
    issueNumber: '10',
    targetPageBudget: 12,
    articles: [docx1.article, docx2.article],
    knownArticleIds: new Set(snap.articles.map((a) => a.articleId)),
    knownArchetypeIds: new Set(snap.archetypes.map((a) => a.archetypeId)),
    fallbackArchetypes: snap.archetypes,
    inspectedIdmlByFileId: new Map([[idml.file.fileId, idml.idmlReport]]),
  });
  repository.saveIssuePlan(planned.plan);

  assert.throws(
    () => evaluateJointIssuePlan(repository, project.projectId, {
      planId: planned.plan.planId,
      expectedVersion: planned.plan.version + 1,
      reservedPages: [2],
    }),
    (err: unknown) => err instanceof JointPlannerError && err.status === 409 && err.code === 'SURUM_CAKISMASI',
  );

  const evaluation = evaluateJointIssuePlan(repository, project.projectId, {
    planId: planned.plan.planId,
    expectedVersion: planned.plan.version,
    reservedPages: [2, 12],
    fixedStarts: [{ position: 1, page: 1 }],
  });
  assert.equal(evaluation.alternatives.length, 3);
  assert.deepEqual(evaluation.alternatives.map((a) => a.scenario), ['compact', 'balanced', 'conservative']);
  assert.equal(evaluation.nativeLayoutVerified, false);
  assert.equal(evaluation.publicationApproved, false);
  assert.ok(evaluation.recommendedScenario !== null);

  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime') });
  const srv = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => srv.server.close((e) => e ? reject(e) : resolve())));

  const res = await fetch(`${srv.baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/issue-plans/joint-schedule`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: srv.baseUrl,
      'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
    },
    body: JSON.stringify({
      planId: planned.plan.planId,
      expectedVersion: planned.plan.version,
      reservedPages: [2],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { alternatives: unknown[]; publicationApproved: boolean; nativeLayoutVerified: boolean };
  assert.equal(body.alternatives.length, 3);
  assert.equal(body.publicationApproved, false);
  assert.equal(body.nativeLayoutVerified, false);
});
