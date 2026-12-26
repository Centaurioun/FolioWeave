import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EditorialComparisonView } from '../src/components/EditorialComparisonView.tsx';
import type { UploadedFileRecord } from '../packages/contracts/src/common.ts';
import type { IdmlInspectionReport } from '../packages/contracts/src/idml.ts';
const file = (kind: 'idml' | 'pdf', id: string): UploadedFileRecord => ({ fileId:id, projectId:'p', originalName:`${id}.${kind}`, sanitizedName:`${id}.${kind}`, kind, mimeType:kind==='pdf'?'application/pdf':'application/zip', sizeBytes:1, sha256:'abc123', uploadedAt:'2026-01-01', status:'parsed', proofKind:kind==='pdf'?'source-proof-pdf':'approximate-idml-preview', isSampleData:true });
test('comparison renders explicit no-IDML and no-PDF states',()=>{ const html=renderToStaticMarkup(React.createElement(EditorialComparisonView,{mode:'comparison',files:[],selectedPdfFileId:'',onSelectPdf:()=>{},children:React.createElement('div',null,'structure')})); assert.match(html,/Görüntülenecek IDML forması bulunamadı/); assert.match(html,/Henüz yüklenmiş bir kaynak PDF/); });
test('one source PDF has identity, provenance, and download fallback',()=>{ const html=renderToStaticMarkup(React.createElement(EditorialComparisonView,{mode:'source-pdf',files:[file('pdf','proof')],selectedPdfFileId:'proof',onSelectPdf:()=>{},children:null})); assert.match(html,/source-proof-pdf/); assert.match(html,/proof\.pdf/); assert.match(html,/SHA-256/); assert.match(html,/PDF dosyasını indir/); });
test('comparison keeps modes distinct and states correspondence unavailable',()=>{ const html=renderToStaticMarkup(React.createElement(EditorialComparisonView,{mode:'comparison',files:[file('idml','layout'),file('pdf','proof')],report:{fileId:'layout',sha256:'abc123'} as IdmlInspectionReport,selectedPdfFileId:'proof',onSelectPdf:()=>{},children:React.createElement('div',null,'IDML pane')})); assert.match(html,/approximate-structural-idml/); assert.match(html,/source-proof-pdf/); assert.match(html,/Sayfa eşleşmesi kullanılamıyor/); assert.match(html,/IDML pane/); });

test('comparison renders the selected spread canvas while standalone modes stay separate', async () => {
  const { StructuralSpreadCanvas } = await import('../src/components/LayoutWorkspaceView.tsx');
  const spread = { spreadId: 'spread-selected', filePath: 'Spreads/Spread_selected.xml', pages: [{ pageId: 'page-1', name: '7', worldBounds: { top: 0, left: 0, bottom: 800, right: 600 } }] };
  const canvas = React.createElement(StructuralSpreadCanvas, { activeSpread: spread as never, spreadImages: [], spreadFrames: [], selectedFrameId: null, onSelectFrame: () => {} });
  const props = { files: [file('idml','layout'), file('pdf','proof')], report: { fileId:'layout', sha256:'abc123' } as IdmlInspectionReport, selectedPdfFileId:'proof', onSelectPdf:()=>{}, children: canvas };
  const comparison = renderToStaticMarkup(React.createElement(EditorialComparisonView,{...props,mode:'comparison'}));
  assert.match(comparison, /spread-selected/);
  assert.match(comparison, /Sayfa 7/);
  assert.match(comparison, /source-proof-pdf/);
  const structuralOnly = renderToStaticMarkup(React.createElement(EditorialComparisonView,{...props,mode:'idml-schematic'}));
  const pdfOnly = renderToStaticMarkup(React.createElement(EditorialComparisonView,{...props,mode:'source-pdf'}));
  assert.match(structuralOnly, /spread-selected/);
  assert.doesNotMatch(structuralOnly, /Kaynak PDF: proof\.pdf/);
  assert.match(pdfOnly, /Kaynak PDF: proof\.pdf/);
  assert.doesNotMatch(pdfOnly, /spread-selected/);
});

test('comparison panes scroll independently and exposes a PDF selector for multiple sources', () => {
  const html = renderToStaticMarkup(React.createElement(EditorialComparisonView, {
    mode: 'comparison', files: [file('idml', 'layout'), file('pdf', 'proof-a'), file('pdf', 'proof-b')],
    report: { fileId: 'layout', sha256: 'abc123' } as IdmlInspectionReport,
    selectedPdfFileId: 'proof-b', onSelectPdf: () => {}, children: React.createElement('div', null, 'Spread canvas'),
  }));
  assert.equal((html.match(/max-h-\[80vh\] overflow-y-auto/g) ?? []).length, 2, 'each comparison pane owns a bounded scroll container');
  assert.match(html, /aria-label="Kaynak PDF dosyası seçin"/);
  assert.match(html, /value="proof-b" selected/);
  assert.match(html, /proof-a\.pdf/);
  assert.match(html, /proof-b\.pdf/);
});

test('PDF embedding fallback reports viewer failure and offers download', () => {
  const html = renderToStaticMarkup(React.createElement(EditorialComparisonView, {
    mode: 'source-pdf', files: [file('pdf', 'proof')], selectedPdfFileId: 'proof', onSelectPdf: () => {}, children: null,
  }));
  assert.match(html, /PDF görüntülenemiyor/);
  assert.match(html, /href="\/api\/files\/proof\/download"/);
});

test('PDF selector change calls onSelectPdf with the chosen file ID', () => {
  let selectedFileId = '';
  const tree = EditorialComparisonView({
    mode: 'comparison', files: [file('idml', 'layout'), file('pdf', 'proof-a'), file('pdf', 'proof-b')],
    report: { fileId: 'layout', sha256: 'abc123' } as IdmlInspectionReport,
    selectedPdfFileId: 'proof-a', onSelectPdf: (fileId) => { selectedFileId = fileId; },
    children: React.createElement('div', null, 'Spread canvas'),
  });
  const findSelect = (node: React.ReactNode): React.ReactElement<{ onChange: (event: { target: { value: string } }) => void }> | undefined => {
    if (!React.isValidElement(node)) return undefined;
    if (node.type === 'select') return node as React.ReactElement<{ onChange: (event: { target: { value: string } }) => void }>;
    const children = (node.props as { children?: React.ReactNode }).children;
    if (Array.isArray(children)) {
      for (const child of children) { const found = findSelect(child); if (found) return found; }
    }
    return findSelect(children);
  };
  const selector = findSelect(tree);
  assert.ok(selector, 'multiple PDFs should render a selector');
  selector.props.onChange({ target: { value: 'proof-b' } });
  assert.equal(selectedFileId, 'proof-b');
});

test('comparison banners emit valid closed Tailwind arbitrary color classes', () => {
  const html = renderToStaticMarkup(React.createElement(EditorialComparisonView, {
    mode: 'comparison',
    files: [file('idml', 'layout'), file('pdf', 'proof')],
    report: { fileId: 'layout', sha256: 'abc123' } as IdmlInspectionReport,
    selectedPdfFileId: 'proof',
    onSelectPdf: () => {},
    children: React.createElement('div', null, 'IDML pane'),
  }));
  assert.match(html, /text-\[#1E3A8A\]/);
  assert.match(html, /text-\[#92400E\]/);
  assert.doesNotMatch(html, /text-\[#1E3A8A(?=["\s])/);
  assert.doesNotMatch(html, /text-\[#92400E(?=["\s])/);
});
