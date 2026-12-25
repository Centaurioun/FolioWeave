import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { EditorialComparisonView } from '../src/components/EditorialComparisonView.tsx';
import { DEFAULT_GEOMETRY_LAYERS, StructuralGeometryInspector } from '../src/components/StructuralGeometryInspector.tsx';
import App from '../src/App.tsx';
import type { UploadedFileRecord } from '../packages/contracts/src/common.ts';
import type { IdmlInspectionReport } from '../packages/contracts/src/idml.ts';

const pdf: UploadedFileRecord = {
  fileId: 'proof-very-long-identifier-'.padEnd(88, 'p'), projectId: 'synthetic',
  originalName: 'very-long-proof-filename-without-spaces-'.padEnd(90, 'x') + '.pdf',
  sanitizedName: 'proof.pdf', kind: 'pdf', mimeType: 'application/pdf', sizeBytes: 12,
  sha256: 'a'.repeat(64), uploadedAt: '2026-10-25', status: 'parsed', proofKind: 'source-proof-pdf', isSampleData: true,
};

test('comparison panes retain accessible landmark names and wrap long source identities', () => {
  const html = renderToStaticMarkup(React.createElement(EditorialComparisonView, {
    mode: 'comparison', files: [pdf], selectedPdfFileId: pdf.fileId, onSelectPdf: () => {},
    children: React.createElement('div', null, 'Synthetic spread'),
  }));
  assert.match(html, /aria-label="Yaklaşık yapısal IDML önizlemesi"/);
  assert.match(html, /aria-label="Kaynak PDF provası"/);
  assert.match(html, /overflow-wrap:anywhere|break-all/);
  assert.match(html, /PDF görüntülenemiyor/);
  assert.match(html, /very-long-proof-filename-without-spaces/);
});

test('geometry layer controls describe their scope and selection remains semantically named', () => {
  const report = {
    fileId: 'synthetic', spreads: [{ spreadId: 'spread-1', pages: [], textFrameIds: [], imageFrameIds: [] }],
    textFrames: [{ frameId: 'text-frame-long-id-'.padEnd(90, 't'), spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, parentStoryId: null, bounds: null, rawBounds: null, worldBounds: null, geometry: null }],
    imageFrames: [], stories: [], findings: [],
  } as unknown as IdmlInspectionReport;
  const html = renderToStaticMarkup(React.createElement(StructuralGeometryInspector, {
    report, spreadId: 'spread-1', layers: DEFAULT_GEOMETRY_LAYERS, onToggleLayer: () => {},
  }));
  assert.match(html, /id="geometry-layers-help"/);
  assert.match(html, /aria-describedby="geometry-layers-help"/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /<button[^>]*aria-describedby="geometry-object-help"[^>]*>[\s\S]*<strong>Text · text-frame-long-id-/);
  assert.match(html, /overflow-wrap:anywhere|break-all/);
});

test('global keyboard focus indicator is defined in the shared base styles', () => {
  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
  assert.match(css, /:focus-visible\s*\{/);
  assert.match(css, /outline:\s*2px solid #9A3412/);
  assert.match(css, /outline-offset:\s*2px/);
});

test('first keyboard bypass link targets a focusable main workspace', () => {
  const html = renderToStaticMarkup(React.createElement(App));
  assert.match(html, /^<div[^>]*><a[^>]*href="#main-content"[^>]*focus:translate-y-0[^>]*>Ana içeriğe geç<\/a>/);
  assert.match(html, /<main[^>]*id="main-content"[^>]*tabindex="-1"/);
});
