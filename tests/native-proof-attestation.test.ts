import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeArtifactMetadataSchema } from '../packages/contracts/src/native-authority.ts';
import { NATIVE_AUDIT_REQUIRED_CHECKS, NativeProofAttestationSchema, evaluateProofAttestation } from '../packages/renderer-contracts/src/index.ts';

const sha = (char: string) => char.repeat(64);

function auditReport() {
  const source = { projectId: 'project-synthetic', documentId: 'doc-synthetic', artifactId: 'source-synthetic', sha256: sha('a') };
  const derivative = { ...source, artifactId: 'derivative-synthetic', sha256: sha('b') };
  const measurements: Record<string, any> = {
    'text-overset': { value: false }, 'font-integrity': { value: 'available' }, 'link-integrity': { value: 'linked' },
    'effective-image-resolution': { value: 300, unit: 'dpi', expectedValue: 300 },
    'color-print-compatibility': { value: 'CMYK', unit: 'profile', expectedValue: 'CMYK' },
    'unsupported-constructs': { value: 0, unit: 'count', expectedValue: 0 }, 'story-ledger-consistency': { value: true },
    'source-derivative-identity': { value: true },
    'pdf-export-provenance': { value: 'press-pdf-x4', unit: 'preset', expectedValue: 'press-pdf-x4' },
    'coverage-completeness': { value: 10, unit: 'count', expectedValue: 10 },
  };
  return {
    schemaVersion: '1.0.0', auditId: 'audit-synthetic', createdAt: '2026-10-25T08:00:00.000Z', source, derivative,
    inspectionOutcome: 'completed', nativeDocumentId: 'native-doc-synthetic', inspectionProfile: { profileId: 'print-v1', version: 'print-v1' }, inspectionVersion: 'inspector-v1',
    humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedOutputSha256: sha('e') },
    checks: NATIVE_AUDIT_REQUIRED_CHECKS.map((category) => ({
      checkId: `preflight.${category}`, category, state: 'pass', inspectionProfileVersion: 'print-v1', inspectionVersion: 'inspector-v1',
      evidence: { classification: 'native-observation', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
        derivativeArtifactId: derivative.artifactId, derivativeSha256: derivative.sha256, evidenceArtifactId: `evidence-${category}`, evidenceSha256: sha('c') },
      measurement: measurements[category], capabilityState: 'enabled', severity: 'info', blocking: false,
      findingCount: 0, occurrenceIds: [], observedCount: 1, expectedCount: 1, coverage: 'complete', requiredCapabilities: ['inspect-document'], availableCapabilities: ['inspect-document'],
    })),
  };
}

function proof(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: '1.0.0', attestationId: 'attestation-synthetic', createdAt: '2026-10-25T08:00:00.000Z',
    classification: 'native-produced-unreviewed',
    projectId: 'project-synthetic', documentId: 'doc-synthetic', nativeDocumentId: 'native-doc-synthetic',
    source: { artifactId: 'source-synthetic', sha256: sha('a'), mediaType: 'application/vnd.adobe.indesign-idml' },
    derivative: { artifactId: 'derivative-synthetic', sha256: sha('b'), mediaType: 'application/vnd.adobe.indesign-idml' },
    output: { artifactId: 'output-synthetic', sha256: sha('e'), kind: 'pdf' },
    job: { jobId: 'job-synthetic', requestId: 'request-synthetic', state: 'succeeded' },
    renderer: { rendererId: 'renderer-synthetic', version: '1.0.0' },
    host: { application: 'Adobe InDesign', version: '21.0', machineId: 'host-synthetic', evidenceDigest: sha('f') },
    inspectionProfile: { profileId: 'print-v1', version: 'print-v1' },
    exportPreset: { presetId: 'press-pdf-x4', version: '1.0', optionsSha256: sha('9') },
    audit: auditReport(),
    humanReview: { status: 'pending' },
    ...overrides,
  };
}

const trustedSyntheticTestCallbacks = {
  // Test doubles exercise the trust seam only; they are not authentic host/artifact verifiers.
  verifyHostEvidence: () => true,
  verifyArtifactProvenance: () => true,
  verifyAuditEvidence: () => true,
  verifyHumanReview: () => true,
};

test('strict proof contract distinguishes source, structural, native-produced and verified labels', async () => {
  const nativeParsed = NativeProofAttestationSchema.safeParse(proof()); assert.equal(nativeParsed.success, true, nativeParsed.success ? '' : JSON.stringify(nativeParsed.error.issues));
  assert.equal(NativeProofAttestationSchema.safeParse(proof({ classification: 'unknown' })).success, false);
  const sourceProof = proof({ classification: 'source-proof', nativeDocumentId: undefined, host: null, renderer: null,
    derivative: { artifactId: 'derivative-synthetic', sha256: sha('b'), mediaType: 'application/vnd.adobe.indesign-idml' },
    output: { artifactId: 'source-proof-synthetic', sha256: sha('a'), kind: 'source-pdf' }, exportPreset: null, audit: null,
    source: { artifactId: 'source-proof-synthetic', sha256: sha('a'), mediaType: 'application/pdf' }, job: null, humanReview: { status: 'not-required' } });
  const sourceParsed = NativeProofAttestationSchema.safeParse(sourceProof); assert.equal(sourceParsed.success, true, sourceParsed.success ? "" : JSON.stringify(sourceParsed.error.issues));
  const structural = proof({ classification: 'structural-approximation', nativeDocumentId: undefined, host: null, job: null, audit: null, renderer: { rendererId: 'structural-svg-renderer', version: '1.0.0' },
    output: { artifactId: 'structural-synthetic', sha256: sha('8'), kind: 'structural-preview' }, exportPreset: null,
    humanReview: { status: 'not-required' } });
  assert.equal(NativeProofAttestationSchema.safeParse(structural).success, true);
  assert.equal((await evaluateProofAttestation(structural)).classification, 'structural-approximation');
});

test('derivative identity is conditional on proof classification and source/output linkage stays strict', () => {
  const sourceOnly = proof({ classification: 'source-proof', nativeDocumentId: undefined, host: null, renderer: null,
    derivative: undefined, output: { artifactId: 'source-proof-synthetic', sha256: sha('a'), kind: 'source-pdf' },
    exportPreset: null, audit: null,
    source: { artifactId: 'source-proof-synthetic', sha256: sha('a'), mediaType: 'application/pdf' },
    job: null, humanReview: { status: 'not-required' } });
  assert.equal(NativeProofAttestationSchema.safeParse(sourceOnly).success, true);

  const structuralSourceOnly = proof({ classification: 'structural-approximation', nativeDocumentId: undefined, host: null,
    job: null, audit: null, renderer: { rendererId: 'structural-svg-renderer', version: '1.0.0' },
    derivative: undefined, output: { artifactId: 'structural-synthetic', sha256: sha('8'), kind: 'structural-preview' },
    exportPreset: null, humanReview: { status: 'not-required' } });
  assert.equal(NativeProofAttestationSchema.safeParse(structuralSourceOnly).success, true);

  const nativeWithoutDerivative = proof({ derivative: undefined });
  assert.equal(NativeProofAttestationSchema.safeParse(nativeWithoutDerivative).success, false);

  assert.equal(NativeProofAttestationSchema.safeParse({ ...sourceOnly,
    output: { ...sourceOnly.output, sha256: sha('d') } }).success, false);
  assert.equal(NativeProofAttestationSchema.safeParse(proof({
    output: { artifactId: 'output-synthetic', sha256: sha('a'), kind: 'pdf' },
  })).success, false);

  // Existing records with explicit derivative identity remain readable.
  const legacySource = proof({ classification: 'source-proof', nativeDocumentId: undefined, host: null, renderer: null,
    output: { artifactId: 'source-proof-synthetic', sha256: sha('a'), kind: 'source-pdf' }, exportPreset: null, audit: null,
    source: { artifactId: 'source-proof-synthetic', sha256: sha('a'), mediaType: 'application/pdf' }, job: null,
    humanReview: { status: 'not-required' } });
  assert.equal(NativeProofAttestationSchema.safeParse(legacySource).success, true);
  assert.equal(NativeProofAttestationSchema.safeParse(proof()).success, true);
});

test('native-produced-unreviewed promotes only with trusted host, artifact, complete audit, preset and output-bound human review', async () => {
  const candidate = proof({ humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedAt: '2026-10-25T09:00:00.000Z', reviewedOutputSha256: sha('e') } });
  const blocked = await evaluateProofAttestation(candidate);
  assert.equal(blocked.verified, false);
  const promoted = await evaluateProofAttestation(candidate, trustedSyntheticTestCallbacks);
  assert.equal(promoted.classification, 'native-app-verified');
  assert.equal(promoted.verified, true);
});

test('missing or mismatched hashes, wrong document identity, incomplete coverage and timeout block promotion', async () => {
  const candidate = proof({ classification: 'native-app-verified', humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedAt: '2026-10-25T09:00:00.000Z', reviewedOutputSha256: sha('e') } });
  for (const changed of [
    { ...candidate, output: { ...candidate.output, sha256: '' } },
    { ...candidate, derivative: { ...candidate.derivative, sha256: sha('7') } },
    { ...candidate, nativeDocumentId: 'wrong-document' },
    { ...candidate, audit: { ...candidate.audit, inspectionOutcome: 'timed-out' } },
    { ...candidate, audit: { ...candidate.audit, checks: candidate.audit.checks.slice(1) } },
  ]) {
    const result = await evaluateProofAttestation(changed, trustedSyntheticTestCallbacks);
    assert.equal(result.verified, false);
    assert.notEqual(result.classification, 'native-app-verified');
  }
});

test('synthetic/native-untrusted evidence, timeout, and missing or rejected human review cannot elevate', async () => {
  const base = proof({ classification: 'native-app-verified', humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedAt: '2026-10-25T09:00:00.000Z', reviewedOutputSha256: sha('e') } });
  const syntheticAudit = { ...base.audit, checks: base.audit.checks.map((row: any) => ({ ...row, evidence: { ...row.evidence, classification: 'synthetic-contract-verification' } })) };
  for (const changed of [
    { ...base, audit: syntheticAudit },
    { ...base, humanReview: { status: 'pending' } },
    { ...base, humanReview: { status: 'rejected', reviewerId: 'reviewer-synthetic', reviewedAt: '2026-10-25T09:00:00.000Z', reviewedOutputSha256: sha('e') } },
    { ...base, host: { ...base.host, evidenceDigest: undefined } },
  ]) {
    const result = await evaluateProofAttestation(changed, trustedSyntheticTestCallbacks);
    assert.equal(result.verified, false);
    assert.notEqual(result.classification, 'native-app-verified');
  }
});

test('throwing host, artifact, or audit verifiers fail closed', async () => {
  const candidate = proof({ classification: 'native-app-verified', humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedAt: '2026-10-25T09:00:00.000Z', reviewedOutputSha256: sha('e') } });
  const result = await evaluateProofAttestation(candidate, {
    verifyHostEvidence: () => { throw new Error('synthetic host verifier failure'); },
    verifyArtifactProvenance: () => { throw new Error('synthetic artifact verifier failure'); },
    verifyAuditEvidence: () => { throw new Error('synthetic audit verifier failure'); },
    verifyHumanReview: () => { throw new Error('synthetic review verifier failure'); },
  });
  assert.equal(result.verified, false);
  assert.equal(result.classification, 'native-produced-unreviewed');
  assert.equal(result.blockers.length >= 3, true);
});

test('approved output-bound review fields do not authenticate themselves', async () => {
  const candidate = proof({ classification: 'native-app-verified', humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedAt: '2026-10-25T09:00:00.000Z', reviewedOutputSha256: sha('e') } });
  const result = await evaluateProofAttestation(candidate, {
    verifyHostEvidence: () => true,
    verifyArtifactProvenance: () => true,
    verifyAuditEvidence: () => true,
  });
  assert.equal(result.verified, false);
  assert.equal(result.classification, 'native-produced-unreviewed');
  assert.equal(result.blockers.some((blocker) => blocker.includes('Human reviewer identity')), true);
});

test('forged verified claim without trusted callbacks is downgraded and legacy artifact statuses remain readable', async () => {
  const claim = proof({ classification: 'native-app-verified', humanReview: { status: 'approved', reviewerId: 'reviewer-synthetic', reviewedAt: '2026-10-25T09:00:00.000Z', reviewedOutputSha256: sha('e') } });
  const result = await evaluateProofAttestation(claim);
  assert.equal(result.verified, false);
  assert.equal(result.classification, 'native-produced-unreviewed');
  const oldMetadata = { schemaVersion: 1, artifactId: 'legacy-proof', kind: 'proof', sha256: sha('a'), sizeBytes: 1,
    createdAt: '2026-10-24T00:00:00.000Z', projectId: 'legacy-project', validationStatus: 'native-app-verified' };
  assert.equal(NativeArtifactMetadataSchema.safeParse(oldMetadata).success, true);
});
