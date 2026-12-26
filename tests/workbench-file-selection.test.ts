import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createEmptyWorkspaceFileSelection,
  createWorkspaceSessionController,
  reconcileWorkspaceFileSelection,
  resolveArchiveFileSelection,
  workspaceSnapshotForProject,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import { LayoutWorkspaceView } from '../src/components/LayoutWorkspaceView.tsx';
import type { IdmlInspectionReport, UploadedFileRecord } from '../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../src/lib/api.ts';
import { api } from '../src/lib/api.ts';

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
      onStartAIConsent: async () => {},
      onConfirmAIConsent: async () => {},
      onCancelAIConsent: () => {},
      onAcceptAIProposal: async () => {},
      onDismissAIProposal: async () => {},
      aiProposalAuditLog: [],
      activeAIConsent: null,
      aiNoMatchByArticleId: {},
      aiAvailable: false,
      isBusy: false,
    })
  );

  assert.match(html, /Forma spread-b1/);
  assert.match(html, /Story Self=&quot;story-b1&quot;/);
  assert.match(html, /project-b-layout\.idml/);
  assert.doesNotMatch(html, /Görüntülenecek IDML forması bulunamadı/);
});

test('createWorkspaceSessionController isolates delayed operations across A -> B and A -> B -> A transitions', () => {
  const busyEvents: boolean[] = [];
  const controller = createWorkspaceSessionController('proj-a', (busy) => busyEvents.push(busy));

  const sessionA1 = controller.getCurrentSession();
  assert.equal(sessionA1.projectId, 'proj-a');

  // Start an upload operation in first session of Project A
  const uploadA1 = controller.beginOperation({ trackBusy: true });
  assert.equal(uploadA1.isCurrent(), true);
  assert.equal(controller.isBusy(), true);

  // Switch to Project B: clears old session busy ownership and invalidates uploadA1
  const sessionB = controller.activateProject('proj-b');
  assert.equal(sessionB.projectId, 'proj-b');
  assert.notEqual(sessionB.sessionId, sessionA1.sessionId);
  assert.equal(uploadA1.isCurrent(), false);
  assert.equal(controller.isBusy(), false);

  // Start a snapshot refresh in Project B
  const refreshB = controller.beginSnapshotRefresh('proj-b');
  assert.ok(refreshB);
  assert.equal(refreshB.isCurrent(), true);
  assert.equal(controller.isBusy(), true);

  // Delayed uploadA1 finishes while refreshB is still in flight:
  // must NOT be allowed to start a refresh for A, and must NOT clear B's busy state
  assert.equal(controller.beginSnapshotRefresh('proj-a', { boundSession: uploadA1.session }), null);
  uploadA1.finish();
  assert.equal(controller.isBusy(), true);
  assert.equal(refreshB.isCurrent(), true);

  // Completing refreshB clears busy cleanly
  refreshB.finish();
  assert.equal(controller.isBusy(), false);

  // Navigate back to Project A (A -> B -> A): new sessionId distinguishes A2 from A1
  const sessionA2 = controller.activateProject('proj-a');
  assert.equal(sessionA2.projectId, 'proj-a');
  assert.notEqual(sessionA2.sessionId, sessionA1.sessionId);
  assert.equal(uploadA1.isCurrent(), false);
  assert.equal(controller.isSessionCurrent(sessionA1), false);
  assert.equal(controller.isSessionCurrent(sessionA2), true);
  assert.equal(controller.beginSnapshotRefresh('proj-a', { boundSession: sessionA1 }), null);

  // A legitimate operation in A2 remains authoritative and tracks busy accurately
  const refreshA2 = controller.beginSnapshotRefresh('proj-a', { boundSession: sessionA2 });
  assert.ok(refreshA2);
  assert.equal(refreshA2.isCurrent(), true);
  assert.equal(controller.isBusy(), true);
  refreshA2.finish();
  assert.equal(controller.isBusy(), false);
  assert.deepEqual(busyEvents, [true, false, true, false, true, false]);
});

test('createWorkspaceSessionController handles overlapping busy operations and supersedes older snapshot refreshes in the same session', () => {
  const controller = createWorkspaceSessionController('proj-a');

  const op1 = controller.beginOperation({ trackBusy: true });
  const refresh1 = controller.beginSnapshotRefresh('proj-a', { boundSession: op1.session });
  assert.ok(refresh1);
  assert.equal(refresh1.isCurrent(), true);
  assert.equal(controller.isBusy(), true);

  // A newer refresh in the same session supersedes refresh1
  const refresh2 = controller.beginSnapshotRefresh('proj-a', { boundSession: op1.session });
  assert.ok(refresh2);
  assert.equal(refresh1.isCurrent(), false);
  assert.equal(refresh2.isCurrent(), true);

  // Finishing refresh1 does not clear busy while op1 and refresh2 are still active
  refresh1.finish();
  assert.equal(controller.isBusy(), true);

  refresh2.finish();
  assert.equal(controller.isBusy(), true);

  op1.finish();
  assert.equal(controller.isBusy(), false);
});

test('workspace snapshot ownership hides retained project data immediately after a project switch', () => {
  const projectASnapshot = { project: { projectId: 'proj-a' } } as WorkspaceSnapshot;
  assert.equal(workspaceSnapshotForProject(projectASnapshot, 'proj-a'), projectASnapshot);
  assert.equal(workspaceSnapshotForProject(projectASnapshot, 'proj-b'), null);
  assert.equal(workspaceSnapshotForProject(null, 'proj-b'), null);
});

test('snapshot and project-list reads forward the owning session AbortSignal', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const receivedSignals: Array<AbortSignal | null | undefined> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    receivedSignals.push(init?.signal);
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    await api.getHealth(controller.signal);
    await api.listProjects(controller.signal);
    await api.getProjectSnapshot('proj-a', controller.signal);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(receivedSignals, [controller.signal, controller.signal, controller.signal]);
});
