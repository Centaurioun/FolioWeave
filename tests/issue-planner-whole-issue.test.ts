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

test('Whole-Issue Planner versioned replan succeeds when expectedVersion matches existingPlanVersion and rejects mismatches', () => {
  const articles = buildTwentyArticleCorpus();
  const replanned = planWholeIssue({
    planId: 'issue-88-replan',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88 (Yeniden Planlandı)',
    issueNumber: '88',
    targetPageBudget: 80,
    articles,
    existingPlanVersion: 3,
    expectedVersion: 3,
  });

  WholeIssuePlanningResultSchema.parse(replanned);
  assert.equal(replanned.plan.version, 4);
  assert.equal(replanned.budgetReport.valid, true);
  assert.equal(
    replanned.budgetReport.diagnostics.some((d) => d.code === 'STALE_PLAN_VERSION'),
    false,
    'Matching expectedVersion === existingPlanVersion must not emit STALE_PLAN_VERSION'
  );

  assert.throws(
    () =>
      planWholeIssue({
        planId: 'issue-88-replan-stale',
        projectId: 'proj-karabatak-88',
        publicationId: 'pub-karabatak',
        issueTitle: 'Karabatak Sayı 88 (Eski Sürüm)',
        issueNumber: '88',
        targetPageBudget: 80,
        articles,
        existingPlanVersion: 3,
        expectedVersion: 2,
      }),
    /SURUM_CAKISMASI/
  );
});
