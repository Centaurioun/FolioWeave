import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeTransforms,
  resolveContainingPage,
  rotation,
  scale,
  shear,
  transformBounds,
  transformPoint,
  translation,
} from '../packages/idml-core/src/geometry.ts';

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test('affine geometry handles translation, rotation, negative scale and shear', () => {
  assert.deepEqual(transformPoint(translation(4, -3), { x: 2, y: 5 }), { x: 6, y: 2 });

  const rotated = transformPoint(rotation(Math.PI / 2), { x: 2, y: 0 });
  close(rotated.x, 0);
  close(rotated.y, 2);

  assert.deepEqual(transformBounds(scale(-2, 3), { top: 1, left: 2, bottom: 4, right: 5 }), {
    top: 3, left: -10, bottom: 12, right: -4,
  });
  assert.deepEqual(transformPoint(shear(2, 0), { x: 3, y: 4 }), { x: 11, y: 4 });
});

test('composition is outer(inner(point)) and nested transforms preserve order', () => {
  const inner = composeTransforms(translation(10, 0), scale(2));
  const nested = composeTransforms(rotation(Math.PI / 2), inner);
  const point = transformPoint(nested, { x: 1, y: 0 });
  close(point.x, 0);
  close(point.y, 12);

  const rotateThenTranslate = composeTransforms(translation(5, 0), rotation(Math.PI / 2));
  const translateThenRotate = composeTransforms(rotation(Math.PI / 2), translation(5, 0));
  assert.notDeepEqual(rotateThenTranslate, translateThenRotate);
  const first = transformPoint(rotateThenTranslate, { x: 0, y: 0 });
  const second = transformPoint(translateThenRotate, { x: 0, y: 0 });
  close(first.x, 5);
  close(first.y, 0);
  close(second.x, 0);
  close(second.y, 5);
});

test('page resolution requires a unique fully containing page', () => {
  const frame = { top: 10, left: 20, bottom: 30, right: 40 };
  assert.deepEqual(resolveContainingPage(frame, [
    { pageId: 'left', bounds: { top: 0, left: 0, bottom: 100, right: 50 } },
    { pageId: 'right', bounds: { top: 0, left: 50, bottom: 100, right: 100 } },
  ]), { status: 'resolved', pageId: 'left' });

  assert.deepEqual(resolveContainingPage(null, [
    { pageId: 'only-page', bounds: { top: 0, left: 0, bottom: 100, right: 100 } },
  ]), { status: 'ambiguous', reason: 'missing-bounds', candidatePageIds: [] });

  assert.deepEqual(resolveContainingPage(frame, [
    { pageId: 'one', bounds: { top: 0, left: 0, bottom: 100, right: 100 } },
    { pageId: 'two', bounds: { top: 0, left: 0, bottom: 100, right: 100 } },
  ]), { status: 'ambiguous', reason: 'multiple-containing-pages', candidatePageIds: ['one', 'two'] });

  assert.deepEqual(resolveContainingPage(frame, [
    { pageId: 'partial', bounds: { top: 0, left: 0, bottom: 100, right: 25 } },
  ]), { status: 'ambiguous', reason: 'no-containing-page', candidatePageIds: [] });
});
