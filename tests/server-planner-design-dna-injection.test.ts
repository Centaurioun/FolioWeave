import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import {
  validateDesignDnaConstraintBundle,
} from '../packages/design-dna/src/index.ts';
import {
  LiveDesignDnaAdapter,
  isVerifiedRealProvenance,
} from '../packages/issue-planner/src/design-dna-adapter.ts';
import {
  UNASSIGNED_ARCHETYPE_ID,
  estimateHeuristicPageRange,
} from '../packages/issue-planner/src/index.ts';
import {
  createProjectDesignDnaPlanningContext,
} from '../src/server/design-dna-state.ts';
import {
  IssuePlanOptimizePreviewError,
  previewIssuePlanOptimization,
} from '../src/server/issue-plan-optimizer-preview.ts';
import { StoryFlowReviewService } from '../src/server/story-flow-service.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

test('1. createProjectDesignDnaPlanningContext returns null for missing bundles and a read-only LiveDesignDnaAdapter for valid bundles', async () => {
  assert.equal(createProjectDesignDnaPlanningContext(null), null);
  assert.equal(createProjectDesignDnaPlanningContext(undefined), null);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-plan-ctx-'));
  const repo = await createLeasedTestProjectRepository(tmpDir);
  try {
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Design DNA Context Project',
      publicationTitle: 'FolioWeave Context Test',
    });
    await repo.ingestBuffer(
      project.projectId,
      'minimal-valid.idml',
      await buildSyntheticIdmlBuffer('minimal-valid'),
      false
    );

    const summaryBefore = repo.getDesignDnaSummary(project.projectId);
    assert.ok(summaryBefore);

    const bundle = repo.buildProjectDesignDnaBundle(project.projectId);
    assert.ok(bundle);
    assert.equal(bundle.calibratedNativeMeasurement, false);
    assert.equal(validateDesignDnaConstraintBundle(bundle).valid, true);

    const ctx = createProjectDesignDnaPlanningContext(bundle);
    assert.ok(ctx);
    assert.ok(ctx.designDnaProvider instanceof LiveDesignDnaAdapter);
    assert.equal(ctx.designDnaProvider.isAvailable(), true);
    assert.equal(ctx.targetDesignEraId, bundle.designEraId);
    assert.equal(isVerifiedRealProvenance(), false);

    // Read-only invariant: stateVersion and activeEraId must never mutate
    const summaryAfter = repo.getDesignDnaSummary(project.projectId);
    assert.equal(summaryAfter?.stateVersion, summaryBefore.stateVersion);
    assert.equal(summaryAfter?.activeEraId, summaryBefore.activeEraId);
  } finally {
    await releaseLeasedTestProjectRepository(repo);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('2. buildProjectDesignDnaBundle populates era-scoped roleStyleMappings (including Turkish styles) and passes bundle validation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-role-styles-'));
  const repo = await createLeasedTestProjectRepository(tmpDir);
  try {
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Role Style Mapping Project',
      publicationTitle: 'FolioWeave Style Map',
    });
    await repo.ingestBuffer(
      project.projectId,
      'minimal-valid.idml',
      await buildSyntheticIdmlBuffer('minimal-valid'),
      false
    );

    const bundle = repo.buildProjectDesignDnaBundle(project.projectId);
    assert.ok(bundle);
    const validated = validateDesignDnaConstraintBundle(bundle);
    assert.equal(validated.valid, true);
    assert.ok(
      bundle.roleStyleMappings.length > 0,
      'Expected non-empty roleStyleMappings derived from project IDML style definitions'
    );

    const roles = new Set(bundle.roleStyleMappings.map((m) => m.role));
    assert.ok(roles.has('headline'), `Expected headline mapping in ${JSON.stringify(bundle.roleStyleMappings)}`);
    assert.ok(roles.has('body'), `Expected body mapping in ${JSON.stringify(bundle.roleStyleMappings)}`);
    for (const mapping of bundle.roleStyleMappings) {
      assert.ok(mapping.paragraphStyleId && mapping.paragraphStyleId.length > 0);
    }
  } finally {
    await releaseLeasedTestProjectRepository(repo);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('3. previewIssuePlanOptimization enforces LiveDesignDnaAdapter era barriers, blocks cross-era and rejected archetypes, and remains read-only', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-opt-preview-'));
  const repo = await createLeasedTestProjectRepository(tmpDir);
  try {
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Multi-Era Optimizer Preview Project',
      publicationTitle: 'FolioWeave Multi-Era',
    });

    await repo.ingestBuffer(
      project.projectId,
      'issue-era-1.idml',
      await buildSyntheticIdmlBuffer('minimal-valid'),
      false
    );
    await repo.ingestBuffer(
      project.projectId,
      'article-1.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false
    );

    // Extract era-1 and then era-2 so project has two distinct eras
    const era1 = repo.extractDesignDna(project.projectId, {
      eraId: 'era-2025-legacy',
      eraLabel: '2025 Eski Dönem',
    });
    const legacyArchId = era1.designDna.archetypes[0]!.archetypeId;
    assert.ok(legacyArchId);

    const era2 = repo.extractDesignDna(project.projectId, {
      eraId: 'era-2026-current',
      eraLabel: '2026 Güncel Dönem',
    });
    const currentArchId = era2.designDna.archetypes[0]!.archetypeId;
    assert.ok(currentArchId);
    assert.notEqual(legacyArchId, currentArchId);

    const snapshot = repo.getWorkspaceSnapshot(project.projectId)!;
    const article = snapshot.articles[0]!;
    const versionBefore = repo.getDesignDnaSummary(project.projectId)!.stateVersion;

    // 3a. Valid preview on active era succeeds with uncalibrated heuristic flags and never mutates state
    const validPreview = await previewIssuePlanOptimization(repo, project.projectId, {
      targetPageBudget: 16,
      articles: [
        {
          articleId: article.articleId,
          position: 1,
          sectionLabel: 'Deneme',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ],
    });
    assert.equal(validPreview.dryRun, true);
    assert.equal(validPreview.nativeLayoutVerified, false);
    assert.equal(validPreview.budgetReport.nativeLayoutVerified, false);
    assert.equal(repo.getDesignDnaSummary(project.projectId)!.stateVersion, versionBefore);
    assert.equal(repo.getDesignDnaSummary(project.projectId)!.activeEraId, 'era-2026-current');

    // 3b. Cross-era candidate archetype triggers CROSS_ERA_CONTAMINATION_PREVENTED
    await assert.rejects(
      () =>
        previewIssuePlanOptimization(repo, project.projectId, {
          targetPageBudget: 16,
          articles: [
            {
              articleId: article.articleId,
              position: 1,
              sectionLabel: 'Deneme',
              archetypeCandidates: [legacyArchId],
              estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
              bindingStatus: 'inferred',
              locked: false,
              reviewRequired: true,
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

    // 3c. Cross-era locked archetype triggers CROSS_ERA_CONTAMINATION_PREVENTED
    await assert.rejects(
      () =>
        previewIssuePlanOptimization(repo, project.projectId, {
          targetPageBudget: 16,
          articles: [
            {
              articleId: article.articleId,
              position: 1,
              sectionLabel: 'Deneme',
              archetypeCandidates: [legacyArchId],
              estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
              bindingStatus: 'inferred',
              locked: true,
              reviewRequired: true,
            },
          ],
        }),
      (err: unknown) => {
        assert.ok(err instanceof IssuePlanOptimizePreviewError);
        assert.equal(err.status, 422);
        assert.equal(err.code, 'CROSS_ERA_CONTAMINATION_PREVENTED');
        return true;
      }
    );

    // 3d. Rejecting the active-era archetype and locking it triggers MISSING_OR_UNSUPPORTED_ARCHETYPE
    repo.reviewDesignDnaArchetype(project.projectId, currentArchId, {
      decision: 'rejected',
      actorId: 'editor-test',
      reason: 'Bu sayı için reddedildi.',
      expectedEraId: 'era-2026-current',
      expectedStateVersion: versionBefore,
    });

    await assert.rejects(
      () =>
        previewIssuePlanOptimization(repo, project.projectId, {
          targetPageBudget: 16,
          articles: [
            {
              articleId: article.articleId,
              position: 1,
              sectionLabel: 'Deneme',
              archetypeCandidates: [currentArchId],
              estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
              bindingStatus: 'inferred',
              locked: true,
              reviewRequired: true,
            },
          ],
        }),
      (err: unknown) => {
        assert.ok(err instanceof IssuePlanOptimizePreviewError);
        assert.equal(err.status, 422);
        assert.match(err.message, /MISSING_OR_UNSUPPORTED_ARCHETYPE/);
        return true;
      }
    );
  } finally {
    await releaseLeasedTestProjectRepository(repo);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('4. StoryFlowReviewService.recomputeWholeIssue injects LiveDesignDnaAdapter and rejects cross-era archetypes with CROSS_ERA_CONTAMINATION_PREVENTED', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-storyflow-era-'));
  const repo = await createLeasedTestProjectRepository(tmpDir);
  try {
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Story Flow Multi-Era Project',
      publicationTitle: 'FolioWeave Story Flow Era',
    });

    const idmlIngest = await repo.ingestBuffer(
      project.projectId,
      'two-stories-with-orphan.idml',
      await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
      false
    );
    await repo.ingestBuffer(
      project.projectId,
      'simple-article.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false
    );

    const era1 = repo.extractDesignDna(project.projectId, {
      eraId: 'era-2025-old',
      eraLabel: '2025 Eski',
    });
    const oldArchId = era1.designDna.archetypes[0]!.archetypeId;

    repo.extractDesignDna(project.projectId, {
      eraId: 'era-2026-active',
      eraLabel: '2026 Aktif',
    });

    const snapshot = repo.getWorkspaceSnapshot(project.projectId)!;
    const article = snapshot.articles[0]!;
    const initialPlan = snapshot.issuePlans[0]!;

    // Save plan referencing cross-era archetype from era-2025-old while active era is era-2026-active
    repo.saveIssuePlan({
      ...initialPlan,
      version: initialPlan.version + 1,
      articles: [
        {
          articleId: article.articleId,
          position: 1,
          sectionLabel: 'Deneme & İnceleme',
          archetypeCandidates: [oldArchId],
          estimatedPages: estimateHeuristicPageRange(article),
          targetIssueFileId: idmlIngest.file.fileId,
          targetStoryId: 'u310',
          bindingStatus: 'confirmed',
          locked: true,
          reviewRequired: true,
        },
      ],
    });

    const savedPlan = repo.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
    const storyFlow = new StoryFlowReviewService(repo);
    const analysis = await storyFlow.analyze(project.projectId, {
      planId: savedPlan.planId,
      articleId: article.articleId,
      idmlFileId: idmlIngest.file.fileId,
      storyId: 'u310',
      expectedPlanVersion: savedPlan.version,
      expectedIdmlSha256: idmlIngest.file.sha256,
      expectedArticleSha256: article.sourceSha256,
    });

    const continuation = await storyFlow.continuation(project.projectId, {
      planId: savedPlan.planId,
      articleId: article.articleId,
      idmlFileId: idmlIngest.file.fileId,
      storyId: 'u310',
      expectedPlanVersion: savedPlan.version,
      expectedIdmlSha256: idmlIngest.file.sha256,
      expectedArticleSha256: article.sourceSha256,
      expectedPlanDigest: analysis.planDigest,
    });

    assert.equal(continuation.result.status, 'refused');
    assert.ok(
      continuation.result.diagnostics.some((d) =>
        d.message.includes('CROSS_ERA_CONTAMINATION_PREVENTED')
      ),
      `Expected CROSS_ERA_CONTAMINATION_PREVENTED diagnostic, got ${JSON.stringify(continuation.result.diagnostics)}`
    );
  } finally {
    await releaseLeasedTestProjectRepository(repo);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('5. Sample projects and non-sample projects without Design DNA extraction fall back cleanly to fallbackArchetypes', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-fallback-'));
  const repo = await createLeasedTestProjectRepository(tmpDir);
  try {
    await repo.ensureInitialized();

    // 5a. Sample project has null Design DNA bundle and succeeds via fallbackArchetypes
    const sampleProject = repo.listProjects().find((p) => p.isSampleData);
    assert.ok(sampleProject, 'Expected seeded sample project');
    assert.equal(repo.buildProjectDesignDnaBundle(sampleProject.projectId), null);

    const sampleSnapshot = repo.getWorkspaceSnapshot(sampleProject.projectId)!;
    const samplePlan = sampleSnapshot.issuePlans[0]!;
    const samplePreview = await previewIssuePlanOptimization(repo, sampleProject.projectId, {
      planId: samplePlan.planId,
      expectedVersion: samplePlan.version,
      targetPageBudget: samplePlan.targetPageBudget,
      articles: samplePlan.articles,
      ...(samplePlan.sectionConstraints ? { sectionConstraints: samplePlan.sectionConstraints } : {}),
    });
    assert.equal(samplePreview.dryRun, true);
    assert.equal(samplePreview.nativeLayoutVerified, false);
    assert.equal(samplePreview.placements.length, samplePlan.articles.length);

    // 5b. Non-sample project with DOCX only (zero IDML reports) has null bundle and succeeds via fallbackArchetypes
    const emptyDnaProject = repo.createProject({
      name: 'No IDML Project',
      publicationTitle: 'FolioWeave No IDML',
    });
    await repo.ingestBuffer(
      emptyDnaProject.projectId,
      'simple-article.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false
    );
    assert.equal(repo.buildProjectDesignDnaBundle(emptyDnaProject.projectId), null);

    const noIdmlSnapshot = repo.getWorkspaceSnapshot(emptyDnaProject.projectId)!;
    const noIdmlArticle = noIdmlSnapshot.articles[0]!;
    const noIdmlPreview = await previewIssuePlanOptimization(repo, emptyDnaProject.projectId, {
      targetPageBudget: 16,
      articles: [
        {
          articleId: noIdmlArticle.articleId,
          position: 1,
          sectionLabel: 'Deneme',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ],
    });
    assert.equal(noIdmlPreview.dryRun, true);
    assert.equal(noIdmlPreview.placements.length, 1);
  } finally {
    await releaseLeasedTestProjectRepository(repo);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('6. StoryFlowReviewService.continuation accepts unlocked active-era extracted archetypes and refuses rejected ones', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-storyflow-active-'));
  const repo = await createLeasedTestProjectRepository(tmpDir);
  try {
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Story Flow Active-Era Reconciliation Project',
      publicationTitle: 'FolioWeave Story Flow Active',
    });

    const idmlIngest = await repo.ingestBuffer(
      project.projectId,
      'two-stories-with-orphan.idml',
      await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
      false
    );
    await repo.ingestBuffer(
      project.projectId,
      'simple-article.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false
    );

    const snapshot = repo.getWorkspaceSnapshot(project.projectId)!;
    const article = snapshot.articles[0]!;
    const activeArchetype = snapshot.archetypes[0]!;
    const initialPlan = snapshot.issuePlans[0]!;

    repo.saveIssuePlan({
      ...initialPlan,
      version: initialPlan.version + 1,
      articles: [
        {
          articleId: article.articleId,
          position: 1,
          sectionLabel: 'Deneme & İnceleme',
          archetypeCandidates: [activeArchetype.archetypeId],
          estimatedPages: estimateHeuristicPageRange(article, activeArchetype),
          targetIssueFileId: idmlIngest.file.fileId,
          targetStoryId: 'u310',
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: true,
        },
      ],
    });

    const savedPlan = repo.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
    const storyFlow = new StoryFlowReviewService(repo);
    const analysis = await storyFlow.analyze(project.projectId, {
      planId: savedPlan.planId,
      articleId: article.articleId,
      idmlFileId: idmlIngest.file.fileId,
      storyId: 'u310',
      expectedPlanVersion: savedPlan.version,
      expectedIdmlSha256: idmlIngest.file.sha256,
      expectedArticleSha256: article.sourceSha256,
    });

    const validContinuation = await storyFlow.continuation(project.projectId, {
      planId: savedPlan.planId,
      articleId: article.articleId,
      idmlFileId: idmlIngest.file.fileId,
      storyId: 'u310',
      expectedPlanVersion: savedPlan.version,
      expectedIdmlSha256: idmlIngest.file.sha256,
      expectedArticleSha256: article.sourceSha256,
      expectedPlanDigest: analysis.planDigest,
    });

    assert.equal(validContinuation.result.status, 'proposed');
    assert.ok(validContinuation.result.alternatives.length >= 2);
    assert.equal(validContinuation.result.nativeLayoutVerified, false);

    // Rejecting the active-era archetype must now refuse continuation even for an unlocked article
    const summary = repo.getDesignDnaSummary(project.projectId)!;
    repo.reviewDesignDnaArchetype(project.projectId, activeArchetype.archetypeId, {
      decision: 'rejected',
      actorId: 'editor-test',
      reason: 'Bu sayı için reddedildi.',
      expectedEraId: summary.activeEraId,
      expectedStateVersion: summary.stateVersion,
    });

    const rejectedContinuation = await storyFlow.continuation(project.projectId, {
      planId: savedPlan.planId,
      articleId: article.articleId,
      idmlFileId: idmlIngest.file.fileId,
      storyId: 'u310',
      expectedPlanVersion: savedPlan.version,
      expectedIdmlSha256: idmlIngest.file.sha256,
      expectedArticleSha256: article.sourceSha256,
      expectedPlanDigest: analysis.planDigest,
    });

    assert.equal(rejectedContinuation.result.status, 'refused');
    assert.ok(
      rejectedContinuation.result.diagnostics.some((d) =>
        d.message.includes('MISSING_OR_UNSUPPORTED_ARCHETYPE')
      ),
      `Expected MISSING_OR_UNSUPPORTED_ARCHETYPE diagnostic, got ${JSON.stringify(rejectedContinuation.result.diagnostics)}`
    );
  } finally {
    await releaseLeasedTestProjectRepository(repo);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
