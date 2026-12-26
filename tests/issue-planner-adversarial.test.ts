import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type StructuredArticle,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticTwentyArticleCorpus as buildTwentyArticleCorpus,
  applyIssuePlanUpdate,
  LiveDesignDnaAdapter,
  OfflineFallbackDesignDnaProvider,
  planWholeIssue,
  validateAndOptimizeIssueBudget,
  validateIssuePlanProposal,
  type DesignDnaArchetypeLike,
} from '../packages/issue-planner/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    const val = (obj as Record<string, unknown>)[key];
    if (val !== null && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

test('Agent D Adversarial 1: Conflicting locked sections and conflicting locked articles are deterministically caught', () => {
  const articles = buildTwentyArticleCorpus();
  const result = planWholeIssue({
    planId: 'adv-conflicting-locks',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Adversarial Lock Test',
    issueNumber: '88',
    targetPageBudget: 80,
    articles,
    sectionConstraints: [
      {
        sectionId: 'sec-focus',
        sectionLabel: 'Dosya',
        sectionRole: 'focus',
        orderIndex: 2,
        locked: true,
        lockedStartPage: 5,
        fixedPageCount: 8, // occupies pages 5..12
        startPageParity: 'recto',
      },
      {
        sectionId: 'sec-essay',
        sectionLabel: 'Deneme',
        sectionRole: 'essay',
        orderIndex: 2, // duplicate locked orderIndex 2!
        locked: true,
        lockedStartPage: 9, // overlaps pages 5..12!
        fixedPageCount: 6,
        startPageParity: 'verso', // parity conflict: 9 is odd (recto), not verso!
      },
      {
        sectionId: 'sec-colophon',
        sectionLabel: 'Künye',
        sectionRole: 'colophon',
        locked: true,
        lockedStartPage: 120, // out of bounds (> 80)!
        startPageParity: 'any',
      },
    ],
    lockedArticles: [
      {
        articleId: 'art-06-essay-1',
        lockedPosition: 5,
        lockedStartPage: 15,
        startPageParity: 'verso', // parity conflict: 15 is odd!
      },
      {
        articleId: 'art-07-essay-2',
        lockedPosition: 5, // duplicate lockedPosition 5!
        lockedStartPage: 15, // duplicate lockedStartPage 15!
        startPageParity: 'recto',
      },
    ],
  });

  assert.equal(result.budgetReport.valid, false);
  const codes = new Set(result.budgetReport.diagnostics.map((d) => d.code));
  assert.ok(codes.has('CONFLICTING_LOCKED_SECTIONS'), 'Must detect CONFLICTING_LOCKED_SECTIONS');
  assert.ok(codes.has('CONFLICTING_LOCKED_ARTICLES'), 'Must detect CONFLICTING_LOCKED_ARTICLES');
  assert.ok(codes.has('LOCKED_START_PAGE_PARITY_CONFLICT'), 'Must detect LOCKED_START_PAGE_PARITY_CONFLICT');
  assert.ok(codes.has('LOCKED_START_PAGE_OUT_OF_BOUNDS'), 'Must detect LOCKED_START_PAGE_OUT_OF_BOUNDS');
});

test('Agent D Adversarial 2: Cross-era archetype contamination and rejected/missing archetypes are blocked', () => {
  const articles = buildTwentyArticleCorpus();
  const archetypes: DesignDnaArchetypeLike[] = [
    {
      archetypeId: 'classic-era-essay-2p',
      designEraId: 'era-classic-1990',
      label: 'Klasik Dönem 2 Sayfa Deneme',
      pageCount: 2,
      contentRole: 'essay',
      provenance: {
        issueId: 'issue-12',
        sourceSha256: 'a'.repeat(64),
        reviewLifecycleStatus: 'approved',
      },
    },
    {
      archetypeId: 'modern-rejected-essay',
      designEraId: 'era-modern-2024',
      label: 'Reddedilmiş Modern Deneme',
      pageCount: 2,
      contentRole: 'essay',
      provenance: {
        issueId: 'issue-87',
        sourceSha256: 'b'.repeat(64),
        reviewLifecycleStatus: 'rejected',
      },
      status: 'rejected',
    },
  ];

  const dnaAdapter = new LiveDesignDnaAdapter({ archetypes });

  // 1. Attempting to lock an era-classic-1990 archetype in an era-modern-2024 issue throws CROSS_ERA_CONTAMINATION_PREVENTED
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-cross-era',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Cross Era Test',
        issueNumber: '88',
        targetPageBudget: 80,
        targetDesignEraId: 'era-modern-2024',
        articles,
        designDnaProvider: dnaAdapter,
        lockedArticles: [
          {
            articleId: 'art-06-essay-1',
            lockedArchetypeId: 'classic-era-essay-2p',
          },
        ],
      }),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );

  // 2. Attempting to lock a rejected archetype throws MISSING_OR_UNSUPPORTED_ARCHETYPE
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-rejected-arch',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Rejected Arch Test',
        issueNumber: '88',
        targetPageBudget: 80,
        targetDesignEraId: 'era-modern-2024',
        articles,
        designDnaProvider: dnaAdapter,
        lockedArticles: [
          {
            articleId: 'art-06-essay-1',
            lockedArchetypeId: 'modern-rejected-essay',
          },
        ],
      }),
    /MISSING_OR_UNSUPPORTED_ARCHETYPE/
  );

  // 3. Budget validator also catches cross-era and unknown archetypes on a mutated plan
  const baseResult = planWholeIssue({
    planId: 'adv-mutated-plan',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Mutated Plan Test',
    issueNumber: '88',
    targetPageBudget: 80,
    articles,
  });
  const mutatedPlan = structuredClone(baseResult.plan);
  mutatedPlan.articles[0].archetypeCandidates = ['classic-era-essay-2p'];
  mutatedPlan.articles[1].archetypeCandidates = ['non-existent-archetype-xyz'];

  const validation = validateAndOptimizeIssueBudget({
    plan: mutatedPlan,
    placements: baseResult.placements,
    designDnaProvider: dnaAdapter,
    targetDesignEraId: 'era-modern-2024',
    knownArchetypeIds: new Set(['classic-era-essay-2p']),
  });

  assert.equal(validation.valid, false);
  const diagCodes = new Set(validation.diagnostics.map((d) => d.code));
  assert.ok(diagCodes.has('CROSS_ERA_CONTAMINATION_PREVENTED'));
  assert.ok(diagCodes.has('MISSING_OR_UNSUPPORTED_ARCHETYPE'));
});

test('Agent D Adversarial 3: Repeated article IDs, missing known articles, unknown article IDs, stale plan versions, and invalid page ranges are rejected', () => {
  const articles = buildTwentyArticleCorpus();

  // 1. Duplicate article ID in input to planWholeIssue
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-dup',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Dup Test',
        issueNumber: '88',
        targetPageBudget: 80,
        articles: [articles[0], articles[0]],
      }),
    /TEKRARLANAN_MAKALE/
  );

  // 2. Stale plan version in planWholeIssue
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-stale',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Stale Version Test',
        issueNumber: '88',
        targetPageBudget: 80,
        articles,
        existingPlanVersion: 4,
        expectedVersion: 2,
      }),
    /SURUM_CAKISMASI/
  );

  // 3. Validate mutated plan with duplicate article, missing known article, unknown article, stale version, and min > max
  const baseResult = planWholeIssue({
    planId: 'adv-validate-errors',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Validate Errors Test',
    issueNumber: '88',
    targetPageBudget: 80,
    articles: articles.slice(0, 5),
  });

  const brokenPlan = structuredClone(baseResult.plan);
  brokenPlan.articles[1].articleId = brokenPlan.articles[0].articleId; // duplicate!
  brokenPlan.articles[2].articleId = 'unknown-ghost-article'; // unknown!
  brokenPlan.articles[3].estimatedPages = {
    min: 6,
    max: 2, // invalid min > max!
    source: 'heuristic-unmeasured',
  };

  const report = validateAndOptimizeIssueBudget({
    plan: brokenPlan,
    placements: baseResult.placements,
    knownArticleIds: new Set(articles.slice(0, 6).map((a) => a.articleId)),
    requireAllKnownArticles: true,
    expectedVersion: 99,
  });

  assert.equal(report.valid, false);
  const codes = new Set(report.diagnostics.map((d) => d.code));
  assert.ok(codes.has('DUPLICATE_ARTICLE_ID'));
  assert.ok(codes.has('UNKNOWN_ARTICLE_ID'));
  assert.ok(codes.has('MISSING_KNOWN_ARTICLE'));
  assert.ok(codes.has('INVALID_PAGE_RANGE'));
  assert.ok(codes.has('STALE_PLAN_VERSION'));
});

test('Agent D Adversarial 4: Unsupported DOCX content and unverified Design DNA confidence / fabricated native claims are caught', () => {
  const articles = buildTwentyArticleCorpus();
  const articleWithUnsupported: StructuredArticle = structuredClone(articles[5]);
  articleWithUnsupported.segments.push({
    ...articleWithUnsupported.segments[0],
    sourceBlockId: 'block-unsupported-smartart',
    orderIndex: 99,
    role: 'unsupported',
    preservationStatus: 'unsupported',
    text: '[Unsupported w:smartArt construct]',
  });
  articleWithUnsupported.lossAccounting.unsupportedBlocks = 1;

  const modifiedCorpus = [...articles];
  modifiedCorpus[5] = articleWithUnsupported;

  const result = planWholeIssue({
    planId: 'adv-unsupported-docx',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Unsupported DOCX Test',
    issueNumber: '88',
    targetPageBudget: 80,
    articles: modifiedCorpus,
  });

  const placement = result.placements.find((p) => p.articleId === articleWithUnsupported.articleId);
  assert.ok(placement);
  assert.equal(placement.reviewRequired, true, 'Article with unsupported DOCX block must require human review');
  assert.ok(
    result.budgetReport.diagnostics.some(
      (d) =>
        d.code === 'UNSUPPORTED_DOCX_CONTENT' &&
        d.affectedArticleIds.includes(articleWithUnsupported.articleId)
    ),
    'Budget report must surface UNSUPPORTED_DOCX_CONTENT diagnostic'
  );

  // Reject unverified Design DNA calibrated claim in LiveDesignDnaAdapter constructor
  assert.throws(
    () =>
      new LiveDesignDnaAdapter({
        archetypes: [
          {
            archetypeId: 'fake-calibrated-arch',
            designEraId: 'era-2024',
            label: 'Fake Calibrated',
            pageCount: 2,
            contentRole: 'essay',
            provenance: {
              issueId: 'issue-1',
              reviewLifecycleStatus: 'approved',
            },
            calibratedNativeMeasurement: true,
          },
        ],
      }),
    /UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED/
  );

  // Reject claimCalibratedFromDesignDna in planWholeIssue
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-fake-dna',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Fake DNA Calibration Test',
        issueNumber: '88',
        targetPageBudget: 80,
        articles,
        claimCalibratedFromDesignDna: true,
      }),
    /UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED/
  );

  // Reject requestedStatus: 'native-verified' or 'approved' without humanApprovalGranted
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-fake-native',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Fake Native Status Test',
        issueNumber: '88',
        targetPageBudget: 80,
        articles,
        requestedStatus: 'native-verified',
      }),
    /FABRICATED_NATIVE_FIT_REJECTED/
  );

  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-unapproved',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Unapproved Status Test',
        issueNumber: '88',
        targetPageBudget: 80,
        articles,
        requestedStatus: 'approved',
        humanApprovalGranted: false,
      }),
    /HUMAN_APPROVAL_REQUIRED_FOR_PLAN/
  );
});

test('Agent D Adversarial 5: Deep-freeze immutability across all 20 articles and explicit no-match diagnostics (WORD_OVERSET_EXCESSIVE, TABLES_UNSUPPORTED_IN_ERA)', () => {
  const articles = buildTwentyArticleCorpus();
  // Make art-06-essay-1 have 3500 words and 1 table to trigger specific no-match diagnostics
  articles[5].segments[3].wordCount = 3500;
  articles[5].lossAccounting.totalWordsExtracted = 3550;
  articles[6].lossAccounting.tablesDetected = 2;
  articles[6].segments.push({
    ...articles[6].segments[0],
    sourceBlockId: 'block-table-1',
    orderIndex: 50,
    role: 'table',
    tableMetadata: { rows: 3, cols: 3 },
  });

  const snapshotBefore = JSON.stringify(articles);
  deepFreeze(articles);

  const dnaAdapter = new LiveDesignDnaAdapter({
    archetypes: [
      {
        archetypeId: 'strict-essay-2p',
        designEraId: 'era-2024',
        label: 'Sıkı 2 Sayfa Deneme (Tablosuz, Max 1200 Kelime)',
        pageCount: 2,
        contentRole: 'essay',
        provenance: {
          issueId: 'issue-87',
          sourceSha256: 'c'.repeat(64),
          reviewLifecycleStatus: 'approved',
        },
        hardConstraints: {
          minWords: 400,
          maxWords: 1200,
          supportsTables: false,
          supportsFootnotes: true,
        },
      },
    ],
  });

  const result = planWholeIssue({
    planId: 'adv-immutability-nomatch',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Immutability & No-Match Test',
    issueNumber: '88',
    targetPageBudget: 96,
    targetDesignEraId: 'era-2024',
    articles,
    designDnaProvider: dnaAdapter,
    designDnaProviderFallback: new OfflineFallbackDesignDnaProvider(),
  } as Parameters<typeof planWholeIssue>[0]);

  const snapshotAfter = JSON.stringify(articles);
  assert.equal(snapshotBefore, snapshotAfter, '20-article input corpus must remain 100% byte-identical and unmutated');

  const oversetPlacement = result.placements.find((p) => p.articleId === 'art-06-essay-1');
  assert.ok(oversetPlacement);
  assert.equal(oversetPlacement.bindingStatus, 'unassigned');
  assert.equal(oversetPlacement.reviewRequired, true);
  assert.ok(
    oversetPlacement.noMatchDiagnostics.some((d) => d.code === 'WORD_OVERSET_EXCESSIVE'),
    'Must record WORD_OVERSET_EXCESSIVE diagnostic for 3500-word article against 1200-word archetype'
  );

  const tablePlacement = result.placements.find((p) => p.articleId === 'art-07-essay-2');
  assert.ok(tablePlacement);
  assert.equal(tablePlacement.bindingStatus, 'unassigned');
  assert.equal(tablePlacement.reviewRequired, true);
  assert.ok(
    tablePlacement.noMatchDiagnostics.some((d) => d.code === 'TABLES_UNSUPPORTED_IN_ERA'),
    'Must record TABLES_UNSUPPORTED_IN_ERA diagnostic for table article against supportsTables=false archetype'
  );
});

test('Agent D Adversarial 6: Active vs orphan story guard (Self="uc29") and validateIssuePlanProposal / applyIssuePlanUpdate round-trip compatibility', async () => {
  const articles = buildTwentyArticleCorpus();
  const idmlBuffer = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const idmlReport = await inspectIdmlBuffer(idmlBuffer, {
    fileId: 'idml-karabatak-88',
    fileName: 'karabatak-88.idml',
  });

  // Attempting to bind an article to orphan story uc29 must throw YETIM_OYKU_BAGLANTISI_REDDEDILDI
  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-orphan-uc29',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Orphan Story Guard Test',
        issueNumber: '88',
        targetPageBudget: 80,
        articles,
        inspectedIdmlByFileId: new Map([[idmlReport.fileId, idmlReport]]),
        lockedArticles: [
          {
            articleId: 'art-02-editorial',
            targetIssueFileId: idmlReport.fileId,
            targetStoryId: 'uc29',
          },
        ],
      }),
    /YETIM_OYKU_BAGLANTISI_REDDEDILDI/
  );

  // Binding to active story u310 succeeds and passes validateIssuePlanProposal & applyIssuePlanUpdate
  const validResult = planWholeIssue({
    planId: 'adv-active-story-roundtrip',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Active Story Roundtrip Test',
    issueNumber: '88',
    targetPageBudget: 80,
    articles,
    inspectedIdmlByFileId: new Map([[idmlReport.fileId, idmlReport]]),
    lockedArticles: [
      {
        articleId: 'art-02-editorial',
        targetIssueFileId: idmlReport.fileId,
        targetStoryId: 'u310',
      },
    ],
  });

  const validationContext = {
    knownArticleIds: new Set(articles.map((a) => a.articleId)),
    knownArchetypeIds: new Set<string>(),
    inspectedIdmlByFileId: new Map([[idmlReport.fileId, idmlReport]]),
  };

  const proposalValidation = validateIssuePlanProposal(validResult.plan, validationContext);
  assert.equal(proposalValidation.valid, true);

  const updated = applyIssuePlanUpdate(
    validResult.plan,
    1,
    { issueTitle: 'Karabatak Sayı 88 (Güncellendi)' },
    validationContext
  );
  assert.equal(updated.plan.version, 2);
  assert.equal(updated.plan.nativeLayoutVerified, false);
});

test('query-only Design DNA candidates require a backing archetype and cannot invent page count or era', () => {
  const metrics = {
    wordCount: 600,
    characterCount: 3600,
    paragraphCount: 12,
    imageCount: 0,
    tableCount: 0,
    footnoteCount: 0,
    hasSubtitle: false,
    hasByline: false,
    pullquoteCount: 0,
    referenceCount: 0,
  };
  const adapter = new LiveDesignDnaAdapter({
    queryArchetypes: () => ({
      status: 'matched',
      candidates: [{
        archetypeId: 'missing-record',
        label: 'Unbacked candidate',
        overallScore: 0.9,
        provenance: { issueId: 'issue-x', reviewLifecycleStatus: 'inferred' },
      }],
    }),
  });

  const result = adapter.retrieveArchetypes('era-x', 'essay', metrics, { minimumAffinityThreshold: 0 });
  assert.equal(result.status, 'no-match');
  assert.deepEqual(result.recommendations, []);
  assert.ok(result.diagnosticReasons.some((reason) => reason.code === 'MISSING_OR_UNSUPPORTED_ARCHETYPE'));
});

test('query-only Design DNA candidates use only the backing record and reject cross-era matches', () => {
  const metrics = {
    wordCount: 600,
    characterCount: 3600,
    paragraphCount: 12,
    imageCount: 0,
    tableCount: 0,
    footnoteCount: 0,
    hasSubtitle: false,
    hasByline: false,
    pullquoteCount: 0,
    referenceCount: 0,
  };
  const archetype: DesignDnaArchetypeLike = {
    archetypeId: 'recorded-arch',
    designEraId: 'era-source',
    label: 'Authoritative label',
    pageCount: 5,
    contentRole: 'essay',
    provenance: { issueId: 'source-issue', reviewLifecycleStatus: 'inferred' },
  };
  const library = {
    getArchetype: (id: string) => id === archetype.archetypeId ? archetype : undefined,
    queryArchetypes: () => ({
      status: 'matched' as const,
      candidates: [{
        archetypeId: archetype.archetypeId,
        label: 'Untrusted query label',
        overallScore: 0.9,
        provenance: { issueId: 'fake-issue', reviewLifecycleStatus: 'approved' as const },
      }],
    }),
  };

  const sameEra = new LiveDesignDnaAdapter(library).retrieveArchetypes('era-source', 'essay', metrics);
  assert.equal(sameEra.status, 'matched');
  assert.equal(sameEra.recommendations[0]?.pageCount, 5);
  assert.equal(sameEra.recommendations[0]?.label, 'Authoritative label');
  assert.equal(sameEra.recommendations[0]?.sourceIssueId, 'source-issue');
  assert.equal(sameEra.recommendations[0]?.reviewLifecycleStatus, 'inferred');

  const wrongEra = new LiveDesignDnaAdapter(library).retrieveArchetypes('era-target', 'essay', metrics);
  assert.equal(wrongEra.status, 'no-match');
  assert.deepEqual(wrongEra.recommendations, []);
  assert.ok(wrongEra.diagnosticReasons.some((reason) => reason.code === 'CROSS_ERA_CONTAMINATION_PREVENTED'));
});

test('query-only Design DNA keeps invalid candidate diagnostics and rejects malformed source page counts', () => {
  const metrics = {
    wordCount: 600,
    characterCount: 3600,
    paragraphCount: 12,
    imageCount: 0,
    tableCount: 0,
    footnoteCount: 0,
    hasSubtitle: false,
    hasByline: false,
    pullquoteCount: 0,
    referenceCount: 0,
  };
  const valid: DesignDnaArchetypeLike = {
    archetypeId: 'valid-arch', designEraId: 'era-x', label: 'Valid', pageCount: 3,
    contentRole: 'essay', provenance: { issueId: 'issue-valid', reviewLifecycleStatus: 'inferred' },
  };
  const malformed: DesignDnaArchetypeLike = { ...valid, archetypeId: 'bad-count', pageCount: 0 };
  const library = {
    getArchetype: (id: string) => id === valid.archetypeId ? valid : id === malformed.archetypeId ? malformed : undefined,
    queryArchetypes: () => ({
      status: 'matched' as const,
      candidates: [valid, malformed, { ...valid, archetypeId: 'missing-arch' }].map((arch) => ({
        archetypeId: arch.archetypeId,
        label: arch.label,
        overallScore: 0.9,
        provenance: arch.provenance,
      })),
    }),
  };
  const result = new LiveDesignDnaAdapter(library).retrieveArchetypes('era-x', 'essay', metrics);

  assert.equal(result.status, 'matched');
  assert.deepEqual(result.recommendations.map((item) => item.archetypeId), ['valid-arch']);
  assert.ok(result.diagnosticReasons.some((reason) => reason.code === 'MISSING_OR_UNSUPPORTED_ARCHETYPE'));
  assert.ok(result.diagnosticReasons.some((reason) => reason.code === 'INVALID_ARCHETYPE_MEASUREMENT'));
});

test('applyIssuePlanUpdate rejects forged native-verified status while preserving valid status transitions', () => {
  const articles = buildTwentyArticleCorpus().slice(0, 3);
  const initial = planWholeIssue({
    planId: 'adv-patch-status-guard',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Status Guard Issue',
    issueNumber: '88',
    targetPageBudget: 40,
    articles,
  });

  const context = {
    knownArticleIds: new Set(articles.map((a) => a.articleId)),
    knownArchetypeIds: new Set<string>(),
    inspectedIdmlByFileId: new Map(),
  };

  assert.throws(
    () => applyIssuePlanUpdate(initial.plan, initial.plan.version, { status: 'native-verified' }, context),
    /FABRICATED_NATIVE_FIT_REJECTED/
  );

  let current = initial.plan;
  for (const nextStatus of ['approved', 'structurally-validated', 'proposed'] as const) {
    const updated = applyIssuePlanUpdate(current, current.version, { status: nextStatus }, context);
    assert.equal(updated.plan.status, nextStatus);
    assert.equal(updated.plan.nativeLayoutVerified, false);
    assert.equal(updated.plan.version, current.version + 1);
    current = updated.plan;
  }
});

test('planWholeIssue versioned replan with matching expectedVersion succeeds without STALE_PLAN_VERSION', () => {
  const articles = buildTwentyArticleCorpus().slice(0, 5);

  const replan = planWholeIssue({
    planId: 'adv-valid-replan',
    projectId: 'proj-adv',
    publicationId: 'pub-adv',
    issueTitle: 'Valid Replan Issue',
    issueNumber: '88',
    targetPageBudget: 40,
    articles,
    existingPlanVersion: 2,
    expectedVersion: 2,
  });

  assert.equal(replan.plan.version, 3);
  assert.equal(
    replan.budgetReport.diagnostics.some((d) => d.code === 'STALE_PLAN_VERSION'),
    false,
    'Valid replan must not emit STALE_PLAN_VERSION'
  );

  assert.throws(
    () =>
      planWholeIssue({
        planId: 'adv-stale-replan',
        projectId: 'proj-adv',
        publicationId: 'pub-adv',
        issueTitle: 'Stale Replan Issue',
        issueNumber: '88',
        targetPageBudget: 40,
        articles,
        existingPlanVersion: 2,
        expectedVersion: 1,
      }),
    /SURUM_CAKISMASI/
  );
});

