import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  WholeIssueScheduleSnapshotSchema,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { estimateHeuristicPageRange } from '../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows } from '../packages/story-flow/src/index.ts';
import { parseAndValidatePersistedWorkspace } from '../src/server/project-store-contract.ts';
import { digestIssuePlanSync } from '../src/server/schedule-snapshot-service.ts';
import { buildStagedContinuationArticles, type StagedContinuationDraft } from '../src/components/ContinuationStagingBanner.tsx';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

test('WholeIssueScheduleSnapshotSchema rejects invalid digests and accepts persisted snapshots from saveIssuePlan', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-schedule-snapshot-contract-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();

  const project = repository.createProject({ name: 'Snapshot Contract', publicationTitle: 'Contract Review' });
  const importedIdml = await repository.ingestBuffer(project.projectId, 'threaded-story.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const importedDocx = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(importedIdml.idmlReport && importedDocx.article);
  const story = analyzeStoryFlows(importedIdml.idmlReport).find((flow) => flow.status === 'verified-structural-chain');
  assert.ok(story);
  const snap = repository.getWorkspaceSnapshot(project.projectId)!;
  const archetype = snap.archetypes[0];
  assert.ok(archetype);

  const editedPlan: VersionedIssuePlan = {
    ...snap.issuePlans[0],
    version: snap.issuePlans[0].version + 1,
    updatedAt: '2026-12-28T00:00:00.000Z',
    targetPageBudget: 32,
    articles: [
      {
        articleId: importedDocx.article.articleId,
        position: 1,
        sectionLabel: 'İnceleme',
        archetypeCandidates: [archetype.archetypeId],
        estimatedPages: estimateHeuristicPageRange(importedDocx.article, archetype),
        targetIssueFileId: importedIdml.file.fileId,
        targetStoryId: story.storyId,
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: false,
      },
    ],
  };
  repository.saveIssuePlan(editedPlan);

  const savedSnapshot = repository.getIssuePlanScheduleSnapshot(editedPlan.planId);
  assert.ok(savedSnapshot);
  const parsed = WholeIssueScheduleSnapshotSchema.parse(savedSnapshot);
  assert.equal(parsed.schemaVersion, SCHEMA_VERSION);
  assert.equal(parsed.planId, editedPlan.planId);
  assert.equal(parsed.planVersion, editedPlan.version);

  assert.throws(() => {
    WholeIssueScheduleSnapshotSchema.parse({ ...savedSnapshot, planDigest: 'not-a-sha256' });
  });

  await releaseLeasedTestProjectRepository(repository);

  // Verify persisted workspace manifest round-trip and legacy compatibility without issuePlanScheduleSnapshots
  const manifestPath = path.join(root, 'projects-v1', 'workspace-v1.json');
  const rawManifest = await readFile(manifestPath, 'utf8');
  const validatedWithSnapshot = parseAndValidatePersistedWorkspace(rawManifest);
  assert.equal(validatedWithSnapshot.issuePlanScheduleSnapshotsByPlanId.size, 1);

  const legacyObj = JSON.parse(rawManifest) as Record<string, unknown>;
  delete legacyObj.issuePlanScheduleSnapshots;
  const validatedLegacy = parseAndValidatePersistedWorkspace(JSON.stringify(legacyObj));
  assert.equal(validatedLegacy.issuePlanScheduleSnapshotsByPlanId.size, 0);

  // Verify reloading a legacy manifest into ProjectRepository succeeds cleanly
  await writeFile(manifestPath, JSON.stringify(legacyObj), { encoding: 'utf8', mode: 0o600 });
  const reloadedRepo = await createLeasedTestProjectRepository(root);
  await reloadedRepo.ensureInitialized();
  assert.equal(reloadedRepo.getIssuePlan(editedPlan.planId)?.version, editedPlan.version);
  assert.equal(reloadedRepo.getIssuePlanScheduleSnapshot(editedPlan.planId), undefined);
  await releaseLeasedTestProjectRepository(reloadedRepo);
});

test('buildStagedContinuationArticles applies read-only page delta only to target article without mutating input', () => {
  const original = [
    {
      articleId: 'art-1',
      position: 1,
      sectionLabel: 'Dosya',
      archetypeCandidates: ['arch-1'],
      estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' as const, rationale: 'Base' },
      targetIssueFileId: 'file-1',
      targetStoryId: 'u500',
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    },
    {
      articleId: 'art-2',
      position: 2,
      sectionLabel: 'Deneme',
      archetypeCandidates: ['arch-2'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const, rationale: 'Base 2' },
      targetIssueFileId: null,
      targetStoryId: null,
      bindingStatus: 'unassigned' as const,
      locked: false,
      reviewRequired: true,
    },
  ];
  const draft: StagedContinuationDraft = {
    proposalId: 'a'.repeat(64),
    planId: 'plan-1',
    planVersion: 2,
    articleId: 'art-1',
    articleTitle: 'Makale 1',
    targetStoryId: 'u500',
    sourceFileId: 'file-1',
    pageDelta: 1,
    projectedTotalMaxPages: 6,
    targetPageBudget: 32,
    kind: 'review-required-continuation-page',
  };

  const staged = buildStagedContinuationArticles(original, draft);
  assert.equal(staged[0].estimatedPages.min, 3);
  assert.equal(staged[0].estimatedPages.max, 4);
  assert.equal(staged[1].estimatedPages.min, 1);
  assert.equal(staged[1].estimatedPages.max, 2);
  // Original array must remain unmutated
  assert.equal(original[0].estimatedPages.min, 2);
  assert.equal(original[0].estimatedPages.max, 3);
});

test('digestIssuePlanSync omits explicit undefined object properties to match JSON-persisted canonical digests', async () => {
  const planWithUndefined: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-undef',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Sayı 1',
    issueNumber: '1',
    version: 1,
    updatedAt: '2026-12-31T00:00:00.000Z',
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
    status: 'proposed',
    targetPageBudget: 16,
    articles: [
      {
        articleId: 'art-1',
        sectionId: undefined,
        sectionLabel: 'Dosya',
        position: 1,
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        archetypeCandidates: ['unassigned-archetype'],
        locked: false,
        reviewRequired: false,
        bindingStatus: 'unassigned',
      },
    ],
  };

  const jsonRoundTripped = JSON.parse(JSON.stringify(planWithUndefined)) as VersionedIssuePlan;
  assert.equal(digestIssuePlanSync(planWithUndefined), await digestIssueCompositionProposal(jsonRoundTripped));
  assert.throws(() => digestIssuePlanSync({ ...planWithUndefined, targetPageBudget: Number.NaN }), /finite/);
});
