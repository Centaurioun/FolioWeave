import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StructuralGeometryInspector } from '../src/components/StructuralGeometryInspector.tsx';
import { StructuralSpreadCanvas } from '../src/components/LayoutWorkspaceView.tsx';
import { DEFAULT_GEOMETRY_LAYERS } from '../src/components/StructuralGeometryInspector.tsx';
import type { IdmlInspectionReport } from '../packages/contracts/src/index.ts';

const report = {
  fileId: 'synthetic-file',
  spreads: [{ spreadId: 'spread-syn-1', filePath: 'Spreads/Spread_1.xml', spreadType: 'document-spread', pages: [{ pageId: 'page-1', name: '1', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: 0, bottom: 800, right: 600 } }, { pageId: 'page-2', name: '2', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: 600, bottom: 800, right: 1200 } }] }],
  textFrames: [
    { frameId: 'tf-resolved', spreadId: 'spread-syn-1', spreadType: 'document-spread', isVisible: true, pageId: 'page-1', parentStoryId: 'story-active', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, bounds: { top: 10, left: 20, bottom: 200, right: 300 }, rawBounds: { top: 9, left: 19, bottom: 201, right: 301 }, worldBounds: { top: 10, left: 20, bottom: 200, right: 300 }, geometry: { version: '1.0.0', coordinateFrame: 'spread-world', geometryResolution: 'resolved', pageAssignment: { status: 'resolved', candidatePageIds: ['page-1'] } } },
    { frameId: 'tf-ambiguous', spreadId: 'spread-syn-1', spreadType: 'document-spread', isVisible: true, pageId: undefined, parentStoryId: 'story-orphan', parentStoryResolved: false, previousFrameId: null, nextFrameId: null, bounds: null, rawBounds: { top: 4, left: 8, bottom: 100, right: 140 }, worldBounds: null, geometry: { version: '1.0.0', coordinateFrame: 'raw-object', geometryResolution: 'ambiguous', pageAssignment: { status: 'ambiguous', candidatePageIds: ['page-1', 'page-2'], reason: 'crosses-gutter' } } },
  ], imageFrames: [],
  stories: [
    { storyId: 'story-active', filePath: 'Stories/active.xml', characterCount: 1, wordCount: 1, paragraphCount: 1, sampleExcerpt: '', appliedParagraphStyles: [], appliedCharacterStyles: [], referencedByFrameIds: ['tf-resolved'], referencedOnSpreadIds: ['spread-syn-1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], isActive: true, storyContext: 'document-active', editSafety: 'safe-editable', unsupportedConstructs: [] },
    { storyId: 'story-orphan', filePath: 'Stories/orphan.xml', characterCount: 1, wordCount: 1, paragraphCount: 1, sampleExcerpt: '', appliedParagraphStyles: [], appliedCharacterStyles: [], referencedByFrameIds: [], referencedOnSpreadIds: [], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', unsupportedConstructs: [] },
  ],
  findings: [{ findingId: 'finding-1', severity: 'warning', code: 'AMBIGUOUS_RESOLUTION', message: 'Uncertain geometry', targetId: 'tf-ambiguous', filePath: 'Spreads/Spread_1.xml' }],
} as unknown as IdmlInspectionReport;

test('geometry inspector exposes reversible layer toggles and object selection controls', () => {
  const html = renderToStaticMarkup(React.createElement(StructuralGeometryInspector, { report, spreadId: 'spread-syn-1', layers: DEFAULT_GEOMETRY_LAYERS, onToggleLayer: () => {} }));
  for (const layer of ['Text frames', 'Image frames', 'Identity', 'Raw bounds', 'Resolved bounds', 'Ambiguous geometry', 'Page candidates', 'Findings', 'Master objects']) assert.match(html, new RegExp(layer));
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /tf-resolved/);
  assert.match(html, /tf-ambiguous/);
});

test('inspector distinguishes resolved and ambiguous geometry and lists page candidates', () => {
  const html = renderToStaticMarkup(React.createElement(StructuralGeometryInspector, { report, spreadId: 'spread-syn-1', layers: DEFAULT_GEOMETRY_LAYERS, onToggleLayer: () => {} }));
  assert.match(html, /resolved/);
  assert.match(html, /ambiguous/);
  assert.match(html, /page-1, page-2/);
  assert.match(html, /crosses-gutter/);
  assert.match(html, /raw-object/);
  assert.match(html, /spread-world/);
});

test('orphan stories are explicitly inspection-only', () => {
  const html = renderToStaticMarkup(React.createElement(StructuralGeometryInspector, { report, spreadId: 'spread-syn-1', layers: DEFAULT_GEOMETRY_LAYERS, onToggleLayer: () => {} }));
  assert.match(html, /story-orphan/);
  assert.match(html, /Yetim.*Salt okunur/);
});

test('layer settings change HTML canvas evidence, render native buttons, and omit raw-object geometry from the spatial canvas', () => {
  const spread = report.spreads[0]!;
  const base = { activeSpread: spread, spreadImages: [], spreadFrames: report.textFrames.filter((frame) => frame.spreadId === spread.spreadId), selectedFrameId: 'tf-resolved', onSelectFrame: () => {}, findings: report.findings };
  const full = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, { ...base, layers: DEFAULT_GEOMETRY_LAYERS }));
  assert.doesNotMatch(full, /<svg\b/);
  assert.match(full, /id="structural-spread-canvas"/);
  assert.match(full, /role="region"/);
  assert.match(full, /aspect-ratio:1\.5/);
  assert.match(full, /<button[^>]*type="button"[^>]*data-structural-frame="tf-resolved"/);
  assert.match(full, /aria-pressed="true"/);
  assert.match(full, /aria-label="TextFrame: tf-resolved/);
  assert.match(full, /focus-visible:ring-2/);
  assert.doesNotMatch(full, /data-structural-frame="tf-ambiguous"/);
  assert.match(full, /<footer[\s\S]*Raw object coordinates are listed in inspector[\s\S]*<\/footer>/);
  assert.match(full, /<footer[\s\S]*warning: AMBIGUOUS_RESOLUTION[\s\S]*<\/footer>/);
  const hidden = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, { ...base, layers: { ...DEFAULT_GEOMETRY_LAYERS, text: false, identity: false, raw: false, resolved: false, ambiguous: false, findings: false, pages: false } }));
  assert.doesNotMatch(hidden, /data-structural-frame="tf-resolved"/);
  assert.doesNotMatch(hidden, /warning: AMBIGUOUS_RESOLUTION/);
  assert.doesNotMatch(hidden, /Raw object coordinates are listed in inspector/);
  assert.doesNotMatch(hidden, /Ambiguous raw-object bounds remain in inspector/);
});

test('normalized HTML canvas renders negative-X facing-page spreads and stacks smaller nested text frames above larger frames and images', () => {
  const facingSpread = {
    spreadId: 'spread-facing-1',
    filePath: 'Spreads/Spread_facing.xml',
    spreadType: 'document-spread' as const,
    pageCount: 2,
    pages: [
      { pageId: 'page-verso', name: '2', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: -600, bottom: 1000, right: 0 } },
      { pageId: 'page-recto', name: '3', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: 0, bottom: 1000, right: 600 } },
    ],
    textFrameIds: ['tf-verso-outer', 'tf-verso-inner'],
    imageFrameIds: ['img-bg'],
  };
  const bgImage = {
    frameId: 'img-bg',
    spreadId: 'spread-facing-1',
    spreadType: 'document-spread' as const,
    isVisible: true,
    pageId: 'page-verso',
    pageName: '2',
    nestingDepth: 0,
    resolutionConfidence: 'exact' as const,
    linkedResourceUri: 'file:///hero.tif',
    bounds: null,
    worldBounds: { top: 0, left: -600, bottom: 1000, right: 0 },
    geometry: { version: '1.0.0' as const, coordinateFrame: 'spread-world' as const, geometryResolution: 'resolved' as const },
  };
  const outerFrame = {
    frameId: 'tf-verso-outer',
    spreadId: 'spread-facing-1',
    spreadType: 'document-spread' as const,
    isVisible: true,
    pageId: 'page-verso',
    pageName: '2',
    parentStoryId: 'story-active',
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    nestingDepth: 0,
    resolutionConfidence: 'exact' as const,
    bounds: null,
    worldBounds: { top: 100, left: -540, bottom: 900, right: -60 },
    geometry: { version: '1.0.0' as const, coordinateFrame: 'spread-world' as const, geometryResolution: 'resolved' as const },
  };
  const innerFrame = {
    ...outerFrame,
    frameId: 'tf-verso-inner',
    worldBounds: { top: 200, left: -480, bottom: 400, right: -120 },
  };

  const html = renderToStaticMarkup(
    React.createElement(StructuralSpreadCanvas, {
      activeSpread: facingSpread,
      spreadImages: [bgImage],
      spreadFrames: [outerFrame, innerFrame],
      selectedFrameId: null,
      onSelectFrame: () => {},
      layers: DEFAULT_GEOMETRY_LAYERS,
    })
  );

  // Non-A4 1200x1000 spread -> aspect-ratio 1.2; verso at left:0%, recto at left:50%
  assert.match(html, /aspect-ratio:1\.2/);
  assert.match(html, /data-structural-page="page-verso"[^>]*style="left:0%;top:0%;width:50%;height:100%;z-index:1"/);
  assert.match(html, /data-structural-page="page-recto"[^>]*style="left:50%;top:0%;width:50%;height:100%;z-index:1"/);
  assert.match(html, /Sayfa 2 \(page-verso\)/);
  assert.match(html, /Sayfa 3 \(page-recto\)/);

  // Verso frames normalized into positive percentages without clipping
  assert.match(html, /data-structural-frame="tf-verso-outer"[^>]*style="left:5%;top:10%;width:40%;height:80%;z-index:20"/);
  assert.match(html, /data-structural-frame="tf-verso-inner"[^>]*style="left:10%;top:20%;width:30%;height:20%;z-index:21"/);
  assert.match(html, /data-structural-image="img-bg"[^>]*style="left:0%;top:0%;width:50%;height:100%;z-index:10"/);
});

test('legacy geometry reports explain unavailable positioning and preserve IDs and raw coordinates in the inspector', () => {
  const legacyFrame = { ...report.textFrames[0], frameId: 'legacy-tf', bounds: { top: 11, left: 22, bottom: 333, right: 444 }, rawBounds: undefined, worldBounds: undefined, geometry: undefined };
  const legacyImage = { frameId: 'legacy-image', spreadId: 'spread-syn-1', spreadType: 'document-spread', bounds: undefined, geometricBounds: [5, 6, 70, 80], rawBounds: undefined, worldBounds: undefined, geometry: undefined };
  const spread = report.spreads[0]!;
  const canvas = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, { activeSpread: spread, spreadImages: [legacyImage as never], spreadFrames: [legacyFrame as never], selectedFrameId: null, onSelectFrame: () => {} }));
  assert.match(canvas, /2.*nesne.*konumlandırılamadı|konumlandırılamayan nesne: 2/i);
  assert.doesNotMatch(canvas, /data-structural-frame="legacy-tf"/);
  assert.doesNotMatch(canvas, /data-structural-image="legacy-image"/);
  const inspector = renderToStaticMarkup(React.createElement(StructuralGeometryInspector, { report: { ...report, textFrames: [legacyFrame], imageFrames: [legacyImage] } as never, spreadId: 'spread-syn-1', layers: DEFAULT_GEOMETRY_LAYERS, onToggleLayer: () => {} }));
  assert.match(inspector, /legacy-tf/);
  assert.match(inspector, /legacy-image/);
  assert.match(inspector, /11.*22.*333.*444/);
  assert.match(inspector, /\[5,6,70,80\]/);
  assert.match(inspector, /safe-editable/);
});
