import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Express } from 'express';

import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type LayoutArchetype,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  DesignDnaConstraintBundleSchema,
  validateDesignDnaConstraintBundle,
} from '../packages/design-dna/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import {
  isVerifiedRealProvenance,
  planWholeIssue,
  validateAndOptimizeIssueBudget,
} from '../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows } from '../packages/story-flow/src/index.ts';
import { createAppServer } from '../server.ts';
import {
  resolveProjectDesignDnaPlannerContext,
} from '../src/server/design-dna-state.ts';
import {
  IssuePlanOptimizePreviewError,
  previewIssuePlanOptimization,
} from '../src/server/issue-plan-optimizer-preview.ts';
import { StoryFlowReviewService } from '../src/server/story-flow-service.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('1. optimize-preview wires LiveDesignDnaAdapter with explicit era selection, read-only bundle SHA-256, and cross-era rejection', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-dna-preview-wiring-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({
    name: 'Multi-Era Planning Project',
    publicationTitle: 'Kültür Sanat Dergisi',
  });

  const idml = await repo.ingestBuffer(
    project.projectId,
    'minimal-valid.idml',
    await buildSyntheticIdmlBuffer('minimal-valid'),
    false
  );
  assert.ok(idml.idmlReport);

  const docx = await repo.ingestBuffer(
    project.projectId,
    'plain-article.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(docx.article);

  // Extract Era A and Era B, approving one archetype in each era
  const extractA = repo.extractDesignDna(project.projectId, {
    eraId: 'era-2025-classic',
    eraLabel: '2025 Klasik Dönem',
  });
  assert.ok(extractA.designDna.archetypes.length >= 1);
  const archEraA = extractA.designDna.archetypes[0]!;
  repo.reviewDesignDnaArchetype(project.projectId, archEraA.archetypeId, {
    decision: 'approved',
    actorId: 'editor-ayse',
    reason: 'Era A onaylandı.',
    expectedStateVersion: extractA.designDna.stateVersion,
    expectedEraId: 'era-2025-classic',
  });

  const extractB = repo.extractDesignDna(project.projectId, {
    eraId: 'era-2026-modern',
    eraLabel: '2026 Modern Dönem',
  });
  assert.ok(extractB.designDna.archetypes.length >= 1);
  const archEraB = extractB.designDna.archetypes[0]!;
  repo.reviewDesignDnaArchetype(project.projectId, archEraB.archetypeId, {
    decision: 'approved',
    actorId: 'editor-ayse',
    reason: 'Era B onaylandı.',
    expectedStateVersion: extractB.designDna.stateVersion,
    expectedEraId: 'era-2026-modern',
  });

  // Active era is now era-2026-modern
  const beforeSnapshot = repo.getWorkspaceSnapshot(project.projectId)!;
  assert.equal(beforeSnapshot.designDna?.activeEraId, 'era-2026-modern');

  const bundleA = repo.buildProjectDesignDnaBundle(project.projectId, 'era-2025-classic');
  const bundleB = repo.buildProjectDesignDnaBundle(project.projectId, 'era-2026-modern');
  assert.ok(bundleA);
  assert.ok(bundleB);
  assert.notEqual(bundleA.contentSha256, bundleB.contentSha256);

  const baseArticleItem = {
    articleId: docx.article.articleId,
    position: 1,
    sectionLabel: 'Deneme',
    archetypeCandidates: ['unassigned-archetype'],
    estimatedPages: {
      min: 1,
      max: 2,
      source: 'heuristic-unmeasured' as const,
      rationale: 'Sezgisel tahmin',
    },
    bindingStatus: 'unassigned' as const,
    locked: false,
    reviewRequired: true,
  };

  // Active era preview (no targetDesignEraId) -> uses live-bundle for era-2026-modern
  const activePreview = await previewIssuePlanOptimization(repo, project.projectId, {
    targetPageBudget: 32,
    articles: [baseArticleItem],
  });
  assert.equal(activePreview.designDnaMode, 'live-bundle');
  assert.equal(activePreview.targetDesignEraId, 'era-2026-modern');
  assert.equal(activePreview.designDnaBundleSha256, bundleB.contentSha256);
  assert.equal(activePreview.nativeLayoutVerified, false);

  // Explicit Era A preview -> uses live-bundle for era-2025-classic WITHOUT mutating activeEraId
  const eraAPreview = await previewIssuePlanOptimization(repo, project.projectId, {
    targetPageBudget: 32,
    targetDesignEraId: 'era-2025-classic',
    articles: [baseArticleItem],
  });
  assert.equal(eraAPreview.designDnaMode, 'live-bundle');
  assert.equal(eraAPreview.targetDesignEraId, 'era-2025-classic');
  assert.equal(eraAPreview.designDnaBundleSha256, bundleA.contentSha256);
  assert.equal(
    repo.getWorkspaceSnapshot(project.projectId)?.designDna?.activeEraId,
    'era-2026-modern',
    'Read-only preview must never mutate persisted activeEraId'
  );

  // Cross-era locked archetype (Era B archetype locked during Era A preview) -> CROSS_ERA_CONTAMINATION_PREVENTED
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(repo, project.projectId, {
        targetPageBudget: 32,
        targetDesignEraId: 'era-2025-classic',
        articles: [
          {
            ...baseArticleItem,
            locked: true,
            archetypeCandidates: [archEraB.archetypeId],
          },
        ],
      }),
    (err: unknown) => {
      assert.ok(err instanceof IssuePlanOptimizePreviewError);
      assert.equal(err.status, 422);
      assert.equal(err.code, 'CROSS_ERA_CONTAMINATION_PREVENTED');
      assert.match(err.message, /CROSS_ERA_CONTAMINATION_PREVENTED/);
      return true;
    }
  );

  // Unknown explicit era -> 422 DESIGN_DNA_ERA_NOT_FOUND
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(repo, project.projectId, {
        targetPageBudget: 32,
        targetDesignEraId: 'era-does-not-exist',
        articles: [baseArticleItem],
      }),
    (err: unknown) => {
      assert.ok(err instanceof IssuePlanOptimizePreviewError);
      assert.equal(err.status, 422);
      assert.equal(err.code, 'DESIGN_DNA_ERA_NOT_FOUND');
      return true;
    }
  );

  // Direct validateAndOptimizeIssueBudget with LiveDesignDnaAdapter rejects cross-era candidate archetype
  const dnaCtxA = resolveProjectDesignDnaPlannerContext(repo, project.projectId, 'era-2025-classic');
  assert.equal(dnaCtxA.mode, 'live-bundle');
  const contaminatedPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-cross-era-budget',
    projectId: project.projectId,
    publicationId: project.publicationTitle,
    issueTitle: 'Cross-Era Budget Check',
    issueNumber: '1',
    targetPageBudget: 32,
    status: 'proposed',
    version: 1,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    updatedAt: '2026-10-27T00:00:00.000Z',
    isSampleData: false,
    articles: [
      {
        ...baseArticleItem,
        archetypeCandidates: [archEraB.archetypeId],
      },
    ],
  };
  const budgetReport = validateAndOptimizeIssueBudget({
    plan: contaminatedPlan,
    placements: eraAPreview.placements,
    designDnaProvider: dnaCtxA.designDnaProvider,
    targetDesignEraId: 'era-2025-classic',
  });
  assert.ok(
    budgetReport.diagnostics.some((d) => d.code === 'CROSS_ERA_CONTAMINATION_PREVENTED'),
    `Expected CROSS_ERA_CONTAMINATION_PREVENTED diagnostic, got ${JSON.stringify(budgetReport.diagnostics)}`
  );
});

test('2. StoryFlowReviewService.recomputeWholeIssue enforces LiveDesignDnaAdapter and rejects cross-era locked archetypes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-dna-storyflow-era-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({
    name: 'Story Flow Era Enforcement',
    publicationTitle: 'Edebiyat Dergisi',
  });

  const idml = await repo.ingestBuffer(
    project.projectId,
    'threaded-story.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  assert.ok(idml.idmlReport);
  const docx = await repo.ingestBuffer(
    project.projectId,
    'plain-article.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(docx.article);

  const story = analyzeStoryFlows(idml.idmlReport).find((flow) => flow.status === 'verified-structural-chain');
  assert.ok(story);

  const extractA = repo.extractDesignDna(project.projectId, { eraId: 'era-a', eraLabel: 'Era A' });
  const archEraA = extractA.designDna.archetypes[0]!;
  repo.reviewDesignDnaArchetype(project.projectId, archEraA.archetypeId, {
    decision: 'approved',
    actorId: 'editor-ayse',
    reason: 'Era A onay',
    expectedStateVersion: extractA.designDna.stateVersion,
    expectedEraId: 'era-a',
  });

  const extractB = repo.extractDesignDna(project.projectId, { eraId: 'era-b', eraLabel: 'Era B' });
  const archEraB = extractB.designDna.archetypes[0]!;
  repo.reviewDesignDnaArchetype(project.projectId, archEraB.archetypeId, {
    decision: 'approved',
    actorId: 'editor-ayse',
    reason: 'Era B onay',
    expectedStateVersion: extractB.designDna.stateVersion,
    expectedEraId: 'era-b',
  });

  // Active era is era-b; create a plan with a locked article referencing archEraA (cross-era!)
  const crossEraPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'story-flow-cross-era-plan',
    projectId: project.projectId,
    publicationId: project.publicationTitle,
    issueTitle: 'Cross-Era Story Flow Plan',
    issueNumber: '1',
    targetPageBudget: 32,
    status: 'proposed',
    version: 1,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    updatedAt: '2026-10-27T00:00:00.000Z',
    isSampleData: false,
    articles: [
      {
        articleId: docx.article.articleId,
        position: 1,
        sectionLabel: 'Deneme',
        archetypeCandidates: [archEraA.archetypeId],
        estimatedPages: {
          min: 1,
          max: 2,
          source: 'heuristic-unmeasured',
          rationale: 'Sezgisel',
        },
        targetIssueFileId: idml.file.fileId,
        targetStoryId: story.storyId,
        bindingStatus: 'confirmed',
        locked: true,
        reviewRequired: true,
      },
    ],
  };
  repo.saveIssuePlan(crossEraPlan);

  const service = new StoryFlowReviewService(repo);
  const continuation = await service.continuation(project.projectId, {
    planId: crossEraPlan.planId,
    articleId: docx.article.articleId,
    idmlFileId: idml.file.fileId,
    storyId: story.storyId,
    expectedPlanVersion: crossEraPlan.version,
    expectedIdmlSha256: idml.file.sha256,
    expectedArticleSha256: docx.file.sha256,
    expectedPlanDigest: await digestIssueCompositionProposal(crossEraPlan),
  });

  assert.equal(continuation.result.status, 'refused');
  assert.ok(
    continuation.result.diagnostics.some((d) =>
      d.message.includes('CROSS_ERA_CONTAMINATION_PREVENTED')
    ),
    `Expected CROSS_ERA_CONTAMINATION_PREVENTED refusal diagnostic, got ${JSON.stringify(continuation.result.diagnostics)}`
  );
});

test('3. GET /api/projects/:id/design-dna/bundle returns populated, deterministically sorted roleStyleMappings validating against schema', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-dna-bundle-roles-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({
    name: 'Role Style Mapping Bundle Project',
    publicationTitle: 'Türkçe Kültür Dergisi',
  });

  await repo.ingestBuffer(
    project.projectId,
    'minimal-valid.idml',
    await buildSyntheticIdmlBuffer('minimal-valid'),
    false
  );

  const app = await createAppServer({ projectRepository: repo, dataRoot: path.join(root, 'runtime') });
  const { server, baseUrl } = await listen(app);
  t.after(
    () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  );

  const localToken = String(app.locals.localApiToken);
  const res1 = await fetch(
    `${baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/design-dna/bundle`,
    {
      headers: { Origin: baseUrl, 'X-FolioWeave-Local-Token': localToken },
    }
  );
  assert.equal(res1.status, 200);
  const bundle1 = await res1.json() as Record<string, unknown>;
  const validation = validateDesignDnaConstraintBundle(bundle1);
  assert.equal(validation.valid, true, validation.valid ? '' : validation.errors.join(' | '));

  const parsed = DesignDnaConstraintBundleSchema.parse(bundle1);
  assert.equal(parsed.calibratedNativeMeasurement, false);
  assert.ok(
    parsed.roleStyleMappings.length > 0,
    'Expected populated roleStyleMappings from IDML paragraph styles'
  );

  // Deterministic ordering and stable contentSha256 across repeated reads
  const res2 = await fetch(
    `${baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/design-dna/bundle`,
    {
      headers: { Origin: baseUrl, 'X-FolioWeave-Local-Token': localToken },
    }
  );
  assert.equal(res2.status, 200);
  const bundle2 = DesignDnaConstraintBundleSchema.parse(await res2.json());
  assert.equal(bundle2.contentSha256, parsed.contentSha256);
  assert.deepEqual(bundle2.roleStyleMappings, parsed.roleStyleMappings);
});

test('4. Sample project and unextracted project fall back cleanly to offline-fallback mode', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-dna-fallback-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();

  // Sample project
  const projects = repo.listProjects();
  const sampleProject = projects.find((p) => p.isSampleData);
  assert.ok(sampleProject, 'Expected seeded sample project');
  const sampleSnapshot = repo.getWorkspaceSnapshot(sampleProject.projectId)!;
  const samplePlan = sampleSnapshot.issuePlans[0]!;
  const samplePreview = await previewIssuePlanOptimization(repo, sampleProject.projectId, {
    planId: samplePlan.planId,
    expectedVersion: samplePlan.version,
    targetPageBudget: samplePlan.targetPageBudget,
    articles: samplePlan.articles,
  });
  assert.equal(samplePreview.designDnaMode, 'offline-fallback');
  assert.equal(samplePreview.targetDesignEraId, null);
  assert.equal(samplePreview.designDnaBundleSha256, null);
  assert.equal(samplePreview.nativeLayoutVerified, false);

  // Non-sample project with DOCX only (no extracted IDML / Design DNA)
  const freshProject = repo.createProject({
    name: 'No IDML Yet',
    publicationTitle: 'Yeni Dergi',
  });
  const docx = await repo.ingestBuffer(
    freshProject.projectId,
    'plain-article.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(docx.article);
  const unextractedPreview = await previewIssuePlanOptimization(repo, freshProject.projectId, {
    targetPageBudget: 24,
    articles: [
      {
        articleId: docx.article.articleId,
        position: 1,
        sectionLabel: 'Genel',
        archetypeCandidates: ['unassigned-archetype'],
        estimatedPages: {
          min: 1,
          max: 2,
          source: 'heuristic-unmeasured',
          rationale: 'Sezgisel',
        },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
  });
  assert.equal(unextractedPreview.designDnaMode, 'offline-fallback');
  assert.equal(unextractedPreview.targetDesignEraId, null);
  assert.equal(unextractedPreview.designDnaBundleSha256, null);
});

test('5. planWholeIssue fallback respects approvedFallbackArchetypesOnly and marks unapproved drafts honestly', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-dna-fallback-safe-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Fallback Guard', publicationTitle: 'Test' });
  const docx = await repo.ingestBuffer(
    project.projectId,
    'plain-article.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(docx.article);

  const unapprovedArch: LayoutArchetype = {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: 'arch-unapproved-draft',
    label: 'Onaysız Taslak Arketip',
    description: 'Onaysız aday',
    sourceEvidence: [{ issueId: 'issue-1', pageIndex: 1, sourceFileHash: 'a'.repeat(64) }],
    contentRole: docx.article.editorialType,
    expectedSlots: ['headline', 'body'],
    hardConstraints: [],
    softConstraints: [],
    adjustableGeometry: true,
    confidence: null,
    status: 'inferred-candidate',
  };

  // When approvedFallbackArchetypesOnly=true, unapproved candidate is excluded -> unassigned
  const strictResult = planWholeIssue({
    planId: 'plan-strict-fallback',
    projectId: project.projectId,
    publicationId: 'Test',
    issueTitle: 'Test',
    issueNumber: '1',
    targetPageBudget: 16,
    articles: [docx.article],
    fallbackArchetypes: [unapprovedArch],
    approvedFallbackArchetypesOnly: true,
  });
  assert.deepEqual(strictResult.placements[0]?.archetypeCandidates, ['unassigned-archetype']);
  assert.equal(strictResult.placements[0]?.bindingStatus, 'unassigned');

  // When approvedFallbackArchetypesOnly is omitted, unapproved draft is clearly labeled
  const draftResult = planWholeIssue({
    planId: 'plan-draft-fallback',
    projectId: project.projectId,
    publicationId: 'Test',
    issueTitle: 'Test',
    issueNumber: '1',
    targetPageBudget: 16,
    articles: [docx.article],
    fallbackArchetypes: [unapprovedArch],
  });
  assert.deepEqual(draftResult.placements[0]?.archetypeCandidates, ['arch-unapproved-draft']);
  assert.equal(draftResult.placements[0]?.bindingStatus, 'inferred');
  assert.match(draftResult.placements[0]?.notes ?? '', /Onaysız sezgisel yedek taslak/);
  assert.equal(isVerifiedRealProvenance(), false);
});
