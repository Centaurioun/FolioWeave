import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WholeIssuePlanningResultSchema,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticTwentyArticleCorpus as buildTwentyArticleCorpus,
  LiveDesignDnaAdapter,
  OfflineFallbackDesignDnaProvider,
  planWholeIssue,
  UNASSIGNED_ARCHETYPE_ID,
  type DesignDnaArchetypeLike,
} from '../packages/issue-planner/src/index.ts';

test('#32 Whole-Issue Planning: plans 20 articles deterministically into canonical sections in offline mode', () => {
  const articles = buildTwentyArticleCorpus();
  // Pass articles in reverse order to verify deterministic canonical section ordering
  const reversedArticles = [...articles].reverse();

  const result1 = planWholeIssue({
    planId: 'issue-88-plan',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 80,
    articles: reversedArticles,
    designDnaProvider: new OfflineFallbackDesignDnaProvider(),
  });

  const result2 = planWholeIssue({
    planId: 'issue-88-plan',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 80,
    articles: reversedArticles,
    designDnaProvider: new OfflineFallbackDesignDnaProvider(),
  });

  WholeIssuePlanningResultSchema.parse(result1);
  assert.deepEqual(result1, result2, 'Repeated runs on identical inputs must produce byte-identical output');

  assert.equal(result1.plan.articles.length, 20);
  assert.equal(result1.placements.length, 20);
  assert.equal(result1.humanApprovalRequired, true);
  assert.equal(result1.nativeLayoutVerified, false);
  assert.equal(result1.plan.nativeLayoutVerified, false);
  assert.equal(result1.plan.status, 'proposed');

  // First section must be 'contents' (İçindekiler), second 'editorial' (Sunuş), last 'colophon' (Künye)
  assert.equal(result1.sections[0].sectionRole, 'contents');
  assert.equal(result1.sections[1].sectionRole, 'editorial');
  assert.equal(result1.sections[result1.sections.length - 1].sectionRole, 'colophon');

  // Every item must have source: 'heuristic-unmeasured' and reviewRequired: true in offline no-match mode
  for (const item of result1.plan.articles) {
    assert.equal(item.estimatedPages.source, 'heuristic-unmeasured');
    assert.deepEqual(item.archetypeCandidates, [UNASSIGNED_ARCHETYPE_ID]);
    assert.equal(item.reviewRequired, true);
  }
});

test('#32 Whole-Issue Planning: integrates with LiveDesignDnaAdapter, distinguishing approved vs inferred archetypes and no-match outcomes', () => {
  const articles = buildTwentyArticleCorpus();
  const dnaArchetypes: DesignDnaArchetypeLike[] = [
    {
      archetypeId: 'dna-dossier-4p-approved',
      designEraId: 'era-2024',
      label: 'Dosya 4 Sayfa Onaylı',
      pageCount: 4,
      contentRole: 'dossier',
      provenance: {
        issueId: 'karabatak-87',
        sourceSha256: '1'.repeat(64),
        reviewLifecycleStatus: 'approved',
        reviewedBy: 'Art Director',
      },
      hardConstraints: { minWords: 500, maxWords: 1500, minImages: 0, maxImages: 2, supportsTables: true, supportsFootnotes: true },
      supportCount: 6,
      status: 'verified',
    },
    {
      archetypeId: 'dna-essay-2p-inferred',
      designEraId: 'era-2024',
      label: 'Deneme 2 Sayfa Çıkarımsal (Inferred)',
      pageCount: 2,
      contentRole: 'essay',
      provenance: {
        issueId: 'karabatak-87',
        sourceSha256: '2'.repeat(64),
        reviewLifecycleStatus: 'inferred',
      },
      hardConstraints: { minWords: 500, maxWords: 1400, minImages: 0, maxImages: 2, supportsTables: true, supportsFootnotes: true },
      supportCount: 12,
      status: 'inferred-candidate',
    },
    {
      archetypeId: 'dna-poetry-1p-approved',
      designEraId: 'era-2024',
      label: 'Şiir 1 Sayfa Onaylı',
      pageCount: 1,
      contentRole: 'poetry',
      provenance: {
        issueId: 'karabatak-87',
        sourceSha256: '3'.repeat(64),
        reviewLifecycleStatus: 'approved',
        reviewedBy: 'Art Director',
      },
      hardConstraints: { minWords: 20, maxWords: 250, minImages: 0, maxImages: 1 },
      supportCount: 15,
      status: 'verified',
    },
  ];

  const dnaAdapter = new LiveDesignDnaAdapter({ archetypes: dnaArchetypes });
  const result = planWholeIssue({
    planId: 'issue-88-dna',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 80,
    targetDesignEraId: 'era-2024',
    articles,
    designDnaProvider: dnaAdapter,
  });

  WholeIssuePlanningResultSchema.parse(result);

  // Approved library metadata remains inferred until source identity and Story binding are independently verified.
  const focusPlacement = result.placements.find((p) => p.articleId === 'art-04-focus-2');
  assert.ok(focusPlacement);
  assert.equal(focusPlacement.archetypeCandidates[0], 'dna-dossier-4p-approved');
  assert.equal(focusPlacement.bindingStatus, 'inferred');
  assert.equal(focusPlacement.provenanceVerified, false);
  assert.equal(focusPlacement.reviewRequired, true);

  // The same boundary applies to approved poetry metadata.
  const poetryPlacement = result.placements.find((p) => p.articleId === 'art-12-poetry-1');
  assert.ok(poetryPlacement);
  assert.equal(poetryPlacement.archetypeCandidates[0], 'dna-poetry-1p-approved');
  assert.equal(poetryPlacement.bindingStatus, 'inferred');
  assert.equal(poetryPlacement.provenanceVerified, false);
  assert.equal(poetryPlacement.reviewRequired, true);

  // Check inferred essay article: bindingStatus 'inferred', reviewRequired MUST be true even though supportCount=12
  const essayPlacement = result.placements.find((p) => p.articleId === 'art-06-essay-1');
  assert.ok(essayPlacement);
  assert.equal(essayPlacement.archetypeCandidates[0], 'dna-essay-2p-inferred');
  assert.equal(essayPlacement.bindingStatus, 'inferred');
  assert.equal(essayPlacement.provenanceVerified, false);
  assert.equal(essayPlacement.reviewRequired, true);

  // Check interview article (no interview archetype in era-2024): explicit no-match -> UNASSIGNED_ARCHETYPE_ID + reviewRequired
  const interviewPlacement = result.placements.find((p) => p.articleId === 'art-10-interview-1');
  assert.ok(interviewPlacement);
  assert.deepEqual(interviewPlacement.archetypeCandidates, [UNASSIGNED_ARCHETYPE_ID]);
  assert.equal(interviewPlacement.bindingStatus, 'unassigned');
  assert.equal(interviewPlacement.reviewRequired, true);
  assert.ok(interviewPlacement.noMatchDiagnostics.length > 0);
});

test('#32 Whole-Issue Planning: respects locked articles, locked sections, and recto/verso section start-page parity', () => {
  const articles = buildTwentyArticleCorpus();

  const result = planWholeIssue({
    planId: 'issue-88-locks',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 84,
    articles,
    sectionConstraints: [
      {
        sectionId: 'sec-contents',
        sectionLabel: 'İçindekiler',
        sectionRole: 'contents',
        orderIndex: 0,
        locked: true,
        lockedStartPage: 1,
        fixedPageCount: 2,
        startPageParity: 'recto',
      },
      {
        sectionId: 'sec-editorial',
        sectionLabel: 'Sunuş',
        sectionRole: 'editorial',
        orderIndex: 1,
        locked: true,
        lockedStartPage: 3,
        fixedPageCount: 2,
        startPageParity: 'recto',
      },
      {
        sectionId: 'sec-focus',
        sectionLabel: 'Dosya',
        sectionRole: 'focus',
        orderIndex: 2,
        locked: true,
        startPageParity: 'recto',
      },
    ],
    lockedArticles: [
      {
        articleId: 'art-20-colophon',
        lockedPosition: 20,
        startPageParity: 'verso',
        fixedPageCount: 1,
      },
    ],
  });

  const contentsSec = result.sections.find((s) => s.sectionId === 'sec-contents');
  const editorialSec = result.sections.find((s) => s.sectionId === 'sec-editorial');
  const focusSec = result.sections.find((s) => s.sectionId === 'sec-focus');

  assert.ok(contentsSec && editorialSec && focusSec);
  assert.equal(contentsSec.startPageMin, 1);
  assert.equal(contentsSec.endPageMin, 2);
  assert.equal(editorialSec.startPageMin, 3);
  assert.equal(editorialSec.endPageMin, 4);
  assert.equal(focusSec.startPageMin % 2, 1, 'Focus section with startPageParity=recto must start on an odd page');

  const colophonPlacement = result.placements.find((p) => p.articleId === 'art-20-colophon');
  assert.ok(colophonPlacement);
  assert.equal(colophonPlacement.position, 20);
  assert.equal(colophonPlacement.locked, true);
  assert.equal(colophonPlacement.startPageMin % 2, 0, 'Colophon locked with startPageParity=verso must start on an even page');
});

test('Whole-Issue Planner preserves an explicit stable article section ID across role classification', () => {
  const article = buildTwentyArticleCorpus()[5]!;
  const result = planWholeIssue({
    planId: 'issue-stable-section-id',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 84,
    articles: [article],
    sectionIdByArticleId: new Map([[article.articleId, 'section-editorial-uuid-1']]),
    sectionConstraints: [{
      sectionId: 'section-editorial-uuid-1',
      sectionLabel: 'Yeniden Adlandırılmış Bölüm',
      sectionRole: 'poetry',
      orderIndex: 0,
      locked: true,
      lockedStartPage: 5,
      startPageParity: 'recto',
    }],
  });

  const placement = result.placements.find((item) => item.articleId === article.articleId);
  assert.ok(placement);
  assert.equal(placement.sectionId, 'section-editorial-uuid-1');
  assert.equal(placement.sectionLabel, 'Yeniden Adlandırılmış Bölüm');
  assert.equal(placement.sectionRole, 'poetry');
  assert.equal(placement.startPageMin, 5);
  assert.equal(result.sections[0]?.sectionId, 'section-editorial-uuid-1');
  assert.equal(result.sections[0]?.locked, true);
  assert.equal(result.plan.articles[0]?.sectionId, 'section-editorial-uuid-1');
  assert.deepEqual(result.plan.sectionConstraints, [{
    sectionId: 'section-editorial-uuid-1',
    sectionLabel: 'Yeniden Adlandırılmış Bölüm',
    sectionRole: 'poetry',
    orderIndex: 0,
    locked: true,
    lockedStartPage: 5,
    startPageParity: 'recto',
  }]);
});

test('Whole-Issue Planner rejects stable article membership that has no matching section constraint', () => {
  const article = buildTwentyArticleCorpus()[5]!;
  assert.throws(() => planWholeIssue({
    planId: 'issue-unknown-section-id',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 84,
    articles: [article],
    sectionIdByArticleId: new Map([[article.articleId, 'missing-section']]),
    sectionConstraints: [{
      sectionId: 'actual-section',
      sectionLabel: 'Gerçek Bölüm',
      sectionRole: 'essay',
      orderIndex: 0,
    }],
  }), /UNKNOWN_SECTION_MEMBERSHIP/);
});

test('Whole-Issue Planner refuses a locked article label that conflicts with its stable section identity', () => {
  const article = buildTwentyArticleCorpus()[5]!;
  assert.throws(() => planWholeIssue({
    planId: 'issue-stable-section-lock-conflict',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 84,
    articles: [article],
    sectionIdByArticleId: new Map([[article.articleId, 'section-renamed']]),
    sectionConstraints: [{ sectionId: 'section-renamed', sectionLabel: 'Yeni Bölüm', sectionRole: 'essay' }],
    lockedArticles: [{ articleId: article.articleId, lockedSectionLabel: 'Eski Bölüm' }],
  }), /LOCKED_SECTION_IDENTITY_LABEL_CONFLICT/);
});

test('Whole-Issue Planner allows explicitly unconstrained articles beside persisted sections', () => {
  const [constrainedArticle, unconstrainedArticle] = buildTwentyArticleCorpus();
  assert.ok(constrainedArticle && unconstrainedArticle);
  const result = planWholeIssue({
    planId: 'issue-partially-constrained',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 84,
    articles: [constrainedArticle, unconstrainedArticle],
    sectionIdByArticleId: new Map([[constrainedArticle.articleId, 'saved-section-1']]),
    sectionConstraints: [{
      sectionId: 'saved-section-1',
      sectionLabel: 'Kısıtlı Bölüm',
      sectionRole: 'essay',
      orderIndex: 0,
      locked: true,
    }],
  });

  const constrained = result.plan.articles.find((item) => item.articleId === constrainedArticle.articleId);
  const unconstrained = result.plan.articles.find((item) => item.articleId === unconstrainedArticle.articleId);
  assert.equal(constrained?.sectionId, 'saved-section-1');
  assert.equal(unconstrained?.sectionId, undefined);
  assert.notEqual(result.placements.find((item) => item.articleId === unconstrainedArticle.articleId)?.sectionId, 'saved-section-1');
});

test('Whole-Issue Planner editorialOverrides preserves unlocked order, single archetype pick, and distinct Turkish sectionLabels without locking', () => {
  const corpus = buildTwentyArticleCorpus();
  // Select two essays (same sectionRole) + one poetry + one editorial
  const editorial = corpus[1]!;
  const essay1 = corpus[5]!;
  const essay2 = corpus[6]!;
  const poetry = corpus[11]!;

  const fallbackArchetypes = [
    {
      schemaVersion: '1.0.0' as const,
      archetypeId: 'arch-essay-a',
      label: 'Deneme Tek Sütun',
      description: 'Test deneme arketipi A',
      sourceEvidence: [{ issueId: 'issue-1', pageIndex: 1, sourceFileHash: 'a'.repeat(64) }],
      contentRole: 'essay' as const,
      expectedSlots: ['headline', 'byline', 'body'],
      hardConstraints: [],
      softConstraints: [],
      adjustableGeometry: true,
      confidence: null,
      status: 'approved' as const,
    },
    {
      schemaVersion: '1.0.0' as const,
      archetypeId: 'arch-essay-b',
      label: 'Deneme Çift Sütun',
      description: 'Test deneme arketipi B',
      sourceEvidence: [{ issueId: 'issue-1', pageIndex: 2, sourceFileHash: 'a'.repeat(64) }],
      contentRole: 'essay' as const,
      expectedSlots: ['headline', 'byline', 'body'],
      hardConstraints: [],
      softConstraints: [],
      adjustableGeometry: true,
      confidence: null,
      status: 'approved' as const,
    },
    {
      schemaVersion: '1.0.0' as const,
      archetypeId: 'arch-poetry',
      label: 'Şiir Açılış',
      description: 'Test şiir arketipi',
      sourceEvidence: [{ issueId: 'issue-1', pageIndex: 3, sourceFileHash: 'a'.repeat(64) }],
      contentRole: 'poetry' as const,
      expectedSlots: ['headline', 'byline', 'body'],
      hardConstraints: [],
      softConstraints: [],
      adjustableGeometry: true,
      confidence: null,
      status: 'approved' as const,
    },
  ];

  // Without editorialOverrides: canonical order places editorial before essay before poetry, and recommends up to 3 archetypes
  const defaultResult = planWholeIssue({
    planId: 'issue-default-baseline',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 64,
    articles: [poetry, essay1, essay2, editorial],
    fallbackArchetypes,
    knownArchetypeIds: new Set(fallbackArchetypes.map((a) => a.archetypeId)),
  });
  assert.equal(defaultResult.placements[0]?.articleId, editorial.articleId);
  assert.ok((defaultResult.placements.find((p) => p.articleId === essay1.articleId)?.archetypeCandidates.length ?? 0) > 1);

  // With editorialOverrides: unlocked order puts poetry first, editorial last; distinct Turkish I/İ labels for same sectionRole; single-element archetype picks; all locked=false
  const overrideResult = planWholeIssue({
    planId: 'issue-editorial-overrides',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 64,
    articles: [editorial, essay1, essay2, poetry],
    fallbackArchetypes,
    knownArchetypeIds: new Set(fallbackArchetypes.map((a) => a.archetypeId)),
    editorialOverrides: [
      { articleId: poetry.articleId, position: 1, sectionLabel: 'Şiir Seçkisi', archetypeCandidates: ['arch-poetry'] },
      { articleId: essay1.articleId, position: 2, sectionLabel: 'Işık Dosyası', archetypeCandidates: ['arch-essay-b'] },
      { articleId: essay2.articleId, position: 3, sectionLabel: 'İşık Dosyası', archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID] },
      { articleId: editorial.articleId, position: 4, sectionLabel: 'Sunuş Notu', archetypeCandidates: ['arch-essay-a'] },
    ],
  });

  assert.deepEqual(
    overrideResult.placements.map((p) => p.articleId),
    [poetry.articleId, essay1.articleId, essay2.articleId, editorial.articleId]
  );
  assert.deepEqual(
    overrideResult.placements.map((p) => p.position),
    [1, 2, 3, 4]
  );
  assert.deepEqual(
    overrideResult.placements.map((p) => p.sectionLabel),
    ['Şiir Seçkisi', 'Işık Dosyası', 'İşık Dosyası', 'Sunuş Notu']
  );
  assert.deepEqual(
    overrideResult.placements.map((p) => p.archetypeCandidates),
    [['arch-poetry'], ['arch-essay-b'], [UNASSIGNED_ARCHETYPE_ID], ['arch-essay-a']]
  );
  assert.ok(overrideResult.placements.every((p) => p.locked === false));
  assert.ok(overrideResult.plan.articles.every((a) => a.locked === false));

  // Turkish I/İ labels for the same sectionRole must produce distinct deterministic sectionIds
  const essay1Placement = overrideResult.placements.find((p) => p.articleId === essay1.articleId)!;
  const essay2Placement = overrideResult.placements.find((p) => p.articleId === essay2.articleId)!;
  assert.notEqual(essay1Placement.sectionId, essay2Placement.sectionId);
  assert.equal(essay1Placement.pageFitRecord.archetypeId, 'arch-essay-b');
  assert.equal(essay2Placement.pageFitRecord.archetypeId, undefined);
});

test('Whole-Issue Planner editorialOverrides rejects unknown or rejected archetype IDs and invalid overrides', () => {
  const article = buildTwentyArticleCorpus()[5]!;
  assert.throws(() => planWholeIssue({
    planId: 'issue-invalid-override-arch',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 64,
    articles: [article],
    knownArchetypeIds: new Set(['known-arch-1']),
    editorialOverrides: [
      { articleId: article.articleId, position: 1, sectionLabel: 'Deneme', archetypeCandidates: ['unknown-arch'] },
    ],
  }), /MISSING_OR_UNSUPPORTED_ARCHETYPE/);

  assert.throws(() => planWholeIssue({
    planId: 'issue-unknown-override-article',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 64,
    articles: [article],
    editorialOverrides: [
      { articleId: 'nonexistent-article', position: 1 },
    ],
  }), /UNKNOWN_EDITORIAL_OVERRIDE/);
});

test('Whole-Issue Planner fills gaps in partial editorial order around locked positions', () => {
  const corpus = buildTwentyArticleCorpus();
  const [editorial, essay, poetry, colophon] = [corpus[1]!, corpus[5]!, corpus[11]!, corpus[19]!];
  const input = {
    planId: 'partial-editorial-order',
    projectId: 'project',
    publicationId: 'publication',
    issueTitle: 'Sayı',
    issueNumber: '1',
    targetPageBudget: 64,
    lockedArticles: [{ articleId: poetry.articleId, lockedPosition: 3, lockedSectionLabel: 'Şiir' }],
    editorialOverrides: [
      { articleId: colophon.articleId, position: 1 },
      { articleId: essay.articleId, sectionLabel: 'Işık Dosyası' },
      { articleId: editorial.articleId, position: 4 },
    ],
  };
  for (const articles of [[editorial, essay, poetry, colophon], [colophon, poetry, essay, editorial]]) {
    const result = planWholeIssue({ ...input, articles });
    assert.deepEqual(
      result.plan.articles.map((item) => [item.articleId, item.position, item.locked]),
      [[colophon.articleId, 1, false], [essay.articleId, 2, false], [poetry.articleId, 3, true], [editorial.articleId, 4, false]],
    );
    assert.equal(result.placements[1]!.sectionLabel, 'Işık Dosyası');
    assert.equal(result.placements[2]!.sectionLabel, 'Şiir');
  }
});
