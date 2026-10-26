import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeNativeInspectorReport } from '../packages/renderer-contracts/src/native-inspector-report-normalizer.ts';

const request = {
  schemaVersion: '1.0.0',
  projectId: 'project-synthetic',
  sourceArtifactId: 'source-synthetic',
  sourceSha256: 'a'.repeat(64),
  derivativeArtifactId: 'derivative-synthetic',
  derivativeSha256: 'b'.repeat(64),
  expectedIssuePlanId: 'plan-synthetic',
  expectedIssuePlanVersion: 1,
  requestId: 'request-synthetic',
  opaqueTargetId: 'opaque-synthetic-target',
  nativeDocumentId: '42',
  mode: 'inspect',
  capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'],
  limits: { maxRecords: 250, maxPayloadBytes: 262144, deadlineMs: 5000 },
};

const expectedPath = '/UXP/plugin-temp/folio-weave-goal-a-task-02-synthetic.indd';

function panelReport(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: '1.0.0',
    classification: 'native-host-reported-untrusted',
    capturedAt: '2026-10-26T12:00:00.000Z',
    host: { name: 'Adobe InDesign', version: '21.6.0.57', uxpVersion: '8.0.0' },
    target: {
      projectId: request.projectId,
      sourceArtifactId: request.sourceArtifactId,
      sourceSha256: request.sourceSha256,
      derivativeArtifactId: request.derivativeArtifactId,
      derivativeSha256: request.derivativeSha256,
      issuePlanId: request.expectedIssuePlanId,
      issuePlanVersion: request.expectedIssuePlanVersion,
      requestId: request.requestId,
      expectedPath,
      expectedNativeDocumentId: request.nativeDocumentId,
    },
    document: { id: '42', fullName: expectedPath, filePath: expectedPath, saved: true, modified: false, pageCount: 1, spreadCount: 1, storyCount: 1 },
    spreads: [{ id: '1', index: 0, pageIds: ['2'] }],
    pages: [{ id: '2', index: 0, name: null, bounds: [0, 0, 792, 612], appliedMasterId: '19' }],
    textFrames: [{ id: '4', name: null, storyId: '3', bounds: [36, 36, 180, 324], visible: true, previousFrameId: null, nextFrameId: null, overset: false, overridden: false, objectStyleId: '8' }],
    stories: [{ id: '3', index: 0, context: 'document-active', frameIds: ['4'], overset: false, paragraphStyleIds: ['5'], characterStyleIds: ['6'] }],
    styles: [{ id: '5', kind: 'paragraph', name: null }, { id: '6', kind: 'character', name: null }, { id: '8', kind: 'object', name: null }],
    links: [],
    limitations: ['host and plugin identity are untrusted claims', 'story text and filesystem bytes are omitted'],
    ...overrides,
  };
}

function normalize(report: unknown = panelReport(), options: { requestJson?: string; expectedPath?: string; maxBytes?: number; observedDurationMs?: number } = {}) {
  return normalizeNativeInspectorReport(JSON.stringify(report), options.requestJson ?? JSON.stringify(request), options.expectedPath ?? expectedPath, options.observedDurationMs ?? 0, options.maxBytes);
}

function rejectionReason(report: unknown = panelReport(), options: { requestJson?: string; expectedPath?: string; maxBytes?: number; observedDurationMs?: number } = {}) {
  const result = normalize(report, options);
  if (result.ok) return 'unexpected-success';
  return result.reason;
}

test('normalizes a panel-shaped report into the strict envelope while preserving untrusted provenance and no story text', () => {
  const result = normalize();
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
  if (!result.ok) return;
  assert.equal(result.envelope.provenance, 'host-reported-untrusted');
  assert.equal(result.envelope.baseInspection.provenance.kind, 'host-observed');
  assert.equal(result.envelope.baseInspection.target.nativeDocumentId, '42');
  assert.equal(result.envelope.baseInspection.target.opaqueTargetId, request.opaqueTargetId);
  assert.equal(result.envelope.baseInspection.stories[0]?.context, 'unknown');
  assert.deepEqual(result.envelope.baseInspection.stories[0]?.frameIds, { status: 'measured', value: ['4'] });
  assert.deepEqual(result.envelope.baseInspection.frames[0]?.styleIds, { status: 'measured', value: ['8'] });
  assert.deepEqual(result.envelope.baseInspection.stories[0]?.styleIds, { status: 'measured', value: ['5', '6'] });
  assert.deepEqual(result.envelope.baseInspection.pages[0]?.name, { status: 'not-measured' });
  assert.deepEqual(result.envelope.baseInspection.pages[0]?.appliedMasterName, { status: 'not-measured' });
  assert.deepEqual(result.envelope.baseInspection.pages[0]?.appliedMasterId, { status: 'measured', value: '19' });
  assert.equal(result.envelope.baseInspection.fieldAvailability.find((row) => row.fieldId === 'page.name')?.status, 'not-measured');
  assert.equal(result.envelope.baseInspection.fieldAvailability.find((row) => row.fieldId === 'page.appliedMasterName')?.status, 'not-measured');
  assert.deepEqual(result.envelope.baseInspection.styles.find((style) => style.kind === 'object'), {
    id: '8', kind: 'object', name: { status: 'not-measured' }, basedOn: { status: 'unknown' },
  });
  assert.equal(result.envelope.baseInspection.fieldAvailability.find((row) => row.fieldId === 'style.name' && row.recordId === '8')?.status, 'not-measured');
  const serializedEnvelope = JSON.stringify(result.envelope);
  for (const displayName of [
    'Page prose must not leave the host', 'Master prose must not leave the host',
    'Paragraph prose must not leave the host', 'Character prose must not leave the host', 'Object prose must not leave the host',
    'Synthetic editorial text',
  ]) assert.equal(serializedEnvelope.includes(displayName), false, `normalized envelope leaked ${displayName}`);
});

test('rejects oversized, malformed, and schema-invalid serialized reports', () => {
  assert.equal(rejectionReason(panelReport(), { maxBytes: 20 }), 'payload-limit-exceeded');
  assert.equal(rejectionReason(panelReport({ unexpected: true })), 'invalid-response');
  assert.equal(rejectionReason(panelReport({ capturedAt: 'yesterday' })), 'invalid-response');
  const withStoryText = panelReport({ stories: [{ ...panelReport().stories[0], contents: 'Synthetic editorial text' }] });
  assert.equal(rejectionReason(withStoryText), 'invalid-response');
  assert.equal(rejectionReason(panelReport({ host: { name: null, version: '21.6.0.57', uxpVersion: '8.0.0' } })), 'invalid-response');
  assert.equal(rejectionReason(panelReport({ pages: [{ ...panelReport().pages[0], name: 'Page prose must not leave the host' }] })), 'invalid-response');
  assert.equal(rejectionReason(panelReport({ textFrames: [{ ...panelReport().textFrames[0], objectStyle: 'Object prose must not leave the host' }] })), 'invalid-response');
  assert.equal(rejectionReason(panelReport({ stories: [{ ...panelReport().stories[0], paragraphStyleNames: ['Paragraph prose must not leave the host'] }] })), 'invalid-response');
  assert.equal(rejectionReason(panelReport({ stories: [{ ...panelReport().stories[0], characterStyleNames: ['Character prose must not leave the host'] }] })), 'invalid-response');
  assert.equal(rejectionReason(panelReport({ styles: [{ id: '5', kind: 'paragraph', name: 'Paragraph prose must not leave the host' }] })), 'invalid-response');
  const malformedReport = normalizeNativeInspectorReport('{bad-json', JSON.stringify(request), expectedPath, 0);
  assert.equal(malformedReport.ok ? 'unexpected-success' : malformedReport.reason, 'invalid-response');
  assert.equal(rejectionReason(undefined, { requestJson: '{not-json' }), 'invalid-request');
});

test('rejects raw-report target, document path, and native document identity mismatches', () => {
  assert.equal(rejectionReason(panelReport({ target: { ...panelReport().target, derivativeSha256: 'c'.repeat(64) } })), 'request-identity-mismatch');
  assert.equal(rejectionReason(panelReport({ document: { ...panelReport().document, filePath: '/other/fixture.indd' } })), 'request-identity-mismatch');
  assert.equal(rejectionReason(panelReport({ document: { ...panelReport().document, id: '99' } })), 'request-identity-mismatch');
  assert.equal(rejectionReason(panelReport(), { expectedPath: '/other/fixture.indd' }), 'request-identity-mismatch');
});

test('rejects ambiguous collection topology rather than inventing frame-to-spread ownership', () => {
  const report = panelReport({ spreads: [{ id: '1', index: 0, pageIds: ['2'] }, { id: '7', index: 1, pageIds: ['8'] }] });
  assert.equal(rejectionReason(report), 'invalid-response');
});

test('unsupported extension capabilities remain explicit with no fabricated link/style records', () => {
  const extendedRequest = { ...request, capabilities: [...request.capabilities, 'inspect-links', 'inspect-fonts', 'inspect-master-overrides'] };
  const result = normalize(panelReport(), { requestJson: JSON.stringify(extendedRequest) });
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
  if (!result.ok) return;
  assert.equal(result.envelope.links.length, 0);
  assert.equal(result.envelope.fonts.length, 0);
  assert.equal(result.envelope.masterOverrides.length, 0);
  assert.ok(result.envelope.capabilityCoverage.every((row) => row.status === 'unsupported' && row.observedCount === 0));
});

test('enforces the request record limit on raw and normalized report records', () => {
  const limitedRequest = { ...request, limits: { ...request.limits, maxRecords: 1 } };
  assert.equal(rejectionReason(panelReport(), { requestJson: JSON.stringify(limitedRequest) }), 'record-limit-exceeded');
});

test('fails closed when the measured inspection duration is missing, invalid, at, or beyond the deadline', () => {
  const serializedReport = JSON.stringify(panelReport());
  const serializedRequest = JSON.stringify(request);
  const missingDuration = normalizeNativeInspectorReport(serializedReport, serializedRequest, expectedPath, undefined);
  assert.deepEqual(missingDuration, { ok: false, reason: 'invalid-request' });
  assert.deepEqual(normalizeNativeInspectorReport(serializedReport, serializedRequest, expectedPath, Number.NaN), { ok: false, reason: 'invalid-request' });
  assert.deepEqual(normalizeNativeInspectorReport(serializedReport, serializedRequest, expectedPath, Number.POSITIVE_INFINITY), { ok: false, reason: 'invalid-request' });
  assert.deepEqual(normalizeNativeInspectorReport(serializedReport, serializedRequest, expectedPath, -1), { ok: false, reason: 'invalid-request' });
  assert.equal(rejectionReason(panelReport(), { observedDurationMs: request.limits.deadlineMs }), 'deadline-exceeded');
  assert.equal(rejectionReason(panelReport(), { observedDurationMs: request.limits.deadlineMs + 1 }), 'deadline-exceeded');
  assert.equal(normalizeNativeInspectorReport(serializedReport, serializedRequest, expectedPath, request.limits.deadlineMs - 1).ok, true);
});
