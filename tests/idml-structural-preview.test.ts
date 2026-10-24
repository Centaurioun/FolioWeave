import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer, buildIdmlSpreadPreview } from '../packages/idml-core/src/index.ts';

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
