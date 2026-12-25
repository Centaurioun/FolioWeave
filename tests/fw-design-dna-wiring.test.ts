import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  ArchetypeLibraryStore,
  EditorialOverrideTraceLedger,
  buildDesignDnaConstraintBundle,
  deriveLayoutArchetypes,
  evaluateHardConstraints,
  extractPublicationLayoutFeatures,
  synthesizeDesignRules,
  toOfflinePlanningLibrary,
} from '../packages/design-dna/src/index.ts';
import {
  LiveDesignDnaAdapter,
  isVerifiedRealProvenance,
} from '../packages/issue-planner/src/design-dna-adapter.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { StoryFlowReviewService } from '../src/server/story-flow-service.ts';
import { estimateHeuristicPageRange, recommendArchetypes } from '../packages/issue-planner/src/index.ts';
import { createAppServer } from '../server.ts';

test('1. ArchetypeLibraryStore review transitions admit approved archetypes in evaluateHardConstraints and enforce era isolation', async () => {
  const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(idmlBuf, {
    fileId: 'issue-rev-01',
    fileName: 'minimal-valid.idml',
    isSampleData: false,
  });
  const features = extractPublicationLayoutFeatures(report);
  const derived = deriveLayoutArchetypes(features, 'era-2026-fall');
  assert.ok(derived.length > 0);
  const candidate = derived[0];

  const rules = synthesizeDesignRules([features], {
    eraId: 'era-2026-fall',
    contributingIssueHashes: [report.sha256],
  });
  assert.ok(rules.length > 0);
  const rule = rules[0];

  const store = new ArchetypeLibraryStore('lib-test', 'Test Dergi');
  store.registerArchetype(candidate);
  store.registerRule(rule);

  const retrievalReq = {
    schemaVersion: SCHEMA_VERSION,
    requestId: 'req-eval-01',
    targetDesignEraId: 'era-2026-fall',
    editorialContentRole: candidate.contentRole,
    manuscriptMetrics: {
      wordCount: candidate.softConstraints.optimalWords ?? 400,
      characterCount: (candidate.softConstraints.optimalWords ?? 400) * 6,
      paragraphCount: 5,
      imageCount: candidate.hardConstraints.minImages,
      tableCount: 0,
      footnoteCount: 0,
      hasSubtitle: false,
      hasByline: false,
      pullquoteCount: 0,
    },
    editorialPreferences: {
      targetPageBudget: candidate.pageCount,
      allowPageBudgetFlexibility: true,
      minimumConfidenceThreshold: 0.4,
    },
  };

  // Before review promotion: evaluateHardConstraints rejects inferred candidate
  const beforeEval = evaluateHardConstraints(store.getArchetype(candidate.archetypeId)!, retrievalReq);
  assert.equal(beforeEval.passed, false);
  assert.equal(beforeEval.reason?.code, 'HARD_CONSTRAINT_VIOLATION');

  // Cross-era review must fail closed
  assert.throws(
    () =>
      store.reviewArchetype(candidate.archetypeId, {
        decision: 'approved',
        actorId: 'editor-ayse',
        reason: 'Yanlış dönem denemesi',
        expectedEraId: 'era-2025-legacy',
      }),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );

  // Explicit human approval updates both status and provenance.reviewLifecycleStatus
  const approvedArch = store.reviewArchetype(candidate.archetypeId, {
    decision: 'approved',
    actorId: 'editor-ayse',
    reason: 'Sayfa ızgarası doğrulandı.',
    expectedEraId: 'era-2026-fall',
  });
  assert.equal(approvedArch.status, 'approved');
  assert.equal(approvedArch.provenance.reviewLifecycleStatus, 'approved');
  assert.equal(approvedArch.provenance.reviewedBy, 'editor-ayse');
  assert.equal(approvedArch.provenance.reviewNote, 'Sayfa ızgarası doğrulandı.');
  // Never fabricates measurementConfidence
  assert.equal(approvedArch.provenance.measurementConfidence, undefined);

  // Now evaluateHardConstraints admits the approved candidate (provided word capacity was measured)
  if (approvedArch.hardConstraints.minWords != null && approvedArch.hardConstraints.maxWords != null) {
    const afterEval = evaluateHardConstraints(approvedArch, retrievalReq);
    assert.equal(afterEval.passed, true);
  }

  // Rule review transition also updates both status and provenance.reviewLifecycleStatus
  const approvedRule = store.reviewRule(rule.ruleId, {
    decision: 'approved',
    actorId: 'editor-ayse',
    reason: 'Gövde puntosu doğrulandı.',
    expectedEraId: 'era-2026-fall',
  });
  assert.equal(approvedRule.status, 'approved');
  assert.equal(approvedRule.provenance.reviewLifecycleStatus, 'approved');
  assert.equal(approvedRule.confidenceAvailability, 'uncalibrated');

  // Rejection transition works and blocks evaluateHardConstraints again
  const rejectedArch = store.reviewArchetype(candidate.archetypeId, {
    decision: 'rejected',
    actorId: 'editor-mehmet',
    reason: 'Bu sayı için uygun değil.',
    expectedEraId: 'era-2026-fall',
  });
  assert.equal(rejectedArch.status, 'rejected');
  assert.equal(rejectedArch.provenance.reviewLifecycleStatus, 'rejected');
  const afterRejectEval = evaluateHardConstraints(rejectedArch, retrievalReq);
  assert.equal(afterRejectEval.passed, false);
});

test('2. LiveDesignDnaAdapter.retrieveArchetypes invokes library.queryArchetypes even when archetypeMap is populated and keeps offline provenance false', async () => {
  const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(idmlBuf, {
    fileId: 'issue-adapter-01',
    fileName: 'minimal-valid.idml',
    isSampleData: false,
  });
  const features = extractPublicationLayoutFeatures(report);
  const derived = deriveLayoutArchetypes(features, 'era-2026-fall');
  assert.ok(derived.length > 0);

  const approvedCandidate = {
    ...derived[0],
    status: 'approved' as const,
    hardConstraints: {
      ...derived[0].hardConstraints,
      minWords: 200,
      maxWords: 1200,
      minImages: 0,
      maxImages: 2,
      supportsTables: true,
      supportsFootnotes: true,
    },
    softConstraints: {
      ...derived[0].softConstraints,
      optimalWords: 600,
    },
    provenance: {
      ...derived[0].provenance,
      measurementConfidence: 0.9,
      reviewLifecycleStatus: 'approved' as const,
    },
  };

  const rejectedCandidate = {
    ...approvedCandidate,
    archetypeId: `${approvedCandidate.archetypeId}_rejected`,
    status: 'rejected' as const,
    provenance: {
      ...approvedCandidate.provenance,
      reviewLifecycleStatus: 'rejected' as const,
    },
  };

  const bundle = buildDesignDnaConstraintBundle({
    bundleId: 'bundle-adapter-01',
    designEraId: 'era-2026-fall',
    publicationName: 'Kültür Dergisi',
    corpusOrigin: 'synthetic',
    archetypes: [approvedCandidate, rejectedCandidate],
    rules: [],
  });

  const planningLib = toOfflinePlanningLibrary(bundle);
  assert.ok(planningLib.archetypes.length > 0, 'toOfflinePlanningLibrary populates archetypes');

  let queryCalled = 0;
  const wrappedLib = {
    ...planningLib,
    queryArchetypes: (req: unknown) => {
      queryCalled++;
      return planningLib.queryArchetypes(req);
    },
  };

  const adapter = new LiveDesignDnaAdapter(wrappedLib);
  const metrics = {
    wordCount: 600,
    characterCount: 3600,
    paragraphCount: 8,
    imageCount: 0,
    tableCount: 0,
    footnoteCount: 0,
    hasSubtitle: false,
    hasByline: false,
    pullquoteCount: 0,
    referenceCount: 0,
  };

  const matched = adapter.retrieveArchetypes('era-2026-fall', approvedCandidate.contentRole, metrics);
  assert.equal(queryCalled, 1, 'LiveDesignDnaAdapter must invoke library.queryArchetypes even when archetypeMap is populated');
  assert.equal(matched.status, 'matched');
  assert.deepEqual(
    matched.recommendations.map((r) => r.archetypeId),
    [approvedCandidate.archetypeId]
  );

  // Offline provenance must remain strictly false
  assert.equal(
    isVerifiedRealProvenance({
      issueId: approvedCandidate.provenance.issueId,
      sourceSha256: approvedCandidate.provenance.sourceSha256,
      reviewLifecycleStatus: 'approved',
    }),
    false
  );

  // Cross-era query returns no-match
  const crossEra = adapter.retrieveArchetypes('era-other-2022', approvedCandidate.contentRole, metrics);
  assert.equal(queryCalled, 2);
  assert.equal(crossEra.status, 'no-match');
  assert.deepEqual(crossEra.recommendations, []);
});

test('3. End-to-end server Design DNA extraction, review persistence, era isolation, and hash-chained editorial overrides', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-design-dna-wiring-'));
  try {
    const repo = new ProjectRepository(path.join(tmpDir, 'projects-v1'));
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
    };

    try {
      // 1. Create a real user project
      const created = repo.createProject({
        name: 'Kültür ve Mimarlık Sayı 42',
        publicationTitle: 'Kültür ve Mimarlık Dergisi',
      });

      // 2. Upload real (non-sample) IDML and DOCX files
      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
      const ingestedIdml = await repo.ingestBuffer(
        created.projectId,
        'sayi42_forma01.idml',
        idmlBuf,
        false
      );
      const originalSha = ingestedIdml.file.sha256;

      const docxBuf = await buildSyntheticDocxBuffer('simple-article');
      const ingestedDocx = await repo.ingestBuffer(
        created.projectId,
        'makale01_mimari.docx',
        docxBuf,
        false
      );

      // 3. Reject non-loopback origin on mutating endpoint
      const evilOriginRes = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ eraId: 'era-2026-sonbahar' }),
      });
      assert.equal(evilOriginRes.status, 403);

      // 4. Trigger explicit Design DNA extraction on loopback
      const extractRes = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({
          eraId: 'era-2026-sonbahar',
          eraLabel: '2026-Sonbahar',
        }),
      });
      assert.equal(extractRes.status, 200);
      const extracted = await extractRes.json();

      // Measured tokens replace "Henüz ölçülmedi"
      assert.ok(extracted.designProfile.pageDimensionsMm !== null);
      assert.ok(extracted.designProfile.pageDimensionsMm.width > 0);
      assert.ok(extracted.designProfile.pageDimensionsMm.height > 0);
      assert.ok(extracted.designProfile.globalTokens.primaryBodySizePt !== null);
      assert.ok(extracted.designProfile.globalTokens.primaryLeadingPt !== null);
      assert.ok(extracted.designProfile.globalTokens.fontFamilies.length > 0);
      assert.ok(!extracted.designProfile.globalTokens.columnGrid.includes('Henüz ölçülmedi'));
      assert.ok(extracted.designDna.rules.length > 0);
      assert.ok(extracted.designDna.archetypes.length > 0);
      assert.equal(extracted.designDna.calibratedNativeMeasurement, false);
      assert.equal(extracted.designDna.confidenceAvailability, 'uncalibrated');
      assert.equal(extracted.designDna.offlineProvenanceVerified, false);

      // Source IDML bytes remain completely immutable
      const persistedBlob = repo.getFileBuffer(ingestedIdml.file.fileId);
      assert.ok(persistedBlob);
      assert.equal(Buffer.compare(persistedBlob, idmlBuf), 0);
      assert.equal(repo.getFile(ingestedIdml.file.fileId)?.sha256, originalSha);

      const firstRuleId = extracted.designDna.rules[0].ruleId;
      const firstArchId = extracted.designDna.archetypes[0].archetypeId;

      // 5. Cross-era review attempt is rejected
      const crossEraReviewRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/archetypes/${encodeURIComponent(firstArchId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-test',
            reason: 'Yanlış dönem testi',
            expectedEraId: 'era-wrong-2020',
          }),
        }
      );
      assert.equal(crossEraReviewRes.status, 422);

      // 6. Approve rule and archetype in the active era
      const ruleApproveRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/rules/${encodeURIComponent(firstRuleId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-ayse',
            reason: 'Gövde puntosu doğrulandı.',
            expectedEraId: 'era-2026-sonbahar',
          }),
        }
      );
      assert.equal(ruleApproveRes.status, 200);
      const ruleApproved = await ruleApproveRes.json();
      assert.equal(ruleApproved.rule.status, 'approved');
      assert.equal(ruleApproved.rule.provenance.reviewLifecycleStatus, 'approved');

      const archApproveRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/archetypes/${encodeURIComponent(firstArchId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-ayse',
            reason: 'Mizanpaj arketipi onaylandı.',
            expectedEraId: 'era-2026-sonbahar',
          }),
        }
      );
      assert.equal(archApproveRes.status, 200);
      const archApproved = await archApproveRes.json();
      assert.equal(archApproved.archetype.status, 'approved');
      assert.equal(archApproved.archetype.provenance.reviewLifecycleStatus, 'approved');

      // 7. Cross-era override attempt is rejected
      const crossEraOverrideRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/overrides`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            articleId: ingestedDocx.article?.articleId,
            targetDesignEraId: 'era-2026-sonbahar',
            selectedDesignEraId: 'era-2024-legacy',
            selectedArchetypeId: firstArchId,
            actorId: 'editor-ayse',
            reason: 'Çapraz dönem denemesi',
          }),
        }
      );
      assert.equal(crossEraOverrideRes.status, 422);

      // 8. Record valid same-era editorial override
      const overrideRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/overrides`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            articleId: ingestedDocx.article?.articleId,
            targetDesignEraId: 'era-2026-sonbahar',
            selectedDesignEraId: 'era-2026-sonbahar',
            selectedArchetypeId: firstArchId,
            actorId: 'editor-ayse',
            reason: 'Mimari çizimlerin tam genişlikte okunabilmesi için sütun birleştirme.',
          }),
        }
      );
      assert.equal(overrideRes.status, 201);
      const overrideData = await overrideRes.json();
      assert.equal(overrideData.trace.mutatesHistoricalVectors, false);
      assert.equal(overrideData.chainVerification.valid, true);
      assert.equal(overrideData.chainVerification.count, 1);

      // 9. Verify persistence across repository reload and ledger verifyChain
      const reloadedRepo = new ProjectRepository(path.join(tmpDir, 'projects-v1'));
      await reloadedRepo.ensureInitialized();
      const reloadedSnap = reloadedRepo.getWorkspaceSnapshot(created.projectId);
      assert.ok(reloadedSnap);
      assert.ok(reloadedSnap.designDna);
      assert.equal(reloadedSnap.designDna.chainVerification.valid, true);
      assert.equal(reloadedSnap.designDna.overrideTraces.length, 1);
      const verifiedLedger = EditorialOverrideTraceLedger.fromJSON(reloadedSnap.designDna.overrideTraces);
      assert.equal(verifiedLedger.verifyChain().valid, true);
      assert.equal(
        reloadedSnap.designDna.rules.find((r) => r.ruleId === firstRuleId)?.status,
        'approved'
      );
      assert.equal(
        reloadedSnap.designDna.archetypes.find((a) => a.archetypeId === firstArchId)?.status,
        'approved'
      );
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('4. Extracted Design DNA archetypes expose canonical expectedSlots compatible with recommendArchetypes and Story Flow continuation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-storyflow-'));
  try {
    const repo = new ProjectRepository(path.join(tmpDir, 'projects-v1'));
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Story Flow Compatibility Project',
      publicationTitle: 'FolioWeave Compatibility',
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

    const snapshot = repo.getWorkspaceSnapshot(project.projectId);
    assert.ok(snapshot);
    assert.ok(snapshot.archetypes.length >= 1);
    assert.ok(snapshot.articles.length >= 1);

    const article = snapshot.articles[0]!;
    const archetype = snapshot.archetypes[0]!;
    assert.ok(
      archetype.expectedSlots.some((slot) =>
        ['headline', 'subtitle', 'body', 'byline', 'pullQuote', 'lead', 'heading'].includes(slot)
      ),
      `Expected canonical text slot in ${JSON.stringify(archetype.expectedSlots)}`
    );

    const recs = recommendArchetypes(article, snapshot.archetypes, 3);
    assert.ok(recs.length > 0 && recs[0]!.score > 0);
    assert.equal(recs[0]!.archetypeId, archetype.archetypeId);

    const initialPlan = snapshot.issuePlans[0]!;
    repo.saveIssuePlan({
      ...initialPlan,
      version: initialPlan.version + 1,
      articles: [
        {
          articleId: article.articleId,
          position: 1,
          sectionLabel: 'Deneme & İnceleme',
          archetypeCandidates: [archetype.archetypeId],
          estimatedPages: estimateHeuristicPageRange(article, archetype),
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

    assert.equal(continuation.result.status, 'proposed');
    assert.ok(
      continuation.result.diagnostics.every((d) => d.code !== 'whole-issue-schedule-mismatch'),
      `Unexpected mismatch diagnostics: ${JSON.stringify(continuation.result.diagnostics)}`
    );
    assert.ok(continuation.result.alternatives.length >= 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
