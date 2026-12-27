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

test('layer settings change SVG evidence and omit raw-object geometry from the spatial canvas', () => {
  const spread = report.spreads[0]!;
  const base = { activeSpread: spread, spreadImages: [], spreadFrames: report.textFrames.filter((frame) => frame.spreadId === spread.spreadId), selectedFrameId: null, onSelectFrame: () => {}, findings: report.findings };
  const full = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, { ...base, layers: DEFAULT_GEOMETRY_LAYERS }));
  assert.match(full, /tf-resolved/);
  assert.match(full, /Raw object coordinates are listed in inspector/);
  assert.match(full, /warning: AMBIGUOUS_RESOLUTION/);
  const hidden = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, { ...base, layers: { ...DEFAULT_GEOMETRY_LAYERS, text: false, identity: false, raw: false, findings: false, pages: false } }));
  assert.doesNotMatch(hidden, /tf-resolved/);
  assert.doesNotMatch(hidden, /warning: AMBIGUOUS_RESOLUTION/);
  assert.doesNotMatch(hidden, /Raw object coordinates are listed in inspector/);
  assert.match(full, /raw-object geometry from the spatial canvas|Raw object coordinates are listed/);
});

test('legacy geometry reports explain unavailable positioning and preserve IDs and raw coordinates in the inspector', () => {
  const legacyFrame = { ...report.textFrames[0], frameId: 'legacy-tf', bounds: { top: 11, left: 22, bottom: 333, right: 444 }, rawBounds: undefined, worldBounds: undefined, geometry: undefined };
  const legacyImage = { frameId: 'legacy-image', spreadId: 'spread-syn-1', spreadType: 'document-spread', bounds: undefined, geometricBounds: [5, 6, 70, 80], rawBounds: undefined, worldBounds: undefined, geometry: undefined };
  const spread = report.spreads[0]!;
  const canvas = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, { activeSpread: spread, spreadImages: [legacyImage as never], spreadFrames: [legacyFrame as never], selectedFrameId: null, onSelectFrame: () => {} }));
  assert.match(canvas, /2.*nesne.*konumlandırılamadı|konumlandırılamayan nesne: 2/i);
  assert.doesNotMatch(canvas, /<rect[^>]*x="22"[^>]*y="11"/);
  const inspector = renderToStaticMarkup(React.createElement(StructuralGeometryInspector, { report: { ...report, textFrames: [legacyFrame], imageFrames: [legacyImage] } as never, spreadId: 'spread-syn-1', layers: DEFAULT_GEOMETRY_LAYERS, onToggleLayer: () => {} }));
  assert.match(inspector, /legacy-tf/);
  assert.match(inspector, /legacy-image/);
  assert.match(inspector, /11.*22.*333.*444/);
  assert.match(inspector, /\[5,6,70,80\]/);
  assert.match(inspector, /safe-editable/);
});

test('StructuralSpreadCanvas computes dynamic negative-X viewBox, renders real margins only when measured, and moves legends to HTML footer', () => {
  const facingSpread = {
    spreadId: 'spread-facing-verso',
    filePath: 'Spreads/Spread_facing.xml',
    spreadType: 'document-spread' as const,
    pageCount: 2,
    pages: [
      {
        pageId: 'page-verso',
        name: '2',
        appliedMaster: null,
        geometricBounds: { top: 0, left: 0, bottom: 920, right: 612 },
        rawBounds: { top: 0, left: 0, bottom: 920, right: 612 },
        worldBounds: { top: 0, left: -612, bottom: 920, right: 0 },
        marginsPt: { top: 36, bottom: 54, left: 40, right: 30, columnCount: 2, columnGutter: 12 },
      },
      {
        pageId: 'page-recto',
        name: '3',
        appliedMaster: null,
        geometricBounds: { top: 0, left: 0, bottom: 920, right: 612 },
        rawBounds: { top: 0, left: 0, bottom: 920, right: 612 },
        worldBounds: { top: 0, left: 0, bottom: 920, right: 612 },
      },
    ],
    textFrameIds: ['tf-verso'],
    imageFrameIds: [],
  };

  const versoFrame = {
    ...report.textFrames[0]!,
    frameId: 'tf-verso',
    spreadId: 'spread-facing-verso',
    pageId: 'page-verso',
    worldBounds: { top: 40, left: -572, bottom: 260, right: -30 },
  };

  const html = renderToStaticMarkup(
    React.createElement(StructuralSpreadCanvas, {
      activeSpread: facingSpread,
      spreadImages: [],
      spreadFrames: [versoFrame],
      selectedFrameId: 'tf-verso',
      onSelectFrame: () => {},
      layers: DEFAULT_GEOMETRY_LAYERS,
      findings: [
        {
          findingId: 'f-verso',
          severity: 'warning',
          code: 'AMBIGUOUS_RESOLUTION',
          message: 'Test finding',
          targetId: 'tf-verso',
          filePath: 'Spreads/Spread_facing.xml',
        },
      ],
    })
  );

  // Dynamic viewBox covers negative X verso coordinates and tall 920pt page without hardcoded A4 bounds
  const viewBoxMatch = html.match(/id="structural-spread-canvas"[^>]*viewBox="([^"]+)"/);
  assert.ok(viewBoxMatch, 'SVG should have a viewBox attribute');
  const [vx, vy, vw, vh] = viewBoxMatch[1]!.split(' ').map(Number);
  assert.ok(vx < -612, `viewBox x (${vx}) must include negative verso left (-612) plus padding`);
  assert.ok(vy < 0, `viewBox y (${vy}) must include top padding`);
  assert.ok(vw > 1224, `viewBox width (${vw}) must span full 1224pt facing spread plus padding`);
  assert.ok(vh > 920, `viewBox height (${vh}) must span tall 920pt spread plus padding`);
  assert.notEqual(viewBoxMatch[1], '-20 -20 1240 940');

  // Margin guide rendered ONLY for page-verso (measured marginsPt), NOT for page-recto (no marginsPt)
  assert.match(html, /data-margin-guide="page-verso"/);
  assert.match(html, /data-margin-guide="page-verso"[^>]*x="-572"[^>]*y="36"[^>]*width="542"[^>]*height="830"/);
  assert.doesNotMatch(html, /data-margin-guide="page-recto"/);
  // Zero fabricated 48pt / 60pt margin guides on page-recto (x="48" y="60")
  assert.doesNotMatch(html, /<rect[^>]*x="48"[^>]*y="60"/);

  // Zoom controls toolbar is rendered above #structural-spread-canvas
  assert.match(html, /role="toolbar"/);
  assert.match(html, /aria-label="Formayı uzaklaştır"/);
  assert.match(html, /aria-label="Formaya sığdır"/);
  assert.match(html, /aria-label="Formayı yakınlaştır"/);
  assert.match(html, /Yakınlaştırma: 100%/);
  assert.ok(html.indexOf('role="toolbar"') < html.indexOf('id="structural-spread-canvas"'));

  // Legends and findings are rendered in the HTML footer outside </svg>, not at fixed y="828..890" inside SVG
  const svgEndIndex = html.indexOf('</svg>');
  const footerIndex = html.indexOf('data-testid="structural-spread-footer"');
  assert.ok(svgEndIndex > 0 && footerIndex > svgEndIndex, 'footer must appear after </svg>');
  const svgMarkup = html.slice(0, svgEndIndex);
  const footerMarkup = html.slice(footerIndex);
  assert.doesNotMatch(svgMarkup, /Coordinate evidence legend/);
  assert.doesNotMatch(svgMarkup, /Ambiguous geometry notice/);
  assert.match(footerMarkup, /Raw object coordinates are listed in inspector/);
  assert.match(footerMarkup, /Ambiguous raw-object bounds remain in inspector/);
  assert.match(footerMarkup, /Finding warning: AMBIGUOUS_RESOLUTION/);

  // Interactive TextFrame <g> exposes keyboard accessibility attributes and focus styling
  assert.match(html, /<g[^>]*tabindex="0"[^>]*role="button"[^>]*aria-pressed="true"[^>]*aria-label="TextFrame: tf-verso/);
  assert.match(html, /focus-visible:outline-2/);
});

test('StructuralSpreadCanvas TextFrame keyboard handler activates on Enter and Space and ignores other keys', async () => {
  const { handleStructuralFrameKeyDown } = await import('../src/components/LayoutWorkspaceView.tsx');
  let selectedCount = 0;
  let preventedCount = 0;

  assert.equal(
    handleStructuralFrameKeyDown(
      { key: 'Enter', preventDefault: () => { preventedCount += 1; } },
      () => { selectedCount += 1; }
    ),
    true
  );
  assert.equal(
    handleStructuralFrameKeyDown(
      { key: ' ', preventDefault: () => { preventedCount += 1; } },
      () => { selectedCount += 1; }
    ),
    true
  );
  assert.equal(
    handleStructuralFrameKeyDown(
      { key: 'Escape', preventDefault: () => { preventedCount += 1; } },
      () => { selectedCount += 1; }
    ),
    false
  );
  assert.equal(selectedCount, 2);
  assert.equal(preventedCount, 2);
});
