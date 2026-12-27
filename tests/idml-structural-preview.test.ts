import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  inspectIdmlBuffer,
  buildIdmlSpreadPreview,
  computeSpreadWorldEnvelope,
  computeZoomedViewBox,
} from '../packages/idml-core/src/index.ts';

test('spread preview maps measured text and image frame bounds into a normalized approximate canvas', async () => {
  const report = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('two-stories-with-orphan'), {
    fileId: 'preview-idml',
    fileName: 'preview.idml',
  });
  const spread = report.spreads.find((item) => item.spreadType === 'document-spread');
  assert.ok(spread);

  const preview = buildIdmlSpreadPreview(report, spread.spreadId);
  assert.ok(preview);
  assert.equal(preview.proofLabel, 'approximate-structural-idml');
  assert.ok(preview.items.length > 0);
  for (const item of preview.items) {
    assert.ok(item.x >= 0 && item.x <= 100);
    assert.ok(item.y >= 0 && item.y <= 100);
    assert.ok(item.width > 0 && item.width <= 100);
    assert.ok(item.height > 0 && item.height <= 100);
  }
  assert.ok(preview.items.some((item) => item.kind === 'text' && item.storyId));
});

test('spread preview returns null when the requested spread has no measurable frame geometry', async () => {
  const report = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('two-stories-with-orphan'), {
    fileId: 'preview-idml-no-geometry',
    fileName: 'preview.idml',
  });
  const spread = report.spreads.find((item) => item.spreadType === 'document-spread');
  assert.ok(spread);
  const withoutGeometry = {
    ...report,
    textFrames: report.textFrames.map((frame) => frame.spreadId === spread.spreadId ? { ...frame, bounds: null } : frame),
    imageFrames: report.imageFrames.map((frame) => frame.spreadId === spread.spreadId ? { ...frame, bounds: null } : frame),
    spreads: report.spreads.map((item) => item.spreadId === spread.spreadId ? { ...item, pages: item.pages.map((page) => ({ ...page, geometricBounds: null })) } : item),
  };
  assert.equal(buildIdmlSpreadPreview(withoutGeometry, spread.spreadId), null);
});

test('computeSpreadWorldEnvelope fits facing-page negative-X verso spreads and 3-page gatefolds', () => {
  const facingEnvelope = computeSpreadWorldEnvelope({
    pages: [
      { worldBounds: { top: 0, left: -595.28, bottom: 841.89, right: 0 } },
      { worldBounds: { top: 0, left: 0, bottom: 841.89, right: 595.28 } },
    ],
  });
  assert.equal(facingEnvelope.left, -595.28);
  assert.equal(facingEnvelope.right, 595.28);
  assert.ok(facingEnvelope.viewBox.x < -595.28);
  assert.ok(facingEnvelope.viewBox.x + facingEnvelope.viewBox.width > 595.28);

  const gatefoldEnvelope = computeSpreadWorldEnvelope({
    pages: [
      { worldBounds: { top: -40, left: -600, bottom: 960, right: 0 } },
      { worldBounds: { top: -40, left: 0, bottom: 960, right: 600 } },
      { worldBounds: { top: -40, left: 600, bottom: 960, right: 1200 } },
    ],
    frameBounds: [{ top: -60, left: -620, bottom: 980, right: 1220 }],
  });
  assert.equal(gatefoldEnvelope.left, -620);
  assert.equal(gatefoldEnvelope.right, 1220);
  assert.equal(gatefoldEnvelope.top, -60);
  assert.equal(gatefoldEnvelope.bottom, 980);
  assert.ok(gatefoldEnvelope.viewBox.width > 1840);
  assert.ok(gatefoldEnvelope.viewBox.height > 1040);
});

test('computeZoomedViewBox scales around spread center and clamps zoom bounds', () => {
  const base = { x: -631, y: -36, width: 1262, height: 914 };
  const centerX = base.x + base.width / 2;
  const centerY = base.y + base.height / 2;

  const fit = computeZoomedViewBox(base, 1);
  assert.equal(fit.clampedZoom, 1);
  assert.deepEqual(fit.viewBox, base);

  const zoomedIn = computeZoomedViewBox(base, 2);
  assert.equal(zoomedIn.clampedZoom, 2);
  assert.equal(zoomedIn.viewBox.width, 631);
  assert.equal(zoomedIn.viewBox.height, 457);
  assert.ok(Math.abs(zoomedIn.viewBox.x + zoomedIn.viewBox.width / 2 - centerX) < 0.05);
  assert.ok(Math.abs(zoomedIn.viewBox.y + zoomedIn.viewBox.height / 2 - centerY) < 0.05);

  const zoomedOut = computeZoomedViewBox(base, 0.5);
  assert.equal(zoomedOut.clampedZoom, 0.5);
  assert.equal(zoomedOut.viewBox.width, 2524);
  assert.equal(zoomedOut.viewBox.height, 1828);

  const clampedHigh = computeZoomedViewBox(base, 99);
  assert.equal(clampedHigh.clampedZoom, 4);
  const clampedLow = computeZoomedViewBox(base, 0.01);
  assert.equal(clampedLow.clampedZoom, 0.5);
});
