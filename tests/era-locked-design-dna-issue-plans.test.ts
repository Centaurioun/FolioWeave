import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  SCHEMA_VERSION,
  VersionedIssuePlanSchema,
  digestIssueCompositionProposal,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import {
  LiveDesignDnaAdapter,
  UNASSIGNED_ARCHETYPE_ID,
  buildSyntheticTwentyArticleCorpus,
  isVerifiedRealProvenance,
  planWholeIssue,
} from '../packages/issue-planner/src/index.ts';
import { createAppServer } from '../server.ts';
import {
  createLocalBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';
import {
  deriveDesignDnaRoleStyleMappings,
  resolveProjectDesignDnaPlannerContext,
} from '../src/server/design-dna-state.ts';
import {
  IssuePlanOptimizePreviewError,
  previewIssuePlanOptimization,
} from '../src/server/issue-plan-optimizer-preview.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { StoryFlowReviewService } from '../src/server/story-flow-service.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-era-locked-plan-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('1. VersionedIssuePlanSchema preserves legacy backward compatibility and enforces era-digest invariant', () => {
  const legacyPlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-legacy-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Eski Sayı',
    issueNumber: '12',
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 48,
    articles: [],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
  };
  const parsedLegacy = VersionedIssuePlanSchema.parse(legacyPlan);
  assert.equal(parsedLegacy.targetDesignEraId, undefined);
  assert.equal(parsedLegacy.designDnaBundleSha256, undefined);
  assert.equal(parsedLegacy.designDnaPolicy, undefined);

  const eraBoundPlan = {
    ...legacyPlan,
    planId: 'plan-era-1',
    targetDesignEraId: 'era-2026',
    designDnaBundleSha256: 'a'.repeat(64),
    designDnaPolicy: 'strict-approved-only',
  };
  const parsedBound = VersionedIssuePlanSchema.parse(eraBoundPlan);
  assert.equal(parsedBound.targetDesignEraId, 'era-2026');
  assert.equal(parsedBound.designDnaBundleSha256, 'a'.repeat(64));
  assert.equal(parsedBound.designDnaPolicy, 'strict-approved-only');

  const orphanDigest = VersionedIssuePlanSchema.safeParse({
    ...legacyPlan,
    designDnaBundleSha256: 'b'.repeat(64),
  });
  assert.equal(orphanDigest.success, false);
  assert.ok(
    orphanDigest.error.issues.some((i) => i.message === 'DESIGN_DNA_ERA_REQUIRED_WITH_BUNDLE_SHA256')
  );
});

test('2. buildProjectDesignDnaConstraintBundle populates deterministic roleStyleMappings (tr-TR) and digest changes on rule review', async () => {
  await withTempDir(async (dir) => {
    const repository = await createLeasedTestProjectRepository(dir);
    await repository.ensureInitialized();
    const project = repository.createProject({
      name: 'Dergi DNA Test',
      publicationTitle: 'Kültür Sanat Dergisi',
    });
    const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
    await repository.ingestBuffer(project.projectId, 'sayi-01.idml', idmlBuf, false);

    const bundleBefore = repository.buildProjectDesignDnaBundle(project.projectId);
    assert.ok(bundleBefore);
    assert.equal(bundleBefore.calibratedNativeMeasurement, false);
    assert.equal(isVerifiedRealProvenance(), false);
    assert.ok(Array.isArray(bundleBefore.roleStyleMappings));

    // Verify Turkish tr-TR style classification determinism directly
    const turkishMappings = deriveDesignDnaRoleStyleMappings([
      {
        ...bundleBefore.archetypes[0]!,
        typography: {
          ...bundleBefore.archetypes[0]!.typography,
          appliedParagraphStyles: ['İÇERİK_BAŞLIK', 'Gövde Metin', 'ALINTI_KUTUSU', 'Altbaşlık'],
        },
      },
    ]);
    const byRole = new Map(turkishMappings.map((m) => [m.role, m.paragraphStyleId]));
    assert.equal(byRole.get('headline'), 'İÇERİK_BAŞLIK');
    assert.equal(byRole.get('body'), 'Gövde Metin');
    assert.equal(byRole.get('pullQuote'), 'ALINTI_KUTUSU');
    assert.equal(byRole.get('subtitle'), 'Altbaşlık');

    // Approving a rule mutates the bundle digest deterministically
    const summary = repository.getDesignDnaSummary(project.projectId);
    assert.ok(summary && summary.rules.length > 0);
    repository.reviewDesignDnaRule(project.projectId, summary.rules[0]!.ruleId, {
      decision: 'approved',
      actorId: 'editor-1',
      reason: 'Kural onaylandı',
      expectedEraId: summary.activeEraId,
      expectedStateVersion: summary.stateVersion,
    });

    const bundleAfter = repository.buildProjectDesignDnaBundle(project.projectId);
    assert.ok(bundleAfter);
    assert.notEqual(bundleAfter.contentSha256, bundleBefore.contentSha256);
  });
});

test('3. planWholeIssue enforces designDnaPolicy (strict-approved-only vs allow-inferred-review)', () => {
  const articles = buildSyntheticTwentyArticleCorpus()
    .filter((a) => a.editorialType === 'essay')
    .slice(0, 2);
  assert.ok(articles.length > 0);
  const eraId = 'era-2026-policy';
  const digest = 'c'.repeat(64);

  const inferredArchetype = {
    archetypeId: 'arch-inferred-essay',
    designEraId: eraId,
    label: 'Çıkarımlı Deneme',
    pageCount: 2,
    contentRole: 'essay' as const,
    grid: { columnCount: 2 },
    hardConstraints: { minWords: 100, maxWords: 5000, minImages: 0, maxImages: 5, supportsTables: true, supportsFootnotes: true },
    softConstraints: { optimalWords: 800 },
    provenance: {
      issueId: 'issue-1',
      sourceSha256: '1'.repeat(64),
      reviewLifecycleStatus: 'inferred' as const,
    },
    calibratedNativeMeasurement: false as const,
  };

  const approvedArchetype = {
    ...inferredArchetype,
    archetypeId: 'arch-approved-essay',
    label: 'Onaylı Deneme',
    provenance: {
      issueId: 'issue-1',
      sourceSha256: '1'.repeat(64),
      reviewLifecycleStatus: 'approved' as const,
    },
  };

  const inferredOnlyAdapter = new LiveDesignDnaAdapter({
    archetypes: [inferredArchetype],
  });

  // allow-inferred-review admits inferred candidate with reviewRequired: true
  const allowResult = planWholeIssue({
    planId: 'plan-allow',
    projectId: 'proj-policy',
    publicationId: 'pub-policy',
    issueTitle: 'Politika Testi',
    issueNumber: '1',
    targetPageBudget: 16,
    articles,
    designDnaProvider: inferredOnlyAdapter,
    targetDesignEraId: eraId,
    designDnaBundleSha256: digest,
    designDnaPolicy: 'allow-inferred-review',
  });
  assert.equal(allowResult.plan.targetDesignEraId, eraId);
  assert.equal(allowResult.plan.designDnaBundleSha256, digest);
  assert.equal(allowResult.plan.designDnaPolicy, 'allow-inferred-review');
  assert.ok(allowResult.placements.some((p) => p.archetypeCandidates.includes('arch-inferred-essay')));
  assert.ok(allowResult.placements.every((p) => p.reviewRequired === true));

  // strict-approved-only rejects unapproved candidates and flags STRICT_APPROVED_ARCHETYPE_REQUIRED
  const strictResult = planWholeIssue({
    planId: 'plan-strict',
    projectId: 'proj-policy',
    publicationId: 'pub-policy',
    issueTitle: 'Katı Politika Testi',
    issueNumber: '1',
    targetPageBudget: 16,
    articles,
    designDnaProvider: inferredOnlyAdapter,
    targetDesignEraId: eraId,
    designDnaBundleSha256: digest,
    designDnaPolicy: 'strict-approved-only',
  });
  assert.equal(strictResult.plan.designDnaPolicy, 'strict-approved-only');
  assert.ok(strictResult.placements.every((p) => p.archetypeCandidates[0] === UNASSIGNED_ARCHETYPE_ID));
  assert.ok(
    strictResult.placements.some((p) =>
      p.noMatchDiagnostics.some((d) => d.code === 'STRICT_APPROVED_ARCHETYPE_REQUIRED')
    )
  );

  // strict-approved-only throws on locked unapproved archetype
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'plan-strict-locked',
        projectId: 'proj-policy',
        publicationId: 'pub-policy',
        issueTitle: 'Katı Kilit Testi',
        issueNumber: '1',
        targetPageBudget: 16,
        articles,
        designDnaProvider: inferredOnlyAdapter,
        targetDesignEraId: eraId,
        designDnaPolicy: 'strict-approved-only',
        lockedArticles: [{ articleId: articles[0]!.articleId, lockedArchetypeId: 'arch-inferred-essay' }],
      }),
    /STRICT_APPROVED_ARCHETYPE_REQUIRED/
  );

  // strict-approved-only admits approved archetype cleanly
  const mixedAdapter = new LiveDesignDnaAdapter({
    archetypes: [inferredArchetype, approvedArchetype],
  });
  const strictApprovedResult = planWholeIssue({
    planId: 'plan-strict-ok',
    projectId: 'proj-policy',
    publicationId: 'pub-policy',
    issueTitle: 'Onaylı Politika Testi',
    issueNumber: '1',
    targetPageBudget: 16,
    articles,
    designDnaProvider: mixedAdapter,
    targetDesignEraId: eraId,
    designDnaPolicy: 'strict-approved-only',
  });
  assert.ok(
    strictApprovedResult.placements.some((p) => p.archetypeCandidates.includes('arch-approved-essay'))
  );
  assert.ok(
    strictApprovedResult.placements.every((p) => !p.archetypeCandidates.includes('arch-inferred-essay'))
  );
});

test('4. HTTP POST/PATCH /api/issue-plans, previewIssuePlanOptimization, and StoryFlowReviewService enforce era lock, drift detection, cross-era isolation, and explicit re-bind', async () => {
  await withTempDir(async (dir) => {
    const repository = await createLeasedTestProjectRepository(dir);
    await repository.ensureInitialized();
    const app = await createAppServer({
      projectRepository: repository,
      dataRoot: path.join(dir, 'runtime'),
    });
    const localToken = String(app.locals.localApiToken);
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localToken,
    };

    try {
      const project = repository.createProject({
        name: 'Dönem Kilitli Dergi',
        publicationTitle: 'Dönem Dergisi',
      });
      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
      const idmlIngest = await repository.ingestBuffer(project.projectId, 'era-2026.idml', idmlBuf, false);
      const docxBuf = await buildSyntheticDocxBuffer('plain-article');
      const docxIngest = await repository.ingestBuffer(project.projectId, 'makale-1.docx', docxBuf, false);
      assert.ok(idmlIngest.idmlReport);
      assert.ok(docxIngest.article);

      // Extract two distinct eras: era-2024 and era-2026
      repository.extractDesignDna(project.projectId, { eraId: 'era-2024', eraLabel: '2024 Dönemi' });
      const era2024Summary = repository.getDesignDnaSummary(project.projectId, 'era-2024')!;
      const era2024ArchId = era2024Summary.archetypes[0]!.archetypeId;

      repository.extractDesignDna(project.projectId, { eraId: 'era-2026', eraLabel: '2026 Dönemi' });
      const era2026Bundle = repository.buildProjectDesignDnaBundle(project.projectId, 'era-2026')!;
      const era2026Summary = repository.getDesignDnaSummary(project.projectId, 'era-2026')!;
      const era2026ArchId = era2026Summary.archetypes[0]!.archetypeId;

      // Approve era-2026 archetype so it can be used cleanly
      repository.reviewDesignDnaArchetype(project.projectId, era2026ArchId, {
        decision: 'approved',
        actorId: 'editor-1',
        reason: '2026 arketipi onaylandı',
        expectedEraId: 'era-2026',
        expectedStateVersion: era2026Summary.stateVersion,
      });
      const era2026BundleApproved = repository.buildProjectDesignDnaBundle(project.projectId, 'era-2026')!;
      const activeStoryId = idmlIngest.idmlReport.stories.find((s) => s.isActive)!.storyId;

      // 4a. POST /api/issue-plans binds targetDesignEraId and designDnaBundleSha256
      const createRes = await fetch(`${baseUrl}/api/issue-plans`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: project.projectId,
          issueTitle: '2026 Bahar Sayısı',
          issueNumber: '42',
          targetPageBudget: 32,
          targetDesignEraId: 'era-2026',
          designDnaPolicy: 'allow-inferred-review',
          articles: [
            {
              articleId: docxIngest.article.articleId,
              position: 1,
              sectionLabel: 'Deneme',
              archetypeCandidates: [era2026ArchId],
              estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured', rationale: 'Sezgisel' },
              targetIssueFileId: idmlIngest.file.fileId,
              targetStoryId: activeStoryId,
              bindingStatus: 'confirmed',
              locked: false,
              reviewRequired: true,
            },
          ],
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { plan: import('../packages/contracts/src/index.ts').VersionedIssuePlan };
      assert.equal(created.plan.targetDesignEraId, 'era-2026');
      assert.equal(created.plan.designDnaBundleSha256, era2026BundleApproved.contentSha256);
      assert.equal(created.plan.designDnaPolicy, 'allow-inferred-review');

      // 4b. Cross-era archetype assignment fails closed on PATCH with CROSS_ERA_CONTAMINATION_PREVENTED
      const crossEraPatch = await fetch(`${baseUrl}/api/issue-plans/${created.plan.planId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          expectedVersion: created.plan.version,
          articles: [
            {
              ...created.plan.articles[0]!,
              archetypeCandidates: [era2024ArchId],
            },
          ],
        }),
      });
      assert.equal(crossEraPatch.status, 422);
      const crossEraBody = (await crossEraPatch.json()) as { error: string };
      assert.match(crossEraBody.error, /CROSS_ERA_CONTAMINATION_PREVENTED/);

      // 4c. Cross-era archetype fails closed on previewIssuePlanOptimization
      await assert.rejects(
        () =>
          previewIssuePlanOptimization(repository, project.projectId, {
            planId: created.plan.planId,
            expectedVersion: created.plan.version,
            targetPageBudget: 32,
            articles: [
              {
                ...created.plan.articles[0]!,
                archetypeCandidates: [era2024ArchId],
              },
            ],
          }),
        (err: unknown) =>
          err instanceof IssuePlanOptimizePreviewError &&
          err.status === 422 &&
          err.code === 'CROSS_ERA_CONTAMINATION_PREVENTED'
      );

      // 4d. Preview succeeds while digest matches and reports bound Design DNA context
      const okPreview = await previewIssuePlanOptimization(repository, project.projectId, {
        planId: created.plan.planId,
        expectedVersion: created.plan.version,
        targetPageBudget: 32,
        articles: created.plan.articles,
      });
      assert.equal(okPreview.nativeLayoutVerified, false);
      assert.equal(okPreview.designDnaBinding?.status, 'bound');
      assert.equal(okPreview.designDnaBinding?.targetDesignEraId, 'era-2026');
      assert.equal(okPreview.designDnaBinding?.designDnaBundleSha256, era2026BundleApproved.contentSha256);

      // 4e. Mutate a Design DNA rule in era-2026 -> bundle digest drifts!
      const latestSummary = repository.getDesignDnaSummary(project.projectId, 'era-2026')!;
      repository.reviewDesignDnaRule(project.projectId, latestSummary.rules[0]!.ruleId, {
        decision: 'approved',
        actorId: 'editor-1',
        reason: 'Kural değişikliği ile sapma testi',
        expectedEraId: 'era-2026',
        expectedStateVersion: latestSummary.stateVersion,
      });
      const driftedBundle = repository.buildProjectDesignDnaBundle(project.projectId, 'era-2026')!;
      assert.notEqual(driftedBundle.contentSha256, created.plan.designDnaBundleSha256);

      // Normal PATCH must fail closed with 409 DESIGN_DNA_BUNDLE_DIGEST_DRIFT
      const driftPatch = await fetch(`${baseUrl}/api/issue-plans/${created.plan.planId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          expectedVersion: created.plan.version,
          issueTitle: 'Sapma Altında Güncelleme',
        }),
      });
      assert.equal(driftPatch.status, 409);
      const driftPatchBody = (await driftPatch.json()) as { error: string };
      assert.match(driftPatchBody.error, /DESIGN_DNA_BUNDLE_DIGEST_DRIFT/);

      // previewIssuePlanOptimization must fail closed with 409 DESIGN_DNA_BUNDLE_DIGEST_DRIFT
      await assert.rejects(
        () =>
          previewIssuePlanOptimization(repository, project.projectId, {
            planId: created.plan.planId,
            expectedVersion: created.plan.version,
            targetPageBudget: 32,
            articles: created.plan.articles,
          }),
        (err: unknown) =>
          err instanceof IssuePlanOptimizePreviewError &&
          err.status === 409 &&
          err.code === 'DESIGN_DNA_BUNDLE_DIGEST_DRIFT'
      );

      // StoryFlowReviewService.continuation must fail closed with DESIGN_DNA_BUNDLE_DIGEST_DRIFT diagnostic
      const storyFlow = new StoryFlowReviewService(repository);
      const planDigest = await digestIssueCompositionProposal(created.plan);
      const sfDrift = await storyFlow.continuation(project.projectId, {
        planId: created.plan.planId,
        articleId: docxIngest.article.articleId,
        idmlFileId: idmlIngest.file.fileId,
        storyId: activeStoryId,
        expectedPlanVersion: created.plan.version,
        expectedIdmlSha256: idmlIngest.file.sha256,
        expectedArticleSha256: docxIngest.article.sourceSha256,
        expectedPlanDigest: planDigest,
      });
      assert.equal(sfDrift.result.status, 'refused');
      assert.ok(
        sfDrift.result.diagnostics.some((d) => d.message.includes('DESIGN_DNA_BUNDLE_DIGEST_DRIFT'))
      );

      // 4f. Explicit designDnaRebind with stale expectedVersion returns 409 SURUM_CAKISMASI
      const staleRebind = await fetch(`${baseUrl}/api/issue-plans/${created.plan.planId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          expectedVersion: created.plan.version + 9,
          designDnaRebind: {
            targetDesignEraId: 'era-2026',
            designDnaBundleSha256: driftedBundle.contentSha256,
            confirmed: true,
          },
        }),
      });
      assert.equal(staleRebind.status, 409);

      // 4g. Explicit designDnaRebind with current expectedVersion & digest succeeds!
      const rebindRes = await fetch(`${baseUrl}/api/issue-plans/${created.plan.planId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          expectedVersion: created.plan.version,
          designDnaRebind: {
            targetDesignEraId: 'era-2026',
            designDnaBundleSha256: driftedBundle.contentSha256,
            designDnaPolicy: 'strict-approved-only',
            reason: 'Onaylı kural değişikliği incelendi',
            confirmed: true,
          },
        }),
      });
      assert.equal(rebindRes.status, 200);
      const rebound = (await rebindRes.json()) as { plan: import('../packages/contracts/src/index.ts').VersionedIssuePlan };
      assert.equal(rebound.plan.version, created.plan.version + 1);
      assert.equal(rebound.plan.designDnaBundleSha256, driftedBundle.contentSha256);
      assert.equal(rebound.plan.designDnaPolicy, 'strict-approved-only');

      // Silent era/digest mutation without designDnaRebind must fail closed with DESIGN_DNA_REBIND_REQUIRED
      const silentMutation = await fetch(`${baseUrl}/api/issue-plans/${rebound.plan.planId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          expectedVersion: rebound.plan.version,
          targetDesignEraId: 'era-2024',
        }),
      });
      assert.equal(silentMutation.status, 422);
      const silentBody = (await silentMutation.json()) as { error: string };
      assert.match(silentBody.error, /DESIGN_DNA_REBIND_REQUIRED/);

      // Confirm resolveProjectDesignDnaPlannerContext directly returns LiveDesignDnaAdapter
      const directResolved = repository.resolveDesignDnaPlannerContext(project.projectId, 'era-2026');
      assert.ok(directResolved);
      assert.equal(directResolved.designDnaBundleSha256, driftedBundle.contentSha256);
      assert.throws(
        () => directResolved.designDnaProvider.assertEraCompatibility('era-2026', [era2024ArchId]),
        /CROSS_ERA_CONTAMINATION_PREVENTED/
      );
      void era2026Bundle;
      void resolveProjectDesignDnaPlannerContext;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('5. Era-bound and legacy issue plans survive application backup and restore round-trip', async () => {
  await withTempDir(async (dir) => {
    const dataRoot = path.join(dir, 'data-root');
    const backupDir = path.join(dir, 'backup');
    const restoreRoot = path.join(dir, 'restored-root');

    const repository = await createLeasedTestProjectRepository(dataRoot);
    await repository.ensureInitialized();
    let boundPlanId = '';
    let boundDigest = '';
    let legacyPlanId = '';
    try {
      const project = repository.createProject({
        name: 'Yedekleme Test Projesi',
        publicationTitle: 'Yedek Dergi',
      });
      legacyPlanId = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!.planId;

      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
      await repository.ingestBuffer(project.projectId, 'yedek.idml', idmlBuf, false);
      const bundle = repository.buildProjectDesignDnaBundle(project.projectId)!;
      boundDigest = bundle.contentSha256;
      boundPlanId = 'plan-backup-bound';

      repository.saveIssuePlan({
        schemaVersion: SCHEMA_VERSION,
        planId: boundPlanId,
        projectId: project.projectId,
        publicationId: project.publicationTitle,
        issueTitle: 'Yedeklenen Dönemli Plan',
        issueNumber: '7',
        version: 1,
        updatedAt: '2026-10-27T00:00:00.000Z',
        status: 'proposed',
        targetPageBudget: 32,
        articles: [],
        targetDesignEraId: bundle.designEraId,
        designDnaBundleSha256: boundDigest,
        designDnaPolicy: 'strict-approved-only',
        createdBy: 'user-authored',
        nativeLayoutVerified: false,
        isSampleData: false,
      });
    } finally {
      await releaseLeasedTestProjectRepository(repository);
    }

    await createLocalBackup(path.join(dataRoot, 'projects-v1'), backupDir);
    await fs.mkdir(restoreRoot, { recursive: true, mode: 0o700 });
    await restoreLocalBackup(backupDir, path.join(restoreRoot, 'projects-v1'));

    const restoredRepo = await createLeasedTestProjectRepository(restoreRoot);
    await restoredRepo.ensureInitialized();
    const restoredBound = restoredRepo.getIssuePlan(boundPlanId);
    assert.ok(restoredBound);
    assert.equal(restoredBound.designDnaBundleSha256, boundDigest);
    assert.equal(restoredBound.designDnaPolicy, 'strict-approved-only');

    const restoredLegacy = restoredRepo.getIssuePlan(legacyPlanId);
    assert.ok(restoredLegacy);
    assert.equal(restoredLegacy.targetDesignEraId, undefined);
  });
});
