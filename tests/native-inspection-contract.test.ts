import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import * as nativeAuthority from '../packages/contracts/src/native-authority.ts';

const contracts = { SCHEMA_VERSION, ...nativeAuthority };

const hash = (c: string) => c.repeat(64);
const measured = (value: unknown) => ({ status: 'measured', value });
const bounds = { x: 0, y: 0, width: 612, height: 792 };

function envelope(): any {
  return {
    schemaVersion: contracts.SCHEMA_VERSION,
    target: {
      schemaVersion: contracts.SCHEMA_VERSION,
      projectId: 'project-1', sourceArtifactId: 'source-1', sourceSha256: hash('a'),
      derivativeArtifactId: 'derivative-1', derivativeSha256: hash('b'),
      expectedIssuePlanId: 'plan-1', expectedIssuePlanVersion: 2,
      requestId: 'request-1', opaqueTargetId: 'opaque-target:fixture-1',
    },
    request: {
      schemaVersion: contracts.SCHEMA_VERSION,
      projectId: 'project-1', sourceArtifactId: 'source-1', sourceSha256: hash('a'),
      derivativeArtifactId: 'derivative-1', derivativeSha256: hash('b'),
      expectedIssuePlanId: 'plan-1', expectedIssuePlanVersion: 2,
      requestId: 'request-1', opaqueTargetId: 'opaque-target:fixture-1', mode: 'inspect',
      capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'],
    },
    provenance: {
      kind: 'mock', host: { status: 'not-measured' }, version: { status: 'not-measured' },
      capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'],
    },
    coordinates: {
      units: measured('pt'), origin: measured('top-left'), referenceFrame: measured('document'),
      xAxisDirection: measured('right'), yAxisDirection: measured('down'),
      transform: { status: 'measured', value: [1, 0, 0, 1, 0, 0] },
    },
    inspectionCompleteness: 'complete',
    unresolvedReferences: [],
    collections: {
      spreads: { observedCount: 1, totalCount: 1, completeness: 'complete' }, pages: { observedCount: 1, totalCount: 1, completeness: 'complete' },
      objects: { observedCount: 1, totalCount: 1, completeness: 'complete' }, frames: { observedCount: 1, totalCount: 1, completeness: 'complete' },
      stories: { observedCount: 1, totalCount: 1, completeness: 'complete' }, styles: { observedCount: 1, totalCount: 1, completeness: 'complete' },
    },
    spreads: [{ id: 'spread-1', type: 'document-spread', pageCount: 1, bounds: measured(bounds), pageIds: ['page-1'] }],
    pages: [{ id: 'page-1', spreadId: 'spread-1', index: 0, type: 'document-page', bounds: measured(bounds) }],
    objects: [{ id: 'object-1', spreadId: 'spread-1', pageIds: measured(['page-1']), kind: 'text-frame', rawBounds: measured(bounds), transform: measured([1, 0, 0, 1, 0, 0]), geometryInterpretation: 'raw-object-space', visible: measured(true), hidden: measured(false), masterContext: { status: 'unknown' }, groupIds: measured([]) }],
    frames: [{ id: 'frame-1', objectId: 'object-1', spreadId: 'spread-1', pageIds: measured(['page-1']), storyId: measured('story-1'), styleIds: measured(['style-1']), previousFrameId: measured(null), nextFrameId: measured(null) }],
    stories: [{ id: 'story-1', context: 'document-active', name: measured('Story'), overset: measured(false), frameIds: measured(['frame-1']), styleIds: measured(['style-1']) }],
    styles: [{ id: 'style-1', kind: 'paragraph', name: measured('Body'), basedOn: { status: 'unknown' } }],
    fieldAvailability: [
      ...['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'].map((fieldId) => ({ fieldId: `coordinates.${fieldId}`, status: 'measured' })),
      { fieldId: 'spread.bounds', status: 'measured', recordId: 'spread-1' }, { fieldId: 'page.bounds', status: 'measured', recordId: 'page-1' },
      ...['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'groupIds'].map((fieldId) => ({ fieldId: `object.${fieldId}`, status: 'measured', recordId: 'object-1' })),
      { fieldId: 'object.masterContext', status: 'unknown', reason: 'Fixture does not model master assignment', recordId: 'object-1' },
      ...['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'].map((fieldId) => ({ fieldId: `frame.${fieldId}`, status: 'measured', recordId: 'frame-1' })),
      ...['name', 'overset', 'frameIds', 'styleIds'].map((fieldId) => ({ fieldId: `story.${fieldId}`, status: 'measured', recordId: 'story-1' })),
      { fieldId: 'story.context', status: 'measured', recordId: 'story-1' },
      { fieldId: 'style.name', status: 'measured', recordId: 'style-1' }, { fieldId: 'style.basedOn', status: 'unknown', reason: 'Based-on style was not included', recordId: 'style-1' },
    ],
    capturedAt: '2026-10-24T12:00:00.000Z',
    cursor: null,
  };
}

function twoFrameEnvelope(reverseFrames = false): any {
  const value = envelope();
  value.spreads[0].pageCount = 2;
  value.spreads[0].pageIds.push('page-2');
  value.pages.push({ id: 'page-2', spreadId: 'spread-1', index: 1, type: 'document-page', bounds: measured({ ...bounds, x: 612 }) });
  value.objects.push({ id: 'object-2', spreadId: 'spread-1', pageIds: measured(['page-2']), kind: 'text-frame', rawBounds: measured({ ...bounds, x: 612 }), transform: measured([1, 0, 0, 1, 612, 0]), geometryInterpretation: 'raw-object-space', visible: measured(true), hidden: measured(false), masterContext: { status: 'unknown' }, groupIds: measured([]) });
  const first = value.frames[0];
  first.nextFrameId = measured('frame-2');
  const second = { id: 'frame-2', objectId: 'object-2', spreadId: 'spread-1', pageIds: measured(['page-2']), storyId: measured('story-1'), styleIds: measured(['style-1']), previousFrameId: measured('frame-1'), nextFrameId: measured(null) };
  value.frames.push(second);
  if (reverseFrames) value.frames.reverse();
  value.stories[0].frameIds.value.push('frame-2');
  value.collections.pages = { observedCount: 2, totalCount: 2, completeness: 'complete' };
  value.collections.objects = { observedCount: 2, totalCount: 2, completeness: 'complete' };
  value.collections.frames = { observedCount: 2, totalCount: 2, completeness: 'complete' };
  value.fieldAvailability.push({ fieldId: 'page.bounds', status: 'measured', recordId: 'page-2' });
  for (const fieldId of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'groupIds']) value.fieldAvailability.push({ fieldId: `object.${fieldId}`, status: 'measured', recordId: 'object-2' });
  value.fieldAvailability.push({ fieldId: 'object.masterContext', status: 'unknown', reason: 'Fixture does not model master assignment', recordId: 'object-2' });
  for (const fieldId of ['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId']) value.fieldAvailability.push({ fieldId: `frame.${fieldId}`, status: 'measured', recordId: 'frame-2' });
  return value;
}

test('native inspection exports bounded strict schemas and accepts a fully linked mock envelope', () => {
  assert.equal(typeof contracts.NativeTargetSchema, 'object');
  assert.equal(typeof contracts.NativeInspectionRequestSchema, 'object');
  assert.equal(typeof contracts.NativeInspectionEnvelopeSchema, 'object');
  assert.equal(typeof contracts.safeParseNativeInspectionEnvelope, 'function');
  const parsed = contracts.safeParseNativeInspectionEnvelope(envelope());
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...envelope(), schemaVersion: '2.0.0' }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...envelope(), extra: 'unknown' }).success, false);
  assert.equal(contracts.NativePageRecordSchema.safeParse({ ...envelope().pages[0], extra: true }).success, false);
});

test('target binds source, derivative, plan, request and opaque target identities with exact SHA-256', () => {
  const target = envelope().target;
  assert.equal(contracts.NativeTargetSchema.safeParse(target).success, true);
  for (const changed of [
    { ...target, sourceSha256: 'A'.repeat(64) }, { ...target, derivativeSha256: 'bad' },
    { ...target, expectedIssuePlanVersion: 0 }, { ...target, nativeDocumentId: '' },
    { ...target, untrustedPath: '/tmp/x' },
  ]) assert.equal(contracts.NativeTargetSchema.safeParse(changed).success, false);
});

test('mock provenance requires host and version to remain not-measured', () => {
  const value = envelope().provenance;
  assert.equal(contracts.NativeInspectionProvenanceSchema.safeParse(value).success, true);
  assert.equal(contracts.NativeInspectionProvenanceSchema.safeParse({ ...value, host: measured('InDesign') }).success, false);
  assert.equal(contracts.NativeInspectionProvenanceSchema.safeParse({ ...value, capabilities: ['mutate-document'] }).success, false);
});

test('host-observed provenance keeps unknown versions explicit and unsupported versions structured', () => {
  const value = envelope().provenance;
  const observedUnknown = { ...value, kind: 'host-observed', host: measured('Adobe InDesign'), version: { status: 'unknown' } };
  assert.equal(contracts.NativeInspectionProvenanceSchema.safeParse(observedUnknown).success, true);
  assert.equal(contracts.NativeInspectionProvenanceSchema.safeParse({ ...observedUnknown, version: { status: 'not-measured' } }).success, false);
  assert.equal(contracts.NativeInspectionErrorSchema.safeParse({ schemaVersion: contracts.SCHEMA_VERSION, code: 'UNSUPPORTED_HOST_VERSION', message: 'Host version is not supported', retryable: false }).success, true);
});

test('coordinate origin, units and reference frame support explicit uncertainty', () => {
  const value = envelope();
  value.coordinates.units = { status: 'unknown' };
  value.coordinates.origin = { status: 'unsupported' };
  value.coordinates.referenceFrame = { status: 'unknown' };
  for (const fieldId of ['coordinates.units', 'coordinates.origin', 'coordinates.referenceFrame']) {
    const coverage = value.fieldAvailability.find((item: any) => item.fieldId === fieldId);
    coverage.status = value.coordinates[fieldId.split('.')[1]].status;
    coverage.reason = 'Fixture does not identify this coordinate property';
  }
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(value).success, true);
});

test('request capabilities are inspect-only and must be covered by the response', () => {
  const value = envelope();
  value.request.capabilities = ['mutate-document'] as never;
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(value).success, false);
  const mismatch = envelope(); mismatch.provenance.capabilities = ['inspect-geometry', 'inspect-styles'];
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(mismatch).success, false);
  const targetMismatch = envelope(); targetMismatch.request.sourceSha256 = hash('c');
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(targetMismatch).success, false);
  const fakeNative = envelope(); fakeNative.target.nativeDocumentId = 'made-up-native-id'; fakeNative.request.nativeDocumentId = 'made-up-native-id';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(fakeNative).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...envelope(), validationStatus: 'native-app-verified' }).success, false);
});

test('spread page order and page counts, candidate page uncertainty and object transform are validated', () => {
  const value = envelope();
  value.spreads[0].pageCount = 2;
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(value).success, false);
  const noPage = envelope(); noPage.objects[0].pageIds = { status: 'unknown' };
  const pageCoverage = noPage.fieldAvailability.find((item: any) => item.fieldId === 'object.pageIds'); pageCoverage.status = 'unknown'; pageCoverage.reason = 'Page association unavailable';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(noPage).success, true);
  const invalid = envelope(); invalid.objects[0].rawBounds = measured({ ...bounds, width: -1 });
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(invalid).success, false);
  const mismatchOrder = envelope(); mismatchOrder.pages[0].index = 2;
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(mismatchOrder).success, false);
});

test('story, overset, style name and based-on availability stays explicit', () => {
  const value = envelope();
  value.stories[0].context = 'unknown';
  value.stories[0].overset = { status: 'unsupported' };
  value.styles[0].name = { status: 'unknown' };
  value.styles[0].basedOn = { status: 'unsupported' };
  for (const [fieldId, status, reason] of [['story.context', 'unknown', 'Story context unresolved'], ['story.overset', 'unsupported', 'Overset unavailable'], ['style.name', 'unknown', 'Style name unresolved'], ['style.basedOn', 'unsupported', 'Based-on data unsupported']]) {
    const prefix = fieldId.split('.')[0]; const recordId = prefix === 'story' ? 'story-1' : 'style-1';
    const coverage = value.fieldAvailability.find((item: any) => item.fieldId === fieldId && item.recordId === recordId);
    coverage.status = status; coverage.reason = reason;
  }
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(value).success, true);
});

test('geometry is finite, positive, bounded and explicitly coordinate-qualified', () => {
  const value = envelope();
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(value).success, true);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, pages: [{ ...value.pages[0], bounds: measured({ ...bounds, width: -1 }) }] }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, coordinates: { ...value.coordinates, transform: measured([1, 0, Infinity, 1, 0, 0]) } }).success, false);
});

test('measured object bounds preserve zero-area geometry while page and spread bounds require area', () => {
  const zeroWidth = envelope(); zeroWidth.objects[0].rawBounds = measured({ ...bounds, width: 0 });
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(zeroWidth).success, true);
  const zeroHeight = envelope(); zeroHeight.objects[0].rawBounds = measured({ ...bounds, height: 0 });
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(zeroHeight).success, true);
  const zeroPage = envelope(); zeroPage.pages[0].bounds = measured({ ...bounds, width: 0 });
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(zeroPage).success, false);
  const zeroSpread = envelope(); zeroSpread.spreads[0].bounds = measured({ ...bounds, height: 0 });
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(zeroSpread).success, false);
});

test('availability rejects contradictory state/value and allows explicit unknown or unsupported', () => {
  assert.equal(contracts.NativeFieldValueSchema.safeParse({ status: 'measured', value: 'x' }).success, true);
  assert.equal(contracts.NativeFieldValueSchema.safeParse({ status: 'unknown' }).success, true);
  assert.equal(contracts.NativeFieldValueSchema.safeParse({ status: 'unsupported', value: 'x' }).success, false);
  assert.equal(contracts.NativeFieldValueSchema.safeParse({ status: 'measured' }).success, false);
  assert.equal(contracts.NativeFieldValueSchema.safeParse({ status: 'unknown', value: 'guess' }).success, false);
  assert.equal(contracts.NativeFieldValueSchema.safeParse({ status: 'measured', value: { huge: 'unbounded object' } }).success, false);
});

test('cross-record references, uniqueness and collection completeness/counts are enforced', () => {
  const value = envelope();
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, frames: [{ ...value.frames[0], storyId: 'missing' }] }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, pages: [{ ...value.pages[0], spreadId: 'missing' }] }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, spreads: [{ ...value.spreads[0], pageIds: ['missing'] }] }).success, false);
  const danglingStyle = envelope(); danglingStyle.frames[0].styleIds = measured(['missing-style']);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(danglingStyle).success, false);
  const danglingBasedOn = envelope(); danglingBasedOn.styles[0].basedOn = measured('missing-style');
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(danglingBasedOn).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, stories: [...value.stories, value.stories[0]] }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, collections: { ...value.collections, pages: { observedCount: 1, totalCount: 2, completeness: 'complete' } } }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, collections: { ...value.collections, pages: { observedCount: 0, totalCount: 1, completeness: 'partial' } } }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, cursor: 'next-page', inspectionCompleteness: 'partial', collections: { ...value.collections, pages: { observedCount: 1, totalCount: 2, completeness: 'partial', cursor: 'next-page' } } }).success, true);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, collections: { ...value.collections, pages: { observedCount: 2, totalCount: 1, completeness: 'partial', cursor: 'next-page' } }, cursor: 'next-page' }).success, false);
  const badCoverage = envelope(); badCoverage.fieldAvailability[0].status = 'unsupported';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(badCoverage).success, false);
  const omittedCoverage = envelope(); omittedCoverage.fieldAvailability.pop();
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(omittedCoverage).success, false);
});

test('partial page collection preserves declared spread topology and marks inspection incomplete', () => {
  const value = envelope();
  value.spreads[0].pageCount = 2;
  value.spreads[0].pageIds.push('page-2');
  value.pages[0].index = 0;
  value.collections.pages = { observedCount: 1, totalCount: 2, completeness: 'partial', cursor: 'pages-next' };
  value.cursor = 'pages-next';
  value.inspectionCompleteness = 'partial';
  value.unresolvedReferences = [{ sourceCollection: 'spreads', sourceId: 'spread-1', field: 'pageIds', targetCollection: 'pages', targetId: 'page-2' }];

  const parsed = contracts.NativeInspectionEnvelopeSchema.safeParse(value);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  if (parsed.success) {
    assert.equal(parsed.data.inspectionCompleteness, 'partial');
    assert.deepEqual(parsed.data.unresolvedReferences, value.unresolvedReferences);
  }
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, unresolvedReferences: [] }).success, false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse({ ...value, inspectionCompleteness: 'complete' }).success, false);

  const noCursor = { ...value, cursor: null };
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(noCursor).success, false);
  const wrongDeclaredCount = { ...value, spreads: [{ ...value.spreads[0], pageCount: 1 }] };
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(wrongDeclaredCount).success, false);
  const observedContradiction = { ...value, pages: [{ ...value.pages[0], index: 1 }] };
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(observedContradiction).success, false);
});

test('partial references are unresolved only when their target collection is partial', () => {
  const value = envelope();
  value.frames[0].storyId = measured('story-2');
  value.stories[0].context = 'unknown';
  const contextCoverage = value.fieldAvailability.find((item: any) => item.fieldId === 'story.context');
  contextCoverage.status = 'unknown'; contextCoverage.reason = 'Story target context not resolved';
  value.stories[0].frameIds = measured([]);
  value.collections.stories = { observedCount: 1, totalCount: 2, completeness: 'partial', cursor: 'stories-next' };
  value.cursor = 'stories-next';
  value.inspectionCompleteness = 'partial';
  value.unresolvedReferences = [{ sourceCollection: 'frames', sourceId: 'frame-1', field: 'storyId', targetCollection: 'stories', targetId: 'story-2' }];
  const parsed = contracts.NativeInspectionEnvelopeSchema.safeParse(value);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));

  const completeTarget = structuredClone(value);
  completeTarget.collections.stories = { observedCount: 1, totalCount: 1, completeness: 'complete' };
  completeTarget.cursor = null;
  completeTarget.inspectionCompleteness = 'complete';
  completeTarget.unresolvedReferences = [];
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(completeTarget).success, false);
});

test('missing group targets are unresolved only for a partial object collection', () => {
  const value = envelope();
  value.objects[0].groupIds = measured(['object-2']);
  value.collections.objects = { observedCount: 1, totalCount: 2, completeness: 'partial', cursor: 'objects-next' };
  value.cursor = 'objects-next';
  value.inspectionCompleteness = 'partial';
  value.unresolvedReferences = [{ sourceCollection: 'objects', sourceId: 'object-1', field: 'groupIds', targetCollection: 'objects', targetId: 'object-2' }];
  const parsed = contracts.NativeInspectionEnvelopeSchema.safeParse(value);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));

  const complete = structuredClone(value);
  complete.collections.objects = { observedCount: 1, totalCount: 1, completeness: 'complete' };
  complete.cursor = null;
  complete.inspectionCompleteness = 'complete';
  complete.unresolvedReferences = [];
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(complete).success, false);
});

test('frame owners must be text-frame objects with matching measured page candidates', () => {
  for (const kind of ['image-frame', 'graphic', 'group', 'other']) {
    const value = envelope(); value.objects[0].kind = kind;
    assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(value).success, false, `accepted owner kind ${kind}`);
  }
  const pageMismatch = envelope(); pageMismatch.frames[0].pageIds = measured([]);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(pageMismatch).success, false);
  const spreadMismatch = envelope(); spreadMismatch.objects[0].spreadId = 'missing-spread';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(spreadMismatch).success, false);
});

test('document-active Story context requires an observed visible document text frame', () => {
  const emptyMembership = envelope(); emptyMembership.stories[0].frameIds = measured([]);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(emptyMembership).success, false);

  const hidden = envelope(); hidden.objects[0].hidden = measured(true);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(hidden).success, false);
  const invisible = envelope(); invisible.objects[0].visible = measured(false);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(invisible).success, false);
  const masterSpread = envelope();
  masterSpread.spreads[0].type = 'master-spread';
  masterSpread.pages[0].type = 'master-page';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(masterSpread).success, false);

  const unresolvedContext = envelope();
  unresolvedContext.stories[0].context = 'unknown';
  const contextCoverage = unresolvedContext.fieldAvailability.find((item: any) => item.fieldId === 'story.context');
  contextCoverage.status = 'unknown'; contextCoverage.reason = 'Story target context not resolved';
  unresolvedContext.stories[0].frameIds = { status: 'unsupported' };
  const membershipCoverage = unresolvedContext.fieldAvailability.find((item: any) => item.fieldId === 'story.frameIds');
  membershipCoverage.status = 'unsupported'; membershipCoverage.reason = 'Story frame membership unavailable';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(unresolvedContext).success, true);
});

test('two-frame stories validate forward and reverse input order with two linked pages', () => {
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(twoFrameEnvelope()).success, true);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(twoFrameEnvelope(true)).success, true);
});

test('story/frame membership is bidirectional when both sides are measured', () => {
  const omitted = envelope(); omitted.stories[0].frameIds = measured([]);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(omitted).success, false);
  const disagreement = envelope(); disagreement.stories[0].frameIds = measured([]); disagreement.frames[0].storyId = { status: 'unknown' };
  disagreement.stories[0].context = 'unknown';
  const disagreementContext = disagreement.fieldAvailability.find((item: any) => item.fieldId === 'story.context'); disagreementContext.status = 'unknown'; disagreementContext.reason = 'Story target context unresolved';
  const frameCoverage = disagreement.fieldAvailability.find((item: any) => item.fieldId === 'frame.storyId'); frameCoverage.status = 'unknown'; frameCoverage.reason = 'Frame story ownership unavailable';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(disagreement).success, true);
  const ownershipUnknown = envelope(); ownershipUnknown.stories[0].context = 'unknown'; ownershipUnknown.stories[0].frameIds = { status: 'unsupported' };
  const ownershipContext = ownershipUnknown.fieldAvailability.find((item: any) => item.fieldId === 'story.context'); ownershipContext.status = 'unknown'; ownershipContext.reason = 'Story target context unsupported';
  const storyCoverage = ownershipUnknown.fieldAvailability.find((item: any) => item.fieldId === 'story.frameIds'); storyCoverage.status = 'unsupported'; storyCoverage.reason = 'Story frame membership unsupported';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(ownershipUnknown).success, true);
  const membershipUnknown = envelope(); membershipUnknown.stories[0].context = 'unknown'; membershipUnknown.stories[0].frameIds = { status: 'unknown' };
  const membershipContext = membershipUnknown.fieldAvailability.find((item: any) => item.fieldId === 'story.context'); membershipContext.status = 'unknown'; membershipContext.reason = 'Story target context unresolved';
  const unknownCoverage = membershipUnknown.fieldAvailability.find((item: any) => item.fieldId === 'story.frameIds'); unknownCoverage.status = 'unknown'; unknownCoverage.reason = 'Story frame membership not resolved';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(membershipUnknown).success, true);
  const mismatch = envelope(); mismatch.stories[0].frameIds = measured([]);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(mismatch).success, false);
});

test('thread reciprocity and cycles, group kind and duplicate candidate pages are rejected', () => {
  const nonreciprocal = twoFrameEnvelope(); nonreciprocal.frames[1].previousFrameId = measured(null);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(nonreciprocal).success, false);
  const cycle = twoFrameEnvelope(); cycle.frames[1].nextFrameId = measured('frame-1'); cycle.frames[0].previousFrameId = measured('frame-2');
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(cycle).success, false);
  const wrongGroup = twoFrameEnvelope(); wrongGroup.objects[0].groupIds = measured(['object-2']);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(wrongGroup).success, false);
  const duplicateObjectPage = envelope(); duplicateObjectPage.objects[0].pageIds = measured(['page-1', 'page-1']);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(duplicateObjectPage).success, false);
  const duplicateFramePage = envelope(); duplicateFramePage.frames[0].pageIds = measured(['page-1', 'page-1']);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(duplicateFramePage).success, false);
});

test('group containment rejects cross-spread references', () => {
  const crossSpread = envelope();
  crossSpread.spreads.push({ id: 'spread-2', type: 'document-spread', pageCount: 1, bounds: measured(bounds), pageIds: ['page-2'] });
  crossSpread.pages.push({ id: 'page-2', spreadId: 'spread-2', index: 0, type: 'document-page', bounds: measured(bounds) });
  crossSpread.objects[0].groupIds = measured(['group-1']);
  crossSpread.objects.push({ id: 'group-1', spreadId: 'spread-2', pageIds: measured(['page-2']), kind: 'group', rawBounds: measured(bounds), transform: measured([1, 0, 0, 1, 0, 0]), geometryInterpretation: 'raw-object-space', visible: measured(true), hidden: measured(false), masterContext: { status: 'unknown' }, groupIds: measured([]) });
  crossSpread.collections.spreads = { observedCount: 2, totalCount: 2, completeness: 'complete' };
  crossSpread.collections.pages = { observedCount: 2, totalCount: 2, completeness: 'complete' };
  crossSpread.collections.objects = { observedCount: 2, totalCount: 2, completeness: 'complete' };
  crossSpread.fieldAvailability.push({ fieldId: 'spread.bounds', status: 'measured', recordId: 'spread-2' }, { fieldId: 'page.bounds', status: 'measured', recordId: 'page-2' });
  for (const fieldId of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'groupIds']) crossSpread.fieldAvailability.push({ fieldId: `object.${fieldId}`, status: 'measured', recordId: 'group-1' });
  crossSpread.fieldAvailability.push({ fieldId: 'object.masterContext', status: 'unknown', reason: 'Fixture does not model master assignment', recordId: 'group-1' });
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(crossSpread).success, false);
});

test('group containment rejects multi-object cycles', () => {
  const cycle = envelope();
  cycle.objects[0].kind = 'group';
  cycle.objects[0].groupIds = measured(['group-a']);
  cycle.objects.push(
    { id: 'group-a', spreadId: 'spread-1', pageIds: measured(['page-1']), kind: 'group', rawBounds: measured(bounds), transform: measured([1, 0, 0, 1, 0, 0]), geometryInterpretation: 'raw-object-space', visible: measured(true), hidden: measured(false), masterContext: { status: 'unknown' }, groupIds: measured(['group-b']) },
    { id: 'group-b', spreadId: 'spread-1', pageIds: measured(['page-1']), kind: 'group', rawBounds: measured(bounds), transform: measured([1, 0, 0, 1, 0, 0]), geometryInterpretation: 'raw-object-space', visible: measured(true), hidden: measured(false), masterContext: { status: 'unknown' }, groupIds: measured(['group-a']) },
  );
  cycle.collections.objects = { observedCount: 3, totalCount: 3, completeness: 'complete' };
  for (const id of ['group-a', 'group-b']) {
    for (const fieldId of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'groupIds']) cycle.fieldAvailability.push({ fieldId: `object.${fieldId}`, status: 'measured', recordId: id });
    cycle.fieldAvailability.push({ fieldId: 'object.masterContext', status: 'unknown', reason: 'Fixture does not model master assignment', recordId: id });
  }
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(cycle).success, false);
});

test('safe envelope parser rejects oversized, cyclic and non-JSON payloads before normalization', () => {
  const value = envelope();
  const cyclic: Record<string, unknown> = { ...value }; cyclic.self = cyclic;
  assert.equal(contracts.safeParseNativeInspectionEnvelope(cyclic, { maxBytes: 8 }).success, false);
  assert.equal(contracts.safeParseNativeInspectionEnvelope(cyclic).success, false);
  assert.equal(contracts.safeParseNativeInspectionEnvelope({ ...value, extra: BigInt(1) }).success, false);
  const symbolProperty = envelope();
  Object.defineProperty(symbolProperty, Symbol('hidden'), { value: 'non-json', enumerable: true });
  assert.equal(contracts.safeParseNativeInspectionEnvelope(symbolProperty).success, false);
});

test('structured inspection errors are bounded, strict and versioned', () => {
  assert.equal(contracts.NativeInspectionErrorSchema.safeParse({ schemaVersion: contracts.SCHEMA_VERSION, code: 'TARGET_UNAVAILABLE', message: 'Target unavailable', retryable: false }).success, true);
  assert.equal(contracts.NativeInspectionErrorSchema.safeParse({ schemaVersion: contracts.SCHEMA_VERSION, code: 'MADE_UP', message: 'x', retryable: true }).success, false);
  for (const code of ['IDENTITY_MISMATCH', 'UNSUPPORTED_CAPABILITY', 'INCOMPLETE_INSPECTION', 'PAYLOAD_TOO_LARGE']) {
    assert.equal(contracts.NativeInspectionErrorSchema.safeParse({ schemaVersion: contracts.SCHEMA_VERSION, code, message: 'bounded error', retryable: false }).success, true);
  }
});

test('safe envelope preflight rejects excessive depth and node counts', () => {
  let nested: Record<string, unknown> = {};
  const root = nested;
  for (let i = 0; i < 40; i += 1) { nested.next = {}; nested = nested.next as Record<string, unknown>; }
  assert.equal(contracts.safeParseNativeInspectionEnvelope({ ...envelope(), extra: root }).success, false);
  assert.equal(contracts.safeParseNativeInspectionEnvelope({ ...envelope(), extra: 'x'.repeat(2_000_000) }).success, false);
  assert.equal(contracts.safeParseNativeInspectionEnvelope({ ...envelope(), extra: new Array(10_001).fill(null) }, { maxBytes: 5_000_000 }).success, false);
  assert.equal(contracts.safeParseNativeInspectionEnvelope({ ...envelope(), extra: Array.from({ length: 26 }, () => new Array(10_000).fill(null)) }, { maxBytes: 5_000_000 }).success, false);
});

test('capture timestamp does not alter stable target/request content identity', () => {
  const first = envelope(); const second = envelope(); second.capturedAt = '2026-10-24T12:01:00.000Z';
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(first).success, true);
  assert.equal(contracts.NativeInspectionEnvelopeSchema.safeParse(second).success, true);
  assert.deepEqual(first.target, second.target);
  assert.deepEqual(first.request, second.request);
});
