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
  assert.ok(preview.pages.length > 0);
  for (const page of preview.pages) {
    assert.ok(page.x >= 0 && page.x <= 100);
    assert.ok(page.y >= 0 && page.y <= 100);
    assert.ok(page.width > 0 && page.width <= 100);
    assert.ok(page.height > 0 && page.height <= 100);
  }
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
    textFrames: report.textFrames.map((frame) => frame.spreadId === spread.spreadId ? { ...frame, bounds: null, worldBounds: null } : frame),
    imageFrames: report.imageFrames.map((frame) => frame.spreadId === spread.spreadId ? { ...frame, bounds: null, worldBounds: null } : frame),
    spreads: report.spreads.map((item) => item.spreadId === spread.spreadId ? { ...item, pages: item.pages.map((page) => ({ ...page, geometricBounds: null, worldBounds: null })) } : item),
  };
  assert.equal(buildIdmlSpreadPreview(withoutGeometry, spread.spreadId), null);
});

test('spread preview normalizes spine-centered negative-X facing pages and non-A4 trims using worldBounds', () => {
  const facingReport = {
    spreads: [
      {
        spreadId: 'spread-facing',
        filePath: 'Spreads/Spread_facing.xml',
        spreadType: 'document-spread' as const,
        pageCount: 2,
        pages: [
          {
            pageId: 'page-verso',
            name: '2',
            appliedMaster: null,
            geometricBounds: { top: 0, left: 0, bottom: 1000, right: 500 },
            worldBounds: { top: 0, left: -500, bottom: 1000, right: 0 },
          },
          {
            pageId: 'page-recto',
            name: '3',
            appliedMaster: null,
            geometricBounds: { top: 0, left: 0, bottom: 1000, right: 500 },
            worldBounds: { top: 0, left: 0, bottom: 1000, right: 500 },
          },
        ],
        textFrameIds: ['tf-verso', 'tf-raw-excluded'],
        imageFrameIds: ['img-recto'],
      },
    ],
    textFrames: [
      {
        frameId: 'tf-verso',
        spreadId: 'spread-facing',
        spreadType: 'document-spread' as const,
        isVisible: true,
        pageId: 'page-verso',
        pageName: '2',
        parentStoryId: 'story-1',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact' as const,
        bounds: { top: 100, left: 50, bottom: 400, right: 450 },
        worldBounds: { top: 100, left: -450, bottom: 400, right: -50 },
        geometry: {
          version: '1.0.0' as const,
          coordinateFrame: 'spread-world' as const,
          geometryResolution: 'resolved' as const,
        },
      },
      {
        frameId: 'tf-raw-excluded',
        spreadId: 'spread-facing',
        spreadType: 'document-spread' as const,
        isVisible: true,
        parentStoryId: 'story-2',
        parentStoryResolved: false,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'ambiguous' as const,
        bounds: { top: 10, left: 10, bottom: 100, right: 100 },
        worldBounds: { top: 10, left: 10, bottom: 100, right: 100 },
        geometry: {
          version: '1.0.0' as const,
          coordinateFrame: 'raw-object' as const,
          geometryResolution: 'ambiguous' as const,
        },
      },
    ],
    imageFrames: [
      {
        frameId: 'img-recto',
        spreadId: 'spread-facing',
        spreadType: 'document-spread' as const,
        isVisible: true,
        pageId: 'page-recto',
        pageName: '3',
        nestingDepth: 0,
        resolutionConfidence: 'exact' as const,
        linkedResourceUri: 'file:///cover.tif',
        bounds: { top: 500, left: 100, bottom: 900, right: 400 },
        worldBounds: { top: 500, left: 100, bottom: 900, right: 400 },
        geometry: {
          version: '1.0.0' as const,
          coordinateFrame: 'spread-world' as const,
          geometryResolution: 'resolved' as const,
        },
      },
    ],
    stories: [],
  };

  const preview = buildIdmlSpreadPreview(facingReport, 'spread-facing');
  assert.ok(preview);
  assert.equal(preview.aspectRatio, 1); // 1000pt wide x 1000pt tall non-A4 spread
  assert.equal(preview.pages.length, 2);
  assert.deepEqual(preview.pages[0], { pageId: 'page-verso', name: '2', x: 0, y: 0, width: 50, height: 100 });
  assert.deepEqual(preview.pages[1], { pageId: 'page-recto', name: '3', x: 50, y: 0, width: 50, height: 100 });

  // raw-object frame must be excluded; verso text frame and recto image frame must be normalized
  assert.equal(preview.items.length, 2);
  const versoFrame = preview.items.find((item) => item.id === 'tf-verso');
  assert.ok(versoFrame);
  assert.equal(versoFrame.x, 5);
  assert.equal(versoFrame.y, 10);
  assert.equal(versoFrame.width, 40);
  assert.equal(versoFrame.height, 30);
  assert.equal(preview.items.find((item) => item.id === 'tf-raw-excluded'), undefined);

  // Page-only preview supported when allowPagesWithoutFrames is enabled
  const pagesOnly = buildIdmlSpreadPreview(
    { ...facingReport, textFrames: [], imageFrames: [] },
    'spread-facing',
    { allowPagesWithoutFrames: true }
  );
  assert.ok(pagesOnly);
  assert.equal(pagesOnly.pages.length, 2);
  assert.equal(pagesOnly.items.length, 0);
  assert.equal(pagesOnly.aspectRatio, 1);
});
