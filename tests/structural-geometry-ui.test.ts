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

test('facing-page spreads with negative verso X compute dynamic padded viewBox without synthetic margin rects', () => {
  const facingSpread = {
    spreadId: 'spread-facing-1',
    filePath: 'Spreads/Spread_facing.xml',
    spreadType: 'document-spread' as const,
    pages: [
      { pageId: 'page-verso', name: '2', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: -595.28, bottom: 841.89, right: 0 } },
      { pageId: 'page-recto', name: '3', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: 0, bottom: 841.89, right: 595.28 } },
    ],
  };
  const versoFrame = {
    ...report.textFrames[0],
    frameId: 'tf-verso',
    spreadId: 'spread-facing-1',
    pageId: 'page-verso',
    worldBounds: { top: 72, left: -540, bottom: 720, right: -56 },
  };
  const html = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, {
    activeSpread: facingSpread as never,
    spreadImages: [],
    spreadFrames: [versoFrame as never],
    selectedFrameId: 'tf-verso',
    onSelectFrame: () => {},
    layers: DEFAULT_GEOMETRY_LAYERS,
    findings: [],
  }));

  const viewBoxMatch = html.match(/id="structural-spread-canvas"[^>]*viewBox="([^"]+)"/);
  assert.ok(viewBoxMatch, 'SVG should emit a computed viewBox');
  assert.notEqual(viewBoxMatch[1], '-20 -20 1240 940');
  const [vbX, vbY, vbW, vbH] = viewBoxMatch[1].split(' ').map(Number);
  assert.ok(vbX < -595.28, `expected viewBox X (${vbX}) to include negative verso coordinate with padding`);
  assert.ok(vbY < 0, `expected viewBox Y (${vbY}) to have top padding`);
  assert.ok(vbX + vbW > 595.28, `expected viewBox right (${vbX + vbW}) to include recto edge with padding`);
  assert.ok(vbY + vbH > 841.89, `expected viewBox bottom (${vbY + vbH}) to include bottom edge with padding`);
  // Ensure synthetic 48pt/60pt margin guide rectangles are gone
  assert.doesNotMatch(html, /stroke-dasharray="6 4"/);
  assert.match(html, /tf-verso/);
});

test('non-A4 spreads scale proportionally and render legends and findings in a semantic HTML footer outside SVG', () => {
  const compactSpread = {
    spreadId: 'spread-compact',
    filePath: 'Spreads/Spread_compact.xml',
    spreadType: 'document-spread' as const,
    pages: [
      { pageId: 'page-c1', name: '1', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: 0, bottom: 420, right: 300 } },
    ],
  };
  const tabloidSpread = {
    spreadId: 'spread-tabloid',
    filePath: 'Spreads/Spread_tabloid.xml',
    spreadType: 'document-spread' as const,
    pages: [
      { pageId: 'page-t1', name: '1', appliedMaster: null, geometricBounds: null, rawBounds: null, worldBounds: { top: 0, left: 0, bottom: 1224, right: 1584 } },
    ],
  };
  const tabloidFrame = {
    ...report.textFrames[0],
    frameId: 'tf-tabloid',
    spreadId: 'spread-tabloid',
    worldBounds: { top: 60, left: 60, bottom: 1100, right: 1480 },
  };
  const tabloidFinding = {
    findingId: 'finding-tabloid',
    severity: 'warning' as const,
    code: 'AMBIGUOUS_RESOLUTION' as const,
    message: 'Tall spread check',
    targetId: 'tf-tabloid',
    filePath: 'Spreads/Spread_tabloid.xml',
  };

  const compactHtml = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, {
    activeSpread: compactSpread as never,
    spreadImages: [],
    spreadFrames: [],
    selectedFrameId: null,
    onSelectFrame: () => {},
  }));
  const tabloidHtml = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, {
    activeSpread: tabloidSpread as never,
    spreadImages: [],
    spreadFrames: [tabloidFrame as never],
    selectedFrameId: null,
    onSelectFrame: () => {},
    findings: [tabloidFinding],
  }));

  const compactFontMatch = compactHtml.match(/font-size="([0-9.]+)"/);
  const tabloidFontMatch = tabloidHtml.match(/font-size="([0-9.]+)"/);
  assert.ok(compactFontMatch && tabloidFontMatch);
  assert.ok(Number(tabloidFontMatch[1]) > Number(compactFontMatch[1]), 'larger spreads should scale font size above compact spreads');

  const svgCloseIdx = tabloidHtml.indexOf('</svg>');
  const footerIdx = tabloidHtml.indexOf('<footer');
  assert.ok(svgCloseIdx > 0 && footerIdx > svgCloseIdx, 'legends and findings should render in an HTML footer after </svg>');
  const svgPart = tabloidHtml.slice(0, svgCloseIdx);
  const footerPart = tabloidHtml.slice(footerIdx);
  assert.doesNotMatch(svgPart, /Coordinate evidence legend/);
  assert.doesNotMatch(svgPart, /Ambiguous geometry notice/);
  assert.doesNotMatch(svgPart, /Finding warning: AMBIGUOUS_RESOLUTION/);
  assert.match(footerPart, /Coordinate evidence legend/);
  assert.match(footerPart, /Ambiguous geometry notice/);
  assert.match(footerPart, /Finding warning: AMBIGUOUS_RESOLUTION/);
});

test('interactive text frame groups expose keyboard accessibility attributes and activate on Enter and Space', () => {
  const spread = report.spreads[0]!;
  const frames = report.textFrames.filter((frame) => frame.spreadId === spread.spreadId);
  const html = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, {
    activeSpread: spread,
    spreadImages: [],
    spreadFrames: frames,
    selectedFrameId: 'tf-resolved',
    onSelectFrame: () => {},
    layers: DEFAULT_GEOMETRY_LAYERS,
    findings: [],
  }));

  assert.match(html, /<g[^>]*tabindex="0"[^>]*role="button"[^>]*aria-pressed="true"[^>]*aria-label="[^"]*tf-resolved[^"]*"/);
  assert.match(html, /focus-visible:outline/);

  const selections: Array<{ frameId: string; storyId?: string | null }> = [];
  const tree = StructuralSpreadCanvas({
    activeSpread: spread,
    spreadImages: [],
    spreadFrames: frames,
    selectedFrameId: null,
    onSelectFrame: (frameId, storyId) => {
      selections.push({ frameId, storyId });
    },
    layers: DEFAULT_GEOMETRY_LAYERS,
    findings: [],
  });

  type InteractiveGroup = React.ReactElement<{
    role?: string;
    tabIndex?: number;
    onKeyDown?: (event: { key: string; preventDefault: () => void }) => void;
  }>;

  const findInteractiveGroup = (node: React.ReactNode): InteractiveGroup | undefined => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findInteractiveGroup(child);
        if (found) return found;
      }
      return undefined;
    }
    if (!React.isValidElement(node)) return undefined;
    const props = node.props as { role?: string; tabIndex?: number; children?: React.ReactNode };
    if (node.type === 'g' && props.role === 'button' && props.tabIndex === 0) {
      return node as InteractiveGroup;
    }
    return findInteractiveGroup(props.children);
  };

  const frameGroup = findInteractiveGroup(tree);
  assert.ok(frameGroup && typeof frameGroup.props.onKeyDown === 'function', 'interactive text frame <g> should define onKeyDown');

  let enterPrevented = false;
  frameGroup.props.onKeyDown({ key: 'Enter', preventDefault: () => { enterPrevented = true; } });
  assert.equal(enterPrevented, true);

  let spacePrevented = false;
  frameGroup.props.onKeyDown({ key: ' ', preventDefault: () => { spacePrevented = true; } });
  assert.equal(spacePrevented, true);

  let escapePrevented = false;
  frameGroup.props.onKeyDown({ key: 'Escape', preventDefault: () => { escapePrevented = true; } });
  assert.equal(escapePrevented, false);

  assert.deepEqual(selections, [
    { frameId: 'tf-resolved', storyId: 'story-active' },
    { frameId: 'tf-resolved', storyId: 'story-active' },
  ]);
});

test('mixed spreads fit only visible measured rectangles and explain the missing page outside the SVG', () => {
  const spread = report.spreads[0]!;
  const verso = { ...spread.pages[0]!, worldBounds: { top: 0, left: -600, bottom: 800, right: 0 } };
  const missing = { ...spread.pages[1]!, worldBounds: null };
  const frame = report.textFrames[0]!;
  const visible = { ...frame, worldBounds: { top: -40, left: -690, bottom: 300, right: -150 } };
  const hidden = { ...frame, frameId: 'hidden-text', isVisible: false, worldBounds: { top: 0, left: 9000, bottom: 500, right: 9500 } };
  const image = { ...frame, frameId: 'visible-image', linkedResourceUri: null, worldBounds: { top: 400, left: -300, bottom: 860, right: 40 } };
  const html = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, {
    activeSpread: { ...spread, pages: [verso, missing] },
    spreadFrames: [visible, hidden],
    spreadImages: [image, { ...hidden, frameId: 'hidden-image', linkedResourceUri: null }],
    selectedFrameId: hidden.frameId,
    onSelectFrame: () => {},
  }));
  const [svg, footer] = html.split('</svg>');
  assert.match(svg, /yaklaşık yapısal IDML şeması/);
  assert.match(svg, /tf-resolved/);
  assert.match(svg, /visible-image/);
  assert.doesNotMatch(svg, /hidden-text|hidden-image|page-2/);
  assert.equal(svg.match(/role="button"/g)?.length, 1);
  assert.match(footer, /Sayfa 2 \(page-2\).*çizilemedi/);
  const viewBox = svg.match(/viewBox="([^"]+)"/);
  assert.ok(viewBox);
  const [x, y, width, height] = viewBox[1].split(' ').map(Number);
  assert.ok(width < 900, 'off-spread hidden objects must not shrink the measured preview');
  const rectangles = Array.from(svg.matchAll(/<rect x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/g));
  assert.equal(rectangles.length, 3);
  for (const rect of rectangles) {
    const [left, top, w, h] = rect.slice(1).map(Number);
    assert.ok(x < left && left + w < x + width);
    assert.ok(y < top && top + h < y + height);
  }
});

test('unresolved page transforms and invalid frame geometry do not create synthetic placements', () => {
  const spread = report.spreads[0]!;
  const page = spread.pages[0]!;
  const frame = report.textFrames[0]!;
  const raw = { ...frame, geometry: { ...frame.geometry!, coordinateFrame: 'raw-object' as const } };
  const empty = { ...frame, worldBounds: { top: 20, left: 12, bottom: 20, right: 100 } };
  const html = renderToStaticMarkup(React.createElement(StructuralSpreadCanvas, {
    activeSpread: {
      ...spread,
      pages: [
        { ...page, coordinateFrame: 'raw-object', geometricBounds: page.worldBounds!, worldBounds: null },
        { ...spread.pages[1]!, worldBounds: null },
      ],
    },
    spreadFrames: [raw, { ...empty, frameId: 'empty' }],
    spreadImages: [{ ...raw, frameId: 'raw-image', linkedResourceUri: null }],
    selectedFrameId: null,
    onSelectFrame: () => {},
  }));
  const [svg, footer] = html.split('</svg>');
  assert.doesNotMatch(svg, /<rect|role="button"|NaN|Infinity/);
  assert.match(footer, /Sayfa 1 \(page-1\).*çizilemedi/);
  assert.match(footer, /Sayfa 2 \(page-2\).*çizilemedi/);
});
