import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeTransforms,
  convertPointBetweenSpaces,
  convertLength,
  intersectConvexPolygons,
  invertTransform,
  parseAffineTransform,
  resolvePolygonPage,
  resolveContainingPage,
  resolveTransformChain,
  rotation,
  scale,
  shear,
  transformBounds,
  transformPoint,
  transformPolygon,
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

test('transform parsing distinguishes missing, malformed, singular, and valid matrices', () => {
  assert.deepEqual(parseAffineTransform(undefined), { status: 'ambiguous', reason: 'missing-transform' });
  assert.deepEqual(parseAffineTransform('1 0 nope 1 0 0'), { status: 'unsupported', reason: 'malformed-transform' });
  assert.deepEqual(parseAffineTransform('1 0 NaN 1 0 0'), { status: 'unsupported', reason: 'non-finite-transform' });
  assert.deepEqual(parseAffineTransform('1 0 0 0 0 0'), { status: 'unsupported', reason: 'singular-transform' });
  assert.deepEqual(parseAffineTransform('1 0 Infinity 1 0 0'), { status: 'unsupported', reason: 'non-finite-transform' });
  assert.equal(parseAffineTransform('1 0 0 1 12 -4').status, 'resolved');
  assert.deepEqual(resolveTransformChain([translation(3, 0), undefined]), { status: 'ambiguous', reason: 'missing-transform' });
  const nested = resolveTransformChain([translation(3, 0), scale(2)]);
  assert.equal(nested.status, 'resolved');
  if (nested.status === 'resolved') assert.deepEqual(transformPoint(nested.transform, { x: 1, y: 0 }), { x: 8, y: 0 });
});

test('polygons transform through nested affine chains and report convex intersections deterministically', () => {
  const square = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  const transform = composeTransforms(translation(20, 0), rotation(Math.PI / 2));
  const moved = transformPolygon(transform, square);
  assert.equal(Math.round(moved[0]!.x), 20);
  assert.equal(Math.round(moved[0]!.y), 0);
  const overlap = intersectConvexPolygons(square, [
    { x: 5, y: 0 }, { x: 15, y: 0 }, { x: 15, y: 10 }, { x: 5, y: 10 },
  ]);
  assert.equal(Math.abs(overlap.area - 50) < 1e-9, true);
  assert.deepEqual(intersectConvexPolygons([
    { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 10 }, { x: 0, y: 10 },
  ], square), { status: 'unsupported', reason: 'non-convex-polygon', polygon: [], area: 0 });
  assert.deepEqual(resolvePolygonPage(square, [
    { pageId: 'left', polygon: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }] },
    { pageId: 'right', polygon: [{ x: 10, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 10, y: 10 }] },
  ]), { status: 'resolved', pageId: 'left', candidatePageIds: ['left'] });
  assert.deepEqual(resolvePolygonPage([
    { x: 8, y: 0 }, { x: 12, y: 0 }, { x: 12, y: 10 }, { x: 8, y: 10 },
  ], [
    { pageId: 'left', polygon: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }] },
    { pageId: 'right', polygon: [{ x: 10, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 10, y: 10 }] },
  ]), { status: 'ambiguous', reason: 'crosses-pages', candidatePageIds: ['left', 'right'] });
  const tinyPage = [{ x: 0, y: 0 }, { x: 1e-8, y: 0 }, { x: 1e-8, y: 1e-8 }, { x: 0, y: 1e-8 }];
  assert.deepEqual(resolvePolygonPage(tinyPage, [{ pageId: 'tiny', polygon: tinyPage }]), {
    status: 'resolved', pageId: 'tiny', candidatePageIds: ['tiny'],
  });
  assert.deepEqual(resolvePolygonPage(square, [
    { pageId: 'known', polygon: square }, { pageId: 'unknown', polygon: null },
  ]), { status: 'ambiguous', reason: 'missing-page-geometry', candidatePageIds: [] });
});


test('unit conversion is explicit and rejects unknown units', () => {
  assert.equal(convertLength(25.4, 'mm', 'pt'), 72);
  assert.equal(convertLength(1, 'in', 'mm'), 25.4);
  assert.throws(() => convertLength(1, 'qu', 'pt'), /Unsupported length unit/);
  assert.throws(() => convertLength(Number.MAX_VALUE, 'in', 'pt'), /non-finite/);
  assert.throws(() => transformPoint(scale(1e308), { x: 2, y: 0 }), /non-finite/);
  assert.deepEqual(invertTransform(scale(1e-320, 1)), { status: 'unsupported', reason: 'non-finite-transform' });
});

test('world transforms round-trip points and named coordinate spaces without hidden identity defaults', () => {
  const itemToSpread = composeTransforms(translation(80, -12), composeTransforms(rotation(0.37), scale(-2, 0.75)));
  const inverse = invertTransform(itemToSpread);
  assert.equal(inverse.status, 'resolved');
  if (inverse.status !== 'resolved') return;
  const fixturePoints = [
    { x: 0, y: 0 }, { x: 1, y: -3 }, { x: 25.4, y: 72 }, { x: -100, y: 0.125 },
  ];
  for (const point of fixturePoints) {
    const spreadPoint = transformPoint(itemToSpread, point);
    const restored = transformPoint(inverse.transform, spreadPoint);
    close(restored.x, point.x);
    close(restored.y, point.y);
  }
  for (let seed = 1; seed <= 32; seed++) {
    const sx = seed % 2 === 0 ? -(0.25 + seed / 10) : 0.25 + seed / 10;
    const sy = 0.5 + seed / 17;
    const generated = composeTransforms(
      shear(seed / 97, -seed / 131),
      composeTransforms(rotation(seed / 41), composeTransforms(translation(seed * 3, -seed / 2), scale(sx, sy)))
    );
    const back = invertTransform(generated);
    assert.equal(back.status, 'resolved', `deterministic affine seed ${seed}`);
    if (back.status === 'resolved') {
      const point = { x: seed / 3, y: -seed * 1.25 };
      const roundTrip = transformPoint(back.transform, transformPoint(generated, point));
      close(roundTrip.x, point.x);
      close(roundTrip.y, point.y);
    }
  }
  assert.deepEqual(convertPointBetweenSpaces({ x: 5, y: 8 }, 'item', 'spread', { item: itemToSpread, spread: translation(10, 0) }), {
    status: 'resolved', point: transformPoint(composeTransforms(translation(-10, 0), itemToSpread), { x: 5, y: 8 }),
  });
  assert.deepEqual(convertPointBetweenSpaces({ x: 1, y: 2 }, 'item', 'page', { item: itemToSpread }), {
    status: 'unsupported', reason: 'missing-transform',
  });
});
