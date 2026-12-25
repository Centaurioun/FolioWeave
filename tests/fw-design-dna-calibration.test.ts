import test from 'node:test';
import assert from 'node:assert/strict';

import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import { DesignEraSchema, type DesignEra, type ProvenanceRichLayoutArchetype } from '../packages/contracts/src/design-dna.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  ArchetypeLibraryStore,
  CONSERVATIVE_DRIFT_SENSITIVITY_THRESHOLDS,
  DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS,
  DriftSensitivityThresholdsSchema,
  EditorialOverrideTraceLedger,
  PERMISSIVE_DRIFT_SENSITIVITY_THRESHOLDS,
  buildDesignDnaConstraintBundle,
  buildGeometryToleranceManifest,
  buildRecommendationExplanation,
  calculateStyleDrift,
  computeDesignDnaSha256,
  deriveLayoutArchetypes,
  evaluateDriftSensitivity,
  evaluateEraSequenceDriftSensitivity,
  evaluateGeometryWithinTolerance,
  evaluateSyntheticHoldout,
  extractDeterministicDesignDnaGrammar,
  extractPublicationLayoutFeatures,
  parseGeometryToleranceManifest,
  rankArchetypesForContent,
  recordEditorialOverride,
  runDriftSensitivitySweep,
  validateGeometryToleranceManifest,
  verifyEditorialOverrideTrace,
} from '../packages/design-dna/src/index.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_RECEIPT = 'c'.repeat(64);
const ISO_TS = '2026-12-23T19:45:00.000Z';

function makeEra(
  eraId: string,
  overrides: {
    trimWidthMm?: number;
    trimHeightMm?: number;
    defaultColumns?: number;
    margins?: { top: number; bottom: number; inside: number; outside: number };
    bodyFont?: string;
    bodySizePt?: number;
    leadingPt?: number;
  } = {}
): DesignEra {
  return DesignEraSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    eraId,
    publicationName: 'FolioWeave Synthetic',
    label: eraId,
    startIssueNumber: 1,
    endIssueNumber: null,
    issueCount: 1,
    contributingIssueHashes: [SHA_A],
    baselineGeometry: {
      trimWidthMm: overrides.trimWidthMm ?? 210,
      trimHeightMm: overrides.trimHeightMm ?? 297,
      defaultColumns: overrides.defaultColumns ?? 2,
      defaultMarginsMm: overrides.margins ?? { top: 12, bottom: 12, inside: 14, outside: 12 },
    },
    baselineTypography: {
      primaryBodyFontFamily: overrides.bodyFont ?? 'Source Serif 4',
      primaryBodySizePt: overrides.bodySizePt ?? 10,
      primaryLeadingPt: overrides.leadingPt ?? 14,
      primaryHeadlineFontFamily: 'Inter',
    },
    archetypeIds: [],
    status: 'active-current',
  });
}

function makeApprovedArchetype(
  base: ProvenanceRichLayoutArchetype,
  overrides: Partial<ProvenanceRichLayoutArchetype> & { archetypeId: string; designEraId: string }
): ProvenanceRichLayoutArchetype {
  return {
    ...base,
    status: 'approved',
    supportCount: 2,
    hardConstraints: {
      ...base.hardConstraints,
      minWords: 200,
      maxWords: 2000,
      minImages: 0,
      maxImages: 2,
      supportsTables: true,
      supportsFootnotes: true,
    },
    softConstraints: {
      ...base.softConstraints,
      optimalWords: 800,
    },
    provenance: {
      ...base.provenance,
      measurementConfidence: 0.9,
      reviewLifecycleStatus: 'approved',
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. FW-03-002: Drift-Threshold Sensitivity Bands & Sweeps
// ---------------------------------------------------------------------------

test('FW-3.4.2 (FW-03-002): drift sensitivity classifies stable, watch, drift-alert, and era-boundary-break deterministically', () => {
  const eraBase = makeEra('era-2026-base');
  const eraStable = makeEra('era-2026-stable', { bodySizePt: 10.2, leadingPt: 14.3 });
  const eraWatch = makeEra('era-2026-watch', { defaultColumns: 3 });
  const eraBreakFont = makeEra('era-2026-font-break', { bodyFont: 'Georgia' });
  const eraBreakSize = makeEra('era-2026-size-break', { trimWidthMm: 195 });

  const driftStable = calculateStyleDrift(eraBase, eraStable);
  const driftWatch = calculateStyleDrift(eraBase, eraWatch);
  const driftBreakFont = calculateStyleDrift(eraBase, eraBreakFont);
  const driftBreakSize = calculateStyleDrift(eraBase, eraBreakSize);

  const evalStable1 = evaluateDriftSensitivity(driftStable);
  const evalStable2 = evaluateDriftSensitivity(driftStable);
  assert.equal(evalStable1.band, 'stable');
  assert.equal(evalStable1.requiresNewEra, false);
  assert.equal(evalStable1.requiresEditorialReview, false);
  assert.equal(evalStable1.evaluationSha256, evalStable2.evaluationSha256);

  const evalWatch = evaluateDriftSensitivity(driftWatch);
  assert.equal(evalWatch.band, 'watch');
  assert.equal(evalWatch.requiresNewEra, false);
  assert.equal(evalWatch.requiresEditorialReview, true);
  assert.ok(evalWatch.triggeredRules.includes('soft_trigger:column_count_changed'));

  const evalBreakFont = evaluateDriftSensitivity(driftBreakFont);
  assert.equal(evalBreakFont.band, 'era-boundary-break');
  assert.equal(evalBreakFont.requiresNewEra, true);
  assert.ok(evalBreakFont.triggeredRules.includes('hard_trigger:body_font_changed'));

  const evalBreakSize = evaluateDriftSensitivity(driftBreakSize);
  assert.equal(evalBreakSize.band, 'era-boundary-break');
  assert.equal(evalBreakSize.requiresNewEra, true);
  assert.ok(evalBreakSize.triggeredRules.includes('hard_trigger:page_size_changed'));

  // Synthetic drift report positioned in the drift-alert band under default thresholds
  const driftAlertReport = {
    ...driftStable,
    reportId: 'drift-alert-band-sample',
    compositeDriftScore: 0.25,
    typographicShift: { ...driftStable.typographicShift, bodyFontChanged: false },
    geometricShift: { ...driftStable.geometricShift, pageSizeChanged: false },
  };
  const evalAlert = evaluateDriftSensitivity(driftAlertReport, DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS);
  assert.equal(evalAlert.band, 'drift-alert');
  assert.equal(evalAlert.requiresNewEra, false);
  assert.equal(evalAlert.requiresEditorialReview, true);

  // Threshold sweep exposes boundary flip between conservative (0.25 >= 0.25 break), baseline (drift-alert), and permissive (watch)
  const sweep1 = runDriftSensitivitySweep([driftAlertReport], [
    CONSERVATIVE_DRIFT_SENSITIVITY_THRESHOLDS,
    DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS,
    PERMISSIVE_DRIFT_SENSITIVITY_THRESHOLDS,
  ]);
  const sweep2 = runDriftSensitivitySweep([driftAlertReport], [
    PERMISSIVE_DRIFT_SENSITIVITY_THRESHOLDS,
    DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS,
    CONSERVATIVE_DRIFT_SENSITIVITY_THRESHOLDS,
  ]);
  assert.equal(sweep1.sweepSha256, sweep2.sweepSha256);
  assert.deepEqual(sweep1.boundaryFlipReportIds, ['drift-alert-band-sample']);
  assert.equal(sweep1.bandCountsByProfile['conservative-v1']['era-boundary-break'], 1);
  assert.equal(sweep1.bandCountsByProfile['baseline-v1']['drift-alert'], 1);
  assert.equal(sweep1.bandCountsByProfile['permissive-v1'].watch, 1);

  // Sequence evaluation helper
  const seq = evaluateEraSequenceDriftSensitivity([eraBase, eraStable, eraBreakFont]);
  assert.equal(seq.length, 2);
  assert.equal(seq[0].band, 'stable');
  assert.equal(seq[1].band, 'era-boundary-break');

  // Invalid non-ascending thresholds fail closed
  assert.throws(
    () =>
      DriftSensitivityThresholdsSchema.parse({
        profileId: 'bad-thresholds',
        stableMax: 0.3,
        watchMax: 0.2,
        driftAlertMax: 0.4,
      }),
    /INVALID_DRIFT_THRESHOLDS/
  );
});

// ---------------------------------------------------------------------------
// 2. FW-03-003: Geometry Tolerance Manifest & Fail-Closed Forged Native Guard
// ---------------------------------------------------------------------------

test('FW-3.4.2 (FW-03-003): geometry tolerance manifest seals synthetic-baseline and rejects forged native calibration', () => {
  const m1 = buildGeometryToleranceManifest({
    manifestId: 'tol-synth-2026',
    designEraId: 'era-synth-2026',
  });
  const m2 = buildGeometryToleranceManifest({
    manifestId: 'tol-synth-2026',
    designEraId: 'era-synth-2026',
  });

  assert.equal(m1.calibrationSource, 'synthetic-baseline');
  assert.equal(m1.calibratedNativeMeasurement, false);
  assert.equal(m1.manifestSha256, m2.manifestSha256);
  assert.equal(validateGeometryToleranceManifest(m1).valid, true);

  // Fail closed when forging calibratedNativeMeasurement: true on synthetic-baseline
  assert.throws(
    () =>
      buildGeometryToleranceManifest({
        manifestId: 'tol-forged',
        designEraId: 'era-synth-2026',
        calibrationSource: 'synthetic-baseline',
        calibratedNativeMeasurement: true,
      }),
    /UNCALIBRATED_NATIVE_MEASUREMENT_FORGED/
  );

  // Fail closed on raw tampered JSON claiming calibratedNativeMeasurement: true
  const tamperedFlag = { ...m1, calibratedNativeMeasurement: true };
  assert.equal(validateGeometryToleranceManifest(tamperedFlag).valid, false);
  assert.throws(
    () => parseGeometryToleranceManifest(tamperedFlag),
    /UNCALIBRATED_NATIVE_MEASUREMENT_FORGED/
  );

  // Fail closed on tampered tolerance value without updating manifestSha256
  const tamperedTolerance = {
    ...m1,
    tolerances: m1.tolerances.map((t, idx) =>
      idx === 0 ? { ...t, maxAbsoluteDelta: 999 } : t
    ),
  };
  const tamperedRes = validateGeometryToleranceManifest(tamperedTolerance);
  assert.equal(tamperedRes.valid, false);
  assert.ok(tamperedRes.errors.some((e) => e.includes('manifestSha256 mismatch')));

  // Fail closed when claiming owner-authorized-native-indesign without evidence
  assert.throws(
    () =>
      buildGeometryToleranceManifest({
        manifestId: 'tol-native-missing-ev',
        designEraId: 'era-real-2026',
        calibrationSource: 'owner-authorized-native-indesign',
      }),
    /UNCALIBRATED_NATIVE_MEASUREMENT_FORGED/
  );

  // Valid owner-authorized native manifest succeeds only with explicit evidence
  const nativeManifest = buildGeometryToleranceManifest({
    manifestId: 'tol-native-valid',
    designEraId: 'era-real-2026',
    calibrationSource: 'owner-authorized-native-indesign',
    nativeMeasurementEvidence: {
      authorizationReceiptSha256: SHA_RECEIPT,
      measuredIssueCount: 3,
      sourceDocumentSha256s: [SHA_A, SHA_B],
      measuredAt: ISO_TS,
      indesignVersion: '20.2.0',
    },
  });
  assert.equal(nativeManifest.calibratedNativeMeasurement, true);
  assert.equal(validateGeometryToleranceManifest(nativeManifest).valid, true);

  // Geometry delta evaluation
  const passCheck = evaluateGeometryWithinTolerance(m1, [
    { metric: 'trimWidthMm', structuralValue: 210.2, referenceValue: 210.0 },
    { metric: 'frameBoundsPt', structuralValue: 100.5, referenceValue: 99.0 },
  ]);
  assert.equal(passCheck.allWithinTolerance, true);
  assert.equal(passCheck.calibratedNativeMeasurement, false);

  const failCheck = evaluateGeometryWithinTolerance(m1, [
    { metric: 'trimWidthMm', structuralValue: 212.0, referenceValue: 210.0 },
  ]);
  assert.equal(failCheck.allWithinTolerance, false);
  assert.equal(failCheck.checks[0].withinTolerance, false);
});

// ---------------------------------------------------------------------------
// 3. FW-3.4.2 & FW-3.5.1 & FW-3.6.1: Synthetic Holdout Eval, Explanations & Override Traces
// ---------------------------------------------------------------------------

test('FW-3.4.2/3.5.1/3.6.1: holdout eval achieves eraLeakageCount=0, exact MRR, immutable explanations & override ledger integrity', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'synth-holdout-source',
    fileName: 'minimal-valid.idml',
    isSampleData: true,
  });
  const features = extractPublicationLayoutFeatures(report);
  const [baseArch] = deriveLayoutArchetypes(features, 'era-synth-2026');
  assert.ok(baseArch);

  const essayArch = makeApprovedArchetype(baseArch, {
    archetypeId: 'arch-essay-2p',
    designEraId: 'era-synth-2026',
    label: 'Essay 2-Page',
    contentRole: 'essay',
    pageCount: 2,
    softConstraints: { ...baseArch.softConstraints, optimalWords: 800 },
  });
  const interviewArch = makeApprovedArchetype(baseArch, {
    archetypeId: 'arch-interview-2p',
    designEraId: 'era-synth-2026',
    label: 'Interview 2-Page',
    contentRole: 'interview',
    pageCount: 2,
    softConstraints: { ...baseArch.softConstraints, optimalWords: 1200 },
  });
  const otherEraArch = makeApprovedArchetype(baseArch, {
    archetypeId: 'arch-other-era-essay',
    designEraId: 'era-legacy-2022',
    label: 'Legacy Essay',
    contentRole: 'essay',
    pageCount: 2,
    softConstraints: { ...baseArch.softConstraints, optimalWords: 800 },
  });

  const store = new ArchetypeLibraryStore('lib-calib-01', 'FolioWeave Synthetic');
  store.registerArchetype(essayArch);
  store.registerArchetype(interviewArch);
  store.registerArchetype(otherEraArch);

  const holdoutSamples = [
    {
      sampleId: 'sample-essay-hit1',
      corpusOrigin: 'synthetic' as const,
      split: 'synthetic-holdout' as const,
      expectedArchetypeId: 'arch-essay-2p',
      request: {
        schemaVersion: SCHEMA_VERSION,
        requestId: 'req-h1',
        targetDesignEraId: 'era-synth-2026',
        editorialContentRole: 'essay' as const,
        manuscriptMetrics: {
          wordCount: 800,
          characterCount: 4800,
          paragraphCount: 10,
          imageCount: 0,
          tableCount: 0,
          footnoteCount: 0,
          hasSubtitle: false,
          hasByline: false,
          pullquoteCount: 0,
        },
        editorialPreferences: {
          targetPageBudget: 2,
          allowPageBudgetFlexibility: false,
          minimumConfidenceThreshold: 0.4,
        },
      },
    },
    {
      sampleId: 'sample-interview-hit1',
      corpusOrigin: 'synthetic' as const,
      split: 'synthetic-holdout' as const,
      expectedArchetypeId: 'arch-interview-2p',
      request: {
        schemaVersion: SCHEMA_VERSION,
        requestId: 'req-h2',
        targetDesignEraId: 'era-synth-2026',
        editorialContentRole: 'interview' as const,
        manuscriptMetrics: {
          wordCount: 1200,
          characterCount: 7200,
          paragraphCount: 14,
          imageCount: 0,
          tableCount: 0,
          footnoteCount: 0,
          hasSubtitle: false,
          hasByline: false,
          pullquoteCount: 0,
        },
        editorialPreferences: {
          targetPageBudget: 2,
          allowPageBudgetFlexibility: false,
          minimumConfidenceThreshold: 0.4,
        },
      },
    },
    {
      sampleId: 'sample-essay-rank2',
      corpusOrigin: 'synthetic' as const,
      split: 'synthetic-holdout' as const,
      // Intentionally expect the #2 ranked archetype to verify MRR = (1 + 1 + 0.5) / 3
      expectedArchetypeId: 'arch-interview-2p',
      request: {
        schemaVersion: SCHEMA_VERSION,
        requestId: 'req-h3',
        targetDesignEraId: 'era-synth-2026',
        editorialContentRole: 'essay' as const,
        manuscriptMetrics: {
          wordCount: 820,
          characterCount: 4920,
          paragraphCount: 10,
          imageCount: 0,
          tableCount: 0,
          footnoteCount: 0,
          hasSubtitle: false,
          hasByline: false,
          pullquoteCount: 0,
        },
        editorialPreferences: {
          targetPageBudget: 2,
          allowPageBudgetFlexibility: false,
          minimumConfidenceThreshold: 0.4,
        },
      },
    },
  ];

  const eval1 = evaluateSyntheticHoldout({
    evaluationId: 'eval-synth-01',
    library: store,
    samples: holdoutSamples,
    topK: 2,
  });
  const eval2 = evaluateSyntheticHoldout({
    evaluationId: 'eval-synth-01',
    library: store,
    samples: [...holdoutSamples].reverse(),
    topK: 2,
  });

  assert.equal(eval1.reportSha256, eval2.reportSha256);
  assert.equal(eval1.evaluationOrigin, 'synthetic-only');
  assert.equal(eval1.realCorpusQualified, false);
  assert.equal(eval1.calibratedNativeMeasurement, false);
  assert.equal(eval1.eraLeakageCount, 0);
  assert.equal(eval1.eraLeakagePassed, true);
  assert.equal(eval1.top1Hits, 2);
  assert.equal(eval1.topKHits, 3);
  assert.equal(eval1.top1Accuracy, Number((2 / 3).toFixed(4)));
  assert.equal(eval1.topKAccuracy, 1);
  assert.equal(eval1.meanReciprocalRank, Number((2.5 / 3).toFixed(4)));

  // Reject real-held-out sample inside evaluateSyntheticHoldout
  assert.throws(
    () =>
      evaluateSyntheticHoldout({
        evaluationId: 'eval-reject-real',
        library: store,
        samples: [
          {
            ...holdoutSamples[0],
            corpusOrigin: 'real-held-out',
            split: 'private-holdout',
          },
        ],
      }),
    /SYNTHETIC_ONLY_HOLDOUT_VIOLATION/
  );

  // Build explainable recommendation from matched result
  const matched = rankArchetypesForContent(holdoutSamples[0].request, store);
  assert.equal(matched.status, 'matched');
  if (matched.status !== 'matched') return;

  const originalBefore = computeDesignDnaSha256(matched);
  const explanation1 = buildRecommendationExplanation(matched, 'arch-essay-2p');
  const explanation2 = buildRecommendationExplanation(matched, 'arch-essay-2p');
  assert.equal(explanation1.explanationSha256, explanation2.explanationSha256);
  assert.equal(explanation1.calibratedNativeMeasurement, false);
  assert.equal(explanation1.calibrationStatus, 'uncalibrated-synthetic');
  assert.equal(explanation1.rationaleSummary.length, 5);

  // Record immutable editorial override trace & verify ledger chain
  const ledger = new EditorialOverrideTraceLedger();
  const trace1 = ledger.append({
    traceId: 'ovr-001',
    retrievalResult: matched,
    selectedArchetypeId: 'arch-interview-2p',
    selectedDesignEraId: 'era-synth-2026',
    actorId: 'editor-ayse',
    reason: 'Editorial rhythm prefers Q&A pacing for this dossier opener.',
    recordedAt: ISO_TS,
  });
  const trace2 = ledger.append({
    traceId: 'ovr-002',
    retrievalResult: matched,
    selectedArchetypeId: 'arch-essay-2p',
    selectedDesignEraId: 'era-synth-2026',
    actorId: 'editor-mehmet',
    reason: 'Reverted to essay archetype after image slot review.',
    recordedAt: ISO_TS,
  });

  // Historical retrieval result must remain completely unmutated
  assert.equal(computeDesignDnaSha256(matched), originalBefore);
  assert.equal(trace1.mutatesHistoricalVectors, false);
  assert.equal(trace1.overrideKind, 're-rank-selection');
  assert.equal(trace1.originalRecommendation.topArchetypeId, 'arch-essay-2p');
  assert.equal(trace1.previousAuditSha256, null);
  assert.equal(trace2.previousAuditSha256, trace1.auditSha256);
  assert.equal(ledger.verifyChain().valid, true);

  // Tampered override trace fails verification
  const tamperedTrace = { ...trace1, reason: 'Tampered reason' };
  assert.equal(verifyEditorialOverrideTrace(tamperedTrace).valid, false);

  // Cross-era override fails closed
  assert.throws(
    () =>
      recordEditorialOverride({
        traceId: 'ovr-cross-era',
        retrievalResult: matched,
        selectedArchetypeId: 'arch-other-era-essay',
        selectedDesignEraId: 'era-legacy-2022',
        actorId: 'editor-ayse',
        reason: 'Attempted cross-era override',
      }),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );

  // Verify end-to-end grammar snapshot -> constraint bundle compatibility still holds
  const snap = extractDeterministicDesignDnaGrammar(report, {
    designEraId: 'era-synth-2026',
    corpusOrigin: 'synthetic',
  });
  const bundle = buildDesignDnaConstraintBundle({
    bundleId: 'bundle-e2e-calib',
    designEraId: 'era-synth-2026',
    publicationName: 'FolioWeave Synthetic',
    corpusOrigin: 'synthetic',
    archetypes: snap.archetypes,
    rules: snap.rules,
  });
  assert.equal(bundle.calibratedNativeMeasurement, false);
  assert.equal(bundle.calibrationStatus, 'uncalibrated-synthetic');
});
