import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildProductionSteps,
  createWorkspaceSessionController,
  loadSessionSafeIdmlReportDetail,
  makeDetailCacheKey,
  pruneDetailCacheForProject,
  resolveRequiredDetailTargets,
  upsertBoundedDetailCache,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import { IdmlInspectorView } from '../src/components/IdmlInspectorView.tsx';
import { ManuscriptLibraryView } from '../src/components/ManuscriptLibraryView.tsx';
import { DesignDnaView, QualityControlView } from '../src/components/DesignDnaAndQualityViews.tsx';
import { IssuePlannerView } from '../src/components/IssuePlannerView.tsx';
import {
  SCHEMA_VERSION,
  type ArticleSummary,
  type IdmlInspectionReport,
  type IdmlInspectionReportSummary,
  type StructuredArticle,
  type WorkspaceSummary,
} from '../packages/contracts/src/index.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function makeSummaryFixture(overrides?: { articleSha?: string; idmlSha?: string }): WorkspaceSummary {
  const articleSha = overrides?.articleSha ?? 'a'.repeat(64);
  const idmlSha = overrides?.idmlSha ?? 'b'.repeat(64);
  const articleSummary: ArticleSummary = {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    sourceFileId: 'file-docx-1',
    sourceFileName: 'essay.docx',
    sourceSha256: articleSha,
    importedAt: '2026-10-25T00:00:00Z',
    editorialType: 'essay',
    title: 'Anadolu Tipografi İncelemesi',
    bylineCandidate: 'Ayşe Yılmaz',
    subtitleCandidate: null,
    images: [],
    lossAccounting: {
      totalSourceBlocks: 8,
      preservedBlocks: 8,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 2400,
      totalWordsExtracted: 350,
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: false,
    isSampleData: false,
    segmentCount: 8,
    segmentRoles: ['body', 'headline'],
  };

  const reportSummary: IdmlInspectionReportSummary = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'file-idml-1',
    fileName: 'issue-49.idml',
    sha256: idmlSha,
    documentFingerprint: 'fp-issue-49',
    inspectedAt: '2026-10-25T00:00:00Z',
    idmlVersion: '19.0',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: 12,
      totalUncompressedBytes: 40960,
      spreads: 4,
      masterSpreads: 1,
      pages: 8,
      storiesTotal: 3,
      storiesActive: 2,
      storiesOrphan: 1,
      storiesMasterOnly: 0,
      textFrames: 4,
      imageFrames: 2,
      nestedGroupFrames: 0,
      paragraphStyles: 4,
      characterStyles: 1,
      objectStyles: 1,
      swatches: 3,
    },
    styles: [],
    swatches: ['Black', 'Paper'],
    fonts: ['Fraunces'],
    findings: [
      {
        findingId: 'f-1',
        severity: 'warning',
        code: 'ORPHAN_STORY',
        message: 'Yetim öykü tespit edildi',
        targetId: 'uc29',
      },
    ],
    isSampleData: false,
  };

  return {
    project: {
      projectId: 'proj-1',
      name: 'Sayı 49',
      publicationTitle: 'Mizan & Bellek',
      createdAt: '2026-10-25T00:00:00Z',
      isSampleData: false,
    },
    files: [
      {
        fileId: 'file-idml-1',
        projectId: 'proj-1',
        originalName: 'issue-49.idml',
        sanitizedName: 'issue-49.idml',
        kind: 'idml',
        mimeType: 'application/vnd.adobe.indesign-idml-package',
        sizeBytes: 20480,
        sha256: idmlSha,
        uploadedAt: '2026-10-25T00:00:00Z',
        status: 'parsed',
        proofKind: 'approximate-structural-idml',
        isSampleData: false,
      },
      {
        fileId: 'file-docx-1',
        projectId: 'proj-1',
        originalName: 'essay.docx',
        sanitizedName: 'essay.docx',
        kind: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 8192,
        sha256: articleSha,
        uploadedAt: '2026-10-25T00:00:00Z',
        status: 'parsed',
        proofKind: 'none',
        isSampleData: false,
      },
    ],
    idmlReports: { 'file-idml-1': reportSummary },
    articles: [articleSummary],
    issuePlans: [
      {
        schemaVersion: SCHEMA_VERSION,
        planId: 'plan-1',
        projectId: 'proj-1',
        publicationId: 'pub-1',
        issueTitle: 'Sayı 49',
        issueNumber: '49',
        version: 1,
        updatedAt: '2026-10-25T00:00:00Z',
        status: 'proposed',
        targetPageBudget: 64,
        articles: [
          {
            articleId: 'art-1',
            position: 1,
            sectionLabel: 'Dosya',
            archetypeCandidates: ['arch-1'],
            estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured', rationale: 'test' },
            targetIssueFileId: 'file-idml-1',
            targetStoryId: 'u320',
            bindingStatus: 'inferred',
            locked: false,
            reviewRequired: true,
          },
        ],
        createdBy: 'user-authored',
        nativeLayoutVerified: false,
        isSampleData: false,
      },
    ],
    issueCompositions: [],
    designProfile: {
      schemaVersion: SCHEMA_VERSION,
      profileId: 'profile-1',
      version: '1.0.0',
      publicationName: 'Mizan & Bellek',
      issueLineageCount: 1,
      pageDimensionsMm: null,
      globalTokens: {
        fontFamilies: ['Fraunces'],
        primaryBodySizePt: 9.5,
        primaryLeadingPt: 13.5,
        swatches: ['Black'],
        columnGrid: '2 sütun',
      },
      rules: [],
      archetypes: [
        {
          schemaVersion: SCHEMA_VERSION,
          archetypeId: 'arch-1',
          label: 'Deneme İki Sütun',
          description: 'Test arketipi',
          sourceEvidence: [{ issueId: 'file-idml-1', pageIndex: 0, sourceFileHash: idmlSha }],
          contentRole: 'essay',
          expectedSlots: ['headline', 'body'],
          hardConstraints: [],
          softConstraints: [],
          adjustableGeometry: true,
          confidence: null,
          status: 'inferred-candidate',
        },
      ],
      isSampleData: false,
    },
  };
}

test('useFolioWeaveWorkbench refreshes via getProjectSummary instead of monolithic getProjectSnapshot', () => {
  const hookSource = readFileSync(
    path.resolve('src/hooks/useFolioWeaveWorkbench.ts'),
    'utf8'
  );
  const projectLoaderSource = readFileSync(
    path.resolve('src/hooks/r27/useProjectLoader.ts'),
    'utf8'
  );
  const detailCacheSource = readFileSync(
    path.resolve('src/hooks/useWorkspaceDetailCache.ts'),
    'utf8'
  );
  assert.match(projectLoaderSource, /apiClient\.getProjectSummary\(projectId,\s*requestController\.signal\)/);
  assert.doesNotMatch(hookSource, /apiClient\.getProjectSnapshot\(/);
  assert.doesNotMatch(projectLoaderSource, /apiClient\.getProjectSnapshot\(/);
  assert.doesNotMatch(detailCacheSource, /apiClient\.getProjectSnapshot\(/);
  assert.match(hookSource, /useWorkspaceDetailCache\(/);
  assert.match(detailCacheSource, /apiClient\.getProjectArticle\(/);
  assert.match(detailCacheSource, /apiClient\.getProjectIdmlReport\(/);
  assert.match(projectLoaderSource, /new AbortController\(\)/);
});

test('resolveRequiredDetailTargets requests zero full details on dashboard/DNA/export and scopes fetches by active view', () => {
  const summary = makeSummaryFixture();

  // Dashboard, Design DNA, Export, Settings need no full detail fetches
  for (const nav of ['kontrol-merkezi', 'tasarim-dnasi', 'disa-aktarim', 'ayarlar'] as const) {
    assert.deepEqual(
      resolveRequiredDetailTargets({
        activeNav: nav,
        summary,
        selectedFileId: 'file-idml-1',
        selectedIdmlFileId: 'file-idml-1',
        selectedArticleId: 'art-1',
        designerSelection: null,
      }),
      { articleIds: [], idmlFileIds: [] },
      `${nav} should not eagerly fetch full details`
    );
  }

  // Archive inspector fetches only selected IDML report
  assert.deepEqual(
    resolveRequiredDetailTargets({
      activeNav: 'dergi-arsivi',
      summary,
      selectedFileId: 'file-idml-1',
      selectedIdmlFileId: 'file-idml-1',
      selectedArticleId: 'art-1',
      designerSelection: null,
    }),
    { articleIds: [], idmlFileIds: ['file-idml-1'] }
  );

  // Manuscript library fetches only selected article
  assert.deepEqual(
    resolveRequiredDetailTargets({
      activeNav: 'icerik-kutuphanesi',
      summary,
      selectedFileId: 'file-idml-1',
      selectedIdmlFileId: 'file-idml-1',
      selectedArticleId: 'art-1',
      designerSelection: null,
    }),
    { articleIds: ['art-1'], idmlFileIds: [] }
  );

  // Issue planner fetches referenced IDML reports, not full articles
  assert.deepEqual(
    resolveRequiredDetailTargets({
      activeNav: 'sayi-planlayici',
      summary,
      selectedFileId: 'file-idml-1',
      selectedIdmlFileId: 'file-idml-1',
      selectedArticleId: 'art-1',
      designerSelection: null,
    }),
    { articleIds: [], idmlFileIds: ['file-idml-1'] }
  );

  // Layout workspace fetches active IDML and planned/selected articles
  assert.deepEqual(
    resolveRequiredDetailTargets({
      activeNav: 'mizanpaj-calisma-alani',
      summary,
      selectedFileId: 'file-idml-1',
      selectedIdmlFileId: 'file-idml-1',
      selectedArticleId: 'art-1',
      designerSelection: null,
    }),
    { articleIds: ['art-1'], idmlFileIds: ['file-idml-1'] }
  );

  // Quality control fetches IDML reports that have findings
  assert.deepEqual(
    resolveRequiredDetailTargets({
      activeNav: 'kalite-kontrol',
      summary,
      selectedFileId: 'file-idml-1',
      selectedIdmlFileId: 'file-idml-1',
      selectedArticleId: 'art-1',
      designerSelection: null,
    }),
    { articleIds: [], idmlFileIds: ['file-idml-1'] }
  );
});

test('makeDetailCacheKey caches by (projectId, id, sha256) and invalidates when sha256 or project changes', () => {
  const k1 = makeDetailCacheKey('proj-1', 'art-1', 'a'.repeat(64));
  const k1Same = makeDetailCacheKey('proj-1', 'art-1', 'a'.repeat(64));
  const k1UpdatedHash = makeDetailCacheKey('proj-1', 'art-1', 'c'.repeat(64));
  const kOtherProject = makeDetailCacheKey('proj-2', 'art-1', 'a'.repeat(64));

  assert.equal(k1, k1Same);
  assert.notEqual(k1, k1UpdatedHash);
  assert.notEqual(k1, kOtherProject);

  // Verify cache hit/miss simulation
  const cache: Record<string, Pick<StructuredArticle, 'articleId' | 'sourceSha256'>> = {};
  let fetchCount = 0;
  const load = (projectId: string, articleId: string, sha256: string) => {
    const key = makeDetailCacheKey(projectId, articleId, sha256);
    if (cache[key]) return cache[key];
    fetchCount += 1;
    cache[key] = { articleId, sourceSha256: sha256 };
    return cache[key];
  };

  load('proj-1', 'art-1', 'a'.repeat(64));
  load('proj-1', 'art-1', 'a'.repeat(64)); // cache reuse
  assert.equal(fetchCount, 1);

  load('proj-1', 'art-1', 'c'.repeat(64)); // hash changed -> refetch
  assert.equal(fetchCount, 2);
});

test('workbench views render cleanly from WorkspaceSummary and display loading states while lazy details fetch', () => {
  const summary = makeSummaryFixture();

  const steps = buildProductionSteps(summary, summary.issuePlans[0]!);
  assert.equal(steps.length, 4);
  assert.equal(steps[0]!.ready, true);

  // IdmlInspectorView renders summary counts in sidebar and loading message in detail pane
  const inspectorHtml = renderToStaticMarkup(
    React.createElement(IdmlInspectorView, {
      files: summary.files,
      idmlReports: {} as Record<string, IdmlInspectionReport>,
      idmlReportSummaries: summary.idmlReports,
      isReportLoading: true,
      selectedFileId: 'file-idml-1',
      onSelectFile: () => {},
      onUploadFile: async () => {},
      onLoadFixture: async () => {},
      isBusy: false,
    })
  );
  assert.match(inspectorHtml, /2 aktif öykü \/ 1 yetim öykü/);
  assert.match(inspectorHtml, /IDML yapısal inceleme raporu yükleniyor/);

  // ManuscriptLibraryView renders ArticleSummary list and loading state for segments
  const manuscriptHtml = renderToStaticMarkup(
    React.createElement(ManuscriptLibraryView, {
      articles: summary.articles,
      selectedArticleDetail: null,
      isArticleLoading: true,
      selectedArticleId: 'art-1',
      onSelectArticle: () => {},
      onUploadDocx: async () => {},
      onLoadFixture: async () => {},
      onRequestAISuggestion: async () => {},
      aiProposalsByArticleId: {},
      aiAvailable: false,
      aiNotice: '',
      isBusy: false,
    })
  );
  assert.match(manuscriptHtml, /Anadolu Tipografi İncelemesi/);
  assert.match(manuscriptHtml, /Makale blokları sunucudan yükleniyor/);

  // DesignDnaView computes recommendations from ArticleSummary without segments
  const dnaHtml = renderToStaticMarkup(
    React.createElement(DesignDnaView, {
      designProfile: summary.designProfile,
      articles: summary.articles,
    })
  );
  assert.match(dnaHtml, /Anadolu Tipografi İncelemesi/);
  assert.match(dnaHtml, /Deneme İki Sütun/);

  // IssuePlannerView and QualityControlView render cleanly from summaries
  const plannerHtml = renderToStaticMarkup(
    React.createElement(IssuePlannerView, {
      plan: summary.issuePlans[0]!,
      articles: summary.articles,
      archetypes: summary.designProfile.archetypes,
      idmlReports: summary.idmlReports,
      onSavePlan: async () => ({ warnings: [] }),
      isBusy: false,
    })
  );
  assert.match(plannerHtml, /Anadolu Tipografi İncelemesi/);

  const qcHtml = renderToStaticMarkup(
    React.createElement(QualityControlView, {
      idmlReports: summary.idmlReports,
      articles: summary.articles,
      plan: summary.issuePlans[0]!,
    })
  );
  assert.match(qcHtml, /ORPHAN_STORY/);
  assert.match(qcHtml, /1 yetim öykü/);
});

test('detail caches evict foreign-project entries and enforce LRU bounds for the active project', () => {
  let cache: Record<string, string> = {};
  cache = upsertBoundedDetailCache(cache, makeDetailCacheKey('proj-A', 'item-1', 'sha1'), 'v1', 'proj-A', 2);
  cache = upsertBoundedDetailCache(cache, makeDetailCacheKey('proj-A', 'item-2', 'sha2'), 'v2', 'proj-A', 2);
  assert.equal(Object.keys(cache).length, 2);

  // Inserting a 3rd entry evicts the oldest entry (item-1)
  cache = upsertBoundedDetailCache(cache, makeDetailCacheKey('proj-A', 'item-3', 'sha3'), 'v3', 'proj-A', 2);
  assert.deepEqual(Object.keys(cache), [
    makeDetailCacheKey('proj-A', 'item-2', 'sha2'),
    makeDetailCacheKey('proj-A', 'item-3', 'sha3'),
  ]);

  // Attempting to insert a foreign-project key is ignored and does not pollute proj-A
  cache = upsertBoundedDetailCache(cache, makeDetailCacheKey('proj-B', 'item-9', 'sha9'), 'v9', 'proj-A', 2);
  assert.deepEqual(Object.keys(cache), [
    makeDetailCacheKey('proj-A', 'item-2', 'sha2'),
    makeDetailCacheKey('proj-A', 'item-3', 'sha3'),
  ]);

  // Switching active project to proj-B immediately evicts all proj-A entries
  const afterSwitch = pruneDetailCacheForProject(cache, 'proj-B', 2);
  assert.deepEqual(afterSwitch, {});

  // Summary reconciliation prunes stale SHA keys no longer present in the project
  const allowed = new Set([makeDetailCacheKey('proj-A', 'item-3', 'sha3')]);
  const pruned = pruneDetailCacheForProject(cache, 'proj-A', 2, allowed);
  assert.deepEqual(Object.keys(pruned), [makeDetailCacheKey('proj-A', 'item-3', 'sha3')]);
});

test('A->B stale export detail loading aborts, returns null, and never pollutes Project B cache', async () => {
  const sessionController = createWorkspaceSessionController('proj-A');
  const controllerA = new AbortController();
  const fakeReportA = {
    ...makeSummaryFixture().idmlReports['file-idml-1']!,
    zipManifest: [],
    spreads: [],
    stories: [],
    textFrames: [],
    imageFrames: [],
  } as IdmlInspectionReport;

  let resolveFetchA!: (report: IdmlInspectionReport) => void;
  const fetchPromiseA = new Promise<IdmlInspectionReport>((resolve) => {
    resolveFetchA = resolve;
  });

  const cachedByKey: Record<string, IdmlInspectionReport> = {};
  let observedSignal: AbortSignal | undefined;
  let onLoadedCalled = false;

  const exportDetailPromise = loadSessionSafeIdmlReportDetail({
    projectId: 'proj-A',
    fileId: 'file-idml-1',
    sha256: fakeReportA.sha256,
    sessionController,
    signal: controllerA.signal,
    getCached: (key) => cachedByKey[key],
    fetchReport: async (_pid, _fid, signal) => {
      observedSignal = signal;
      return fetchPromiseA;
    },
    onLoaded: (key, report) => {
      onLoadedCalled = true;
      cachedByKey[key] = report;
    },
  });

  // Switch active project A -> B while Project A's export detail fetch is still in flight
  controllerA.abort();
  sessionController.activateProject('proj-B');

  // Even if the underlying fetch later resolves with Project A's full report:
  resolveFetchA(fakeReportA);
  const resultAfterSwitch = await exportDetailPromise;

  assert.equal(observedSignal?.aborted, true, 'Project A export detail request signal must be aborted on switch');
  assert.equal(resultAfterSwitch, null, 'Stale Project A export detail must resolve to null after A->B switch');
  assert.equal(onLoadedCalled, false, 'Stale Project A export detail must not write into Project B cache');
  assert.deepEqual(cachedByKey, {});

  // Also verify session check alone blocks stale completion even without AbortSignal
  const sessionController2 = createWorkspaceSessionController('proj-A');
  let resolveFetch2!: (report: IdmlInspectionReport) => void;
  const fetchPromise2 = new Promise<IdmlInspectionReport>((resolve) => {
    resolveFetch2 = resolve;
  });
  let onLoaded2 = false;
  const exportPromise2 = loadSessionSafeIdmlReportDetail({
    projectId: 'proj-A',
    fileId: 'file-idml-1',
    sha256: fakeReportA.sha256,
    sessionController: sessionController2,
    getCached: () => undefined,
    fetchReport: () => fetchPromise2,
    onLoaded: () => {
      onLoaded2 = true;
    },
  });
  sessionController2.activateProject('proj-B');
  resolveFetch2(fakeReportA);
  assert.equal(await exportPromise2, null);
  assert.equal(onLoaded2, false);
});

