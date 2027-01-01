import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  approvePublicationProfile,
  buildPublicationProfile,
  computeWordsPerPt2,
  deriveLayoutArchetypes,
  exportPortablePublicationProfileBundle,
  extractGridStructure,
  extractPublicationLayoutFeatures,
  extractStoryThreading,
  importPortablePublicationProfileBundle,
  migratePublicationProfile,
  reconcilePublicationProfileWithReferences,
  synthesizeDesignRules,
} from '../packages/design-dna/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  buildSyntheticTwentyArticleCorpus,
  planWholeIssue,
} from '../packages/issue-planner/src/index.ts';
import {
  type IdmlInspectionReport,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';
import {
  buildProjectDesignDnaSummary,
  createProjectDesignDnaPlanningContext,
  exportProjectPublicationProfile,
  extractProjectDesignDna,
  importProjectPublicationProfile,
} from '../src/server/design-dna-state.ts';
import {
  IssuePlanOptimizePreviewError,
  previewIssuePlanOptimization,
} from '../src/server/issue-plan-optimizer-preview.ts';
import { collectReferenceStyleConsensus } from '../src/server/production/style-consensus.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

function buildMultiColumnSyntheticReport(params: {
  fileId: string;
  fileName: string;
  sha256: string;
  columns: number;
  bodyFont: string;
  bodyPt: number;
  leadingPt: number;
}): IdmlInspectionReport {
  return {
    schemaVersion: SCHEMA_VERSION,
    fileId: params.fileId,
    fileName: params.fileName,
    sha256: params.sha256,
    documentFingerprint: `fp-${params.fileId}`,
    inspectedAt: '2026-10-27T00:00:00.000Z',
    idmlVersion: '18.0',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: 6,
      totalUncompressedBytes: 102400,
      spreads: 1,
      masterSpreads: 0,
      pages: 2,
      storiesTotal: 1,
      storiesActive: 1,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: 2,
      imageFrames: 0,
      nestedGroupFrames: 0,
      paragraphStyles: 2,
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    zipManifest: [],
    spreads: [
      {
        spreadId: 'sp-1',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
        pageCount: 2,
        pages: [
          {
            pageId: 'pg-1',
            name: '1',
            appliedMaster: null,
            geometricBounds: { top: 0, left: 0, bottom: 700, right: 500 },
            worldBounds: { top: 0, left: 0, bottom: 700, right: 500 },
          },
          {
            pageId: 'pg-2',
            name: '2',
            appliedMaster: null,
            geometricBounds: { top: 0, left: 500, bottom: 700, right: 1000 },
            worldBounds: { top: 0, left: 500, bottom: 700, right: 1000 },
          },
        ],
        textFrameIds: ['tf-head', 'tf-body'],
        imageFrameIds: [],
      },
    ],
    stories: [
      {
        storyId: 'st-main',
        filePath: 'Stories/Story_main.xml',
        characterCount: 3000,
        wordCount: 500,
        paragraphCount: 10,
        sampleExcerpt: 'Editorial sample',
        appliedParagraphStyles: ['p-head', 'p-body'],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['tf-head', 'tf-body'],
        referencedOnSpreadIds: ['sp-1'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        unsupportedConstructs: [],
      },
    ],
    textFrames: [
      {
        frameId: 'tf-head',
        spreadId: 'sp-1',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'pg-1',
        pageName: '1',
        parentStoryId: 'st-main',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: 'tf-body',
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        objectStyle: 'Headline',
        bounds: { top: 40, left: 40, bottom: 100, right: 460 },
        worldBounds: { top: 40, left: 40, bottom: 100, right: 460 },
        columnCount: 1,
      },
      {
        frameId: 'tf-body',
        spreadId: 'sp-1',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'pg-1',
        pageName: '1',
        parentStoryId: 'st-main',
        parentStoryResolved: true,
        previousFrameId: 'tf-head',
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        objectStyle: 'BodyFrame',
        bounds: { top: 120, left: 40, bottom: 660, right: 460 },
        worldBounds: { top: 120, left: 40, bottom: 660, right: 460 },
        columnCount: params.columns,
      },
    ],
    imageFrames: [],
    styles: [
      { styleId: 'p-head', name: 'Headline', kind: 'paragraph', basedOn: null, fontFamily: params.bodyFont, pointSize: 26, leading: '30pt' },
      { styleId: 'p-body', name: 'Body', kind: 'paragraph', basedOn: null, fontFamily: params.bodyFont, pointSize: params.bodyPt, leading: `${params.leadingPt}pt` },
    ],
    fonts: [params.bodyFont],
    swatches: [],
    findings: [],
    isSampleData: false,
  };
}

test('M3 (#333): extractGridStructure computes area-weighted dominant columnCount and per-column width across multi-column spreads', () => {
  const academicReport = buildMultiColumnSyntheticReport({
    fileId: 'acad-1',
    fileName: 'tarih-01.idml',
    sha256: '1'.repeat(64),
    columns: 2,
    bodyFont: 'Academic Serif',
    bodyPt: 9,
    leadingPt: 12,
  });
  const lifestyleReport = buildMultiColumnSyntheticReport({
    fileId: 'life-1',
    fileName: 'tasarim-01.idml',
    sha256: '2'.repeat(64),
    columns: 3,
    bodyFont: 'Modern Grotesk',
    bodyPt: 11,
    leadingPt: 16,
  });

  const acadFeatures = extractPublicationLayoutFeatures(academicReport);
  assert.equal(acadFeatures.spreads[0]!.grid.columnCount, 2);
  assert.equal(acadFeatures.spreads[0]!.grid.columnWidthPt, 210);
  assert.equal(acadFeatures.spreads[0]!.grid.isAsymmetric, true);

  const lifeFeatures = extractPublicationLayoutFeatures(lifestyleReport);
  assert.equal(lifeFeatures.spreads[0]!.grid.columnCount, 3);
  assert.equal(lifeFeatures.spreads[0]!.grid.columnWidthPt, 140);
  assert.equal(lifeFeatures.aggregateBaselineGeometry.defaultColumns, 3);
});

test('M3 (#333): extractStoryThreading scales capacity by body typography rather than hardcoded 10pt/14pt', () => {
  const report = buildMultiColumnSyntheticReport({
    fileId: 'typo-scale',
    fileName: 'scale.idml',
    sha256: '3'.repeat(64),
    columns: 2,
    bodyFont: 'Body Serif',
    bodyPt: 8,
    leadingPt: 11,
  });

  const baselineRate = computeWordsPerPt2({ primaryBodyPointSizePt: 10, primaryBodyLeadingPt: 14 });
  const denseRate = computeWordsPerPt2({ primaryBodyPointSizePt: 8, primaryBodyLeadingPt: 11 });
  const airyRate = computeWordsPerPt2({ primaryBodyPointSizePt: 12, primaryBodyLeadingPt: 18 });

  assert.equal(baselineRate, 0.0042);
  assert.ok(denseRate > baselineRate, '8pt/11pt must yield higher words/pt^2 than 10pt/14pt');
  assert.ok(airyRate < baselineRate, '12pt/18pt must yield lower words/pt^2 than 10pt/14pt');

  const [denseThread] = extractStoryThreading(report.stories, report.textFrames, {
    primaryBodyPointSizePt: 8,
    primaryBodyLeadingPt: 11,
  });
  const [airyThread] = extractStoryThreading(report.stories, report.textFrames, {
    primaryBodyPointSizePt: 12,
    primaryBodyLeadingPt: 18,
  });
  assert.ok(
    denseThread!.estimatedWordCapacity !== null &&
      airyThread!.estimatedWordCapacity !== null &&
      denseThread!.estimatedWordCapacity > airyThread!.estimatedWordCapacity,
  );
});

test('M3 (P29/R7): zero Karabatak hardcoding in general planner & independent multi-publication portable profile lifecycle', () => {
  const corpus = buildSyntheticTwentyArticleCorpus();
  const serializedCorpus = JSON.stringify(corpus);
  assert.equal(/karabatak/i.test(serializedCorpus), false, 'Synthetic corpus must not contain hardcoded publication names');

  const academicPlan = planWholeIssue({
    planId: 'plan-acad-12',
    projectId: 'proj-acad',
    publicationId: 'pub-academic-history',
    issueTitle: 'Akademik Tarih Sayı 12',
    issueNumber: '12',
    targetPageBudget: 128,
    articles: corpus,
  });
  assert.equal(academicPlan.plan.publicationId, 'pub-academic-history');

  const r1 = buildMultiColumnSyntheticReport({
    fileId: 'acad-1',
    fileName: 'history-11.idml',
    sha256: 'a'.repeat(64),
    columns: 2,
    bodyFont: 'Academic Serif',
    bodyPt: 9,
    leadingPt: 12,
  });
  const r2 = buildMultiColumnSyntheticReport({
    fileId: 'acad-2',
    fileName: 'history-12.idml',
    sha256: 'b'.repeat(64),
    columns: 2,
    bodyFont: 'Academic Serif',
    bodyPt: 9,
    leadingPt: 12,
  });
  const r2DuplicateRename = buildMultiColumnSyntheticReport({
    fileId: 'acad-2-copy',
    fileName: 'history-12-FINAL-COPY.idml',
    sha256: 'b'.repeat(64),
    columns: 2,
    bodyFont: 'Academic Serif',
    bodyPt: 9,
    leadingPt: 12,
  });

  // P29: same SHA-256 under different filenames casts AT MOST ONE vote in style consensus
  const consensus = collectReferenceStyleConsensus([r1, r2, r2DuplicateRename]);
  assert.equal(consensus.distinctSourceCount, 2);
  assert.equal(consensus.deduplicatedDuplicateFiles, 1);
  assert.ok(consensus.votes.every((v) => v.voteCount <= 2));

  const eraId = 'era-acad-v1';
  const f1 = extractPublicationLayoutFeatures(r1);
  const f2 = extractPublicationLayoutFeatures(r2);
  const archetypes = deriveLayoutArchetypes(f1, eraId);
  const rules = synthesizeDesignRules([f1, f2], { eraId, contributingIssueHashes: [r1.sha256, r2.sha256] });

  const profileV1 = buildPublicationProfile({
    profileId: 'prof-acad',
    version: 1,
    publicationId: 'pub-academic-history',
    publicationName: 'Akademik Tarih Dergisi',
    era: {
      eraId,
      label: 'Akademik Dönem 1',
      startIssueNumber: 1,
      endIssueNumber: null,
      trimWidthMm: 165,
      trimHeightMm: 235,
      defaultColumns: 2,
    },
    sourceDigests: [
      { sha256: r1.sha256, role: 'interior', issueLabel: '11' },
      { sha256: r2.sha256, role: 'interior', issueLabel: '12' },
      { sha256: r2.sha256, role: 'interior', issueLabel: '12-dup' },
    ],
    layoutArchetypes: archetypes,
    typographyRules: rules,
    recurringSections: [
      {
        sectionId: 'sec-peer-articles',
        label: 'Hakemli Makaleler',
        role: 'essay',
        expectedStartParity: 'recto',
        preferredArchetypeIds: archetypes.map((a) => a.archetypeId),
      },
    ],
    fixedPages: [
      { pageId: 'fp-colophon', label: 'Künye', kind: 'colophon', pageNumberOrRule: 'last-verso', parity: 'verso', locked: true },
    ],
    adSlots: [],
    exceptions: [
      {
        exceptionId: 'exc-footnotes',
        scope: 'typography',
        condition: 'footnoteCount > 10',
        action: 'allow-2col-footnote-zone',
        rationale: 'Academic articles carry extensive footnotes',
        approvedByEditor: true,
      },
    ],
  });

  // Duplicate SHA-256 in sourceDigests must be deduplicated
  assert.equal(profileV1.sourceDigests.length, 2);

  const approvedV1 = approvePublicationProfile(profileV1);
  assert.equal(approvedV1.approvalStatus, 'editor-reviewed');

  const bundle = exportPortablePublicationProfileBundle(approvedV1);
  assert.equal(bundle.portableRulesOnly, true);
  assert.equal(bundle.excludesPrivateAssets, true);

  // Clean import without changes preserves approval
  const cleanImport = importPortablePublicationProfileBundle(bundle, {
    expectedPublicationId: 'pub-academic-history',
    expectedSourceDigests: approvedV1.sourceDigests,
  });
  assert.equal(cleanImport.profile.approvalStatus, 'editor-reviewed');
  assert.deepEqual(cleanImport.invalidatedReasons, []);

  // Changing reference digest invalidates prior approval
  const changedRefImport = importPortablePublicationProfileBundle(bundle, {
    expectedSourceDigests: [
      { sha256: r1.sha256, role: 'interior' },
      { sha256: 'c'.repeat(64), role: 'interior' },
    ],
  });
  assert.equal(changedRefImport.profile.approvalStatus, 'invalidated');
  assert.equal(changedRefImport.profile.invalidatedByReferenceChange, true);
  assert.ok(changedRefImport.invalidatedReasons.some((r) => r.startsWith('reference-digests-changed')));

  // Changing era or version also invalidates prior approval
  const eraCheck = reconcilePublicationProfileWithReferences(approvedV1, {
    expectedEraId: 'era-acad-v2',
    expectedVersion: 2,
  });
  assert.equal(eraCheck.invalidated, true);
  assert.equal(eraCheck.profile.approvalStatus, 'invalidated');

  // Migration increments version cleanly
  const migratedV2 = migratePublicationProfile(approvedV1, 2, {
    adSlots: [
      { slotId: 'ad-back', label: 'Arka Kapak İçi', placementRule: 'verso-only', preferredPageNumbers: [127], fullPage: true, required: false },
    ],
  });
  assert.equal(migratedV2.version, 2);
  assert.equal(migratedV2.approvalStatus, 'draft');

  // Tampered bundle fails closed
  assert.throws(
    () => importPortablePublicationProfileBundle({ ...bundle, profileSha256: 'f'.repeat(64) }),
    /PUBLICATION_PROFILE_DIGEST_MISMATCH/,
  );

  // Private filesystem paths fail export
  const leakyProfile = {
    ...approvedV1,
    exceptions: [
      {
        ...approvedV1.exceptions[0]!,
        condition: '/Users/secret/private.indd',
      },
    ],
  };
  assert.throws(() => exportPortablePublicationProfileBundle(leakyProfile), /PRIVATE_ASSET_PATH_LEAK/);
});

test('M3 (#330, #379/#373/#374): eraSnapshots hydration, era-scoped planning context, cross-era 422 guard, and bundle Sha256 lock', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-m3-profile-'));
  try {
    const repo = await createLeasedTestProjectRepository(tmpDir);
    const created = repo.createProject({
      name: 'Kültür & Tasarım Sayı 5',
      publicationTitle: 'Kültür & Tasarım',
    });

    const idmlBuf = await buildSyntheticIdmlBuffer('minimal-valid');
    const idmlIngest = await repo.ingestBuffer(created.projectId, 'tasarim-05.idml', idmlBuf, false);
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxIngest = await repo.ingestBuffer(created.projectId, 'makale-01.docx', docxBuf, false);

    const overview = repo.getProjectOverview(created.projectId)!;
    const report = repo.getIdmlReport(idmlIngest.file.fileId)!;
    const snapshot0 = repo.getWorkspaceSnapshot(created.projectId)!;

    // Extract two eras into the repo cleanly
    repo.extractDesignDna(created.projectId, {
      eraId: 'era-tasarim-2024',
      eraLabel: 'Tasarım 2024',
    });
    const afterSecond = repo.extractDesignDna(created.projectId, {
      eraId: 'era-tasarim-2026',
      eraLabel: 'Tasarım 2026',
    });

    const summary = afterSecond.designDna;
    assert.ok(summary.eraSnapshots, 'eraSnapshots must be hydrated');
    assert.ok(summary.eraSnapshots['era-tasarim-2024']);
    assert.ok(summary.eraSnapshots['era-tasarim-2026']);
    assert.ok(
      summary.eraSnapshots['era-tasarim-2024']!.archetypes.every((a) => a.designEraId === 'era-tasarim-2024'),
    );
    assert.ok(
      summary.eraSnapshots['era-tasarim-2026']!.archetypes.every((a) => a.designEraId === 'era-tasarim-2026'),
    );

    const ctx = createProjectDesignDnaPlanningContext({
      projectId: created.projectId,
      publicationName: overview.project.publicationTitle,
      state: summary,
      targetDesignEraId: 'era-tasarim-2026',
      idmlReports: [report],
    });
    assert.equal(ctx.targetDesignEraId, 'era-tasarim-2026');
    assert.ok(ctx.designDnaBundleSha256);

    const firstState = extractProjectDesignDna({
      projectId: created.projectId,
      publicationName: overview.project.publicationTitle,
      reports: [report],
      existingProfile: snapshot0.designProfile,
      eraId: 'era-tasarim-2026',
      eraLabel: 'Tasarım 2026',
    });

    // Export and re-import project profile bundle
    const exportedProjectBundle = exportProjectPublicationProfile({
      projectId: created.projectId,
      publicationId: 'pub-kt',
      publicationName: overview.project.publicationTitle,
      state: firstState.state,
      eraId: 'era-tasarim-2026',
    });
    const importedProjectBundle = importProjectPublicationProfile(exportedProjectBundle, {
      expectedPublicationId: 'pub-kt',
    });
    assert.equal(importedProjectBundle.profile.era.eraId, 'era-tasarim-2026');

    const article = docxIngest.article!;
    const oldEraArchetypeId = summary.eraSnapshots['era-tasarim-2024']!.archetypes[0]!.archetypeId;

    // Cross-era archetype contamination must fail with HTTP 422
    await assert.rejects(
      () =>
        previewIssuePlanOptimization(repo, created.projectId, {
          targetPageBudget: 64,
          targetDesignEraId: 'era-tasarim-2026',
          articles: [
            {
              articleId: article.articleId,
              position: 1,
              sectionLabel: 'Deneme',
              archetypeCandidates: [oldEraArchetypeId],
              estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
              bindingStatus: 'unassigned',
              locked: false,
              reviewRequired: true,
            },
          ],
        }),
      (err: unknown) =>
        err instanceof IssuePlanOptimizePreviewError &&
        err.status === 422 &&
        err.code === 'CROSS_ERA_CONTAMINATION_PREVENTED',
    );

    // Stale Design DNA bundle Sha256 must fail with HTTP 409
    await assert.rejects(
      () =>
        previewIssuePlanOptimization(repo, created.projectId, {
          targetPageBudget: 64,
          targetDesignEraId: 'era-tasarim-2026',
          expectedDesignDnaBundleSha256: '0'.repeat(64),
          articles: [
            {
              articleId: article.articleId,
              position: 1,
              sectionLabel: 'Deneme',
              archetypeCandidates: [summary.eraSnapshots!['era-tasarim-2026']!.archetypes[0]!.archetypeId],
              estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
              bindingStatus: 'unassigned',
              locked: false,
              reviewRequired: true,
            },
          ],
        }),
      (err: unknown) =>
        err instanceof IssuePlanOptimizePreviewError &&
        err.status === 409 &&
        err.code === 'DESIGN_DNA_BUNDLE_STALE',
    );

    void inspectIdmlBuffer;
    void buildProjectDesignDnaSummary;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
