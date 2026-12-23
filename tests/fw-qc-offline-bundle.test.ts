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
