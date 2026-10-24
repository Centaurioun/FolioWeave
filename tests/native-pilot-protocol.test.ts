import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PilotProbeRequestSchema,
  PilotHostObservationSchema,
  evaluateSyntheticPilotObservation,
  type PilotTrustedContext,
} from '../packages/native-bridge/src/pilot-protocol.ts';

const now = Date.parse('2026-10-24T10:00:00.000Z');
const target = {
  projectId: 'project-pilot',
  sourceArtifactId: 'art_source',
  sourceSha256: 'a'.repeat(64),
  derivativeArtifactId: 'art_derivative',
  derivativeSha256: 'b'.repeat(64),
  materializationId: 'mat_pilot',
  jobId: 'job_pilot',
  issuePlanId: 'plan_pilot',
  issuePlanVersion: 7,
  issuePlanDigest: 'c'.repeat(64),
  expectedPath: '/private/folio/pilot/mat-1.idml',
  expectedProbeSha256: 'd'.repeat(64),
};
const request = {
  protocolVersion: 'folio-native-pilot-v1',
  ...target,
  requestId: 'request_pilot',
  sessionId: 'e'.repeat(32),
  nonce: 'f'.repeat(64),
  issuedAt: new Date(now - 1_000).toISOString(),
  expiresAt: new Date(now + 30_000).toISOString(),
  probeVersion: '0.1.0',
  capabilities: ['discover-host', 'enumerate-open-documents', 'read-document-identity', 'read-document-state'],
} as const;
const observation = {
  kind: 'host-reported-untrusted',
  requestId: request.requestId,
  sessionId: request.sessionId,
  nonce: request.nonce,
  probeSha256: request.expectedProbeSha256,
  capturedAt: new Date(now).toISOString(),
  host: { name: 'InDesign', version: '20.0.0', uxpVersion: '8.0.0' },
  documents: [{ id: 27, fullName: target.expectedPath, filePath: target.expectedPath, saved: true, modified: false }],
} as const;
function context(overrides: Partial<PilotTrustedContext> = {}): PilotTrustedContext {
  return {
    target,
    sessionId: request.sessionId,
    nonce: request.nonce,
    now,
    currentIssuePlanId: target.issuePlanId,
    currentIssuePlanVersion: target.issuePlanVersion,
    currentIssuePlanDigest: target.issuePlanDigest,
    consumedNonces: new Set<string>(),
    ...overrides,
  };
}

test('pilot request is strict, bounded, and only permits the fixed read-only capability set', () => {
  assert.equal(PilotProbeRequestSchema.safeParse(request).success, true);
  assert.equal(PilotProbeRequestSchema.safeParse({ ...request, script: 'app.activeDocument.save()' }).success, false);
  assert.equal(PilotProbeRequestSchema.safeParse({ ...request, capabilities: ['save'] }).success, false);
  assert.equal(PilotProbeRequestSchema.safeParse({ ...request, expectedPath: 'x'.repeat(5000) }).success, false);
});

test('host report schema is strict and bounded and labels reports untrusted', () => {
  assert.equal(PilotHostObservationSchema.safeParse(observation).success, true);
  assert.equal(PilotHostObservationSchema.safeParse({ ...observation, fileBytesSha256: target.derivativeSha256 }).success, false);
  assert.equal(PilotHostObservationSchema.safeParse({ ...observation, documents: Array.from({ length: 17 }, () => observation.documents[0]) }).success, false);
  assert.equal(PilotHostObservationSchema.safeParse({ ...observation, documents: [{ ...observation.documents[0], storyText: 'private' }] }).success, false);
});

test('exact matching yields only an untrusted host report and never authorizes native actions or proof', () => {
  const result = evaluateSyntheticPilotObservation(request, observation, context());
  assert.equal(result.status, 'matched-untrusted-host-report');
  assert.equal(result.nativeDispatchAllowed, false);
  assert.equal(result.nativeProofAllowed, false);
  assert.equal('envelope' in result, false);
});

test('wrong session, replayed nonce, expiry, stale plan, and wrong probe digest all refuse', () => {
  const cases = [
    [request, { ...observation, sessionId: '0'.repeat(32) }, context()],
    [request, observation, context({ consumedNonces: new Set([request.nonce]) })],
    [{ ...request, expiresAt: new Date(now).toISOString() }, observation, context()],
    [request, observation, context({ currentIssuePlanVersion: target.issuePlanVersion + 1 })],
    [request, { ...observation, probeSha256: '1'.repeat(64) }, context()],
  ] as const;
  for (const [candidateRequest, candidateObservation, candidateContext] of cases) {
    const result = evaluateSyntheticPilotObservation(candidateRequest, candidateObservation, candidateContext);
    assert.notEqual(result.status, 'matched-untrusted-host-report');
    assert.equal(result.nativeDispatchAllowed, false);
    assert.equal(result.nativeProofAllowed, false);
  }
});

test('wrong derivative, source-selected, same-basename, duplicate, closed, unsaved, and modified targets refuse', () => {
  const wrongDerivativeRequest = { ...request, derivativeArtifactId: 'art_other', derivativeSha256: '0'.repeat(64) };
  const wrongDerivative = evaluateSyntheticPilotObservation(wrongDerivativeRequest, observation, context());
  assert.equal(wrongDerivative.status, 'blocked');
  assert.equal(wrongDerivative.reason, 'request-scope-mismatch');
  assert.equal(wrongDerivative.nativeDispatchAllowed, false);
  assert.equal(wrongDerivative.nativeProofAllowed, false);
  const variants = [
    { ...observation, documents: [{ ...observation.documents[0], fullName: '/private/folio/source/mat-1.idml', filePath: '/private/folio/source/mat-1.idml' }] },
    { ...observation, documents: [{ ...observation.documents[0], fullName: '/other/mat-1.idml', filePath: '/other/mat-1.idml' }] },
    { ...observation, documents: [observation.documents[0], observation.documents[0]] },
    { ...observation, documents: [] },
    { ...observation, documents: [{ ...observation.documents[0], saved: false }] },
    { ...observation, documents: [{ ...observation.documents[0], modified: true }] },
  ] as const;
  for (const candidate of variants) {
    const result = evaluateSyntheticPilotObservation(request, candidate, context());
    assert.notEqual(result.status, 'matched-untrusted-host-report');
    assert.equal(result.nativeDispatchAllowed, false);
  }
});

test('timeout, cancellation, crash, unknown host outcome, partial response and source drift refuse', () => {
  const states = ['timeout', 'cancelled-before-dispatch', 'cancelled-after-dispatch', 'worker-crash', 'uxp-exception', 'host-outcome-unknown', 'partial'] as const;
  for (const executionState of states) {
    const result = evaluateSyntheticPilotObservation(request, observation, context(), { executionState });
    assert.notEqual(result.status, 'matched-untrusted-host-report', executionState);
    assert.equal(result.nativeDispatchAllowed, false);
    assert.equal(result.nativeProofAllowed, false);
  }
  const sourceDrift = evaluateSyntheticPilotObservation(request, observation, context(), {
    sourceIntegrityBefore: { sha256: target.sourceSha256, sizeBytes: 100, device: 1, inode: 2 },
    sourceIntegrityAfter: { sha256: '0'.repeat(64), sizeBytes: 100, device: 1, inode: 2 },
  });
  assert.notEqual(sourceDrift.status, 'matched-untrusted-host-report');
  assert.equal(sourceDrift.nativeDispatchAllowed, false);
});

test('unsupported host and incomplete required host fields do not pass', () => {
  const unsupported = evaluateSyntheticPilotObservation(request, { ...observation, host: { ...observation.host, version: '17.0.0' } }, context());
  assert.equal(unsupported.status, 'blocked');
  assert.equal(unsupported.reason, 'unsupported-host-version');
  assert.equal(evaluateSyntheticPilotObservation(request, { ...observation, host: { ...observation.host, version: '' } }, context()).status, 'blocked');
});
