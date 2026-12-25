import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import type { NativeFieldValue, NativeInspectionEnvelope, NativeTarget } from '../packages/contracts/src/native-authority.ts';
import * as nativeAuthority from '../packages/contracts/src/native-authority.ts';
import { discoverMockCapabilities, inspectMockReadOnly } from '../packages/native-bridge/src/mock-readonly.ts';

const contracts = { SCHEMA_VERSION, ...nativeAuthority };

const hash = (value: string) => value.repeat(64);
const measured = <T extends NativeFieldValue['value']>(value: T): NativeFieldValue => ({ status: 'measured', value });
const bounds = { x: 0, y: 0, width: 612, height: 792 };

function fixture(): NativeInspectionEnvelope {
  const target: NativeTarget = {
    schemaVersion: contracts.SCHEMA_VERSION, projectId: 'project-synthetic',
    sourceArtifactId: 'source-synthetic', sourceSha256: hash('a'),
    derivativeArtifactId: 'derivative-synthetic', derivativeSha256: hash('b'),
    expectedIssuePlanId: 'plan-synthetic', expectedIssuePlanVersion: 1,
    requestId: 'request-synthetic', opaqueTargetId: 'opaque:synthetic-spread',
  };
  const fieldAvailability = ([
    ...['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'].map((id) => ({ fieldId: `coordinates.${id}`, status: 'measured' as const })),
    { fieldId: 'spread.bounds', status: 'measured' as const, recordId: 'spread-1' },
    { fieldId: 'page.bounds', status: 'measured' as const, recordId: 'page-1' },
    ...['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'groupIds'].map((id) => ({ fieldId: `object.${id}`, status: 'measured' as const, recordId: 'object-1' })),
    { fieldId: 'object.masterContext', status: 'unknown' as const, reason: 'Synthetic fixture omits master assignment', recordId: 'object-1' },
    ...['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'].map((id) => ({ fieldId: `frame.${id}`, status: 'measured' as const, recordId: 'frame-1' })),
    ...['name', 'overset', 'frameIds', 'styleIds'].map((id) => ({ fieldId: `story.${id}`, status: 'measured' as const, recordId: 'story-1' })),
    { fieldId: 'story.context', status: 'measured' as const, recordId: 'story-1' },
    { fieldId: 'style.name', status: 'measured' as const, recordId: 'style-1' },
    { fieldId: 'style.basedOn', status: 'unknown' as const, reason: 'No parent style in fixture', recordId: 'style-1' },
  ]) as NativeInspectionEnvelope['fieldAvailability'];
  return {
    schemaVersion: contracts.SCHEMA_VERSION, target,
    request: { ...target, mode: 'inspect', capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'] },
    provenance: { kind: 'mock', host: { status: 'not-measured' }, version: { status: 'not-measured' }, capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'] },
    coordinates: { units: measured('pt'), origin: measured('top-left'), referenceFrame: measured('document'), xAxisDirection: measured('right'), yAxisDirection: measured('down'), transform: measured([1, 0, 0, 1, 0, 0]) },
    inspectionCompleteness: 'complete', unresolvedReferences: [],
    collections: Object.fromEntries(['spreads', 'pages', 'objects', 'frames', 'stories', 'styles'].map((name) => [name, { observedCount: 1, totalCount: 1, completeness: 'complete' }])) as NativeInspectionEnvelope['collections'],
    spreads: [{ id: 'spread-1', type: 'document-spread', pageCount: 1, bounds: measured(bounds), pageIds: ['page-1'] }],
    pages: [{ id: 'page-1', spreadId: 'spread-1', index: 0, type: 'document-page', bounds: measured(bounds) }],
    objects: [{ id: 'object-1', spreadId: 'spread-1', pageIds: measured(['page-1']), kind: 'text-frame', rawBounds: measured(bounds), transform: measured([1, 0, 0, 1, 0, 0]), geometryInterpretation: 'raw-object-space', visible: measured(true), hidden: measured(false), masterContext: { status: 'unknown' }, groupIds: measured([]) }],
    frames: [{ id: 'frame-1', objectId: 'object-1', spreadId: 'spread-1', pageIds: measured(['page-1']), storyId: measured('story-1'), styleIds: measured(['style-1']), previousFrameId: measured(null), nextFrameId: measured(null) }],
    stories: [{ id: 'story-1', context: 'document-active', name: measured('Synthetic story'), overset: measured(false), frameIds: measured(['frame-1']), styleIds: measured(['style-1']) }],
    styles: [{ id: 'style-1', kind: 'paragraph', name: measured('Synthetic body'), basedOn: { status: 'unknown' } }],
    fieldAvailability, capturedAt: '2026-10-24T00:00:00.000Z', cursor: null,
  };
}

const clock = () => '2026-10-24T12:34:56.000Z';
const request = () => ({ ...fixture().request });

test('capability discovery is static, closed and inspect-only', () => {
  assert.deepEqual(discoverMockCapabilities(), ['inspect-read-only', 'inspect-geometry', 'inspect-stories', 'inspect-styles']);
  assert.equal(Object.isFrozen(discoverMockCapabilities()), true);
});

test('valid synthetic inspection is schema-valid and deterministic with injected time', () => {
  const result = inspectMockReadOnly(request(), fixture(), clock);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.envelope.capturedAt, clock());
  assert.equal(result.envelope.provenance.kind, 'mock');
  assert.equal(result.envelope.provenance.host.status, 'not-measured');
  assert.equal(result.envelope.target.nativeDocumentId, undefined);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(result.envelope).success, true);
  assert.equal(result.digest, inspectMockReadOnly(request(), fixture(), () => '2026-10-25T00:00:00.000Z').ok
    ? (inspectMockReadOnly(request(), fixture(), () => '2026-10-25T00:00:00.000Z') as { ok: true; digest: string }).digest : '');
});

test('mock boundary refuses host-observed provenance even when native identity matches', () => {
  const source = fixture();
  source.target.nativeDocumentId = 'native-doc-1';
  source.request.nativeDocumentId = 'native-doc-1';
  source.provenance = { kind: 'host-observed', host: measured('Adobe InDesign'), version: measured('21.0'), capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'] };
  const nativeRequest = { ...request(), nativeDocumentId: 'native-doc-1' };
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(source).success, true);
  const result = inspectMockReadOnly(nativeRequest, source, clock);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'TARGET_UNAVAILABLE');
});

test('mock boundary rejects a synthetic envelope carrying native document identity', () => {
  const source = fixture() as unknown as Record<string, any>;
  source.target.nativeDocumentId = 'native-doc-1';
  source.request.nativeDocumentId = 'native-doc-1';
  const nativeRequest = { ...request(), nativeDocumentId: 'native-doc-1' };
  const result = inspectMockReadOnly(nativeRequest, source, clock);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'TARGET_UNAVAILABLE');
});

test('mock boundary refuses accessor-backed host provenance when JSON normalization fails', () => {
  const source = fixture() as unknown as Record<string, unknown>;
  const hostProvenance = { kind: 'host-observed', host: measured('Adobe InDesign'), version: measured('21.0'), capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'] };
  Object.defineProperty(source, 'provenance', { enumerable: true, configurable: true, get: () => hostProvenance });
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(source).success, true);
  const result = inspectMockReadOnly(request(), source, clock);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, 'INSPECTION_UNAVAILABLE');
    assert.equal(result.error.message, 'Inspection envelope is not bounded plain JSON data.');
    assert.equal(contracts.NativeInspectionErrorSchema.safeParse(result.error).success, true);
  }
});

test('request identity must exactly match the injected target and envelope', () => {
  for (const identity of ['projectId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId', 'derivativeSha256', 'expectedIssuePlanId', 'expectedIssuePlanVersion', 'requestId', 'opaqueTargetId']) {
    const changed = request() as Record<string, unknown>;
    if (identity === 'expectedIssuePlanVersion') changed[identity] = 2;
    else if (identity.endsWith('Sha256')) changed[identity] = identity === 'sourceSha256' ? hash('c') : hash('d');
    else changed[identity] = `${String(changed[identity])}-wrong`;
    const result = inspectMockReadOnly(changed, fixture(), clock);
    assert.equal(result.ok, false, identity);
    if (!result.ok) assert.equal(result.error.code, 'IDENTITY_MISMATCH', identity);
  }
});

test('unknown, mutation and malformed requests return structured schema-valid errors', () => {
  for (const bad of [
    { ...request(), capabilities: ['mutate-document'] },
    { ...request(), mode: 'execute' },
    { ...request(), extra: true },
    { ...request(), schemaVersion: '2.0.0' },
  ]) {
    const result = inspectMockReadOnly(bad, fixture(), clock);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(contracts.NativeInspectionErrorSchema.safeParse(result.error).success, true);
  }
  const unknownCapability = inspectMockReadOnly({ ...request(), capabilities: ['inspect-geometry', 'execute-script'] }, fixture(), clock);
  assert.equal(unknownCapability.ok, false);
  if (!unknownCapability.ok) assert.equal(unknownCapability.error.code, 'UNSUPPORTED_CAPABILITY');
  const hostile = new Proxy({}, { ownKeys: () => { throw new Error('blocked'); } });
  const rejectedHostile = inspectMockReadOnly(hostile, fixture(), clock);
  assert.equal(rejectedHostile.ok, false);
  if (!rejectedHostile.ok) assert.equal(contracts.NativeInspectionErrorSchema.safeParse(rejectedHostile.error).success, true);
});

test('oversized requests and invalid envelopes fail with bounded typed errors', () => {
  const huge = { ...request(), opaqueTargetId: 'x'.repeat(20_000) };
  const oversized = inspectMockReadOnly(huge, fixture(), clock);
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.equal(oversized.error.code, 'PAYLOAD_TOO_LARGE');
  const invalid = fixture() as unknown as Record<string, unknown>;
  invalid.extra = true;
  const rejected = inspectMockReadOnly(request(), invalid, clock);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.error.code, 'INSPECTION_UNAVAILABLE');
});

test('identity collections sort stably while semantic page order is preserved', () => {
  const source = fixture();
  source.collections.styles = { observedCount: 2, totalCount: 2, completeness: 'complete' };
  source.styles.push({ id: 'style-2', kind: 'character', name: measured('Synthetic emphasis'), basedOn: { status: 'unknown' } });
  source.frames[0]!.styleIds = measured(['style-1', 'style-2']);
  source.stories[0]!.styleIds = measured(['style-1', 'style-2']);
  source.fieldAvailability.push(
    { fieldId: 'style.name', status: 'measured', recordId: 'style-2' },
    { fieldId: 'style.basedOn', status: 'unknown', reason: 'No parent style in fixture', recordId: 'style-2' },
  );
  source.styles.reverse();
  source.fieldAvailability.reverse();
  const result = inspectMockReadOnly(request(), source, clock);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.envelope.pages.map((page) => page.index), [0]);
  assert.deepEqual(result.envelope.styles.map((style) => style.id), ['style-1', 'style-2']);
  assert.deepEqual(result.envelope.fieldAvailability.map((item) => `${item.fieldId}:${item.recordId ?? ''}`), [...result.envelope.fieldAvailability.map((item) => `${item.fieldId}:${item.recordId ?? ''}`)].sort());
});
