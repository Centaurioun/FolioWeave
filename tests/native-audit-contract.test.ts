import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_AUDIT_REQUIRED_CHECKS,
  NativeAuditReportSchema,
  evaluateNativeAuditReport,
} from '../packages/renderer-contracts/src/index.ts';

const source = { projectId: 'project-synthetic', documentId: 'doc-synthetic', artifactId: 'source-synthetic', sha256: 'a'.repeat(64) };
const derivative = { ...source, artifactId: 'derivative-synthetic', sha256: 'b'.repeat(64) };

function check(category: (typeof NATIVE_AUDIT_REQUIRED_CHECKS)[number], overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    checkId: `preflight.${category}`,
    category,
    state: 'pass',
    inspectionProfileVersion: 'print-v1',
    inspectionVersion: 'native-inspector-v1',
    evidence: {
      classification: 'native-observation',
      sourceArtifactId: source.artifactId,
      sourceSha256: source.sha256,
      derivativeArtifactId: derivative.artifactId,
      derivativeSha256: derivative.sha256,
      evidenceArtifactId: `evidence-${category}`,
      evidenceSha256: 'c'.repeat(64),
    },
    measurement: ({
      'text-overset': { value: false },
      'font-integrity': { value: 'available' },
      'link-integrity': { value: 'linked' },
      'effective-image-resolution': { value: 300, unit: 'dpi', expectedValue: 300 },
      'color-print-compatibility': { value: 'CMYK', unit: 'profile', expectedValue: 'CMYK' },
      'unsupported-constructs': { value: 0, unit: 'count', expectedValue: 0 },
      'story-ledger-consistency': { value: true },
      'source-derivative-identity': { value: true },
      'pdf-export-provenance': { value: 'press-pdf-x4', unit: 'preset', expectedValue: 'press-pdf-x4' },
      'coverage-completeness': { value: 10, unit: 'count', expectedValue: 10 },
    } as const)[category],
    capabilityState: 'enabled',
    severity: 'info',
    blocking: false,
    findingCount: 0,
    occurrenceIds: [],
    observedCount: 1,
    expectedCount: 1,
    coverage: 'complete',
    requiredCapabilities: [`inspect-${category}`],
    availableCapabilities: [`inspect-${category}`],
    ...overrides,
  };
}

function report(overrides: Record<string, unknown> = {}): any {
  return {
    schemaVersion: '1.0.0',
    auditId: 'audit-synthetic',
    createdAt: '2026-10-25T08:00:00.000Z',
    source: { ...source },
    derivative: { ...derivative },
    inspectionOutcome: 'completed',
    nativeDocumentId: 'native-doc-synthetic',
    inspectionProfile: { profileId: 'print-v1', version: 'print-v1' },
    inspectionVersion: 'native-inspector-v1',
    humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedOutputSha256: 'd'.repeat(64) },
    checks: NATIVE_AUDIT_REQUIRED_CHECKS.map((category) => check(category)),
    ...overrides,
  };
}

test('strict versioned audit contract accepts complete synthetic native-observation shape', () => {
  const parsed = NativeAuditReportSchema.safeParse(report());
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  assert.equal(NATIVE_AUDIT_REQUIRED_CHECKS.length, 10);
});

test('audit evaluator reports preflight-clear only with trusted native evidence and never says press-ready', () => {
  assert.notEqual(evaluateNativeAuditReport(report()).disposition, 'preflight-clear');
  assert.equal(evaluateNativeAuditReport(report(), { verifyNativeEvidence: () => true }).disposition, 'preflight-clear');
  assert.notEqual(evaluateNativeAuditReport(report({ humanReview: { status: 'pending' } }), { verifyNativeEvidence: () => true }).disposition, 'press-ready');
  assert.notEqual(evaluateNativeAuditReport(report({ inspectionOutcome: 'not-performed' })).disposition, 'preflight-clear');
});

test('disabled DPI, unmeasured overset, hidden missing fonts and partial coverage cannot pass', () => {
  const cases = [
    check('effective-image-resolution', { capabilityState: 'disabled', state: 'pass' }),
    check('text-overset', { measurement: undefined }),
    check('font-integrity', { measurement: { value: 'missing' } }),
    check('text-overset', { observedCount: 1, expectedCount: 2, coverage: 'partial' }),
  ];
  for (const changed of cases) {
    const value = report();
    value.checks[NATIVE_AUDIT_REQUIRED_CHECKS.indexOf(changed.category as typeof NATIVE_AUDIT_REQUIRED_CHECKS[number])] = changed;
    assert.equal(NativeAuditReportSchema.safeParse(value).success, false);
    assert.notEqual(evaluateNativeAuditReport(value).disposition, 'preflight-clear');
  }
});

test('duplicate or missing IDs/categories and contradictory occurrence counts are rejected', () => {
  const duplicate = report(); duplicate.checks[1].checkId = duplicate.checks[0].checkId;
  assert.equal(NativeAuditReportSchema.safeParse(duplicate).success, false);
  const missing = report(); missing.checks.pop();
  assert.equal(NativeAuditReportSchema.safeParse(missing).success, false);
  const contradictory = report(); contradictory.checks[0].findingCount = 1;
  assert.equal(NativeAuditReportSchema.safeParse(contradictory).success, false);
});

test('identity mismatch, missing hashes, invalid units and synthetic native claims are rejected', () => {
  const wrongDerivative = report(); wrongDerivative.checks[0].evidence.derivativeSha256 = 'e'.repeat(64);
  assert.equal(NativeAuditReportSchema.safeParse(wrongDerivative).success, false);
  const noSourceHash = report(); noSourceHash.source.sha256 = '';
  assert.equal(NativeAuditReportSchema.safeParse(noSourceHash).success, false);
  const invalidUnit = report(); invalidUnit.checks[3].measurement = { value: 72, unit: 'pt' };
  assert.equal(NativeAuditReportSchema.safeParse(invalidUnit).success, false);
  const syntheticNative = report(); syntheticNative.checks[0].evidence.classification = 'synthetic-contract-verification';
  assert.notEqual(evaluateNativeAuditReport(syntheticNative).disposition, 'press-ready');
});

test('timed out inspection and omitted required checks never produce a clean result', () => {
  const timeout = report({ inspectionOutcome: 'timed-out' });
  assert.notEqual(evaluateNativeAuditReport(timeout).disposition, 'preflight-clear');
  const missing = report(); missing.checks = missing.checks.filter((item: any) => item.category !== 'pdf-export-provenance');
  assert.notEqual(evaluateNativeAuditReport(missing).disposition, 'press-ready');
});

test('mixed status reports remain explicit and classify as blocked rather than invalid', () => {
  const mixed = report();
  mixed.checks[2] = check('link-integrity', { state: 'finding', severity: 'major', blocking: true, findingCount: 1, occurrenceIds: ['link-1'], measurement: { value: 'out-of-date' } });
  const evaluated = evaluateNativeAuditReport(mixed);
  assert.equal(evaluated.disposition, 'blocked', JSON.stringify(evaluated));
  assert.equal(evaluated.preflightClear, false);
});

test('all six check states are preserved, and unavailable or unsupported evidence needs a reason', () => {
  const base = report();
  for (const state of ['skipped', 'disabled', 'not-measured', 'error'] as const) {
    const candidate = report();
    candidate.checks[0] = check('text-overset', { state, reason: `Synthetic ${state} evidence`, measurement: undefined,
      capabilityState: state === 'disabled' ? 'disabled' : state === 'not-measured' ? 'unavailable' : 'enabled' });
    const parsed = NativeAuditReportSchema.safeParse(candidate); assert.equal(parsed.success, true, state + (parsed.success ? '' : JSON.stringify(parsed.error.issues)));
    assert.notEqual(evaluateNativeAuditReport(candidate).disposition, 'preflight-clear', state);
  }
  const unsupported = report();
  unsupported.checks[3] = check('effective-image-resolution', { state: 'not-measured', capabilityState: 'unsupported', measurement: undefined, reason: 'Synthetic capability does not measure effective DPI' });
  assert.equal(NativeAuditReportSchema.safeParse(unsupported).success, true);
  assert.notEqual(evaluateNativeAuditReport(unsupported).disposition, 'preflight-clear');
  const noReason = report(); noReason.checks[0] = check('text-overset', { state: 'skipped', reason: undefined, measurement: undefined });
  assert.equal(NativeAuditReportSchema.safeParse(noReason).success, false);
  assert.equal(base.checks[0].state, 'pass');
});

test('a passing row cannot claim a required capability that was not observed', () => {
  const absentCapability = report(); absentCapability.checks[0].availableCapabilities = [];
  assert.equal(NativeAuditReportSchema.safeParse(absentCapability).success, false);
  assert.notEqual(evaluateNativeAuditReport(absentCapability).disposition, 'preflight-clear');
});

test('unknown values, false-clean types and missing thresholds cannot pass category checks', () => {
  const cases = [
    check('font-integrity', { measurement: { value: 'unknown' } }),
    check('effective-image-resolution', { measurement: { value: true, unit: 'dpi', expectedValue: 300 } }),
    check('effective-image-resolution', { measurement: { value: 300, unit: 'dpi' } }),
    check('unsupported-constructs', { measurement: { value: 'none', unit: 'count' } }),
    check('pdf-export-provenance', { measurement: { value: 'press-pdf-x4', unit: 'preset', expectedValue: 'screen-pdf' } }),
  ];
  for (const changed of cases) {
    const candidate = report();
    candidate.checks[NATIVE_AUDIT_REQUIRED_CHECKS.indexOf(changed.category as typeof NATIVE_AUDIT_REQUIRED_CHECKS[number])] = changed;
    assert.equal(NativeAuditReportSchema.safeParse(candidate).success, false);
    assert.notEqual(evaluateNativeAuditReport(candidate, { verifyNativeEvidence: () => true }).disposition, 'preflight-clear');
  }
});

test('unavailable states cannot carry measurements, and findings require an observed value', () => {
  const disabledWithValue = report(); disabledWithValue.checks[0] = check('text-overset', { state: 'disabled', capabilityState: 'disabled', reason: 'Disabled in fixture', measurement: { value: false } });
  assert.equal(NativeAuditReportSchema.safeParse(disabledWithValue).success, false);
  const findingWithoutValue = report(); findingWithoutValue.checks[0] = check('text-overset', { state: 'finding', findingCount: 1, occurrenceIds: ['story-1'], measurement: undefined });
  assert.equal(NativeAuditReportSchema.safeParse(findingWithoutValue).success, false);
});
