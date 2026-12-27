import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildOfflineProofBundle,
  verifyOfflineProofBundle,
  evaluatePrintVisualPreflight,
  OPENTYPE_FSTYPE_RESTRICTED_LICENSE_BIT,
  HumanEditorialReviewRecordSchema,
  verifyHumanEditorialReviewRecord,
  PrintVisualPreflightReportSchema,
  OfflineProofBundleSchema,
  computeCanonicalJsonSha256,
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

test('buildOfflineProofBundle and verifyOfflineProofBundle succeed for an honest structural bundle', () => {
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

  const result = verifyOfflineProofBundle(bundle, actualMap);
  assert.equal(result.valid, true);
  assert.equal(result.proofKind, 'approximate-structural-idml');
  assert.equal(result.nativeLayoutVerified, false);
  assert.equal(result.humanReviewApproved, true);
  assert.equal(result.preflightStatus, 'NOT_TESTED');
});

test('verifyOfflineProofBundle fails closed on missing, tampered, extra artifacts, and tampered bundle digest', () => {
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
  const missing = verifyOfflineProofBundle(bundle, {
    'sources/layout.idml': source,
    'derivatives/out.zip': derivative,
  });
  assert.equal(missing.valid, false);
  assert.match(missing.blockers.join(' '), /Missing declared artifact/);

  // Tampered artifact
  const tampered = verifyOfflineProofBundle(bundle, {
    'sources/layout.idml': source,
    'derivatives/out.zip': Buffer.from('TAMPERED-BYTES'),
    'reports/qc.json': report,
  });
  assert.equal(tampered.valid, false);
  assert.match(tampered.blockers.join(' '), /SHA-256 mismatch/);

  // Extra unexpected artifact
  const extra = verifyOfflineProofBundle(bundle, {
    'sources/layout.idml': source,
    'derivatives/out.zip': derivative,
    'reports/qc.json': report,
    'reports/sneaky-extra.txt': Buffer.from('unexpected'),
  });
  assert.equal(extra.valid, false);
  assert.match(extra.blockers.join(' '), /Unexpected extra artifact/);

  // Tampered bundle metadata (digest mismatch)
  const tamperedBundle = { ...bundle, rendererId: 'evil-renderer' };
  const digestFail = verifyOfflineProofBundle(tamperedBundle, {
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

test('buildProductionOfflineProofBundle wraps IssueProductionOutput into a verifiable offline bundle', () => {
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

  const verification = verifyOfflineProofBundle(bundle, artifacts);
  assert.equal(verification.valid, true);
  assert.equal(verification.proofKind, 'approximate-structural-idml');
  assert.equal(verification.nativeLayoutVerified, false);
  assert.equal(verification.preflightStatus, 'NOT_TESTED');
});

// ---------------------------------------------------------------------------
// Hardening tests: preflight gating, schema invariants, review binding, trust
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

function buildValidNativeBundleFixture() {
  const { source, derivative, report } = sampleArtifacts();
  const preflight = buildPassingPreflight();
  const humanReview = HumanEditorialReviewRecordSchema.parse({
    schemaVersion: '1.0.0',
    reviewId: 'rev-native-1',
    projectId: 'proj-native',
    artifactId: 'native-pdf',
    artifactSha256: sha(derivative),
    proofKind: 'native-app-verified',
    decision: 'approved',
    reviewerId: 'editor-native',
    reviewedAt: NOW_ISO,
  });

  const bundle = buildOfflineProofBundle({
    bundleId: 'bundle-native-001',
    createdAt: NOW_ISO,
    projectId: 'proj-native',
    proofKind: 'native-app-verified',
    rendererId: 'adobe-indesign-uxp-bridge',
    rendererKind: 'native-indesign',
    nativeLayoutVerified: true,
    artifacts: [
      { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
      { role: 'derivative', path: 'derivatives/press.pdf', mediaType: 'application/pdf', bytes: derivative },
      { role: 'report', path: 'reports/preflight.json', mediaType: 'application/json', bytes: report },
    ],
    preflight,
    humanReview,
  });

  const actualMap = new Map<string, Buffer>([
    ['sources/layout.idml', source],
    ['derivatives/press.pdf', derivative],
    ['reports/preflight.json', report],
  ]);

  return { bundle, actualMap, source, derivative, report, preflight, humanReview };
}

test('evaluatePrintVisualPreflight never emits PASS for bleed or effective-image-resolution when nativePdfBinaryAvailable is false', () => {
  const unasserted = evaluatePrintVisualPreflight({
    assertedPrintReady: false,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
    bleedMm: { top: 5, right: 5, bottom: 5, left: 5 },
    requiredBleedMm: 3,
    effectiveImageDpiMin: 600,
    requiredImageDpiMin: 300,
  });
  const unassertedById = new Map(unasserted.checks.map((c) => [c.checkId, c]));
  assert.equal(unassertedById.get('bleed')?.status, 'NOT_TESTED');
  assert.equal(unassertedById.get('bleed')?.blocking, false);
  assert.equal(unassertedById.get('effective-image-resolution')?.status, 'NOT_TESTED');
  assert.equal(unassertedById.get('effective-image-resolution')?.blocking, false);
  assert.equal(unasserted.overallStatus, 'NOT_TESTED');
  assert.equal(unasserted.printReady, false);

  const asserted = evaluatePrintVisualPreflight({
    assertedPrintReady: true,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
    bleedMm: { top: 5, right: 5, bottom: 5, left: 5 },
    requiredBleedMm: 3,
    effectiveImageDpiMin: 600,
    requiredImageDpiMin: 300,
  });
  const assertedById = new Map(asserted.checks.map((c) => [c.checkId, c]));
  assert.equal(assertedById.get('bleed')?.status, 'FAIL');
  assert.equal(assertedById.get('bleed')?.blocking, true);
  assert.equal(assertedById.get('effective-image-resolution')?.status, 'FAIL');
  assert.equal(assertedById.get('effective-image-resolution')?.blocking, true);
  assert.equal(asserted.overallStatus, 'FAIL');
  assert.equal(asserted.printReady, false);
});

test('PrintVisualPreflightReportSchema rejects contradictory PASS/printReady reports and mismatched check summaries', () => {
  const validPass = buildPassingPreflight();

  // 1. nativePdfBinaryAvailable=false with overallStatus PASS / printReady true
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      nativePdfBinaryAvailable: false,
    }).success,
    false,
  );

  // 2. nativeFontBinariesAvailable=false with overallStatus PASS / printReady true
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      nativeFontBinariesAvailable: false,
    }).success,
    false,
  );

  // 3. overallStatus PASS with non-empty blockingFailures
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      blockingFailures: ['bleed'],
    }).success,
    false,
  );

  // 4. overallStatus PASS with non-empty notTestedChecks
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      notTestedChecks: ['bleed'],
    }).success,
    false,
  );

  // 5. overallStatus PASS when a check is FAIL or NOT_TESTED or blocking=true
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      checks: validPass.checks.map((c) =>
        c.checkId === 'bleed' ? { ...c, status: 'FAIL' as const, blocking: true } : c,
      ),
    }).success,
    false,
  );
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      checks: validPass.checks.map((c) =>
        c.checkId === 'bleed' ? { ...c, status: 'NOT_TESTED' as const, blocking: false } : c,
      ),
    }).success,
    false,
  );
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      checks: validPass.checks.map((c) =>
        c.checkId === 'bleed' ? { ...c, blocking: true } : c,
      ),
    }).success,
    false,
  );

  // 6. printReady=true while overallStatus=NOT_TESTED
  const honestNotTested = evaluatePrintVisualPreflight({ assertedPrintReady: false });
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...honestNotTested,
      printReady: true,
    }).success,
    false,
  );

  // 7. overallStatus PASS missing one of the 6 canonical check IDs
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      checks: validPass.checks.filter((c) => c.checkId !== 'bleed'),
    }).success,
    false,
  );

  // 8. Duplicate check IDs
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...validPass,
      checks: [...validPass.checks, validPass.checks[0]],
    }).success,
    false,
  );

  // 9. Mismatched notTestedChecks vs checks
  assert.equal(
    PrintVisualPreflightReportSchema.safeParse({
      ...honestNotTested,
      notTestedChecks: ['bleed'],
    }).success,
    false,
  );
});

test('verifyHumanEditorialReviewRecord rejects mismatched proofKind expectation', () => {
  const artifactSha = sha('reviewed-artifact');
  const record = HumanEditorialReviewRecordSchema.parse({
    schemaVersion: '1.0.0',
    reviewId: 'rev-pk',
    projectId: 'proj-1',
    artifactId: 'art-1',
    artifactSha256: artifactSha,
    proofKind: 'approximate-structural-idml',
    decision: 'approved',
    reviewerId: 'editor-1',
    reviewedAt: NOW_ISO,
  });

  const mismatch = verifyHumanEditorialReviewRecord(record, {
    projectId: 'proj-1',
    artifactId: 'art-1',
    artifactSha256: artifactSha,
    proofKind: 'native-app-verified',
  });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.approved, false);
  assert.match(mismatch.blockers.join(' '), /proofKind/);

  const match = verifyHumanEditorialReviewRecord(record, {
    projectId: 'proj-1',
    artifactId: 'art-1',
    artifactSha256: artifactSha,
    proofKind: 'approximate-structural-idml',
  });
  assert.equal(match.valid, true);
  assert.equal(match.approved, true);
});

test('OfflineProofBundleSchema rejects mismatched humanReview.proofKind and non-derivative review bindings', () => {
  const { bundle, source, report } = buildValidNativeBundleFixture();

  // Mismatched humanReview.proofKind on native-app-verified bundle
  const mismatchedProofKind = {
    ...bundle,
    humanReview: {
      ...bundle.humanReview!,
      proofKind: 'approximate-structural-idml' as const,
    },
  };
  assert.equal(OfflineProofBundleSchema.safeParse(mismatchedProofKind).success, false);

  // Review bound to source artifact on native-app-verified bundle
  const boundToSource = {
    ...bundle,
    humanReview: {
      ...bundle.humanReview!,
      artifactSha256: sha(source),
    },
  };
  assert.equal(OfflineProofBundleSchema.safeParse(boundToSource).success, false);

  // Review bound to report artifact on native-app-verified bundle
  const boundToReport = {
    ...bundle,
    humanReview: {
      ...bundle.humanReview!,
      artifactSha256: sha(report),
    },
  };
  assert.equal(OfflineProofBundleSchema.safeParse(boundToReport).success, false);

  // Review bound to source artifact on approximate-structural-idml bundle
  const structuralPreflight = evaluatePrintVisualPreflight({ assertedPrintReady: false });
  assert.throws(
    () =>
      buildOfflineProofBundle({
        bundleId: 'structural-bad-review',
        createdAt: NOW_ISO,
        projectId: 'proj-1',
        proofKind: 'approximate-structural-idml',
        rendererId: 'dry-run-structural-validator',
        rendererKind: 'structural',
        artifacts: [
          { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
          { role: 'report', path: 'reports/qc.json', mediaType: 'application/json', bytes: report },
        ],
        preflight: structuralPreflight,
        humanReview: HumanEditorialReviewRecordSchema.parse({
          schemaVersion: '1.0.0',
          reviewId: 'rev-src',
          projectId: 'proj-1',
          artifactId: 'source-idml',
          artifactSha256: sha(source),
          proofKind: 'approximate-structural-idml',
          decision: 'approved',
          reviewerId: 'editor-1',
          reviewedAt: NOW_ISO,
        }),
      }),
    /declared \\?"derivative\\?" artifact/,
  );

  // source-proof-pdf requires role='source' for humanReview
  const sourcePdfBytes = Buffer.from('%PDF-1.7 source proof');
  const sourceProofBundle = buildOfflineProofBundle({
    bundleId: 'source-pdf-ok',
    createdAt: NOW_ISO,
    projectId: 'proj-src-pdf',
    proofKind: 'source-proof-pdf',
    rendererId: 'user-source-pdf',
    rendererKind: 'source-pdf',
    artifacts: [
      { role: 'source', path: 'sources/proof.pdf', mediaType: 'application/pdf', bytes: sourcePdfBytes },
      { role: 'report', path: 'reports/qc.json', mediaType: 'application/json', bytes: report },
    ],
    preflight: structuralPreflight,
    humanReview: HumanEditorialReviewRecordSchema.parse({
      schemaVersion: '1.0.0',
      reviewId: 'rev-src-pdf',
      projectId: 'proj-src-pdf',
      artifactId: 'src-pdf',
      artifactSha256: sha(sourcePdfBytes),
      proofKind: 'source-proof-pdf',
      decision: 'approved',
      reviewerId: 'editor-1',
      reviewedAt: NOW_ISO,
    }),
  });
  const sourceProofVerification = verifyOfflineProofBundle(sourceProofBundle, {
    'sources/proof.pdf': sourcePdfBytes,
    'reports/qc.json': report,
  });
  assert.equal(sourceProofVerification.valid, true);
  assert.equal(sourceProofVerification.nativeLayoutVerified, false);
  assert.equal(sourceProofVerification.humanReviewApproved, true);
});

test('verifyOfflineProofBundle fails closed on forged native-app-verified bundles without external trust callback and succeeds only when trust passes', () => {
  const { bundle, actualMap, source, report } = buildValidNativeBundleFixture();

  // Recompute digest explicitly as a forging caller would
  const { bundleDigestSha256: _origDigest, ...core } = bundle;
  const forgedWithValidDigest = {
    ...core,
    bundleDigestSha256: computeCanonicalJsonSha256(core),
  };

  // 1. Missing trust callback -> fail-closed
  const noCallback = verifyOfflineProofBundle(forgedWithValidDigest, actualMap);
  assert.equal(noCallback.valid, false);
  assert.equal(noCallback.nativeLayoutVerified, false);
  assert.ok(noCallback.blockers.length > 0);
  assert.match(noCallback.blockers.join(' '), /external trust verifier/i);

  // 2. Trust callback returns false -> fail-closed
  const rejected = verifyOfflineProofBundle(forgedWithValidDigest, actualMap, {
    verifyNativeBundleTrust: () => false,
  });
  assert.equal(rejected.valid, false);
  assert.equal(rejected.nativeLayoutVerified, false);
  assert.match(rejected.blockers.join(' '), /rejected/i);

  // 3. Trust callback throws -> fail-closed
  const threw = verifyOfflineProofBundle(forgedWithValidDigest, actualMap, {
    verifyNativeBundleTrust: () => {
      throw new Error('HSM unavailable');
    },
  });
  assert.equal(threw.valid, false);
  assert.equal(threw.nativeLayoutVerified, false);
  assert.match(threw.blockers.join(' '), /threw an exception/i);

  // 4. Trust callback returns true -> verified
  let receivedBundleId = '';
  let receivedArtifactCount = 0;
  const verified = verifyOfflineProofBundle(forgedWithValidDigest, actualMap, {
    verifyNativeBundleTrust: (b, artifacts) => {
      receivedBundleId = b.bundleId;
      receivedArtifactCount = artifacts.size;
      return true;
    },
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.nativeLayoutVerified, true);
  assert.equal(verified.humanReviewApproved, true);
  assert.equal(verified.preflightStatus, 'PASS');
  assert.equal(verified.blockers.length, 0);
  assert.equal(receivedBundleId, bundle.bundleId);
  assert.equal(receivedArtifactCount, 3);

  // 5. Even with passing trust callback, tampered derivative bytes invalidate both bundle and review
  const tamperedDerivative = verifyOfflineProofBundle(
    forgedWithValidDigest,
    {
      'sources/layout.idml': source,
      'derivatives/press.pdf': Buffer.from('TAMPERED-NATIVE-PDF'),
      'reports/preflight.json': report,
    },
    { verifyNativeBundleTrust: () => true },
  );
  assert.equal(tamperedDerivative.valid, false);
  assert.equal(tamperedDerivative.nativeLayoutVerified, false);
  assert.equal(tamperedDerivative.humanReviewApproved, false);

  // 6. proofKind='native-app-verified' with nativeLayoutVerified=false still requires trust callback
  const unverifiedNativeFlagBundle = buildOfflineProofBundle({
    bundleId: 'bundle-native-unverified-flag',
    createdAt: NOW_ISO,
    projectId: 'proj-native',
    proofKind: 'native-app-verified',
    rendererId: 'adobe-indesign-uxp-bridge',
    rendererKind: 'native-indesign',
    nativeLayoutVerified: false,
    artifacts: [
      { role: 'source', path: 'sources/layout.idml', mediaType: 'application/octet-stream', bytes: source },
      { role: 'report', path: 'reports/preflight.json', mediaType: 'application/json', bytes: report },
    ],
    preflight: evaluatePrintVisualPreflight({ assertedPrintReady: false }),
  });
  const unverifiedNativeCheck = verifyOfflineProofBundle(unverifiedNativeFlagBundle, {
    'sources/layout.idml': source,
    'reports/preflight.json': report,
  });
  assert.equal(unverifiedNativeCheck.valid, false);
  assert.equal(unverifiedNativeCheck.nativeLayoutVerified, false);
  assert.ok(unverifiedNativeCheck.blockers.length > 0);
});
