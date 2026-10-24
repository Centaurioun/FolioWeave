import test from 'node:test';
import assert from 'node:assert/strict';
import { compareGeometryObservations, type GeometryObservationSet } from '../packages/idml-core/src/geometry/comparison.ts';

const ptFrame = { frameId: 'spread-1', coordinateSpace: 'spread' as const, units: 'pt' as const, origin: 'top-left' as const, xAxisDirection: 'right' as const, yAxisDirection: 'down' as const };
const mmFrame = { ...ptFrame, units: 'mm' as const };

function data(coordinateFrame: GeometryObservationSet['coordinateFrame'], x: number): GeometryObservationSet {
  const span = coordinateFrame.units === 'mm' ? 25.4 * 25.4 / 72 : 25.4;
  return {
    coordinateFrame,
    knownPageIds: ['page-1', 'page-2'],
    objects: [{
      objectId: 'item-1', pageIds: ['page-1'], status: 'measured',
      polygon: [{ x, y: 0 }, { x: x + span, y: 0 }, { x: x + span, y: span }, { x, y: span }],
    }],
  };
}

test('synthetic comparison normalizes units and returns diagnostics without a verification claim', () => {
  const result = compareGeometryObservations(data(ptFrame, 72), data(mmFrame, 25.4));
  assert.equal(result.status, 'comparable');
  assert.equal(result.verificationStatus, 'not-tested');
  if (result.status !== 'comparable') return;
  const delta = result.rows[0]?.boundsDeltaPoints;
  assert.ok(delta);
  for (const value of Object.values(delta)) assert.ok(Math.abs(value) < 1e-9);
  assert.equal(result.rows[0]?.pageAssignmentMatches, true);
  assert.equal(result.rows[0]?.pageAssignmentStatus, 'matched');
});

test('synthetic counterexamples refuse unlike coordinate frames, duplicate IDs, and unresolved geometry', () => {
  assert.deepEqual(compareGeometryObservations(data(ptFrame, 0), data({ ...ptFrame, frameId: 'other-spread' }, 0)), {
    status: 'incompatible', verificationStatus: 'not-tested', reason: 'coordinate-frame-mismatch', rows: [],
  });
  assert.equal(compareGeometryObservations(data(ptFrame, 0), data({ ...ptFrame, coordinateSpace: 'page' }, 0)).status, 'incompatible');
  const duplicate = data(ptFrame, 0);
  duplicate.objects.push({ ...duplicate.objects[0]!, pageIds: ['page-2'] });
  assert.deepEqual(compareGeometryObservations(duplicate, data(ptFrame, 0)), {
    status: 'incompatible', verificationStatus: 'not-tested', reason: 'duplicate-object-id', rows: [],
  });
  const unresolved = data(ptFrame, 0);
  unresolved.objects[0] = { objectId: 'item-1', pageIds: [], polygon: null, status: 'unsupported' };
  const result = compareGeometryObservations(unresolved, data(ptFrame, 0));
  assert.equal(result.status, 'comparable');
  assert.equal(result.verificationStatus, 'not-tested');
  if (result.status === 'comparable') {
    assert.equal(result.rows[0]?.reason, 'unresolved-idml-geometry');
    assert.equal(result.rows[0]?.pageAssignmentMatches, undefined);
    assert.equal(result.rows[0]?.pageAssignmentStatus, 'unresolved');
  }
  const noPageIds = data(ptFrame, 0);
  noPageIds.objects[0]!.pageIds = [];
  const emptyAssignment = compareGeometryObservations(noPageIds, noPageIds);
  if (emptyAssignment.status === 'comparable') assert.equal(emptyAssignment.rows[0]?.pageAssignmentStatus, 'unresolved');
});

test('native page identifiers require an explicit crosswalk before comparing unlike IDs', () => {
  const idml = data(ptFrame, 0);
  const native = data(ptFrame, 0);
  native.objects[0]!.pageIds = ['native-page-1'];
  native.knownPageIds = ['native-page-1', 'native-page-2'];
  const withoutMap = compareGeometryObservations(idml, native);
  assert.equal(withoutMap.status, 'comparable');
  if (withoutMap.status === 'comparable') assert.equal(withoutMap.rows[0]?.pageAssignmentStatus, 'unresolved');
  const invalidMap = compareGeometryObservations(idml, native, {
    nativePageIdToIdmlPageId: { 'native-page-1': 'not-in-idml-page-roster' },
  });
  assert.equal(invalidMap.status, 'comparable');
  if (invalidMap.status === 'comparable') assert.equal(invalidMap.rows[0]?.pageAssignmentStatus, 'unresolved');
  const withMap = compareGeometryObservations(idml, native, {
    nativePageIdToIdmlPageId: { 'native-page-1': 'page-2' },
  });
  assert.equal(withMap.status, 'comparable');
  if (withMap.status === 'comparable') {
    assert.equal(withMap.rows[0]?.pageAssignmentStatus, 'mismatched');
    assert.equal(withMap.rows[0]?.pageAssignmentMatches, false);
  }
  native.knownPageIds = ['native-page-2'];
  const absentFromNativeRoster = compareGeometryObservations(idml, native, {
    nativePageIdToIdmlPageId: { 'native-page-1': 'page-1' },
  });
  assert.equal(absentFromNativeRoster.status, 'comparable');
  if (absentFromNativeRoster.status === 'comparable') assert.equal(absentFromNativeRoster.rows[0]?.pageAssignmentStatus, 'unresolved');
});
