import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createEmptyWorkspaceFileSelection,
  reconcileWorkspaceFileSelection,
  resolveArchiveFileSelection,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import { LayoutWorkspaceView } from '../src/components/LayoutWorkspaceView.tsx';
import type { IdmlInspectionReport, UploadedFileRecord } from '../packages/contracts/src/index.ts';

function makeFile(
  fileId: string,
  kind: UploadedFileRecord['kind'],
  originalName: string,
  projectId = 'proj-a'
): UploadedFileRecord {
  return {
    fileId,
    projectId,
    originalName,
    sanitizedName: originalName,
    kind,
    mimeType: kind === 'pdf' ? 'application/pdf' : 'application/octet-stream',
    sizeBytes: 1024,
    sha256: 'a'.repeat(64),
    uploadedAt: '2026-10-25T00:00:00Z',
    status: kind === 'unsupported' ? 'unsupported' : 'parsed',
    proofKind: kind === 'pdf' ? 'source-proof-pdf' : kind === 'idml' ? 'approximate-idml-preview' : 'none',
    isSampleData: false,
  };
}

function makeReport(fileId: string, spreadId: string, storyId: string): IdmlInspectionReport {
  return {
    fileId,
    fileName: `${fileId}.idml`,
    sha256: 'b'.repeat(64),
    documentFingerprint: `fp-${fileId}`,
    inspectedAt: '2026-10-25T00:00:00Z',
    idmlVersion: null,
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: 1,
      totalUncompressedBytes: 1,
      spreads: 1,
      masterSpreads: 0,
      stories: 1,
      storiesActive: 1,
      storiesOrphan: 0,
      textFrames: 1,
      imageFrames: 0,
      styles: 0,
      links: 0,
      securityWarnings: 0,
    },
    spreads: [
      {
        spreadId,
        filePath: `Spreads/${spreadId}.xml`,
        spreadType: 'document-spread',
        pages: [{ pageId: 'p1', name: '1' }],
        textFrameIds: ['tf-1'],
        imageFrameIds: [],
      },
    ],
    textFrames: [
      {
        frameId: 'tf-1',
        spreadId,
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'p1',
        parentStoryId: storyId,
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        bounds: null,
        rawBounds: null,
        worldBounds: null,
        geometry: undefined,
      },
    ],
    imageFrames: [],
    stories: [
      {
        storyId,
        filePath: `Stories/${storyId}.xml`,
        characterCount: 10,
        wordCount: 2,
        paragraphCount: 1,
        sampleExcerpt: 'Sentetik metin',
        appliedParagraphStyles: [],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['tf-1'],
        referencedOnSpreadIds: [spreadId],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        unsupportedConstructs: [],
      },
    ],
    styles: [],
    findings: [],
  } as unknown as IdmlInspectionReport;
}

test('reconcileWorkspaceFileSelection preserves valid selections and resets stale IDs on project switch', () => {
  const projectAFiles = [
    makeFile('idml-a1', 'idml', 'a1.idml', 'proj-a'),
    makeFile('idml-a2', 'idml', 'a2.idml', 'proj-a'),
    makeFile('pdf-a1', 'pdf', 'a1.pdf', 'proj-a'),
    makeFile('pdf-a2', 'pdf', 'a2.pdf', 'proj-a'),
    makeFile('docx-a1', 'docx', 'a1.docx', 'proj-a'),
  ];

  // Valid selections in the same project are preserved
  assert.deepEqual(
    reconcileWorkspaceFileSelection(projectAFiles, {
      selectedFileId: 'idml-a2',
      selectedIdmlFileId: 'idml-a2',
      selectedPdfFileId: 'pdf-a2',
    }),
    {
      selectedFileId: 'idml-a2',
      selectedIdmlFileId: 'idml-a2',
      selectedPdfFileId: 'pdf-a2',
    }
  );

  // Switching to Project B with a single IDML and no PDFs reconciles to Project B's IDML and clears PDF
  const projectBFiles = [makeFile('idml-b1', 'idml', 'b1.idml', 'proj-b')];
  assert.deepEqual(
    reconcileWorkspaceFileSelection(projectBFiles, {
      selectedFileId: 'idml-a2',
      selectedIdmlFileId: 'idml-a2',
      selectedPdfFileId: 'pdf-a2',
    }),
    {
      selectedFileId: 'idml-b1',
      selectedIdmlFileId: 'idml-b1',
      selectedPdfFileId: '',
    }
  );

  // Empty project clears all selections
  assert.deepEqual(
    reconcileWorkspaceFileSelection([], {
      selectedFileId: 'idml-b1',
      selectedIdmlFileId: 'idml-b1',
      selectedPdfFileId: 'pdf-a2',
    }),
    createEmptyWorkspaceFileSelection()
  );
});

test('resolveArchiveFileSelection syncs IDML and PDF selections without clobbering on unsupported files', () => {
  const files = [
    makeFile('idml-1', 'idml', 'issue.idml'),
    makeFile('pdf-1', 'pdf', 'proof-1.pdf'),
    makeFile('pdf-2', 'pdf', 'proof-2.pdf'),
    makeFile('unsup-1', 'unsupported', 'legacy.indd'),
  ];

  const initial = {
    selectedFileId: 'idml-1',
    selectedIdmlFileId: 'idml-1',
    selectedPdfFileId: 'pdf-1',
  };

  // Selecting a PDF updates selectedFileId and selectedPdfFileId while keeping selectedIdmlFileId
  const afterPdf = resolveArchiveFileSelection(files, 'pdf-2', initial);
  assert.deepEqual(afterPdf, {
    selectedFileId: 'pdf-2',
    selectedIdmlFileId: 'idml-1',
    selectedPdfFileId: 'pdf-2',
  });

  // Selecting an unsupported file updates selectedFileId without overwriting valid IDML or PDF selections
  const afterUnsupported = resolveArchiveFileSelection(files, 'unsup-1', afterPdf);
  assert.deepEqual(afterUnsupported, {
    selectedFileId: 'unsup-1',
    selectedIdmlFileId: 'idml-1',
    selectedPdfFileId: 'pdf-2',
  });
});

test('LayoutWorkspaceView falls back to active project IDML when passed a stale selectedIdmlFileId', () => {
  const projectBIdml = makeFile('idml-b1', 'idml', 'project-b-layout.idml', 'proj-b');
  const html = renderToStaticMarkup(
    React.createElement(LayoutWorkspaceView, {
      projectId: 'proj-b',
      files: [projectBIdml],
      idmlReports: { 'idml-b1': makeReport('idml-b1', 'spread-b1', 'story-b1') },
      articles: [],
      selectedIdmlFileId: 'stale-idml-from-proj-a',
      selectedPdfFileId: 'stale-pdf-from-proj-a',
      onValidateOperation: async () => ({ valid: false }),
      onRequestAISuggestion: async () => {},
      aiAvailable: false,
      isBusy: false,
    })
  );

  assert.match(html, /Forma spread-b1/);
  assert.match(html, /Story Self=&quot;story-b1&quot;/);
  assert.match(html, /project-b-layout\.idml/);
  assert.doesNotMatch(html, /Görüntülenecek IDML forması bulunamadı/);
});
