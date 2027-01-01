import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer, buildIdmlSpreadPreview, computeSpreadCoordinateEnvelope } from '../packages/idml-core/src/index.ts';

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

test('computeSpreadCoordinateEnvelope frames negative-X facing-page spreads with positive padding on all four sides', () => {
  const envelope = computeSpreadCoordinateEnvelope({
    pages: [
      { worldBounds: { top: 0, left: -595.28, bottom: 841.89, right: 0 }, geometricBounds: null },
      { worldBounds: { top: 0, left: 0, bottom: 841.89, right: 595.28 }, geometricBounds: null },
    ],
    frames: [
      {
        worldBounds: { top: 60, left: -540, bottom: 760, right: -48 },
        isVisible: true,
        geometry: { coordinateFrame: 'spread-world', geometryResolution: 'resolved' },
      },
    ],
  });

  assert.equal(envelope.usedFallback, false);
  assert.equal(envelope.minX, -595.28);
  assert.equal(envelope.maxX, 595.28);
  assert.equal(envelope.minY, 0);
  assert.equal(envelope.maxY, 841.89);
  assert.ok(envelope.paddingX > 0 && envelope.paddingY > 0);
  const [vbX, vbY, vbW, vbH] = envelope.viewBox.split(' ').map(Number);
  assert.ok(vbX < -595.28, 'viewBox X should include negative verso origin with padding');
  assert.ok(vbY < 0, 'viewBox Y should include top padding');
  assert.ok(vbX + vbW > 595.28, 'viewBox right edge should include recto page with padding');
  assert.ok(vbY + vbH > 841.89, 'viewBox bottom edge should include bottom padding');
});

test('computeSpreadCoordinateEnvelope excludes raw-object frames and falls back safely when no finite geometry exists', () => {
  const tallEnvelope = computeSpreadCoordinateEnvelope({
    pages: [{ worldBounds: null, geometricBounds: { top: -100, left: 0, bottom: 1124, right: 792 } }],
    frames: [
      {
        worldBounds: { top: -9999, left: -9999, bottom: 9999, right: 9999 },
        isVisible: true,
        geometry: { coordinateFrame: 'raw-object', geometryResolution: 'ambiguous' },
      },
      {
        worldBounds: { top: -5000, left: -5000, bottom: 5000, right: 5000 },
        isVisible: false,
        geometry: { coordinateFrame: 'spread-world', geometryResolution: 'resolved' },
      },
    ],
  });

  assert.equal(tallEnvelope.usedFallback, false);
  assert.equal(tallEnvelope.minX, 0);
  assert.equal(tallEnvelope.maxX, 792);
  assert.equal(tallEnvelope.minY, -100);
  assert.equal(tallEnvelope.maxY, 1124);

  const fallback = computeSpreadCoordinateEnvelope({
    pages: [{ worldBounds: null, geometricBounds: null }],
    frames: [{ worldBounds: { top: Number.NaN, left: 0, bottom: 100, right: 100 }, isVisible: true }],
  });
  assert.equal(fallback.usedFallback, true);
  assert.ok(fallback.width > 0 && fallback.height > 0);
  assert.ok(fallback.paddingX > 0 && fallback.paddingY > 0);
});

test('raw page coordinates do not extend the envelope when the page transform is unresolved', () => {
  const measured = { top: 0, left: -500, bottom: 720, right: 0 };
  const envelope = computeSpreadCoordinateEnvelope({
    pages: [
      { worldBounds: measured, coordinateFrame: 'raw-object' },
      { worldBounds: null, coordinateFrame: 'raw-object', geometricBounds: { ...measured, left: 0, right: 500 } },
    ],
  });
  assert.equal(envelope.minX, -500);
  assert.equal(envelope.maxX, 0);
  assert.equal(envelope.usedFallback, false);
});
