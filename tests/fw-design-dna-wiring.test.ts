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
  validateDesignDnaConstraintBundle,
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
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { StoryFlowReviewService } from '../src/server/story-flow-service.ts';
import { estimateHeuristicPageRange, recommendArchetypes } from '../packages/issue-planner/src/index.ts';
import { LOCAL_API_TOKEN_HEADER, LOCAL_API_TOKEN_META_NAME } from '../src/server/local-api-token.ts';
import { api } from '../src/lib/api.ts';
import {
  resolveViewedDesignDna,
  validateNewDesignEraInput,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import { createAppServer } from '../server.ts';
import { filterRecommendableActiveEraArchetypes } from '../src/components/DesignDnaAndQualityViews.tsx';
import { syncDesignProfileFromLibrary } from '../src/server/design-dna-state.ts';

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

test('3. End-to-end server Design DNA extraction, token & origin guards, stale-version 409 precondition, read-only bundle export, and hash-chained editorial overrides', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-design-dna-wiring-'));
  try {
    const repo = await createLeasedTestProjectRepository(tmpDir);
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localGetHeaders = {
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };
    const wrongTokenHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: 'wrong-token-value-123456789012345678901234567890',
    };

    try {
      // 1. Create a real user project; before any IDML ingest, GET summary & bundle are read-only and do not fabricate state
      const created = repo.createProject({
        name: 'Kültür ve Mimarlık Sayı 42',
        publicationTitle: 'Kültür ve Mimarlık Dergisi',
      });

      const emptyGetRes = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna`, {
        headers: localGetHeaders,
      });
      assert.equal(emptyGetRes.status, 200);
      const emptyGet = await emptyGetRes.json();
      assert.equal(emptyGet.designDna, null);

      const emptyProjectEraRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna?eraId=era-empty-project`,
        { headers: localGetHeaders }
      );
      assert.equal(emptyProjectEraRes.status, 404);
      const emptyEraParameterRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna?eraId=`,
        { headers: localGetHeaders }
      );
      assert.equal(emptyEraParameterRes.status, 422);

      const emptyBundleRes = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/bundle`, {
        headers: localGetHeaders,
      });
      assert.equal(emptyBundleRes.status, 404);

      // 2. Upload real (non-sample) IDML and DOCX files
      // Non-sample IDML ingest automatically triggers Design DNA extraction (stateVersion = 1)
      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
      const ingestedIdml = await repo.ingestBuffer(
        created.projectId,
        'sayi42_forma01.idml',
        idmlBuf,
        false
      );
      const originalSha = ingestedIdml.file.sha256;

      const afterAutoIngest = repo.getDesignDnaSummary(created.projectId);
      assert.ok(afterAutoIngest, 'Automatic extraction on non-sample IDML ingest must populate designDna');
      assert.equal(afterAutoIngest.stateVersion, 1);
      assert.ok(afterAutoIngest.rules.length > 0);
      assert.ok(afterAutoIngest.archetypes.length > 0);
      assert.ok(afterAutoIngest.lastExtractedAt !== null);

      const unknownEraRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna?eraId=era-does-not-exist`,
        { headers: localGetHeaders }
      );
      assert.equal(unknownEraRes.status, 404, 'Unknown era identity must not return the active era profile');
      const duplicateEraParameterRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna?eraId=era-2026-default&eraId=era-other`,
        { headers: localGetHeaders }
      );
      assert.equal(duplicateEraParameterRes.status, 422);

      const docxBuf = await buildSyntheticDocxBuffer('simple-article');
      const ingestedDocx = await repo.ingestBuffer(
        created.projectId,
        'makale01_mimari.docx',
        docxBuf,
        false
      );

      // 3a. Missing per-boot token is rejected with 403 on GET and POST Design DNA endpoints
      const missingTokenGet = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna`);
      assert.equal(missingTokenGet.status, 403);
      const missingTokenBundle = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/bundle`);
      assert.equal(missingTokenBundle.status, 403);
      const missingTokenExtract = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
        },
        body: JSON.stringify({ eraId: 'era-2026-sonbahar' }),
      });
      assert.equal(missingTokenExtract.status, 403);

      // 3b. Wrong per-boot token is rejected with 403
      const wrongTokenGet = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna`, {
        headers: { [LOCAL_API_TOKEN_HEADER]: wrongTokenHeaders[LOCAL_API_TOKEN_HEADER] },
      });
      assert.equal(wrongTokenGet.status, 403);
      const wrongTokenExtract = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: wrongTokenHeaders,
        body: JSON.stringify({ eraId: 'era-2026-sonbahar' }),
      });
      assert.equal(wrongTokenExtract.status, 403);

      // 3c. Reject non-loopback origin on mutating endpoint even when valid token is supplied
      const evilOriginRes = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          [LOCAL_API_TOKEN_HEADER]: localApiToken,
        },
        body: JSON.stringify({ eraId: 'era-2026-sonbahar' }),
      });
      assert.equal(evilOriginRes.status, 403);

      // 3d. GET summary and GET bundle are strictly read-only (stateVersion and lastExtractedAt unchanged)
      const readonlySummaryRes = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna`, {
        headers: localGetHeaders,
      });
      assert.equal(readonlySummaryRes.status, 200);
      const readonlySummary = await readonlySummaryRes.json();
      assert.equal(readonlySummary.designDna.stateVersion, afterAutoIngest.stateVersion);
      assert.equal(readonlySummary.designDna.lastExtractedAt, afterAutoIngest.lastExtractedAt);

      const readonlyBundleRes = await fetch(`${baseUrl}/api/projects/${created.projectId}/design-dna/bundle`, {
        headers: localGetHeaders,
      });
      assert.equal(readonlyBundleRes.status, 200);
      const initialBundleCheck = validateDesignDnaConstraintBundle(await readonlyBundleRes.json());
      assert.equal(initialBundleCheck.valid, true);
      const initialBundle = initialBundleCheck.bundle;
      assert.equal(initialBundle.corpusOrigin, 'local-project');
      assert.equal(initialBundle.calibrationStatus, 'uncalibrated-local-project');
      assert.equal(initialBundle.calibratedNativeMeasurement, false);
      assert.equal(initialBundle.designEraId, afterAutoIngest.activeEraId);
      assert.equal(repo.getDesignDnaSummary(created.projectId)?.stateVersion, afterAutoIngest.stateVersion);

      // 4. Trigger explicit Design DNA extraction on loopback with valid token (bumps stateVersion -> 2)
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
      assert.equal(extracted.designDna.stateVersion, 2);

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
      let currentVersion: number = extracted.designDna.stateVersion;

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
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(crossEraReviewRes.status, 422);

      // 6. Approve rule and archetype in the active era with matching expectedStateVersion
      const staleVersionBeforeRuleReview = currentVersion;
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
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(ruleApproveRes.status, 200);
      const ruleApproved = await ruleApproveRes.json();
      assert.equal(ruleApproved.rule.status, 'approved');
      assert.equal(ruleApproved.rule.provenance.reviewLifecycleStatus, 'approved');
      assert.equal(ruleApproved.designDna.stateVersion, currentVersion + 1);
      currentVersion = ruleApproved.designDna.stateVersion;

      // 6b. Deterministic stale-version rejection on rule review: stale action cannot overwrite newer review
      const staleRuleRejectRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/rules/${encodeURIComponent(firstRuleId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'rejected',
            actorId: 'editor-stale',
            reason: 'Eski sekmeden gelen red denemesi',
            expectedEraId: 'era-2026-sonbahar',
            expectedStateVersion: staleVersionBeforeRuleReview,
          }),
        }
      );
      assert.equal(staleRuleRejectRes.status, 409);
      const staleRuleBody = await staleRuleRejectRes.json();
      assert.match(staleRuleBody.error, /DESIGN_DNA_VERSION_CONFLICT/);
      assert.equal(staleRuleBody.currentStateVersion, currentVersion);
      assert.equal(
        repo.getDesignDnaSummary(created.projectId)?.rules.find((r) => r.ruleId === firstRuleId)?.status,
        'approved',
        'Stale rule review must not overwrite newer approved review'
      );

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
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(archApproveRes.status, 200);
      const archApproved = await archApproveRes.json();
      assert.equal(archApproved.archetype.status, 'approved');
      assert.equal(archApproved.archetype.provenance.reviewLifecycleStatus, 'approved');
      assert.equal(archApproved.designDna.stateVersion, currentVersion + 1);
      const staleVersionBeforeArchReview = currentVersion;
      currentVersion = archApproved.designDna.stateVersion;

      // 6c. Deterministic stale-version rejection on archetype review
      const staleArchRejectRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/archetypes/${encodeURIComponent(firstArchId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'rejected',
            actorId: 'editor-stale',
            reason: 'Eski sekmeden gelen arketip reddi',
            expectedEraId: 'era-2026-sonbahar',
            expectedStateVersion: staleVersionBeforeArchReview,
          }),
        }
      );
      assert.equal(staleArchRejectRes.status, 409);
      assert.equal(
        repo.getDesignDnaSummary(created.projectId)?.archetypes.find((a) => a.archetypeId === firstArchId)?.status,
        'approved',
        'Stale archetype review must not overwrite newer approved review'
      );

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
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(crossEraOverrideRes.status, 422);

      // 7b. Stale-version override attempt is rejected with 409 and does not append to ledger
      const staleOverrideRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/overrides`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            articleId: ingestedDocx.article?.articleId,
            targetDesignEraId: 'era-2026-sonbahar',
            selectedDesignEraId: 'era-2026-sonbahar',
            selectedArchetypeId: firstArchId,
            actorId: 'editor-stale',
            reason: 'Eski sürümle override denemesi',
            expectedStateVersion: staleVersionBeforeArchReview,
          }),
        }
      );
      assert.equal(staleOverrideRes.status, 409);
      assert.equal(repo.getDesignDnaSummary(created.projectId)?.overrideTraces.length, 0);

      // 8. Record valid same-era editorial override with current expectedStateVersion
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
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(overrideRes.status, 201);
      const overrideData = await overrideRes.json();
      assert.equal(overrideData.trace.mutatesHistoricalVectors, false);
      assert.equal(overrideData.chainVerification.valid, true);
      assert.equal(overrideData.chainVerification.count, 1);
      assert.equal(overrideData.designDna.stateVersion, currentVersion + 1);
      currentVersion = overrideData.designDna.stateVersion;

      // 8b. Read-only /design-dna/bundle reflects approved review state and remains valid
      const postReviewBundleRes = await fetch(
        `${baseUrl}/api/projects/${created.projectId}/design-dna/bundle?eraId=era-2026-sonbahar`,
        { headers: localGetHeaders }
      );
      assert.equal(postReviewBundleRes.status, 200);
      const postReviewBundleCheck = validateDesignDnaConstraintBundle(await postReviewBundleRes.json());
      assert.equal(postReviewBundleCheck.valid, true);
      const postReviewBundle = postReviewBundleCheck.bundle;
      assert.equal(postReviewBundle.designEraId, 'era-2026-sonbahar');
      assert.equal(
        postReviewBundle.archetypes.find((a) => a.archetypeId === firstArchId)?.status,
        'approved'
      );
      assert.equal(
        postReviewBundle.rules.find((r) => r.ruleId === firstRuleId)?.status,
        'approved'
      );
      assert.equal(repo.getDesignDnaSummary(created.projectId)?.stateVersion, currentVersion);

      // 9. Verify persistence across repository reload, stateVersion continuity, and ledger verifyChain
      const reloadedRepo = new ProjectRepository(path.join(tmpDir, 'projects-v1'), undefined, {
        accessMode: 'read-only',
      });
      await reloadedRepo.ensureInitialized();
      const reloadedSnap = reloadedRepo.getWorkspaceSnapshot(created.projectId);
      assert.ok(reloadedSnap);
      assert.ok(reloadedSnap.designDna);
      assert.equal(reloadedSnap.designDna.stateVersion, currentVersion);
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
      // Stale version is still rejected deterministically after repository reload
      assert.throws(
        () =>
          reloadedRepo.reviewDesignDnaRule(created.projectId, firstRuleId, {
            decision: 'rejected',
            actorId: 'editor-after-reload',
            reason: 'Yeniden yükleme sonrası eski sürüm reddi',
            expectedEraId: 'era-2026-sonbahar',
            expectedStateVersion: currentVersion - 1,
          }),
        /DESIGN_DNA_VERSION_CONFLICT/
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
    const repo = await createLeasedTestProjectRepository(tmpDir);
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

function installTokenDocument(testToken: string) {
  (globalThis as { document?: unknown }).document = {
    querySelector: (selector: string) =>
      selector === `meta[name="${LOCAL_API_TOKEN_META_NAME}"]`
        ? { getAttribute: (name: string) => (name === 'content' ? testToken : null) }
        : null,
  };
}

test('5. Client Design DNA API methods route through apiFetch and attach X-FolioWeave-Local-Token', async () => {
  const originalFetch = globalThis.fetch;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const testToken = 'tok_design_dna_client_test_0123456789abcdef';
  const captured: Array<{
    url: string;
    token: string | null;
    method: string;
    cache?: RequestCache;
    signal?: AbortSignal | null;
  }> = [];

  installTokenDocument(testToken);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    captured.push({
      url: String(input),
      token: headers.get(LOCAL_API_TOKEN_HEADER),
      method: init?.method ?? 'GET',
      cache: init?.cache,
      signal: init?.signal,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const controller = new AbortController();
    await api.getDesignDna('proj-1', 'era-2026-default', controller.signal);
    await api.getDesignDnaBundle('proj-1', 'era-2026-default');
    await api.extractDesignDna('proj-1', { eraId: 'era-2026-default' });
    await api.setActiveDesignEra('proj-1', {
      eraId: 'era-2026-default',
      expectedStateVersion: 1,
    });
    await api.reviewDesignDnaRule('proj-1', 'rule-1', {
      decision: 'approved',
      actorId: 'editor-1',
      reason: 'Onay',
      expectedStateVersion: 1,
    });
    await api.reviewDesignDnaArchetype('proj-1', 'arch-1', {
      decision: 'approved',
      actorId: 'editor-1',
      reason: 'Onay',
      expectedStateVersion: 2,
    });
    await api.recordDesignDnaOverride('proj-1', {
      targetDesignEraId: 'era-2026-default',
      selectedDesignEraId: 'era-2026-default',
      selectedArchetypeId: 'arch-1',
      actorId: 'editor-1',
      reason: 'Override',
      expectedStateVersion: 3,
    });

    assert.equal(captured.length, 7);
    assert.equal(captured[0]!.url, '/api/projects/proj-1/design-dna?eraId=era-2026-default');
    assert.equal(captured[0]!.method, 'GET');
    assert.equal(captured[0]!.cache, 'no-store');
    assert.equal(captured[0]!.signal, controller.signal);
    assert.equal(captured[3]!.method, 'POST');
    assert.equal(captured[3]!.url, '/api/projects/proj-1/design-dna/active-era');
    for (const call of captured) {
      assert.equal(
        call.token,
        testToken,
        `Expected ${LOCAL_API_TOKEN_HEADER} on ${call.method} ${call.url}`
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  }
});

test('6. Two-project isolation regression: extraction, review, overrides, and queries do not cross project boundaries', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-two-project-iso-'));
  try {
    const repo = await createLeasedTestProjectRepository(tmpDir);
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localGetHeaders = { [LOCAL_API_TOKEN_HEADER]: localApiToken };
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };

    try {
      const projectA = repo.createProject({
        name: 'Proje A — Mimarlık',
        publicationTitle: 'Mimarlık Dergisi',
      });
      const projectB = repo.createProject({
        name: 'Proje B — Edebiyat',
        publicationTitle: 'Edebiyat Dergisi',
      });

      const idmlA = await repo.ingestBuffer(
        projectA.projectId,
        'proje_a.idml',
        await buildSyntheticIdmlBuffer('minimal-valid'),
        false
      );
      const docxA = await repo.ingestBuffer(
        projectA.projectId,
        'makale_a.docx',
        await buildSyntheticDocxBuffer('simple-article'),
        false
      );
      const idmlB = await repo.ingestBuffer(
        projectB.projectId,
        'proje_b.idml',
        await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
        false
      );

      assert.notEqual(idmlA.file.sha256, idmlB.file.sha256);

      // Query summaries and bundles for both projects
      const [sumARes, sumBRes, bundleARes, bundleBRes] = await Promise.all([
        fetch(`${baseUrl}/api/projects/${projectA.projectId}/design-dna`, { headers: localGetHeaders }),
        fetch(`${baseUrl}/api/projects/${projectB.projectId}/design-dna`, { headers: localGetHeaders }),
        fetch(`${baseUrl}/api/projects/${projectA.projectId}/design-dna/bundle`, { headers: localGetHeaders }),
        fetch(`${baseUrl}/api/projects/${projectB.projectId}/design-dna/bundle`, { headers: localGetHeaders }),
      ]);
      assert.equal(sumARes.status, 200);
      assert.equal(sumBRes.status, 200);
      assert.equal(bundleARes.status, 200);
      assert.equal(bundleBRes.status, 200);

      const sumA = await sumARes.json();
      const sumB = await sumBRes.json();
      const bundleACheck = validateDesignDnaConstraintBundle(await bundleARes.json());
      const bundleBCheck = validateDesignDnaConstraintBundle(await bundleBRes.json());
      assert.equal(bundleACheck.valid, true);
      assert.equal(bundleBCheck.valid, true);
      const bundleA = bundleACheck.bundle;
      const bundleB = bundleBCheck.bundle;

      // Source hashes and publication identities are strictly isolated, and labeled local-project (never synthetic)
      assert.equal(bundleA.corpusOrigin, 'local-project');
      assert.equal(bundleA.calibrationStatus, 'uncalibrated-local-project');
      assert.equal(bundleB.corpusOrigin, 'local-project');
      assert.equal(bundleB.calibrationStatus, 'uncalibrated-local-project');
      assert.deepEqual(bundleA.sourceCorpusHashes, [idmlA.file.sha256.toLowerCase()]);
      assert.deepEqual(bundleB.sourceCorpusHashes, [idmlB.file.sha256.toLowerCase()]);
      assert.equal(bundleA.publicationName, 'Mimarlık Dergisi');
      assert.equal(bundleB.publicationName, 'Edebiyat Dergisi');

      const ruleA = sumA.designDna.rules[0];
      const archA = sumA.designDna.archetypes[0];
      const archB = sumB.designDna.archetypes[0];
      assert.ok(ruleA && archA && archB);
      assert.notEqual(archA.archetypeId, archB.archetypeId);

      // Approve Project A rule & archetype, then record an override in Project A
      const approveRuleARes = await fetch(
        `${baseUrl}/api/projects/${projectA.projectId}/design-dna/rules/${encodeURIComponent(ruleA.ruleId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-a',
            reason: 'Proje A kural onayı',
            expectedStateVersion: sumA.designDna.stateVersion,
          }),
        }
      );
      assert.equal(approveRuleARes.status, 200);
      const afterRuleA = await approveRuleARes.json();

      const approveArchARes = await fetch(
        `${baseUrl}/api/projects/${projectA.projectId}/design-dna/archetypes/${encodeURIComponent(archA.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-a',
            reason: 'Proje A arketip onayı',
            expectedStateVersion: afterRuleA.designDna.stateVersion,
          }),
        }
      );
      assert.equal(approveArchARes.status, 200);
      const afterArchA = await approveArchARes.json();

      const overrideARes = await fetch(
        `${baseUrl}/api/projects/${projectA.projectId}/design-dna/overrides`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            articleId: docxA.article?.articleId,
            targetDesignEraId: afterArchA.designDna.activeEraId,
            selectedDesignEraId: afterArchA.designDna.activeEraId,
            selectedArchetypeId: archA.archetypeId,
            actorId: 'editor-a',
            reason: 'Proje A override kaydı',
            expectedStateVersion: afterArchA.designDna.stateVersion,
          }),
        }
      );
      assert.equal(overrideARes.status, 201);
      const afterOverrideA = await overrideARes.json();

      // Project B must remain completely untouched
      const sumBAfterRes = await fetch(`${baseUrl}/api/projects/${projectB.projectId}/design-dna`, {
        headers: localGetHeaders,
      });
      assert.equal(sumBAfterRes.status, 200);
      const sumBAfter = await sumBAfterRes.json();
      assert.equal(sumBAfter.designDna.stateVersion, sumB.designDna.stateVersion);
      assert.equal(sumBAfter.designDna.overrideTraces.length, 0);
      assert.ok(
        sumBAfter.designDna.rules.every((r: { status: string }) => r.status === 'inferred-candidate'),
        'Project A rule approval must not leak into Project B'
      );
      assert.ok(
        sumBAfter.designDna.archetypes.every((a: { status: string }) => a.status === 'inferred-candidate'),
        'Project A archetype approval must not leak into Project B'
      );

      // Cross-project archetype review & override attempts fail closed with 404
      const crossArchReview = await fetch(
        `${baseUrl}/api/projects/${projectB.projectId}/design-dna/archetypes/${encodeURIComponent(archA.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-b',
            reason: 'Çapraz proje denemesi',
            expectedStateVersion: sumBAfter.designDna.stateVersion,
          }),
        }
      );
      assert.equal(crossArchReview.status, 404);

      const crossArticleOverride = await fetch(
        `${baseUrl}/api/projects/${projectB.projectId}/design-dna/overrides`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            articleId: docxA.article?.articleId,
            targetDesignEraId: sumBAfter.designDna.activeEraId,
            selectedDesignEraId: sumBAfter.designDna.activeEraId,
            selectedArchetypeId: archB.archetypeId,
            actorId: 'editor-b',
            reason: 'Çapraz proje makale referansı',
            expectedStateVersion: sumBAfter.designDna.stateVersion,
          }),
        }
      );
      assert.equal(crossArticleOverride.status, 404);

      // Re-extracting Project B into a new era does not affect Project A
      const extractBNewEra = await fetch(`${baseUrl}/api/projects/${projectB.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ eraId: 'era-2027-edebiyat', eraLabel: '2027 Edebiyat' }),
      });
      assert.equal(extractBNewEra.status, 200);
      const sumAAfterExtractB = repo.getDesignDnaSummary(projectA.projectId);
      assert.ok(sumAAfterExtractB);
      assert.equal(sumAAfterExtractB.activeEraId, afterOverrideA.designDna.activeEraId);
      assert.equal(sumAAfterExtractB.stateVersion, afterOverrideA.designDna.stateVersion);
      assert.equal(sumAAfterExtractB.overrideTraces.length, 1);
      assert.ok(
        sumAAfterExtractB.eras.every((era) => era.eraId !== 'era-2027-edebiyat'),
        'Project B era must not appear in Project A'
      );
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('7. Post-commit automatic Design DNA extraction failure does not report committed IDML ingest as rejected, preserves artifact-store coherence, and allows retry without duplicate ingest', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-ingest-fault-'));
  try {
    let armed = false;
    let manifestWriteCount = 0;
    const projectsRoot = path.join(tmpDir, 'projects-v1');
    const artifactsRoot = path.join(tmpDir, 'artifacts-v1');
    const repo = await createLeasedTestProjectRepository(tmpDir, {
      fault: (stage) => {
        if (armed && stage === 'manifest-write') {
          manifestWriteCount += 1;
          // Allow write #1 (base IDML commit) to succeed; fail write #2 (automatic DNA-state persist)
          if (manifestWriteCount === 2) {
            armed = false;
            throw new Error('injected DNA-state manifest-write failure');
          }
        }
      },
    });
    const artifactStore = new LocalArtifactStore(artifactsRoot);
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
      artifactStore,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };

    try {
      const project = repo.createProject({
        name: 'DNA Persistence Fault Project',
        publicationTitle: 'Tutarlılık Dergisi',
      });

      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
      const form = new FormData();
      form.append(
        'file',
        new Blob([new Uint8Array(idmlBuf)], { type: 'application/octet-stream' }),
        'sayi90_forma01.idml'
      );

      // Arm fault: base IDML persist succeeds (write #1), DNA-state persist fails (write #2)
      armed = true;
      manifestWriteCount = 0;
      const uploadRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
        method: 'POST',
        headers: {
          Origin: baseUrl,
          [LOCAL_API_TOKEN_HEADER]: localApiToken,
        },
        body: form,
      });

      // 1. API response semantics must match durable repository state (201 Accepted, NOT 422 Rejected)
      assert.equal(uploadRes.status, 201, 'Committed IDML ingest must not be reported as rejected when post-commit DNA persist fails');
      assert.equal(manifestWriteCount, 2, 'Fixture must have executed base IDML persist and failed DNA-state persist');
      const uploadBody = await uploadRes.json();
      assert.ok(uploadBody.file?.fileId);
      assert.ok(uploadBody.idmlReport?.fileId === uploadBody.file.fileId);
      assert.equal(uploadBody.designDnaExtraction?.status, 'failed');
      assert.equal(uploadBody.designDnaExtraction?.retryable, true);
      assert.match(uploadBody.designDnaExtraction?.error ?? '', /injected DNA-state manifest-write failure/);

      // 2. Artifact-store source and repository file identity remain coherent
      assert.ok(uploadBody.artifact?.artifactId);
      assert.equal(uploadBody.artifact.sha256, uploadBody.file.sha256);
      assert.equal(uploadBody.artifact.sizeBytes, uploadBody.file.sizeBytes);
      const storedArtifactMeta = await artifactStore.get(uploadBody.artifact.artifactId);
      assert.ok(storedArtifactMeta);
      assert.equal(storedArtifactMeta.projectId, project.projectId);
      assert.equal(storedArtifactMeta.sha256, uploadBody.file.sha256);
      assert.equal(storedArtifactMeta.sizeBytes, uploadBody.file.sizeBytes);
      const storedArtifactBytes = await artifactStore.read(uploadBody.artifact.artifactId);
      const repoBytes = repo.getFileBuffer(uploadBody.file.fileId);
      assert.ok(repoBytes);
      assert.equal(Buffer.compare(storedArtifactBytes, repoBytes), 0);

      // 3. Durable repository state matches API response both live and after disk reload
      assert.equal(repo.getDesignDnaSummary(project.projectId), null);
      const reloadedBeforeRetry = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
      await reloadedBeforeRetry.ensureInitialized();
      const reloadedSnap = reloadedBeforeRetry.getWorkspaceSnapshot(project.projectId);
      assert.ok(reloadedSnap);
      const reloadedIdmlFiles = reloadedSnap.files.filter((f) => f.kind === 'idml');
      assert.equal(reloadedIdmlFiles.length, 1);
      assert.equal(reloadedIdmlFiles[0]?.fileId, uploadBody.file.fileId);
      assert.equal(reloadedIdmlFiles[0]?.sha256, uploadBody.file.sha256);
      assert.equal(reloadedSnap.designDna, undefined);

      // 4. Client retries extraction (not file re-upload): succeeds without creating a duplicate accepted ingest
      const retryRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(retryRes.status, 200);
      const retryBody = await retryRes.json();
      assert.equal(retryBody.designDna.stateVersion, 1);
      assert.ok(retryBody.designDna.rules.length > 0);
      assert.ok(retryBody.designDna.archetypes.length > 0);

      const finalSnap = repo.getWorkspaceSnapshot(project.projectId);
      assert.ok(finalSnap);
      assert.equal(
        finalSnap.files.filter((f) => f.kind === 'idml' && f.status !== 'rejected').length,
        1,
        'Retrying extraction must not create a duplicate accepted IDML ingest'
      );
      assert.equal(finalSnap.files.filter((f) => f.kind === 'idml')[0]?.fileId, uploadBody.file.fileId);
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('8. Reload fails closed when persisted Design DNA state is swapped, duplicated, or carries foreign source provenance, and exposes neither summary nor bundle', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-provenance-bind-'));
  try {
    const projectsRoot = path.join(tmpDir, 'projects-v1');
    const repo = await createLeasedTestProjectRepository(tmpDir);
    await repo.ensureInitialized();

    const projectA = repo.createProject({
      name: 'Proje A — Mimarlık',
      publicationTitle: 'Mimarlık Dergisi',
    });
    const projectB = repo.createProject({
      name: 'Proje B — Edebiyat',
      publicationTitle: 'Edebiyat Dergisi',
    });

    await repo.ingestBuffer(
      projectA.projectId,
      'mimarlik_01.idml',
      await buildSyntheticIdmlBuffer('minimal-valid'),
      false
    );
    await repo.ingestBuffer(
      projectB.projectId,
      'edebiyat_01.idml',
      await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
      false
    );

    const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
    const originalManifestText = await fs.readFile(manifestPath, 'utf8');
    const originalManifest = JSON.parse(originalManifestText) as {
      designDnaStates: Array<[string, Record<string, unknown>]>;
    };
    const entryA = originalManifest.designDnaStates.find(([id]) => id === projectA.projectId);
    const entryB = originalManifest.designDnaStates.find(([id]) => id === projectB.projectId);
    assert.ok(entryA && entryB, 'Both projects must have persisted Design DNA states');

    // Control: untouched manifest reloads cleanly and keeps states bound to their own projects
    const cleanReload = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
    await cleanReload.ensureInitialized();
    const cleanBundleA = cleanReload.buildProjectDesignDnaBundle(projectA.projectId);
    const cleanBundleB = cleanReload.buildProjectDesignDnaBundle(projectB.projectId);
    assert.ok(cleanBundleA && cleanBundleB);
    assert.equal(cleanBundleA.publicationName, 'Mimarlık Dergisi');
    assert.equal(cleanBundleB.publicationName, 'Edebiyat Dergisi');

    const writeTamperedAndVerifyFailClosed = async (
      mutator: (manifest: { designDnaStates: Array<[string, Record<string, unknown>]> }) => void,
      expectedError: RegExp,
      label: string
    ) => {
      const tampered = JSON.parse(originalManifestText) as {
        designDnaStates: Array<[string, Record<string, unknown>]>;
      };
      mutator(tampered);
      await fs.writeFile(manifestPath, JSON.stringify(tampered), { mode: 0o600 });
      const tamperedRepo = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
      await assert.rejects(
        () => tamperedRepo.ensureInitialized(),
        expectedError,
        `${label}: reload must fail closed`
      );
      // Neither summary nor bundle export may expose any project's state after failed reload
      assert.equal(tamperedRepo.getDesignDnaSummary(projectA.projectId), null, `${label}: summary A must be null`);
      assert.equal(tamperedRepo.getDesignDnaSummary(projectB.projectId), null, `${label}: summary B must be null`);
      assert.equal(tamperedRepo.buildProjectDesignDnaBundle(projectA.projectId), null, `${label}: bundle A must be null`);
      assert.equal(tamperedRepo.buildProjectDesignDnaBundle(projectB.projectId), null, `${label}: bundle B must be null`);
    };

    // Case 1: Swapped state entries between Project A and Project B
    await writeTamperedAndVerifyFailClosed(
      (manifest) => {
        manifest.designDnaStates = [
          [projectA.projectId, structuredClone(entryB[1])],
          [projectB.projectId, structuredClone(entryA[1])],
        ];
      },
      /PERSISTED_DESIGN_DNA_PROJECT_MISMATCH/,
      'swapped project states'
    );

    // Case 2: Duplicate state key in manifest
    await writeTamperedAndVerifyFailClosed(
      (manifest) => {
        manifest.designDnaStates = [
          [projectA.projectId, structuredClone(entryA[1])],
          [projectA.projectId, structuredClone(entryA[1])],
        ];
      },
      /duplicate project key/i,
      'duplicate state key'
    );

    // Case 3: Rewritten libraryId to match Project A while keeping Project B's publicationName
    await writeTamperedAndVerifyFailClosed(
      (manifest) => {
        const forgedB = structuredClone(entryB[1]) as {
          library: { libraryId: string; publicationName: string };
        };
        forgedB.library.libraryId = `lib-${projectA.projectId}`;
        manifest.designDnaStates = [
          [projectA.projectId, forgedB],
          [projectB.projectId, structuredClone(entryB[1])],
        ];
      },
      /PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH/,
      'mismatched publicationName'
    );

    // Case 4: Rewritten libraryId AND publicationName on Project B's state, but carrying Project B's IDML source hashes
    await writeTamperedAndVerifyFailClosed(
      (manifest) => {
        const forgedB = structuredClone(entryB[1]) as {
          library: { libraryId: string; publicationName: string };
          eras: Array<{ publicationName: string }>;
        };
        forgedB.library.libraryId = `lib-${projectA.projectId}`;
        forgedB.library.publicationName = projectA.publicationTitle;
        for (const era of forgedB.eras) {
          era.publicationName = projectA.publicationTitle;
        }
        manifest.designDnaStates = [
          [projectA.projectId, forgedB],
          [projectB.projectId, structuredClone(entryB[1])],
        ];
      },
      /PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH/,
      'foreign source provenance hashes'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('9. Post-commit artifactStore.putSource() failure returns truthful accepted response with separately reported artifactStorage failure and idempotent recovery without duplicate ingest', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-artifact-fault-'));
  try {
    const projectsRoot = path.join(tmpDir, 'projects-v1');
    const artifactsRoot = path.join(tmpDir, 'artifacts-v1');
    const repo = await createLeasedTestProjectRepository(tmpDir);

    let failArtifactWrite = true;
    const artifactStore = new LocalArtifactStore(artifactsRoot, {
      fault: (point) => {
        if (failArtifactWrite && point === 'artifact-write') {
          failArtifactWrite = false;
          throw new Error('injected post-commit artifact-write failure');
        }
      },
    });
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
      artifactStore,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };

    try {
      const project = repo.createProject({
        name: 'Artifact Fault Recovery Project',
        publicationTitle: 'Artifakt Dergisi',
      });
      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');

      // Case A: putSource() throws after repository.ingestBuffer() has durably committed
      const formA = new FormData();
      formA.append(
        'file',
        new Blob([new Uint8Array(idmlBuf)], { type: 'application/octet-stream' }),
        'sayi91_forma01.idml'
      );
      const uploadRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
        method: 'POST',
        headers: {
          Origin: baseUrl,
          [LOCAL_API_TOKEN_HEADER]: localApiToken,
        },
        body: formA,
      });

      assert.equal(uploadRes.status, 201, 'Committed repository ingest must NOT return 422 when putSource() fails');
      const uploadBody = await uploadRes.json();
      assert.ok(uploadBody.file?.fileId);
      assert.equal(uploadBody.idmlReport?.fileId, uploadBody.file.fileId);
      assert.equal(uploadBody.designDnaExtraction?.status, 'completed');
      assert.equal(uploadBody.artifact, null);
      assert.equal(uploadBody.artifactStorage?.status, 'failed');
      assert.equal(uploadBody.artifactStorage?.retryable, true);
      assert.match(uploadBody.artifactStorage?.error ?? '', /injected post-commit artifact-write failure/);

      // Repository committed state is durable across disk reload and artifact store has zero orphaned entries
      assert.equal((await artifactStore.list()).length, 0);
      const reloadedRepo = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
      await reloadedRepo.ensureInitialized();
      const reloadedFiles = reloadedRepo.getWorkspaceSnapshot(project.projectId)?.files ?? [];
      assert.equal(reloadedFiles.length, 1);
      assert.equal(reloadedFiles[0]?.fileId, uploadBody.file.fileId);

      // Idempotent recovery via POST /api/projects/:projectId/files/:fileId/artifact-sync
      const syncRes1 = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/files/${encodeURIComponent(uploadBody.file.fileId)}/artifact-sync`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({}),
        }
      );
      assert.equal(syncRes1.status, 200);
      const syncBody1 = await syncRes1.json();
      assert.equal(syncBody1.file.fileId, uploadBody.file.fileId);
      assert.equal(syncBody1.artifactStorage.status, 'stored');
      assert.equal(syncBody1.artifactStorage.alreadyPresent, false);
      assert.equal(syncBody1.artifact.sha256, uploadBody.file.sha256);
      assert.equal(syncBody1.artifact.sizeBytes, uploadBody.file.sizeBytes);

      // Second recovery call is strictly idempotent: returns same artifactId, creates no duplicate artifact or fileId
      const syncRes2 = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/files/${encodeURIComponent(uploadBody.file.fileId)}/artifact-sync`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({}),
        }
      );
      assert.equal(syncRes2.status, 200);
      const syncBody2 = await syncRes2.json();
      assert.equal(syncBody2.artifact.artifactId, syncBody1.artifact.artifactId);
      assert.equal(syncBody2.artifactStorage.alreadyPresent, true);
      assert.equal((await artifactStore.list()).length, 1, 'Idempotent sync must not create duplicate artifacts');
      assert.equal(
        repo.getWorkspaceSnapshot(project.projectId)?.files.length,
        1,
        'Artifact recovery must not create a duplicate fileId in repository'
      );

      // Stored artifact bytes match repository committed bytes
      const storedBytes = await artifactStore.read(syncBody1.artifact.artifactId);
      const repoBytes = repo.getFileBuffer(uploadBody.file.fileId);
      assert.ok(repoBytes);
      assert.equal(Buffer.compare(storedBytes, repoBytes), 0);

      // Case B: putSource() returns mismatched digest/size after commit (simulated via spy)
      const originalPutSource = artifactStore.putSource.bind(artifactStore);
      let injectMismatchOnce = true;
      artifactStore.putSource = async (input) => {
        if (injectMismatchOnce) {
          injectMismatchOnce = false;
          const real = await originalPutSource(input);
          return { ...real, sha256: '0'.repeat(64) };
        }
        return originalPutSource(input);
      };

      const idmlBuf2 = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
      const formB = new FormData();
      formB.append(
        'file',
        new Blob([new Uint8Array(idmlBuf2)], { type: 'application/octet-stream' }),
        'sayi92_forma02.idml'
      );
      const mismatchRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
        method: 'POST',
        headers: {
          Origin: baseUrl,
          [LOCAL_API_TOKEN_HEADER]: localApiToken,
        },
        body: formB,
      });
      assert.equal(mismatchRes.status, 201, 'Digest mismatch after repo commit must report truthful 201 with artifactStorage failed');
      const mismatchBody = await mismatchRes.json();
      assert.equal(mismatchBody.artifact, null);
      assert.equal(mismatchBody.artifactStorage?.status, 'failed');
      assert.equal(mismatchBody.artifactStorage?.error, 'PERSISTED_SOURCE_INTEGRITY_MISMATCH');

      // Recovery on Case B finds the already-stored valid artifact idempotently without duplicating ingest
      const syncMismatch = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/files/${encodeURIComponent(mismatchBody.file.fileId)}/artifact-sync`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({}),
        }
      );
      assert.equal(syncMismatch.status, 200);
      const syncMismatchBody = await syncMismatch.json();
      assert.equal(syncMismatchBody.artifact.sha256, mismatchBody.file.sha256);
      assert.equal(repo.getWorkspaceSnapshot(project.projectId)?.files.length, 2);
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('10. Local-project DesignDnaConstraintBundle enforces local-analysis-only boundary, refuses synthetic mislabeling, and preserves read-only bundle export', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-bundle-origin-'));
  try {
    const projectsRoot = path.join(tmpDir, 'projects-v1');
    const repo = await createLeasedTestProjectRepository(tmpDir);
    await repo.ensureInitialized();

    const project = repo.createProject({
      name: 'Yerel Analiz Projesi',
      publicationTitle: 'Yerel Dergi',
    });
    const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
    const ingested = await repo.ingestBuffer(project.projectId, 'yerel_01.idml', idmlBuf, false);

    const summaryBefore = repo.getDesignDnaSummary(project.projectId);
    assert.ok(summaryBefore);

    // 1. Project-derived bundle uses local-project / uncalibrated-local-project (never synthetic)
    const bundle = repo.buildProjectDesignDnaBundle(project.projectId);
    assert.ok(bundle);
    assert.equal(bundle.corpusOrigin, 'local-project');
    assert.equal(bundle.calibrationStatus, 'uncalibrated-local-project');
    assert.equal(bundle.calibratedNativeMeasurement, false);
    assert.deepEqual(bundle.sourceCorpusHashes, [ingested.file.sha256.toLowerCase()]);
    assert.equal(validateDesignDnaConstraintBundle(bundle).valid, true);

    // Read-only invariant: building bundle never mutates stateVersion or lastExtractedAt
    const summaryAfter = repo.getDesignDnaSummary(project.projectId);
    assert.equal(summaryAfter?.stateVersion, summaryBefore.stateVersion);
    assert.equal(summaryAfter?.lastExtractedAt, summaryBefore.lastExtractedAt);

    // 2. Local-project bundles refuse synthetic-output / tracked-fixture targetUsage
    assert.throws(
      () =>
        buildDesignDnaConstraintBundle({
          bundleId: 'bad-local-synthetic-target',
          designEraId: bundle.designEraId,
          publicationName: bundle.publicationName,
          corpusOrigin: 'local-project',
          targetUsage: 'synthetic-output',
          archetypes: bundle.archetypes,
          rules: bundle.rules,
          sourceCorpusHashes: bundle.sourceCorpusHashes,
        }),
      /PRIVATE_CORPUS_SYNTHETIC_LEAKAGE/
    );
    assert.throws(
      () =>
        buildDesignDnaConstraintBundle({
          bundleId: 'bad-local-tracked-target',
          designEraId: bundle.designEraId,
          publicationName: bundle.publicationName,
          corpusOrigin: 'local-project',
          targetUsage: 'tracked-fixture',
          archetypes: bundle.archetypes,
          rules: bundle.rules,
          sourceCorpusHashes: bundle.sourceCorpusHashes,
        }),
      /PRIVATE_CORPUS_SYNTHETIC_LEAKAGE/
    );

    // 3. Local-project bundles cannot claim uncalibrated-synthetic, calibrated-real-held-out, or heldOutCalibrationEvidence
    assert.throws(
      () =>
        buildDesignDnaConstraintBundle({
          bundleId: 'bad-local-synth-status',
          designEraId: bundle.designEraId,
          publicationName: bundle.publicationName,
          corpusOrigin: 'local-project',
          calibrationStatus: 'uncalibrated-synthetic',
          archetypes: bundle.archetypes,
          rules: bundle.rules,
          sourceCorpusHashes: bundle.sourceCorpusHashes,
        }),
      /INVALID_DESIGN_DNA_CONSTRAINT_BUNDLE/
    );
    assert.throws(
      () =>
        buildDesignDnaConstraintBundle({
          bundleId: 'bad-local-cal-status',
          designEraId: bundle.designEraId,
          publicationName: bundle.publicationName,
          corpusOrigin: 'local-project',
          calibrationStatus: 'calibrated-real-held-out',
          heldOutCalibrationEvidence: {
            heldOutIssueCount: 5,
            calibrationReceiptSha256: 'a'.repeat(64),
            calibratedAt: '2026-12-26T00:00:00.000Z',
          },
          archetypes: bundle.archetypes,
          rules: bundle.rules,
          sourceCorpusHashes: bundle.sourceCorpusHashes,
        }),
      /INVALID_DESIGN_DNA_CONSTRAINT_BUNDLE/
    );

    // 4. Tampering corpusOrigin on a validated bundle fails validation
    assert.equal(
      validateDesignDnaConstraintBundle({ ...bundle, corpusOrigin: 'synthetic' }).valid,
      false
    );

    // 5. Downstream consumer (toOfflinePlanningLibrary + LiveDesignDnaAdapter) remains compatible & uncalibrated
    const planningLib = toOfflinePlanningLibrary(bundle);
    const adapter = new LiveDesignDnaAdapter(planningLib);
    assert.equal(adapter.isAvailable(), true);
    assert.equal(isVerifiedRealProvenance(), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('11. Review transition semantics contract: reversible latest-decision overwrite (approved<->rejected, repeated same decision), sample-only refusal, stale-version 409, and reload persistence', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-review-contract-'));
  try {
    const projectsRoot = path.join(tmpDir, 'projects-v1');
    const repo = await createLeasedTestProjectRepository(tmpDir);
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };

    try {
      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');

      // 1. Store-level contract: sample-only refusal
      const sampleReport = await inspectIdmlBuffer(idmlBuf, {
        fileId: 'sample-refusal-01',
        fileName: 'minimal-valid.idml',
        isSampleData: true,
      });
      const sampleFeatures = extractPublicationLayoutFeatures(sampleReport);
      const sampleArch = deriveLayoutArchetypes(sampleFeatures, 'era-sample')[0];
      const sampleRule = synthesizeDesignRules([sampleFeatures], {
        eraId: 'era-sample',
        contributingIssueHashes: [sampleReport.sha256],
      })[0];
      const sampleStore = new ArchetypeLibraryStore('lib-sample', 'Sample');
      sampleStore.registerArchetype({
        ...sampleArch,
        status: 'sample-only',
        provenance: { ...sampleArch.provenance, reviewLifecycleStatus: 'sample' },
      });
      sampleStore.registerRule({
        ...sampleRule,
        status: 'sample-only',
        provenance: { ...sampleRule.provenance, reviewLifecycleStatus: 'sample' },
      });
      assert.throws(
        () =>
          sampleStore.reviewArchetype(sampleArch.archetypeId, {
            decision: 'approved',
            actorId: 'editor-1',
            reason: 'Örnek veri onay denemesi',
          }),
        /DESIGN_DNA_SAMPLE_IMMUTABLE/
      );
      assert.throws(
        () =>
          sampleStore.reviewRule(sampleRule.ruleId, {
            decision: 'approved',
            actorId: 'editor-1',
            reason: 'Örnek veri kural onay denemesi',
          }),
        /DESIGN_DNA_SAMPLE_IMMUTABLE/
      );

      // 2. HTTP-level sample project refusal (project-demo-mizan)
      const sampleHttpRes = await fetch(
        `${baseUrl}/api/projects/project-demo-mizan/design-dna/rules/any-rule/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-1',
            reason: 'Örnek proje kural denemesi',
            expectedStateVersion: 1,
          }),
        }
      );
      assert.equal(sampleHttpRes.status, 422);
      assert.match((await sampleHttpRes.json()).error ?? '', /ORNEK_PROJE_SALT_OKUNUR/);

      // 3. Real project: inferred -> approved -> rejected -> repeated rejected -> approved
      const project = repo.createProject({
        name: 'İnceleme Semantiği Projesi',
        publicationTitle: 'Semantik Dergi',
      });
      await repo.ingestBuffer(project.projectId, 'semantik_01.idml', idmlBuf, false);
      const initial = repo.getDesignDnaSummary(project.projectId);
      assert.ok(initial);
      const targetArch = initial.archetypes[0];
      const targetRule = initial.rules[0];
      assert.ok(targetArch && targetRule);

      const evalReq = {
        schemaVersion: SCHEMA_VERSION,
        requestId: 'req-review-sem',
        targetDesignEraId: initial.activeEraId,
        editorialContentRole: targetArch.contentRole,
        manuscriptMetrics: {
          wordCount: targetArch.softConstraints.optimalWords ?? Math.max(200, targetArch.hardConstraints.minWords ?? 200),
          characterCount: (targetArch.softConstraints.optimalWords ?? 400) * 6,
          paragraphCount: 4,
          imageCount: targetArch.hardConstraints.minImages,
          tableCount: 0,
          footnoteCount: 0,
          hasSubtitle: false,
          hasByline: false,
          pullquoteCount: 0,
        },
        editorialPreferences: {
          targetPageBudget: targetArch.pageCount,
          allowPageBudgetFlexibility: true,
          minimumConfidenceThreshold: 0.4,
        },
      };

      // Step A: inferred-candidate -> approved
      const v1 = initial.stateVersion;
      const approveRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(targetArch.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-alpha',
            reason: 'İlk onay kararı',
            expectedStateVersion: v1,
          }),
        }
      );
      assert.equal(approveRes.status, 200);
      const afterApprove = await approveRes.json();
      assert.equal(afterApprove.archetype.status, 'approved');
      assert.equal(afterApprove.archetype.provenance.reviewLifecycleStatus, 'approved');
      assert.equal(afterApprove.archetype.provenance.reviewedBy, 'editor-alpha');
      assert.equal(afterApprove.archetype.provenance.reviewNote, 'İlk onay kararı');
      assert.equal(afterApprove.designDna.stateVersion, v1 + 1);
      assert.equal(evaluateHardConstraints(afterApprove.archetype, evalReq).passed, true);

      // Step B: approved -> rejected (reversible transition overwrites latest reviewedBy/reviewNote)
      const v2 = afterApprove.designDna.stateVersion;
      const rejectRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(targetArch.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'rejected',
            actorId: 'editor-beta',
            reason: 'Onay geri çekildi',
            expectedStateVersion: v2,
          }),
        }
      );
      assert.equal(rejectRes.status, 200);
      const afterReject = await rejectRes.json();
      assert.equal(afterReject.archetype.status, 'rejected');
      assert.equal(afterReject.archetype.provenance.reviewLifecycleStatus, 'rejected');
      assert.equal(afterReject.archetype.provenance.reviewedBy, 'editor-beta');
      assert.equal(afterReject.archetype.provenance.reviewNote, 'Onay geri çekildi');
      assert.equal(afterReject.designDna.stateVersion, v2 + 1);
      assert.equal(evaluateHardConstraints(afterReject.archetype, evalReq).passed, false);

      // Step C: repeated same decision (rejected -> rejected) updates latest metadata & increments stateVersion
      const v3 = afterReject.designDna.stateVersion;
      const repeatRejectRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(targetArch.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'rejected',
            actorId: 'editor-gamma',
            reason: 'Güncellenmiş ret gerekçesi',
            expectedStateVersion: v3,
          }),
        }
      );
      assert.equal(repeatRejectRes.status, 200);
      const afterRepeat = await repeatRejectRes.json();
      assert.equal(afterRepeat.archetype.status, 'rejected');
      assert.equal(afterRepeat.archetype.provenance.reviewedBy, 'editor-gamma');
      assert.equal(afterRepeat.archetype.provenance.reviewNote, 'Güncellenmiş ret gerekçesi');
      assert.equal(afterRepeat.designDna.stateVersion, v3 + 1);

      // Step D: stale expectedStateVersion is rejected with 409 without overwriting latest decision
      const staleRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(targetArch.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'stale-editor',
            reason: 'Bayat sürüm denemesi',
            expectedStateVersion: v2,
          }),
        }
      );
      assert.equal(staleRes.status, 409);
      const staleBody = await staleRes.json();
      assert.equal(staleBody.currentStateVersion, v3 + 1);
      assert.match(staleBody.error ?? '', /DESIGN_DNA_VERSION_CONFLICT/);

      // Step E: Same reversible & repeated semantics on rules (approved -> rejected -> repeated rejected)
      const ruleApprove = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/rules/${encodeURIComponent(targetRule.ruleId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-alpha',
            reason: 'Kural onayı',
            expectedStateVersion: v3 + 1,
          }),
        }
      );
      assert.equal(ruleApprove.status, 200);
      const afterRuleApprove = await ruleApprove.json();
      const ruleReject = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/rules/${encodeURIComponent(targetRule.ruleId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'rejected',
            actorId: 'editor-beta',
            reason: 'Kural reddi',
            expectedStateVersion: afterRuleApprove.designDna.stateVersion,
          }),
        }
      );
      assert.equal(ruleReject.status, 200);
      const afterRuleReject = await ruleReject.json();
      assert.equal(afterRuleReject.rule.status, 'rejected');
      assert.equal(afterRuleReject.rule.provenance.reviewedBy, 'editor-beta');
      assert.equal(afterRuleReject.rule.provenance.reviewNote, 'Kural reddi');

      // Step F: Disk reload preserves latest decision & stateVersion and still rejects stale versions
      const reloadedRepo = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
      await reloadedRepo.ensureInitialized();
      const reloadedSummary = reloadedRepo.getDesignDnaSummary(project.projectId);
      assert.ok(reloadedSummary);
      assert.equal(reloadedSummary.stateVersion, afterRuleReject.designDna.stateVersion);
      const reloadedArch = reloadedSummary.archetypes.find((a) => a.archetypeId === targetArch.archetypeId);
      const reloadedRule = reloadedSummary.rules.find((r) => r.ruleId === targetRule.ruleId);
      assert.equal(reloadedArch?.status, 'rejected');
      assert.equal(reloadedArch?.provenance.reviewedBy, 'editor-gamma');
      assert.equal(reloadedArch?.provenance.reviewNote, 'Güncellenmiş ret gerekçesi');
      assert.equal(reloadedRule?.status, 'rejected');
      assert.equal(reloadedRule?.provenance.reviewedBy, 'editor-beta');
      assert.equal(reloadedRule?.provenance.reviewNote, 'Kural reddi');
      assert.throws(
        () =>
          reloadedRepo.reviewDesignDnaArchetype(project.projectId, targetArch.archetypeId, {
            decision: 'approved',
            actorId: 'editor-stale-reload',
            reason: 'Reload sonrası bayat sürüm',
            expectedStateVersion: v1,
          }),
        /DESIGN_DNA_VERSION_CONFLICT/
      );
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('12. Multi-era GET /design-dna?eraId=... returns era-scoped designProfile read-only without mutating activeEraId and allows non-active era reviews while preserving cross-era 422 guards', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-multiera-'));
  try {
    const repository = await createLeasedTestProjectRepository(tmpDir);
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repository,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };
    const localGetHeaders = {
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };

    try {
      const project = repository.createProject({
        name: 'Multi-Era Test Project',
        publicationTitle: 'Çok Dönemli Dergi',
      });
      await repository.ingestBuffer(
        project.projectId,
        'minimal-valid.idml',
        await buildSyntheticIdmlBuffer('minimal-valid'),
        false
      );

      // Extract Era 1
      const era1ExtractRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/extract`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({ eraId: 'era-2025-ilkbahar', eraLabel: '2025 İlkbahar' }),
        }
      );
      assert.equal(era1ExtractRes.status, 200);
      const era1Extracted = await era1ExtractRes.json();
      assert.equal(era1Extracted.designDna.activeEraId, 'era-2025-ilkbahar');
      assert.ok(era1Extracted.designDna.archetypes.length >= 1);
      assert.ok(era1Extracted.designDna.rules.length >= 1);

      // Extract Era 2 (becomes activeEraId)
      const era2ExtractRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/extract`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({ eraId: 'era-2026-sonbahar', eraLabel: '2026 Sonbahar' }),
        }
      );
      assert.equal(era2ExtractRes.status, 200);
      const era2Extracted = await era2ExtractRes.json();
      assert.equal(era2Extracted.designDna.activeEraId, 'era-2026-sonbahar');
      assert.ok(
        era2Extracted.designDna.availableEraIds.includes('era-2025-ilkbahar') &&
          era2Extracted.designDna.availableEraIds.includes('era-2026-sonbahar'),
        'Should expose both extracted eras in availableEraIds'
      );

      // Read-only GET for non-active Era 1
      const era1GetRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna?eraId=era-2025-ilkbahar`,
        { headers: localGetHeaders }
      );
      assert.equal(era1GetRes.status, 200);
      assert.equal(era1GetRes.headers.get('cache-control'), 'no-store');
      const era1View = await era1GetRes.json();

      assert.equal(era1View.designDna.activeEraId, 'era-2025-ilkbahar');
      assert.ok(
        era1View.designDna.archetypes.every(
          (a: { designEraId: string }) => a.designEraId === 'era-2025-ilkbahar'
        )
      );
      assert.ok(
        era1View.designDna.rules.every(
          (r: { designEraId: string }) => r.designEraId === 'era-2025-ilkbahar'
        )
      );
      // Verify designProfile rules & archetypes match Era 1 (not Era 2!)
      const era1ArchIds = new Set(
        era1View.designDna.archetypes.map((a: { archetypeId: string }) => a.archetypeId)
      );
      const era1RuleIds = new Set(
        era1View.designDna.rules.map((r: { ruleId: string }) => r.ruleId)
      );
      assert.equal(era1View.designProfile.archetypes.length, era1ArchIds.size);
      assert.ok(
        era1View.designProfile.archetypes.every((a: { archetypeId: string }) =>
          era1ArchIds.has(a.archetypeId)
        )
      );
      assert.equal(era1View.designProfile.rules.length, era1RuleIds.size);
      assert.ok(
        era1View.designProfile.rules.every((r: { ruleId: string }) => era1RuleIds.has(r.ruleId))
      );

      const unknownEraRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna?eraId=era-unknown`,
        { headers: localGetHeaders }
      );
      assert.equal(unknownEraRes.status, 404);

      // Verify state.activeEraId was NOT mutated by GET ?eraId=...
      const defaultSummary = repository.getDesignDnaSummary(project.projectId);
      assert.equal(defaultSummary?.activeEraId, 'era-2026-sonbahar');

      // Review an Era 1 archetype with matching expectedEraId -> HTTP 200
      const era1Arch = era1View.designDna.archetypes[0];
      const era1Rule = era1View.designDna.rules[0];
      const approveEra1ArchRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(era1Arch.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-multiera',
            reason: 'Geçmiş dönem arketip onayı',
            expectedEraId: 'era-2025-ilkbahar',
            expectedStateVersion: era1View.designDna.stateVersion,
          }),
        }
      );
      assert.equal(approveEra1ArchRes.status, 200);
      const approvedEra1Arch = await approveEra1ArchRes.json();
      assert.equal(approvedEra1Arch.archetype.status, 'approved');
      assert.equal(approvedEra1Arch.designDna.activeEraId, 'era-2025-ilkbahar');
      assert.ok(
        approvedEra1Arch.designProfile.archetypes.some(
          (a: { archetypeId: string; status: string }) =>
            a.archetypeId === era1Arch.archetypeId && a.status === 'approved'
        )
      );
      // Active workspace era must still be Era 2
      assert.equal(repository.getDesignDnaSummary(project.projectId)?.activeEraId, 'era-2026-sonbahar');

      // Review an Era 1 rule with matching expectedEraId -> HTTP 200
      const approveEra1RuleRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/rules/${encodeURIComponent(era1Rule.ruleId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-multiera',
            reason: 'Geçmiş dönem kural onayı',
            expectedEraId: 'era-2025-ilkbahar',
            expectedStateVersion: approvedEra1Arch.designDna.stateVersion,
          }),
        }
      );
      assert.equal(approveEra1RuleRes.status, 200);
      const approvedEra1Rule = await approveEra1RuleRes.json();
      assert.equal(approvedEra1Rule.rule.status, 'approved');

      // Cross-era mismatch (sending Era 2 expectedEraId for Era 1 archetype) -> HTTP 422
      const crossEraRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(era1Arch.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'rejected',
            actorId: 'editor-multiera',
            reason: 'Çapraz dönem denemesi',
            expectedEraId: 'era-2026-sonbahar',
            expectedStateVersion: approvedEra1Rule.designDna.stateVersion,
          }),
        }
      );
      assert.equal(crossEraRes.status, 422);
      const crossEraBody = await crossEraRes.json();
      assert.match(crossEraBody.error, /CROSS_ERA_CONTAMINATION_PREVENTED/);
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('13. recommendArchetypes approvedOnly excludes unapproved/rejected candidates and workbench era helpers enforce scope & validation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-dna-recs-'));
  try {
    const repo = await createLeasedTestProjectRepository(tmpDir);
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Recommendation Filter Test',
      publicationTitle: 'Öneri Filtre Dergisi',
    });
    await repo.ingestBuffer(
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

    const snap = repo.getWorkspaceSnapshot(project.projectId);
    assert.ok(snap && snap.articles.length >= 1 && snap.archetypes.length >= 1);
    const article = snap.articles[0]!;

    // All newly extracted archetypes are inferred-candidate -> approvedOnly must return empty
    const beforeApprove = recommendArchetypes(article, snap.archetypes, 3, { approvedOnly: true });
    assert.equal(beforeApprove.length, 0);

    // Approve one archetype -> approvedOnly returns only approved archetype
    const summary = repo.getDesignDnaSummary(project.projectId)!;
    const firstArch = summary.archetypes[0]!;
    repo.reviewDesignDnaArchetype(project.projectId, firstArch.archetypeId, {
      decision: 'approved',
      actorId: 'editor-test',
      reason: 'Onaylandı',
      expectedEraId: firstArch.designEraId,
      expectedStateVersion: summary.stateVersion,
    });
    const afterApproveSnap = repo.getWorkspaceSnapshot(project.projectId)!;
    const afterApprove = recommendArchetypes(article, afterApproveSnap.archetypes, 3, {
      approvedOnly: true,
    });
    assert.equal(afterApprove.length, 1);
    assert.equal(afterApprove[0]!.archetypeId, firstArch.archetypeId);
    assert.equal(afterApprove[0]!.status, 'approved');

    // Workbench resolveViewedDesignDna never mixes projects or mismatched eras
    const resolvedDefault = resolveViewedDesignDna({
      snapshot: afterApproveSnap,
      selectedProjectId: project.projectId,
      selectedDesignEraId: '',
      viewedState: null,
    });
    assert.equal(resolvedDefault.matchesSelectedEra, true);
    assert.equal(resolvedDefault.effectiveEraId, summary.activeEraId);

    const resolvedMismatchedEra = resolveViewedDesignDna({
      snapshot: afterApproveSnap,
      selectedProjectId: project.projectId,
      selectedDesignEraId: 'era-other',
      viewedState: null,
    });
    assert.equal(resolvedMismatchedEra.matchesSelectedEra, false);

    // Inline new era validation
    assert.equal(validateNewDesignEraInput({ eraId: '   ', eraLabel: 'Etiket' }).valid, false);
    assert.equal(validateNewDesignEraInput({ eraId: 'era-2', eraLabel: '   ' }).valid, false);
    assert.equal(
      validateNewDesignEraInput({ eraId: 'a'.repeat(81), eraLabel: 'Etiket' }).valid,
      false
    );
    const validEra = validateNewDesignEraInput({
      eraId: '  era-2026-kis  ',
      eraLabel: '  2026 Kış  ',
    });
    assert.deepEqual(validEra, {
      valid: true,
      eraId: 'era-2026-kis',
      eraLabel: '2026 Kış',
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

type CommittedDesignDnaSnapshot = {
  summary: NonNullable<ReturnType<ProjectRepository['getDesignDnaSummary']>>;
  profile: NonNullable<NonNullable<ReturnType<ProjectRepository['getWorkspaceSnapshot']>>['designProfile']>;
};

interface TransactionalDesignDnaFixture {
  tmpDir: string;
  repo: ProjectRepository;
  projectId: string;
  articleId: string | undefined;
  committed: CommittedDesignDnaSnapshot;
  targetRuleId: string;
  targetRuleStatus: string;
  targetArchId: string;
  targetArchStatus: string;
  setFailManifestWrite: (enabled: boolean) => void;
}

function readCommittedDesignDnaSnapshot(
  targetRepo: ProjectRepository,
  projectId: string,
  contextLabel = 'committed snapshot',
): CommittedDesignDnaSnapshot {
  const summary = targetRepo.getDesignDnaSummary(projectId);
  const snapshot = targetRepo.getWorkspaceSnapshot(projectId);
  assert.ok(summary, `${contextLabel}: summary must still exist`);
  assert.ok(snapshot, `${contextLabel}: workspace snapshot must still exist`);
  assert.ok(snapshot.designProfile, `${contextLabel}: designProfile must still exist`);
  return { summary, profile: snapshot.designProfile };
}

async function setupTransactionalDesignDnaFixture(): Promise<TransactionalDesignDnaFixture> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-design-dna-tx-unit-'));
  let failManifestWrite = false;
  const repo = await createLeasedTestProjectRepository(tmpDir, {
    fault: (stage) => {
      if (failManifestWrite && stage === 'manifest-write') {
        throw new Error('INJECTED_MANIFEST_WRITE_FAULT');
      }
    },
  });
  await repo.ensureInitialized();

  const project = repo.createProject({
    name: 'Transactional Rollback Dergi',
    publicationTitle: 'Transactional Rollback Dergi',
  });
  const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
  await repo.ingestBuffer(project.projectId, 'issue-tx.idml', idmlBuf, false);
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  const ingestedDocx = await repo.ingestBuffer(project.projectId, 'article-tx.docx', docxBuf, false);
  const articleId = ingestedDocx.article ? ingestedDocx.article.articleId : undefined;

  const initialSummary = repo.getDesignDnaSummary(project.projectId);
  assert.ok(initialSummary);
  assert.equal(initialSummary.stateVersion, 1);
  const initialArch = initialSummary.archetypes[0];
  assert.ok(initialArch);
  // Approve the archetype so recordDesignDnaOverride passes domain preconditions and reaches transactional persistence
  repo.reviewDesignDnaArchetype(project.projectId, initialArch.archetypeId, {
    decision: 'approved',
    actorId: 'editor-setup',
    reason: 'Override testi için arketip onayı',
    expectedEraId: initialSummary.activeEraId,
    expectedStateVersion: initialSummary.stateVersion,
  });

  const committed = readCommittedDesignDnaSnapshot(repo, project.projectId);
  assert.equal(committed.summary.stateVersion, 2);
  const targetRule = committed.summary.rules[0];
  const targetArch = committed.summary.archetypes.find((a) => a.archetypeId === initialArch.archetypeId);
  assert.ok(targetRule);
  assert.ok(targetArch);
  assert.equal(targetArch.status, 'approved');

  return {
    tmpDir,
    repo,
    projectId: project.projectId,
    articleId,
    committed,
    targetRuleId: targetRule.ruleId,
    targetRuleStatus: targetRule.status,
    targetArchId: targetArch.archetypeId,
    targetArchStatus: targetArch.status,
    setFailManifestWrite: (enabled: boolean) => {
      failManifestWrite = enabled;
    },
  };
}

function assertDesignDnaStateUnchanged(
  targetRepo: ProjectRepository,
  fixture: TransactionalDesignDnaFixture,
  expected: CommittedDesignDnaSnapshot,
  contextLabel: string,
): void {
  const current = readCommittedDesignDnaSnapshot(targetRepo, fixture.projectId, contextLabel);
  assert.equal(current.summary.stateVersion, expected.summary.stateVersion, `${contextLabel}: stateVersion must remain unchanged`);
  assert.equal(current.summary.activeEraId, expected.summary.activeEraId, `${contextLabel}: activeEraId must remain unchanged`);
  const currentRule = current.summary.rules.find((r) => r.ruleId === fixture.targetRuleId);
  const currentArch = current.summary.archetypes.find((a) => a.archetypeId === fixture.targetArchId);
  assert.ok(currentRule, `${contextLabel}: target rule must still exist`);
  assert.ok(currentArch, `${contextLabel}: target archetype must still exist`);
  assert.equal(currentRule.status, fixture.targetRuleStatus, `${contextLabel}: rule status must remain unchanged`);
  assert.equal(currentArch.status, fixture.targetArchStatus, `${contextLabel}: archetype status must remain unchanged`);
  assert.equal(
    current.summary.overrideTraces.length,
    expected.summary.overrideTraces.length,
    `${contextLabel}: overrideTraces.length must remain unchanged`,
  );
  assert.deepEqual(current.profile, expected.profile, `${contextLabel}: designProfile must remain unchanged`);
}

function assertAllDesignDnaMutationsBlocked(params: {
  targetRepo: ProjectRepository;
  fixture: TransactionalDesignDnaFixture;
  expected: CommittedDesignDnaSnapshot;
  errorPattern: RegExp;
  scenarioLabel: string;
}): void {
  const { targetRepo, fixture, expected, errorPattern, scenarioLabel } = params;
  const { projectId, articleId, targetRuleId, targetArchId } = fixture;
  const actorId = `editor-${scenarioLabel}`;
  const reason = `Engellenen yazma testi (${scenarioLabel})`;

  assert.throws(
    () => targetRepo.extractDesignDna(projectId, { eraId: `era-${scenarioLabel}`, eraLabel: `Blocked ${scenarioLabel}` }),
    errorPattern,
  );
  assertDesignDnaStateUnchanged(targetRepo, fixture, expected, `${scenarioLabel} extractDesignDna`);

  assert.throws(
    () =>
      targetRepo.reviewDesignDnaRule(projectId, targetRuleId, {
        decision: 'approved',
        actorId,
        reason,
        expectedEraId: expected.summary.activeEraId,
        expectedStateVersion: expected.summary.stateVersion,
      }),
    errorPattern,
  );
  assertDesignDnaStateUnchanged(targetRepo, fixture, expected, `${scenarioLabel} reviewDesignDnaRule`);

  assert.throws(
    () =>
      targetRepo.reviewDesignDnaArchetype(projectId, targetArchId, {
        decision: 'rejected',
        actorId,
        reason,
        expectedEraId: expected.summary.activeEraId,
        expectedStateVersion: expected.summary.stateVersion,
      }),
    errorPattern,
  );
  assertDesignDnaStateUnchanged(targetRepo, fixture, expected, `${scenarioLabel} reviewDesignDnaArchetype`);

  assert.throws(
    () =>
      targetRepo.recordDesignDnaOverride(projectId, {
        articleId,
        targetDesignEraId: expected.summary.activeEraId,
        selectedDesignEraId: expected.summary.activeEraId,
        selectedArchetypeId: targetArchId,
        actorId,
        reason,
        expectedStateVersion: expected.summary.stateVersion,
      }),
    errorPattern,
  );
  assertDesignDnaStateUnchanged(targetRepo, fixture, expected, `${scenarioLabel} recordDesignDnaOverride`);
}

test('14. Transactional Design DNA mutations roll back in-memory state on read-only repositories, invalidated writer leases, and injected manifest-write faults', async () => {
  const fixture = await setupTransactionalDesignDnaFixture();
  try {
    // A. Injected manifest-write fault rolls back all 4 Design DNA mutations atomically
    fixture.setFailManifestWrite(true);
    assertAllDesignDnaMutationsBlocked({
      targetRepo: fixture.repo,
      fixture,
      expected: fixture.committed,
      errorPattern: /INJECTED_MANIFEST_WRITE_FAULT/,
      scenarioLabel: 'manifest-write-fault',
    });
    fixture.setFailManifestWrite(false);

    // B. Read-only repository rejects all 4 Design DNA mutations without dirtying memory
    const readOnlyRepo = new ProjectRepository(path.join(fixture.tmpDir, 'projects-v1'), undefined, {
      accessMode: 'read-only',
    });
    await readOnlyRepo.ensureInitialized();
    const roExpected = readCommittedDesignDnaSnapshot(readOnlyRepo, fixture.projectId, 'read-only initial');
    assertAllDesignDnaMutationsBlocked({
      targetRepo: readOnlyRepo,
      fixture,
      expected: roExpected,
      errorPattern: /REPOSITORY_READ_ONLY/,
      scenarioLabel: 'read-only',
    });

    // C. Released / invalidated writer lease rejects all 4 Design DNA mutations without dirtying memory
    await releaseLeasedTestProjectRepository(fixture.repo);
    assertAllDesignDnaMutationsBlocked({
      targetRepo: fixture.repo,
      fixture,
      expected: fixture.committed,
      errorPattern: /PROJECT_WRITER_/,
      scenarioLabel: 'released-lease',
    });
  } finally {
    await fs.rm(fixture.tmpDir, { recursive: true, force: true });
  }
});

test('15. Design DNA POST routes return HTTP 503 on write-authority and uncertain-persistence errors while keeping GET reads uncorrupted', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-design-dna-tx-http-'));
  try {
    let failDirFsync = false;
    const repo = await createLeasedTestProjectRepository(tmpDir, {
      fault: (stage) => {
        if (failDirFsync && stage === 'manifest-directory-fsync') {
          throw new Error('INJECTED_DIR_FSYNC_FAULT');
        }
      },
    });
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localGetHeaders = {
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };

    try {
      const project = repo.createProject({
        name: 'HTTP 503 Dergisi',
        publicationTitle: 'HTTP 503 Dergisi',
      });
      const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
      await repo.ingestBuffer(project.projectId, 'issue-503.idml', idmlBuf, false);

      const initialSummary = repo.getDesignDnaSummary(project.projectId);
      assert.ok(initialSummary);
      assert.equal(initialSummary.stateVersion, 1);
      const initialArchId = initialSummary.archetypes[0].archetypeId;
      // Approve the archetype so POST /overrides passes domain preconditions and exercises transactional persistence
      repo.reviewDesignDnaArchetype(project.projectId, initialArchId, {
        decision: 'approved',
        actorId: 'editor-setup',
        reason: 'HTTP 503 override testi için arketip onayı',
        expectedEraId: initialSummary.activeEraId,
        expectedStateVersion: initialSummary.stateVersion,
      });

      const beforeGetRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna`, {
        headers: localGetHeaders,
      });
      assert.equal(beforeGetRes.status, 200);
      const beforePayload = await beforeGetRes.json();
      assert.equal(beforePayload.designDna.stateVersion, 2);
      const targetRuleId: string = beforePayload.designDna.rules[0].ruleId;
      const targetArchId: string = initialArchId;
      const activeEraId: string = beforePayload.designDna.activeEraId;
      const committedVersion: number = beforePayload.designDna.stateVersion;

      const postAllMutations = async () => {
        const extractRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/extract`, {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({ eraId: 'era-blocked-503', eraLabel: 'Blocked Era' }),
        });
        const ruleRes = await fetch(
          `${baseUrl}/api/projects/${project.projectId}/design-dna/rules/${encodeURIComponent(targetRuleId)}/review`,
          {
            method: 'POST',
            headers: localHeaders,
            body: JSON.stringify({
              decision: 'approved',
              actorId: 'editor-503',
              reason: '503 testi',
              expectedEraId: activeEraId,
              expectedStateVersion: committedVersion,
            }),
          },
        );
        const archRes = await fetch(
          `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(targetArchId)}/review`,
          {
            method: 'POST',
            headers: localHeaders,
            body: JSON.stringify({
              decision: 'rejected',
              actorId: 'editor-503',
              reason: '503 testi',
              expectedEraId: activeEraId,
              expectedStateVersion: committedVersion,
            }),
          },
        );
        const overrideRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/overrides`, {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            targetDesignEraId: activeEraId,
            selectedDesignEraId: activeEraId,
            selectedArchetypeId: targetArchId,
            actorId: 'editor-503',
            reason: '503 override testi',
            expectedStateVersion: committedVersion,
          }),
        });
        const eraRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/active-era`, {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({ eraId: activeEraId, expectedStateVersion: committedVersion }),
        });
        return { extractRes, ruleRes, archRes, overrideRes, eraRes };
      };

      // A. Trigger persistenceUncertain via manifest-directory-fsync fault; route handlers must return HTTP 503
      failDirFsync = true;
      const triggerUncertainRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/extract`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ eraId: 'era-uncertain-trigger', eraLabel: 'Uncertain Trigger' }),
      });
      assert.equal(triggerUncertainRes.status, 422);
      failDirFsync = false;

      // Subsequent calls to all five POST routes hit PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED -> HTTP 503
      const uncertainResults = await postAllMutations();
      for (const [label, res] of Object.entries(uncertainResults)) {
        assert.equal(res.status, 503, `${label} must return HTTP 503 on PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED`);
        const body = await res.json();
        assert.match(body.error ?? '', /^PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED/);
      }

      // GET /design-dna and GET /design-dna/bundle must still serve committed state (stateVersion = 2)
      const afterUncertainGet = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna`, {
        headers: localGetHeaders,
      });
      assert.equal(afterUncertainGet.status, 200);
      const afterUncertainPayload = await afterUncertainGet.json();
      assert.equal(afterUncertainPayload.designDna.stateVersion, committedVersion);
      assert.equal(afterUncertainPayload.designDna.activeEraId, activeEraId);
      assert.equal(afterUncertainPayload.designDna.overrideTraces.length, 0);

      const afterUncertainBundle = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/bundle`, {
        headers: localGetHeaders,
      });
      assert.equal(afterUncertainBundle.status, 200);
      const bundlePayload = await afterUncertainBundle.json();
      assert.equal(bundlePayload.designEraId, activeEraId);

      // B. Releasing the writer lease also causes all five POST routes to return HTTP 503
      await releaseLeasedTestProjectRepository(repo);
      const releasedResults = await postAllMutations();
      for (const [label, res] of Object.entries(releasedResults)) {
        assert.equal(res.status, 503, `${label} must return HTTP 503 when writer lease is released`);
        const body = await res.json();
        assert.match(body.error ?? '', /^PROJECT_WRITER_/);
      }
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('14. POST /api/projects/:projectId/design-dna/active-era persists activeEraId, syncs designProfile tokens, enforces guards/409/404/422, and enables post-switch reviews without 422 cross-era errors', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-design-dna-active-era-'));
  try {
    const projectsRoot = path.join(tmpDir, 'projects-v1');
    const repo = await createLeasedTestProjectRepository(tmpDir);
    const app = await createAppServer({
      dataRoot: tmpDir,
      projectRepository: repo,
    });
    const localApiToken = String(app.locals.localApiToken);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const localHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      [LOCAL_API_TOKEN_HEADER]: localApiToken,
    };

    try {
      const project = repo.createProject({
        name: 'Çok Dönemli Dergi',
        publicationTitle: 'Çok Dönemli Kültür Dergisi',
      });

      const idmlBuf1 = await buildSyntheticIdmlBuffer('minimal-valid');
      await repo.ingestBuffer(project.projectId, 'sayi-01.idml', idmlBuf1, false);

      // Extract a second era so we have two eras (era-2026-default and era-2026-fall)
      const extractSecondRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/extract`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            eraId: 'era-2026-fall',
            eraLabel: '2026 Sonbahar Dönemi',
          }),
        }
      );
      assert.equal(extractSecondRes.status, 200);
      const afterSecondExtract = await extractSecondRes.json();
      assert.equal(afterSecondExtract.designDna.activeEraId, 'era-2026-fall');
      assert.ok(afterSecondExtract.designDna.archetypes.length > 0);
      const currentVersion = afterSecondExtract.designDna.stateVersion;

      // Guard 1: cross-origin rejected with 403
      const evilOriginRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/active-era`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://evil.example.com',
            [LOCAL_API_TOKEN_HEADER]: localApiToken,
          },
          body: JSON.stringify({
            eraId: 'era-2026-default',
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(evilOriginRes.status, 403);

      // Guard 2: sample project rejected with 422
      const sampleProject = repo.listProjects().find((p) => p.isSampleData);
      assert.ok(sampleProject, 'Sample project must exist');
      const sampleSwitchRes = await fetch(
        `${baseUrl}/api/projects/${sampleProject.projectId}/design-dna/active-era`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            eraId: 'era-2026-default',
            expectedStateVersion: 1,
          }),
        }
      );
      assert.equal(sampleSwitchRes.status, 422);
      const sampleSwitchBody = await sampleSwitchRes.json();
      assert.match(sampleSwitchBody.error ?? '', /ORNEK_PROJE_SALT_OKUNUR/);

      // Guard 3: unknown eraId returns 404
      const unknownEraRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/active-era`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            eraId: 'era-nonexistent-9999',
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(unknownEraRes.status, 404);
      const unknownEraBody = await unknownEraRes.json();
      assert.match(unknownEraBody.error ?? '', /DESIGN_DNA_ERA_NOT_FOUND/);

      // Guard 4: stale expectedStateVersion returns 409 with currentStateVersion
      const staleVersionRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/active-era`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            eraId: 'era-2026-default',
            expectedStateVersion: Math.max(1, currentVersion - 1),
          }),
        }
      );
      assert.equal(staleVersionRes.status, 409);
      const staleVersionBody = await staleVersionRes.json();
      assert.equal(staleVersionBody.currentStateVersion, currentVersion);
      assert.match(staleVersionBody.error ?? '', /DESIGN_DNA_VERSION_CONFLICT/);

      // Valid switch back to era-2026-default succeeds with 200, increments stateVersion, and syncs designProfile
      const switchRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/active-era`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            eraId: 'era-2026-default',
            expectedStateVersion: currentVersion,
          }),
        }
      );
      assert.equal(switchRes.status, 200);
      const switched = await switchRes.json();
      assert.equal(switched.designDna.activeEraId, 'era-2026-default');
      assert.equal(switched.designDna.stateVersion, currentVersion + 1);
      assert.ok(switched.designProfile.pageDimensionsMm);
      assert.ok(switched.designProfile.globalTokens.primaryBodySizePt !== null);
      assert.ok(switched.designProfile.globalTokens.columnGrid.includes('sütun'));
      assert.ok(switched.designDna.archetypes.every((a: { designEraId: string }) => a.designEraId === 'era-2026-default'));
      assert.ok(switched.designDna.rules.every((r: { designEraId: string }) => r.designEraId === 'era-2026-default'));

      // Reviewing a rule and an archetype after switching eras succeeds without 422 cross-era contamination
      const switchedRule = switched.designDna.rules[0];
      const switchedArch = switched.designDna.archetypes[0];
      assert.ok(switchedRule);
      assert.ok(switchedArch);

      const ruleReviewRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/rules/${encodeURIComponent(switchedRule.ruleId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-workbench',
            reason: 'Dönem geçişi sonrası kural onayı',
            expectedEraId: switched.designDna.activeEraId,
            expectedStateVersion: switched.designDna.stateVersion,
          }),
        }
      );
      assert.equal(ruleReviewRes.status, 200);
      const afterRuleReview = await ruleReviewRes.json();

      const archReviewRes = await fetch(
        `${baseUrl}/api/projects/${project.projectId}/design-dna/archetypes/${encodeURIComponent(switchedArch.archetypeId)}/review`,
        {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify({
            decision: 'approved',
            actorId: 'editor-workbench',
            reason: 'Dönem geçişi sonrası arketip onayı',
            expectedEraId: afterRuleReview.designDna.activeEraId,
            expectedStateVersion: afterRuleReview.designDna.stateVersion,
          }),
        }
      );
      assert.equal(archReviewRes.status, 200);
      const afterArchReview = await archReviewRes.json();

      // Reload persistence: activeEraId and designProfile remain synced to era-2026-default
      const reloadedRepo = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
      await reloadedRepo.ensureInitialized();
      const reloadedSnap = reloadedRepo.getWorkspaceSnapshot(project.projectId);
      assert.ok(reloadedSnap);
      assert.equal(reloadedSnap.designDna?.activeEraId, 'era-2026-default');
      assert.equal(reloadedSnap.designDna?.stateVersion, afterArchReview.designDna.stateVersion);
      assert.ok(
        reloadedSnap.designProfile.archetypes.some(
          (a) => a.archetypeId === switchedArch.archetypeId && a.status === 'approved'
        )
      );
    } finally {
      server.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('15. filterRecommendableActiveEraArchetypes keeps only approved archetypes from the active era', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-design-dna-rec-filter-'));
  try {
    const repo = await createLeasedTestProjectRepository(path.join(tmpDir, 'projects-v1'));
    const project = repo.createProject({
      name: 'Öneri Filtre Testi',
      publicationTitle: 'Öneri Filtre Dergisi',
    });
    const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
    await repo.ingestBuffer(project.projectId, 'sayi-01.idml', idmlBuf, false);

    const initialSnap = repo.getWorkspaceSnapshot(project.projectId);
    assert.ok(initialSnap?.designDna);

    // Before any approval: all extracted archetypes are inferred-candidate -> filtered list must be empty
    const beforeApproval = filterRecommendableActiveEraArchetypes(
      initialSnap.designProfile,
      initialSnap.designDna
    );
    assert.equal(beforeApproval.length, 0);

    // Approve one archetype -> only that approved archetype is returned
    const firstArch = initialSnap.designDna.archetypes[0];
    assert.ok(firstArch);
    const reviewRes = repo.reviewDesignDnaArchetype(project.projectId, firstArch.archetypeId, {
      decision: 'approved',
      actorId: 'editor-1',
      reason: 'Önerilere dahil et',
      expectedEraId: initialSnap.designDna.activeEraId,
      expectedStateVersion: initialSnap.designDna.stateVersion,
    });
    const afterApproval = filterRecommendableActiveEraArchetypes(
      reviewRes.designProfile,
      reviewRes.designDna
    );
    assert.deepEqual(
      afterApproval.map((a) => a.archetypeId),
      [firstArch.archetypeId]
    );

    // Reject that archetype -> filtered list becomes empty again
    const rejectRes = repo.reviewDesignDnaArchetype(project.projectId, firstArch.archetypeId, {
      decision: 'rejected',
      actorId: 'editor-1',
      reason: 'Önerilerden çıkar',
      expectedEraId: reviewRes.designDna.activeEraId,
      expectedStateVersion: reviewRes.designDna.stateVersion,
    });
    const afterReject = filterRecommendableActiveEraArchetypes(
      rejectRes.designProfile,
      rejectRes.designDna
    );
    assert.equal(afterReject.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('16. syncDesignProfileFromLibrary updates pageDimensionsMm, typography, and columnGrid from the newly active DesignEra record without fresh extraction', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-design-dna-sync-era-'));
  try {
    const repo = await createLeasedTestProjectRepository(path.join(tmpDir, 'projects-v1'));
    const project = repo.createProject({
      name: 'Stil Token Senkron Testi',
      publicationTitle: 'Stil Token Dergisi',
    });
    const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
    const ingested = await repo.ingestBuffer(project.projectId, 'sayi-01.idml', idmlBuf, false);
    const snap = repo.getWorkspaceSnapshot(project.projectId);
    assert.ok(snap?.designDna);

    const store = new ArchetypeLibraryStore(`lib-${project.projectId}`, project.publicationTitle);
    const syncedProfile = syncDesignProfileFromLibrary({
      existingProfile: snap.designProfile,
      state: {
        schemaVersion: SCHEMA_VERSION,
        stateVersion: 2,
        activeEraId: 'era-2024-legacy',
        eras: [
          {
            schemaVersion: SCHEMA_VERSION,
            eraId: 'era-2024-legacy',
            publicationName: project.publicationTitle,
            label: '2024 Eski Dönem',
            startIssueNumber: 1,
            endIssueNumber: 10,
            issueCount: 10,
            contributingIssueHashes: [ingested.file.sha256],
            baselineGeometry: {
              trimWidthMm: 190,
              trimHeightMm: 260,
              defaultColumns: 3,
              defaultMarginsMm: { top: 18, bottom: 20, inside: 16, outside: 14 },
            },
            baselineTypography: {
              primaryBodyFontFamily: 'Garamond',
              primaryBodySizePt: 10.5,
              primaryLeadingPt: 14.5,
              primaryHeadlineFontFamily: 'Baskerville',
            },
            archetypeIds: [],
            status: 'historical-locked',
          },
          {
            schemaVersion: SCHEMA_VERSION,
            eraId: 'era-2026-modern',
            publicationName: project.publicationTitle,
            label: '2026 Yeni Dönem',
            startIssueNumber: 11,
            endIssueNumber: null,
            issueCount: 4,
            contributingIssueHashes: [ingested.file.sha256],
            baselineGeometry: {
              trimWidthMm: 210,
              trimHeightMm: 297,
              defaultColumns: 2,
              defaultMarginsMm: { top: 15, bottom: 15, inside: 15, outside: 15 },
            },
            baselineTypography: {
              primaryBodyFontFamily: 'Source Serif 4',
              primaryBodySizePt: 9.5,
              primaryLeadingPt: 13.5,
              primaryHeadlineFontFamily: 'Fraunces',
            },
            archetypeIds: [],
            status: 'active-current',
          },
        ],
        library: store.toJSON(),
        overrideTraces: [],
        lastExtractedAt: new Date().toISOString(),
      },
    });

    assert.deepEqual(syncedProfile.pageDimensionsMm, { width: 190, height: 260 });
    assert.equal(syncedProfile.issueLineageCount, 10);
    assert.deepEqual(syncedProfile.globalTokens.fontFamilies, ['Baskerville', 'Garamond']);
    assert.equal(syncedProfile.globalTokens.primaryBodySizePt, 10.5);
    assert.equal(syncedProfile.globalTokens.primaryLeadingPt, 14.5);
    assert.equal(
      syncedProfile.globalTokens.columnGrid,
      '3 sütun · marj (üst 18 / alt 20 / iç 16 / dış 14 mm)'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
