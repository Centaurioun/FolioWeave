import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildOfflineProofBundle,
  verifyOfflineProofBundle,
  evaluatePrintVisualPreflight,
  computeCanonicalJsonSha256,
  PrintVisualPreflightReportSchema,
  OPENTYPE_FSTYPE_RESTRICTED_LICENSE_BIT,
  HumanEditorialReviewRecordSchema,
  verifyHumanEditorialReviewRecord,
  NATIVE_AUDIT_REQUIRED_CHECKS,
  NativeProofAttestationSchema,
  type NativeProofAttestation,
  type ProofTrustContext,
} from '../packages/renderer-contracts/src/index.ts';
import {
  buildStructuralQcLintSummary,
  type IssueCompositionQcReport,
} from '../src/server/issue-composition-qc.ts';
import {
  buildProductionOfflineProofBundle,
  type IssueProductionOutput,
} from '../src/server/production-output.ts';

const sha = (buf: Buffer | string) => crypto.createHash('sha256').update(buf).digest('hex');

const NOW_ISO = '2026-12-23T20:00:00.000Z';

function sampleArtifacts() {
  const source = Buffer.from('source-idml-bytes-immutable');
  const derivative = Buffer.from('derivative-structural-handoff-bytes');
  const report = Buffer.from(JSON.stringify({ status: 'ok', nativeLayoutVerified: false }));
  return { source, derivative, report };
}

// ---------------------------------------------------------------------------
// FW-5.4.1 & FW-5.4.2 — Print / PDF-UA / CMYK / Font EULA (fsType) Preflight
// ---------------------------------------------------------------------------

test('preflight returns honest NOT_TESTED (never fabricated PASS) when native binaries are unavailable', () => {
  const report = evaluatePrintVisualPreflight({
    assertedPrintReady: false,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
  });

  assert.equal(report.overallStatus, 'NOT_TESTED');
  assert.equal(report.printReady, false);
  assert.equal(report.blockingFailures.length, 0);
  assert.equal(report.notTestedChecks.length, 6);
  for (const check of report.checks) {
    assert.equal(check.status, 'NOT_TESTED');
    assert.equal(check.blocking, false);
  }
});

test('preflight blocks with FAIL on missing bleed, unverified CMYK/ICC, PDF/UA tags, alt-text, and fonts when asserted print-ready', () => {
  const report = evaluatePrintVisualPreflight({
    assertedPrintReady: true,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
  });

  assert.equal(report.overallStatus, 'FAIL');
  assert.equal(report.printReady, false);
  assert.deepEqual(
    [...report.blockingFailures].sort(),
    [
      'bleed',
      'color-cmyk-icc',
      'effective-image-resolution',
      'font-embedding-and-eula-fstype',
      'pdf-ua-alt-text',
      'pdf-ua-tags',
    ],
  );
});

test('preflight fails on insufficient bleed, RGB color space, missing alt-text, unembedded font, restricted fsType, and low DPI', () => {
  const report = evaluatePrintVisualPreflight({
    assertedPrintReady: true,
    nativePdfBinaryAvailable: true,
    nativeFontBinariesAvailable: true,
    bleedMm: { top: 3, right: 3, bottom: 1.5, left: 3 },
    requiredBleedMm: 3,
    colorSpace: 'RGB',
    iccProfileVerified: false,
    outputIntentProfile: null,
    pdfUaTagged: false,
    altTextComplete: false,
    missingAltTextCount: 2,
    fonts: [
      { fontName: 'BodySerif', embedded: false, fsType: 0x0000, eulaVerified: true },
      {
        fontName: 'LockedDisplay',
        embedded: true,
        fsType: OPENTYPE_FSTYPE_RESTRICTED_LICENSE_BIT,
        eulaVerified: false,
      },
    ],
    effectiveImageDpiMin: 144,
    requiredImageDpiMin: 300,
  });

  assert.equal(report.overallStatus, 'FAIL');
  assert.equal(report.printReady, false);
  const byId = new Map(report.checks.map((c) => [c.checkId, c]));
  assert.equal(byId.get('bleed')?.status, 'FAIL');
  assert.equal(byId.get('color-cmyk-icc')?.status, 'FAIL');
  assert.equal(byId.get('pdf-ua-tags')?.status, 'FAIL');
  assert.equal(byId.get('pdf-ua-alt-text')?.status, 'FAIL');
  assert.equal(byId.get('font-embedding-and-eula-fstype')?.status, 'FAIL');
  assert.match(byId.get('font-embedding-and-eula-fstype')!.reason, /not embedded/);
  assert.match(byId.get('font-embedding-and-eula-fstype')!.reason, /restricted fsType/);
  assert.match(byId.get('font-embedding-and-eula-fstype')!.reason, /EULA not verified/);
  assert.equal(byId.get('effective-image-resolution')?.status, 'FAIL');
});

test('preflight passes only when native binaries are available and every check satisfies thresholds', () => {
  const report = evaluatePrintVisualPreflight({
    assertedPrintReady: true,
    nativePdfBinaryAvailable: true,
    nativeFontBinariesAvailable: true,
    bleedMm: { top: 3, right: 3, bottom: 3, left: 3 },
    requiredBleedMm: 3,
    colorSpace: 'CMYK',
    iccProfileVerified: true,
    outputIntentProfile: 'FOGRA39',
    pdfUaTagged: true,
    altTextComplete: true,
    missingAltTextCount: 0,
    fonts: [
      { fontName: 'OpenEditorial', embedded: true, subset: true, fsType: 0x0008, eulaVerified: true },
    ],
    effectiveImageDpiMin: 300,
    requiredImageDpiMin: 300,
  });

  assert.equal(report.overallStatus, 'PASS');
  assert.equal(report.printReady, true);
  assert.equal(report.blockingFailures.length, 0);
  assert.equal(report.notTestedChecks.length, 0);
});

// ---------------------------------------------------------------------------
// FW-5.5.1 — Human Editorial Review Record Schema & Verifier
// ---------------------------------------------------------------------------

test('human editorial review accepts valid approved, changes-requested, and rejected records bound to exact SHA-256', () => {
  const artifactSha = sha('exact-artifact-bytes');
  for (const decision of ['approved', 'changes-requested', 'rejected'] as const) {
    const record = HumanEditorialReviewRecordSchema.parse({
      schemaVersion: '1.0.0',
      reviewId: `rev-${decision}`,
      projectId: 'proj-1',
      artifactId: 'art-1',
      artifactSha256: artifactSha,
      proofKind: 'approximate-structural-idml',
      decision,
      reviewerId: 'editor-ayse',
      reviewedAt: NOW_ISO,
      notes: `Decision: ${decision}`,
    });

    const check = verifyHumanEditorialReviewRecord(record, {
      projectId: 'proj-1',
      artifactId: 'art-1',
      artifactSha256: artifactSha,
    });
    assert.equal(check.valid, true);
    assert.equal(check.decision, decision);
    assert.equal(check.approved, decision === 'approved');
  }
});

test('human editorial review rejects stale SHA-256 and mismatched project/artifact identity', () => {
  const oldSha = sha('old-artifact');
  const currentSha = sha('new-artifact');
  const record = {
    schemaVersion: '1.0.0' as const,
    reviewId: 'rev-stale',
    projectId: 'proj-1',
    artifactId: 'art-1',
    artifactSha256: oldSha,
    proofKind: 'approximate-structural-idml' as const,
    decision: 'approved' as const,
    reviewerId: 'editor-ayse',
    reviewedAt: NOW_ISO,
  };

  const stale = verifyHumanEditorialReviewRecord(record, {
    projectId: 'proj-1',
    artifactId: 'art-1',
    artifactSha256: currentSha,
  });
  assert.equal(stale.valid, false);
  assert.equal(stale.approved, false);
  assert.match(stale.blockers.join(' '), /Stale or mismatched/);

  const wrongProj = verifyHumanEditorialReviewRecord(record, {
    projectId: 'proj-other',
    artifactId: 'art-1',
    artifactSha256: oldSha,
  });
  assert.equal(wrongProj.valid, false);
  assert.equal(wrongProj.approved, false);
});

// ---------------------------------------------------------------------------
// FW-5.3.1 — Offline Verification Proof Bundle (FW-03-006)
// ---------------------------------------------------------------------------

test('buildOfflineProofBundle and verifyOfflineProofBundle succeed for an honest structural bundle', async () => {
  const { source, derivative, report } = sampleArtifacts();
  const preflight = evaluatePrintVisualPreflight({
    assertedPrintReady: false,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
  });
  const humanReview = HumanEditorialReviewRecordSchema.parse({
    schemaVersion: '1.0.0',
    reviewId: 'rev-1',
    projectId: 'proj-1',
    artifactId: 'handoff-zip',
    artifactSha256: sha(derivative),
    proofKind: 'approximate-structural-idml',
    decision: 'approved',
    reviewerId: 'editor-1',
    reviewedAt: NOW_ISO,
  });

  const bundle = buildOfflineProofBundle({
    bundleId: 'bundle-001',
    createdAt: NOW_ISO,
    projectId: 'proj-1',
    proofKind: 'approximate-structural-idml',
    rendererId: 'dry-run-structural-validator',
    rendererKind: 'structural',
    nativeLayoutVerified: false,
    artifacts: [
      { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
      { role: 'derivative', path: 'derivatives/out.zip', mediaType: 'application/zip', bytes: derivative },
      { role: 'report', path: 'reports/qc.json', mediaType: 'application/json', bytes: report },
    ],
    preflight,
    humanReview,
  });

  const actualMap = new Map<string, Buffer>([
    ['sources/layout.idml', source],
    ['derivatives/out.zip', derivative],
    ['reports/qc.json', report],
  ]);

  const result = await verifyOfflineProofBundle(bundle, actualMap);
  assert.equal(result.valid, true);
  assert.equal(result.proofKind, 'approximate-structural-idml');
  assert.equal(result.nativeLayoutVerified, false);
  assert.equal(result.humanReviewApproved, true);
  assert.equal(result.preflightStatus, 'NOT_TESTED');
});

test('verifyOfflineProofBundle fails closed on missing, tampered, extra artifacts, and tampered bundle digest', async () => {
  const { source, derivative, report } = sampleArtifacts();
  const preflight = evaluatePrintVisualPreflight({ assertedPrintReady: false });
  const bundle = buildOfflineProofBundle({
    bundleId: 'bundle-002',
    createdAt: NOW_ISO,
    projectId: 'proj-1',
    proofKind: 'approximate-structural-idml',
    rendererId: 'dry-run-structural-validator',
    rendererKind: 'structural',
    artifacts: [
      { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
      { role: 'derivative', path: 'derivatives/out.zip', mediaType: 'application/zip', bytes: derivative },
      { role: 'report', path: 'reports/qc.json', mediaType: 'application/json', bytes: report },
    ],
    preflight,
  });

  // Missing artifact
  const missing = await verifyOfflineProofBundle(bundle, {
    'sources/layout.idml': source,
    'derivatives/out.zip': derivative,
  });
  assert.equal(missing.valid, false);
  assert.match(missing.blockers.join(' '), /Missing declared artifact/);

  // Tampered artifact
  const tampered = await verifyOfflineProofBundle(bundle, {
    'sources/layout.idml': source,
    'derivatives/out.zip': Buffer.from('TAMPERED-BYTES'),
    'reports/qc.json': report,
  });
  assert.equal(tampered.valid, false);
  assert.match(tampered.blockers.join(' '), /SHA-256 mismatch/);

  // Extra unexpected artifact
  const extra = await verifyOfflineProofBundle(bundle, {
    'sources/layout.idml': source,
    'derivatives/out.zip': derivative,
    'reports/qc.json': report,
    'reports/sneaky-extra.txt': Buffer.from('unexpected'),
  });
  assert.equal(extra.valid, false);
  assert.match(extra.blockers.join(' '), /Unexpected extra artifact/);

  // Tampered bundle metadata (digest mismatch)
  const tamperedBundle = { ...bundle, rendererId: 'evil-renderer' };
  const digestFail = await verifyOfflineProofBundle(tamperedBundle, {
    'sources/layout.idml': source,
    'derivatives/out.zip': derivative,
    'reports/qc.json': report,
  });
  assert.equal(digestFail.valid, false);
  assert.match(digestFail.blockers.join(' '), /Bundle digest mismatch/);
});

test('buildOfflineProofBundle rejects forged native-app-verified claims on structural or mock renderers', () => {
  const { source } = sampleArtifacts();
  const preflight = evaluatePrintVisualPreflight({ assertedPrintReady: false });

  for (const rendererKind of ['structural', 'mock', 'source-pdf'] as const) {
    assert.throws(
      () =>
        buildOfflineProofBundle({
          bundleId: `forged-${rendererKind}`,
          createdAt: NOW_ISO,
          projectId: 'proj-1',
          proofKind: 'native-app-verified',
          rendererId: `renderer-${rendererKind}`,
          rendererKind,
          artifacts: [
            { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
          ],
          preflight,
        }),
      /Forged native-app-verified claim rejected/,
    );
  }
});

// ---------------------------------------------------------------------------
// Integration with issue-composition-qc.ts & production-output.ts
// ---------------------------------------------------------------------------

test('buildStructuralQcLintSummary keeps nativeLayoutVerified false and marks native checks NOT_TESTED', () => {
  const report: IssueCompositionQcReport = {
    status: 'passed',
    sourceSha256: sha('src'),
    outputSha256: sha('out'),
    sourceBytesPreserved: true,
    verifiedStories: ['u123'],
    unchangedEntryCount: 12,
    nativeLayoutVerified: false,
  };
  const summary = buildStructuralQcLintSummary(report);
  assert.equal(summary.nativeLayoutVerified, false);
  assert.equal(summary.proofKind, 'approximate-structural-idml');
  assert.equal(summary.verifiedStoryCount, 1);
  assert.equal(summary.checks.find((c) => c.checkId === 'native-indesign-layout-and-overset')?.status, 'NOT_TESTED');
});

test('buildProductionOfflineProofBundle wraps IssueProductionOutput into a verifiable offline bundle', async () => {
  const sourceLayoutBytes = Buffer.from('immutable-idml-layout');
  const outBytes = Buffer.from('handoff-zip-bytes');
  const productionOutput: IssueProductionOutput = {
    bytes: outBytes,
    fileName: 'folioweave-2026-01-handoff.zip',
    contentType: 'application/zip',
    sha256: sha(outBytes),
    validationStatus: 'structural',
    warnings: ['Structural only'],
    provenance: {
      projectId: 'proj-prod',
      planId: 'plan-1',
      planVersion: 2,
      sourceLayoutFileId: 'file-layout',
      sourceLayoutSha256: sha(sourceLayoutBytes),
      sourceLayoutBytes: sourceLayoutBytes.byteLength,
      sourceArticleFileIds: [],
      sourceArticleSha256: {},
      previewMode: 'approximate-structural-idml',
      nativeLayoutVerified: false,
    },
  };

  const { bundle, artifacts } = buildProductionOfflineProofBundle(productionOutput, {
    bundleId: 'prod-bundle-1',
    createdAt: NOW_ISO,
    sourceLayoutBytes,
  });

  assert.equal(bundle.nativeAttestation, null);
  assert.equal(bundle.nativeLayoutVerified, false);
  const verification = await verifyOfflineProofBundle(bundle, artifacts);
  assert.equal(verification.valid, true);
  assert.equal(verification.proofKind, 'approximate-structural-idml');
  assert.equal(verification.nativeLayoutVerified, false);
  assert.equal(verification.preflightStatus, 'NOT_TESTED');
});

// ---------------------------------------------------------------------------
// NativeProofAttestation Delegation & Preflight / Review Binding Security Tests
// ---------------------------------------------------------------------------

function buildPassingPreflight() {
  return evaluatePrintVisualPreflight({
    assertedPrintReady: true,
    nativePdfBinaryAvailable: true,
    nativeFontBinariesAvailable: true,
    bleedMm: { top: 3, right: 3, bottom: 3, left: 3 },
    requiredBleedMm: 3,
    colorSpace: 'CMYK',
    iccProfileVerified: true,
    outputIntentProfile: 'FOGRA39',
    pdfUaTagged: true,
    altTextComplete: true,
    missingAltTextCount: 0,
    fonts: [
      { fontName: 'OpenEditorial', embedded: true, subset: true, fsType: 0x0008, eulaVerified: true },
    ],
    effectiveImageDpiMin: 300,
    requiredImageDpiMin: 300,
  });
}

function buildSyntheticNativeAttestation(options: {
  projectId: string;
  sourceSha256: string;
  intermediateDerivativeSha256: string;
  outputPdfSha256: string;
}): NativeProofAttestation {
  const { projectId, sourceSha256, intermediateDerivativeSha256, outputPdfSha256 } = options;
  const source = {
    projectId,
    documentId: 'doc-native-1',
    artifactId: 'source-idml-1',
    sha256: sourceSha256,
  };
  const derivative = {
    projectId,
    documentId: 'doc-native-1',
    artifactId: 'derivative-indd-1',
    sha256: intermediateDerivativeSha256,
  };
  const measurements: Record<string, unknown> = {
    'text-overset': { value: false },
    'font-integrity': { value: 'embedded' },
    'link-integrity': { value: 'linked' },
    'effective-image-resolution': { value: 300, unit: 'dpi', expectedValue: 300 },
    'color-print-compatibility': { value: 'FOGRA39', unit: 'profile', expectedValue: 'FOGRA39' },
    'unsupported-constructs': { value: 0, unit: 'count', expectedValue: 0 },
    'story-ledger-consistency': { value: true },
    'source-derivative-identity': { value: true },
    'pdf-export-provenance': { value: 'press-pdf-x4', unit: 'preset', expectedValue: 'press-pdf-x4' },
    'coverage-completeness': { value: 10, unit: 'count', expectedValue: 10 },
  };
  return NativeProofAttestationSchema.parse({
    schemaVersion: '1.0.0',
    attestationId: 'att-native-1',
    createdAt: NOW_ISO,
    classification: 'native-app-verified',
    projectId,
    documentId: 'doc-native-1',
    nativeDocumentId: 'native-doc-1',
    source: {
      artifactId: source.artifactId,
      sha256: source.sha256,
      mediaType: 'application/vnd.adobe.indesign-idml-package',
    },
    derivative: {
      artifactId: derivative.artifactId,
      sha256: derivative.sha256,
      mediaType: 'application/x-indesign',
    },
    output: {
      artifactId: 'output-pdf-1',
      sha256: outputPdfSha256,
      kind: 'pdf',
    },
    job: {
      jobId: 'job-native-1',
      requestId: 'req-native-1',
      state: 'succeeded',
    },
    renderer: {
      rendererId: 'adobe-indesign-uxp-bridge',
      version: '1.0.0',
    },
    host: {
      application: 'Adobe InDesign',
      version: '21.0',
      machineId: 'host-synthetic-1',
      evidenceDigest: sha('host-evidence-synthetic'),
    },
    inspectionProfile: {
      profileId: 'print-v1',
      version: 'print-v1',
    },
    exportPreset: {
      presetId: 'press-pdf-x4',
      version: '1.0',
      optionsSha256: sha('preset-options-synthetic'),
    },
    audit: {
      schemaVersion: '1.0.0',
      auditId: 'audit-native-1',
      createdAt: NOW_ISO,
      source,
      derivative,
      nativeDocumentId: 'native-doc-1',
      inspectionOutcome: 'completed',
      inspectionProfile: { profileId: 'print-v1', version: 'print-v1' },
      inspectionVersion: 'inspector-v1',
      humanReview: {
        status: 'approved',
        reviewerId: 'editor-1',
        reviewedOutputSha256: outputPdfSha256,
      },
      checks: NATIVE_AUDIT_REQUIRED_CHECKS.map((category) => ({
        checkId: `preflight.${category}`,
        category,
        state: 'pass',
        inspectionProfileVersion: 'print-v1',
        inspectionVersion: 'inspector-v1',
        evidence: {
          classification: 'native-observation',
          sourceArtifactId: source.artifactId,
          sourceSha256: source.sha256,
          derivativeArtifactId: derivative.artifactId,
          derivativeSha256: derivative.sha256,
          evidenceArtifactId: `evidence-${category}`,
          evidenceSha256: sha(`evidence-${category}`),
        },
        measurement: measurements[category],
        capabilityState: 'enabled',
        severity: 'info',
        blocking: false,
        findingCount: 0,
        occurrenceIds: [],
        observedCount: 1,
        expectedCount: 1,
        coverage: 'complete',
        requiredCapabilities: ['inspect-document'],
        availableCapabilities: ['inspect-document'],
      })),
    },
    humanReview: {
      status: 'approved',
      reviewerId: 'editor-1',
      reviewedAt: NOW_ISO,
      reviewedOutputSha256: outputPdfSha256,
    },
  });
}

const allTrustCallbacksPassing: ProofTrustContext = {
  verifyHostEvidence: () => true,
  verifyArtifactProvenance: () => true,
  verifyAuditEvidence: () => true,
  verifyHumanReview: () => true,
};

test('evaluatePrintVisualPreflight never emits PASS for bleed or effective-image-resolution when nativePdfBinaryAvailable is false', () => {
  const unasserted = evaluatePrintVisualPreflight({
    assertedPrintReady: false,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
    bleedMm: { top: 5, right: 5, bottom: 5, left: 5 },
    requiredBleedMm: 3,
    effectiveImageDpiMin: 350,
    requiredImageDpiMin: 300,
  });
  const unassertedById = new Map(unasserted.checks.map((c) => [c.checkId, c]));
  assert.equal(unassertedById.get('bleed')?.status, 'NOT_TESTED');
  assert.equal(unassertedById.get('effective-image-resolution')?.status, 'NOT_TESTED');
  assert.equal(unasserted.overallStatus, 'NOT_TESTED');
  assert.equal(unasserted.printReady, false);

  const asserted = evaluatePrintVisualPreflight({
    assertedPrintReady: true,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
    bleedMm: { top: 5, right: 5, bottom: 5, left: 5 },
    requiredBleedMm: 3,
    effectiveImageDpiMin: 350,
    requiredImageDpiMin: 300,
  });
  const assertedById = new Map(asserted.checks.map((c) => [c.checkId, c]));
  assert.equal(assertedById.get('bleed')?.status, 'FAIL');
  assert.equal(assertedById.get('effective-image-resolution')?.status, 'FAIL');
  assert.equal(asserted.overallStatus, 'FAIL');
  assert.equal(asserted.printReady, false);
});

test('PrintVisualPreflightReportSchema rejects contradictory PASS reports', () => {
  const validPass = buildPassingPreflight();
  assert.equal(PrintVisualPreflightReportSchema.safeParse(validPass).success, true);

  // Claiming PASS when nativePdfBinaryAvailable is false
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      nativePdfBinaryAvailable: false,
    }).success,
    false,
  );

  // Claiming PASS when nativeFontBinariesAvailable is false
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      nativeFontBinariesAvailable: false,
    }).success,
    false,
  );

  // Claiming overallStatus PASS while blockingFailures is populated
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      blockingFailures: ['bleed'],
    }).success,
    false,
  );

  // Claiming overallStatus PASS while a check is FAIL
  const withFailCheck = {
    ...validPass,
    checks: validPass.checks.map((c) =>
      c.checkId === 'bleed' ? { ...c, status: 'FAIL' as const, blocking: true } : c,
    ),
  };
  assert.equal(PrintVisualPreflightReportSchema.safeParse(withFailCheck).success, false);

  // Missing required check
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      checks: validPass.checks.slice(1),
    }).success,
    false,
  );
});

test('refineOfflineProofBundle rejects mismatched humanReview.proofKind and non-derivative review bindings', () => {
  const { source, derivative, report } = sampleArtifacts();
  const preflight = evaluatePrintVisualPreflight({ assertedPrintReady: false });

  // Mismatched proofKind on humanReview
  assert.throws(
    () =>
      buildOfflineProofBundle({
        bundleId: 'bundle-bad-review-kind',
        createdAt: NOW_ISO,
        projectId: 'proj-1',
        proofKind: 'approximate-structural-idml',
        rendererId: 'dry-run-structural-validator',
        rendererKind: 'structural',
        artifacts: [
          { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
          { role: 'derivative', path: 'derivatives/out.zip', mediaType: 'application/zip', bytes: derivative },
        ],
        preflight,
        humanReview: {
          schemaVersion: '1.0.0',
          reviewId: 'rev-mismatch',
          projectId: 'proj-1',
          artifactId: 'art-1',
          artifactSha256: sha(derivative),
          proofKind: 'native-app-verified',
          decision: 'approved',
          reviewerId: 'editor-1',
          reviewedAt: NOW_ISO,
        },
      }),
    /must match bundle proofKind/,
  );

  // humanReview bound to a source artifact instead of derivative
  assert.throws(
    () =>
      buildOfflineProofBundle({
        bundleId: 'bundle-source-review',
        createdAt: NOW_ISO,
        projectId: 'proj-1',
        proofKind: 'approximate-structural-idml',
        rendererId: 'dry-run-structural-validator',
        rendererKind: 'structural',
        artifacts: [
          { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
          { role: 'derivative', path: 'derivatives/out.zip', mediaType: 'application/zip', bytes: derivative },
          { role: 'report', path: 'reports/qc.json', mediaType: 'application/json', bytes: report },
        ],
        preflight,
        humanReview: {
          schemaVersion: '1.0.0',
          reviewId: 'rev-source',
          projectId: 'proj-1',
          artifactId: 'art-source',
          artifactSha256: sha(source),
          proofKind: 'approximate-structural-idml',
          decision: 'approved',
          reviewerId: 'editor-1',
          reviewedAt: NOW_ISO,
        },
      }),
    /declared derivative artifact/,
  );
});

test('verifyOfflineProofBundle rejects forged nativeLayoutVerified=true without nativeAttestation', async () => {
  const { source, derivative, report } = sampleArtifacts();
  const passingPreflight = buildPassingPreflight();
  const humanReview = HumanEditorialReviewRecordSchema.parse({
    schemaVersion: '1.0.0',
    reviewId: 'rev-forged',
    projectId: 'proj-1',
    artifactId: 'output-pdf',
    artifactSha256: sha(derivative),
    proofKind: 'native-app-verified',
    decision: 'approved',
    reviewerId: 'editor-1',
    reviewedAt: NOW_ISO,
  });

  // buildOfflineProofBundle refuses to build without nativeAttestation
  assert.throws(
    () =>
      buildOfflineProofBundle({
        bundleId: 'forged-no-attestation',
        createdAt: NOW_ISO,
        projectId: 'proj-1',
        proofKind: 'native-app-verified',
        rendererId: 'adobe-indesign-uxp-bridge',
        rendererKind: 'native-indesign',
        nativeLayoutVerified: true,
        artifacts: [
          { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
          { role: 'derivative', path: 'derivatives/out.pdf', mediaType: 'application/pdf', bytes: derivative },
          { role: 'report', path: 'reports/qc.json', mediaType: 'application/json', bytes: report },
        ],
        preflight: passingPreflight,
        humanReview,
      }),
    /NativeProofAttestation/,
  );

  // Hand-forged JSON bundle with valid self-computed SHA-256 digest and nativeLayoutVerified=true but no attestation
  const forgedCore = {
    schemaVersion: '1.0.0' as const,
    bundleId: 'forged-raw-json',
    createdAt: NOW_ISO,
    projectId: 'proj-1',
    proofKind: 'native-app-verified' as const,
    rendererId: 'adobe-indesign-uxp-bridge',
    rendererKind: 'native-indesign' as const,
    nativeLayoutVerified: true,
    artifacts: [
      {
        role: 'derivative' as const,
        path: 'derivatives/out.pdf',
        mediaType: 'application/pdf',
        sizeBytes: derivative.byteLength,
        sha256: sha(derivative),
      },
      {
        role: 'source' as const,
        path: 'sources/layout.idml',
        mediaType: 'application/octet-stream',
        sizeBytes: source.byteLength,
        sha256: sha(source),
      },
    ],
    preflight: passingPreflight,
    humanReview,
  };
  const forgedBundle = {
    ...forgedCore,
    bundleDigestSha256: computeCanonicalJsonSha256(forgedCore),
  };

  const result = await verifyOfflineProofBundle(
    forgedBundle,
    {
      'sources/layout.idml': source,
      'derivatives/out.pdf': derivative,
    },
    allTrustCallbacksPassing,
  );
  assert.equal(result.valid, false);
  assert.equal(result.nativeLayoutVerified, false);
});

test('verifyOfflineProofBundle delegates native verification strictly to evaluateProofAttestation and ProofTrustContext', async () => {
  const source = Buffer.from('source-idml-native-bytes');
  const derivativePdf = Buffer.from('%PDF-1.7-synthetic-native-output');
  const report = Buffer.from(JSON.stringify({ status: 'ok' }));
  const intermediateInddSha = sha('intermediate-indd-bytes');
  const passingPreflight = buildPassingPreflight();

  const attestation = buildSyntheticNativeAttestation({
    projectId: 'proj-native',
    sourceSha256: sha(source),
    intermediateDerivativeSha256: intermediateInddSha,
    outputPdfSha256: sha(derivativePdf),
  });

  const humanReview = HumanEditorialReviewRecordSchema.parse({
    schemaVersion: '1.0.0',
    reviewId: 'rev-native-1',
    projectId: 'proj-native',
    artifactId: 'output-pdf-1',
    artifactSha256: sha(derivativePdf),
    proofKind: 'native-app-verified',
    decision: 'approved',
    reviewerId: 'editor-1',
    reviewedAt: NOW_ISO,
  });

  const bundle = buildOfflineProofBundle({
    bundleId: 'bundle-native-verified',
    createdAt: NOW_ISO,
    projectId: 'proj-native',
    proofKind: 'native-app-verified',
    rendererId: 'adobe-indesign-uxp-bridge',
    rendererKind: 'native-indesign',
    nativeLayoutVerified: true,
    artifacts: [
      { role: 'source', path: 'sources/layout.idml', mediaType: 'application/vnd.adobe.indesign-idml-package', bytes: source },
      { role: 'derivative', path: 'derivatives/proof.pdf', mediaType: 'application/pdf', bytes: derivativePdf },
      { role: 'report', path: 'reports/qc.json', mediaType: 'application/json', bytes: report },
    ],
    preflight: passingPreflight,
    humanReview,
    nativeAttestation: attestation,
  });

  const actualArtifacts = {
    'sources/layout.idml': source,
    'derivatives/proof.pdf': derivativePdf,
    'reports/qc.json': report,
  };

  // Without ProofTrustContext -> fails closed
  const noTrust = await verifyOfflineProofBundle(bundle, actualArtifacts);
  assert.equal(noTrust.valid, false);
  assert.equal(noTrust.nativeLayoutVerified, false);
  assert.ok(noTrust.blockers.length >= 3);

  // With all four ProofTrustContext callbacks passing -> nativeLayoutVerified: true
  const verified = await verifyOfflineProofBundle(bundle, actualArtifacts, allTrustCallbacksPassing);
  assert.equal(verified.valid, true);
  assert.equal(verified.nativeLayoutVerified, true);
  assert.equal(verified.humanReviewApproved, true);
  assert.equal(verified.preflightStatus, 'PASS');

  // Failing any single ProofTrustContext callback -> fails closed
  for (const failingKey of [
    'verifyHostEvidence',
    'verifyArtifactProvenance',
    'verifyAuditEvidence',
    'verifyHumanReview',
  ] as const) {
    const partialTrust: ProofTrustContext = {
      ...allTrustCallbacksPassing,
      [failingKey]: () => false,
    };
    const res = await verifyOfflineProofBundle(bundle, actualArtifacts, partialTrust);
    assert.equal(res.valid, false, `${failingKey}=false must block bundle`);
    assert.equal(res.nativeLayoutVerified, false, `${failingKey}=false must keep nativeLayoutVerified=false`);
  }

  // Throwing ProofTrustContext callback -> fails closed
  const throwingRes = await verifyOfflineProofBundle(bundle, actualArtifacts, {
    ...allTrustCallbacksPassing,
    verifyHostEvidence: () => {
      throw new Error('host transport unavailable');
    },
  });
  assert.equal(throwingRes.valid, false);
  assert.equal(throwingRes.nativeLayoutVerified, false);

  // Tampered derivative artifact bytes -> fails closed even when all trust callbacks return true
  const tamperedRes = await verifyOfflineProofBundle(
    bundle,
    {
      ...actualArtifacts,
      'derivatives/proof.pdf': Buffer.from('%PDF-1.7-TAMPERED'),
    },
    allTrustCallbacksPassing,
  );
  assert.equal(tamperedRes.valid, false);
  assert.equal(tamperedRes.nativeLayoutVerified, false);
});

test('refineOfflineProofBundle rejects mismatched nativeAttestation projectId or output SHA-256', () => {
  const source = Buffer.from('source-idml-native-bytes-2');
  const derivativePdf = Buffer.from('%PDF-1.7-synthetic-native-output-2');
  const otherPdf = Buffer.from('%PDF-1.7-other-output');
  const intermediateInddSha = sha('intermediate-indd-bytes-2');
  const passingPreflight = buildPassingPreflight();

  const humanReview = HumanEditorialReviewRecordSchema.parse({
    schemaVersion: '1.0.0',
    reviewId: 'rev-native-2',
    projectId: 'proj-native',
    artifactId: 'output-pdf-1',
    artifactSha256: sha(derivativePdf),
    proofKind: 'native-app-verified',
    decision: 'approved',
    reviewerId: 'editor-1',
    reviewedAt: NOW_ISO,
  });

  // Attestation output SHA-256 does not match any declared derivative artifact
  const mismatchedOutputAttestation = buildSyntheticNativeAttestation({
    projectId: 'proj-native',
    sourceSha256: sha(source),
    intermediateDerivativeSha256: intermediateInddSha,
    outputPdfSha256: sha(otherPdf),
  });
  assert.throws(
    () =>
      buildOfflineProofBundle({
        bundleId: 'bundle-mismatch-output',
        createdAt: NOW_ISO,
        projectId: 'proj-native',
        proofKind: 'native-app-verified',
        rendererId: 'adobe-indesign-uxp-bridge',
        rendererKind: 'native-indesign',
        nativeLayoutVerified: true,
        artifacts: [
          { role: 'source', path: 'sources/layout.idml', mediaType: 'application/vnd.adobe.indesign-idml-package', bytes: source },
          { role: 'derivative', path: 'derivatives/proof.pdf', mediaType: 'application/pdf', bytes: derivativePdf },
        ],
        preflight: passingPreflight,
        humanReview,
        nativeAttestation: mismatchedOutputAttestation,
      }),
    /declared derivative artifact/,
  );

  // Attestation projectId does not match bundle projectId
  const mismatchedProjectAttestation = buildSyntheticNativeAttestation({
    projectId: 'proj-other',
    sourceSha256: sha(source),
    intermediateDerivativeSha256: intermediateInddSha,
    outputPdfSha256: sha(derivativePdf),
  });
  assert.throws(
    () =>
      buildOfflineProofBundle({
        bundleId: 'bundle-mismatch-project',
        createdAt: NOW_ISO,
        projectId: 'proj-native',
        proofKind: 'native-app-verified',
        rendererId: 'adobe-indesign-uxp-bridge',
        rendererKind: 'native-indesign',
        nativeLayoutVerified: true,
        artifacts: [
          { role: 'source', path: 'sources/layout.idml', mediaType: 'application/vnd.adobe.indesign-idml-package', bytes: source },
          { role: 'derivative', path: 'derivatives/proof.pdf', mediaType: 'application/pdf', bytes: derivativePdf },
        ],
        preflight: passingPreflight,
        humanReview,
        nativeAttestation: mismatchedProjectAttestation,
      }),
    /projectId must match bundle projectId/,
  );
});
