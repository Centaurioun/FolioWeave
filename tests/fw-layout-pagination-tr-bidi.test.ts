import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import type { StructuredArticle } from '../packages/contracts/src/docx.ts';
import type { VersionedIssuePlan } from '../packages/contracts/src/issue-plan.ts';
import type { EditOperation, SemanticDocumentContext } from '../packages/contracts/src/native-authority.ts';
import {
  OfflineHeuristicPageFitAdapter,
  recommendArchetypes,
} from '../packages/issue-planner/src/index.ts';
import {
  computeLayoutConstraintHash,
  LayoutConstraintContractSchema,
  verifyLayoutConstraintContractIntegrity,
} from '../packages/issue-planner/src/layout-constraint-contract.ts';
import {
  auditTurkishTypography,
  detectUnicodeScriptsAndDirection,
  toTurkishLowerCase,
  toTurkishUpperCase,
} from '../packages/issue-planner/src/script-typography-checks.ts';
import {
  guardActiveStoryBinding,
  guardPaginationPlanProposal,
} from '../packages/story-flow/src/index.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeBasePlan(overrides: Partial<VersionedIssuePlan> = {}): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Sayı 12',
    issueNumber: '12',
    version: 2,
    status: 'proposed',
    targetPageBudget: 16,
    updatedAt: '2026-12-23T12:00:00.000Z',
    isSampleData: true,
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    articles: [
      {
        articleId: 'art-1',
        position: 1,
        sectionLabel: 'Deneme',
        archetypeCandidates: ['unassigned-archetype'],
        bindingStatus: 'unassigned',
        estimatedPages: {
          min: 3,
          max: 5,
          source: 'heuristic-unmeasured',
          rationale: 'Sezgisel tahmin',
        },
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: 'art-2',
        position: 2,
        sectionLabel: 'Söyleşi',
        archetypeCandidates: ['unassigned-archetype'],
        bindingStatus: 'unassigned',
        estimatedPages: {
          min: 4,
          max: 6,
          source: 'heuristic-unmeasured',
          rationale: 'Sezgisel tahmin',
        },
        locked: false,
        reviewRequired: true,
      },
    ],
    ...overrides,
  };
}

function makeEditOp(overrides: Partial<EditOperation> = {}): EditOperation {
  return {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-1',
    operation: 'replace_story_content',
    documentFingerprint: SHA_A,
    bindingState: 'confirmed',
    sourceArticleId: 'art-1',
    target: {
      storyId: 'u100',
      frameId: 'f100',
    },
    preconditions: [],
    preserve: [],
    sourceReference: 'test-suite',
    rationale: 'Aktif öykü testi',
    requiresApproval: true,
    ...overrides,
  } as EditOperation;
}

function makeDocContext(overrides: Partial<SemanticDocumentContext> = {}): SemanticDocumentContext {
  return {
    fingerprint: SHA_A,
    activeStoryIds: new Set(['u100', 'uBroken']),
    orphanStoryIds: new Set(['uc29']),
    masterOnlyStoryIds: new Set(['uMaster']),
    hiddenStoryIds: new Set(['uHidden']),
    unsupportedStoryIds: new Set(['uBroken']),
    knownFrameIds: new Set(['f100']),
    knownArchetypeIds: new Set(['arch-essay']),
    approvedOperationIds: new Set(['op-1']),
    resolvedFieldSnapshot: new Map([['frame:f100.parentStoryId', 'u100']]),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// FW-4.1.1 / FW-4.1.2: Canonical Layout Constraint Contract & Hash
// ---------------------------------------------------------------------------

test('FW-4.1.1/4.1.2: LayoutConstraintContract produces deterministic hash regardless of key order', () => {
  const contractA = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    expectedPlanVersion: 2,
    targetPageBudget: 24,
    writingDirection: 'ltr' as const,
    typographyLocale: 'tr-TR',
    evidenceClassification: 'heuristic-unmeasured' as const,
    nativeLayoutVerified: false as const,
    sourceDocumentFingerprints: {
      docB: SHA_B,
      docA: SHA_A,
    },
    sectionConstraints: [],
    lockedArticles: [],
    notes: ['note-1'],
  };

  const contractB = {
    notes: ['note-1'],
    lockedArticles: [],
    sectionConstraints: [],
    sourceDocumentFingerprints: {
      docA: SHA_A,
      docB: SHA_B,
    },
    nativeLayoutVerified: false as const,
    evidenceClassification: 'heuristic-unmeasured' as const,
    typographyLocale: 'tr-TR',
    writingDirection: 'ltr' as const,
    targetPageBudget: 24,
    expectedPlanVersion: 2,
    projectId: 'proj-1',
    planId: 'plan-1',
    schemaVersion: SCHEMA_VERSION,
  };

  const hashA = computeLayoutConstraintHash(contractA);
  const hashB = computeLayoutConstraintHash(contractB);
  assert.match(hashA, /^[a-f0-9]{64}$/);
  assert.equal(hashA, hashB);

  const verified = verifyLayoutConstraintContractIntegrity(contractA, hashB);
  assert.equal(verified.valid, true);
  assert.equal(verified.canonicalSha256, hashA);
});

test('FW-4.1.2: LayoutConstraintContract rejects nativeLayoutVerified=true and tampered hashes', () => {
  assert.throws(() =>
    LayoutConstraintContractSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      planId: 'plan-1',
      projectId: 'proj-1',
      expectedPlanVersion: 1,
      targetPageBudget: 16,
      nativeLayoutVerified: true,
    })
  );

  const validContract = LayoutConstraintContractSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    expectedPlanVersion: 1,
    targetPageBudget: 16,
    nativeLayoutVerified: false,
  });
  const hash = computeLayoutConstraintHash(validContract);
  assert.throws(
    () => verifyLayoutConstraintContractIntegrity({ ...validContract, targetPageBudget: 20 }, hash),
    /KISIT_SOZLESMESI_BUTUNLUK_HATASI/
  );
  assert.throws(
    () => verifyLayoutConstraintContractIntegrity(validContract, 'not-a-sha'),
    /GECERSIZ_KISIT_OZETI/
  );
});

// ---------------------------------------------------------------------------
// FW-4.2.1: Pagination, Overset, Concurrency, Prose Loss & Self="uc29" Guards
// ---------------------------------------------------------------------------

test('FW-4.2.1: guardPaginationPlanProposal accepts valid plan and detects overset honestly', () => {
  const prose = [
    { articleId: 'art-1', blockIds: ['block-1', 'block-2'], wordCount: 450 },
    { articleId: 'art-2', blockIds: ['block-1', 'block-2', 'block-3'], wordCount: 920 },
  ];

  const ok = guardPaginationPlanProposal({
    plan: makeBasePlan({ targetPageBudget: 16 }),
    expectedVersion: 2,
    sourceProse: prose,
    proposedProse: prose,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.oversetDetected, false);
  assert.equal(ok.proseLossDetected, false);
  assert.equal(ok.nativeLayoutVerified, false);

  const overset = guardPaginationPlanProposal({
    plan: makeBasePlan({ targetPageBudget: 5 }),
    expectedVersion: 2,
    sourceProse: prose,
    proposedProse: prose,
  });
  assert.equal(overset.oversetDetected, true);
  assert.ok(overset.warnings.some((w) => w.includes('TASMA_RISKI')));
});

test('FW-4.2.1: guardPaginationPlanProposal fails closed on version mismatch, prose loss, reordering, and fake native flag', () => {
  const source = [{ articleId: 'art-1', blockIds: ['block-1', 'block-2'], wordCount: 300 }];

  assert.throws(
    () =>
      guardPaginationPlanProposal({
        plan: makeBasePlan(),
        expectedVersion: 1,
        sourceProse: source,
        proposedProse: source,
      }),
    /SURUM_CAKISMASI/
  );

  assert.throws(
    () =>
      guardPaginationPlanProposal({
        plan: makeBasePlan(),
        expectedVersion: 2,
        sourceProse: source,
        proposedProse: [{ articleId: 'art-1', blockIds: ['block-1'], wordCount: 300 }],
      }),
    /METIN_KAYBI_ENGELLENDI/
  );

  assert.throws(
    () =>
      guardPaginationPlanProposal({
        plan: makeBasePlan(),
        expectedVersion: 2,
        sourceProse: source,
        proposedProse: [{ articleId: 'art-1', blockIds: ['block-2', 'block-1'], wordCount: 300 }],
      }),
    /BLOK_SIRA_DEGISIKLIGI_ENGELLENDI/
  );

  assert.throws(
    () =>
      guardPaginationPlanProposal({
        plan: makeBasePlan(),
        expectedVersion: 2,
        sourceProse: source,
        proposedProse: [{ articleId: 'art-1', blockIds: ['block-1', 'block-2'], wordCount: 250 }],
      }),
    /KELIME_SAYISI_UYUSMAZLIGI/
  );

  assert.throws(
    () =>
      guardPaginationPlanProposal({
        plan: { ...makeBasePlan(), nativeLayoutVerified: true } as unknown as VersionedIssuePlan,
        expectedVersion: 2,
        sourceProse: source,
        proposedProse: source,
      }),
    /FABRICATED_NATIVE_FIT_REJECTED/
  );
});

test('FW-4.2.1: guardActiveStoryBinding enforces Self="uc29" orphan, master, hidden, unsupported, and fingerprint guards', () => {
  const doc = makeDocContext();

  const valid = guardActiveStoryBinding(makeEditOp(), doc);
  assert.equal(valid.valid, true);
  assert.equal(valid.storyId, 'u100');
  assert.equal(valid.nativeLayoutVerified, false);

  assert.throws(
    () => guardActiveStoryBinding(makeEditOp({ target: { storyId: 'uc29' } }), doc),
    /YETIM_OYKU_HEDEFLENDI/
  );
  assert.throws(
    () => guardActiveStoryBinding(makeEditOp({ target: { storyId: 'uMaster' } }), doc),
    /MASTER_SPREAD_OYKUSU_HEDEFLENDI/
  );
  assert.throws(
    () => guardActiveStoryBinding(makeEditOp({ target: { storyId: 'uHidden' } }), doc),
    /GIZLI_OYKU_HEDEFLENDI/
  );
  assert.throws(
    () => guardActiveStoryBinding(makeEditOp({ target: { storyId: 'uBroken' } }), doc),
    /DESTEKLENMEYEN_YAPI_KORUMASI/
  );
  assert.throws(
    () => guardActiveStoryBinding(makeEditOp({ documentFingerprint: SHA_B }), doc),
    /BELGE_PARMAK_IZI_UYUSMAZLIGI/
  );
  assert.throws(
    () => guardActiveStoryBinding(makeEditOp({ bindingState: 'inferred' }), doc),
    /DOGRULANMAMIS_BAGLANTI/
  );
});

// ---------------------------------------------------------------------------
// FW-4.3.1 (FW-05-001): BiDi / RTL Directionality Metadata & Detection
// ---------------------------------------------------------------------------

test('FW-05-001: detects LTR Turkish, flags RTL without explicit direction, handles Hebrew RTL and mixed scripts', () => {
  const tr = detectUnicodeScriptsAndDirection('Çağdaş Türk edebiyatında şehir ve bellek.');
  assert.equal(tr.detectedDirection, 'ltr');
  assert.equal(tr.resolvedDirection, 'ltr');
  assert.ok(tr.counts.turkishSpecificChars > 0);
  assert.equal(tr.requiresExplicitDirectionMetadata, false);
  assert.equal(tr.reviewRequired, false);
  assert.equal(tr.proseUnchanged, true);
  assert.equal(tr.nativeLayoutVerified, false);

  const arMissing = detectUnicodeScriptsAndDirection('مرحبا بالعالم في مجلة أدبية');
  assert.equal(arMissing.detectedDirection, 'rtl');
  assert.equal(arMissing.requiresExplicitDirectionMetadata, true);
  assert.equal(arMissing.reviewRequired, true);
  assert.ok(
    arMissing.diagnostics.some((d) => d.code === 'RTL_CONTENT_WITHOUT_EXPLICIT_DIRECTION')
  );

  const heExplicit = detectUnicodeScriptsAndDirection('שלום עולם', {
    declaredDirection: 'rtl',
  });
  assert.equal(heExplicit.detectedDirection, 'rtl');
  assert.equal(heExplicit.resolvedDirection, 'rtl');
  assert.equal(heExplicit.requiresExplicitDirectionMetadata, false);
  assert.equal(heExplicit.reviewRequired, false);

  const mixed = detectUnicodeScriptsAndDirection('İstanbul ve السلام عليكم aynı paragrafta');
  assert.equal(mixed.detectedDirection, 'mixed');
  assert.equal(mixed.resolvedDirection, 'mixed');
  assert.equal(mixed.reviewRequired, true);
  assert.ok(mixed.diagnostics.some((d) => d.code === 'MIXED_SCRIPT_BIDI_REVIEW_REQUIRED'));

  const mismatch = detectUnicodeScriptsAndDirection('مرحبا بالعالم', {
    declaredDirection: 'ltr',
  });
  assert.ok(
    mismatch.diagnostics.some((d) => d.code === 'DIRECTION_MISMATCH_DECLARED_LTR_DETECTED_RTL')
  );
});

// ---------------------------------------------------------------------------
// FW-4.3.1 (FW-05-002): Turkish Hyphenation, NFC Diacritics & Case Folding
// ---------------------------------------------------------------------------

test('FW-05-002: audits NFC Turkish diacritics, tr-TR case folding, and soft-hyphen sanity without mutating prose', () => {
  const sample = 'Pijamalı hasta yağız şoföre çabucak güvendi. İstanbul, Iğdır, Çağla, Ömer, Şule, Ümit.';
  const audit = auditTurkishTypography(sample);

  assert.equal(audit.isNfcNormalized, true);
  assert.equal(audit.nonNfcSequenceCount, 0);
  assert.equal(audit.proseUnchanged, true);
  assert.equal(audit.nativeHyphenationVerified, false);
  assert.ok(audit.diacriticCounts.ç >= 1);
  assert.ok(audit.diacriticCounts.ğ >= 1);
  assert.ok(audit.diacriticCounts.ı >= 1);
  assert.ok(audit.diacriticCounts.İ >= 1);
  assert.ok(audit.diacriticCounts.ö >= 1);
  assert.ok(audit.diacriticCounts.ş >= 1);
  assert.ok(audit.diacriticCounts.ü >= 1);
  assert.equal(audit.caseFolding.trRoundTripPreserved, true);
  assert.equal(audit.caseFolding.turkishLowerDiffersFromDefault, true);
  assert.equal(audit.caseFolding.turkishUpperDiffersFromDefault, true);

  assert.equal(toTurkishLowerCase('İSTANBUL IĞDIR'), 'istanbul ığdır');
  assert.equal(toTurkishUpperCase('istanbul ığdır'), 'İSTANBUL IĞDIR');

  // Negative: decomposed NFD combining sequences flagged
  const nfd = 'I\u0307stanbul ve c\u0327ag\u0306das\u0327';
  const nfdAudit = auditTurkishTypography(nfd);
  assert.equal(nfdAudit.isNfcNormalized, false);
  assert.ok(nfdAudit.nonNfcSequenceCount >= 3);
  assert.ok(nfdAudit.diagnostics.some((d) => d.code === 'NON_NFC_TURKISH_DIACRITIC'));
  assert.equal(nfdAudit.proseUnchanged, true);

  // Negative: soft-hyphen anomalies detected
  const badHyphens = `İstanbul'\u00ADda \u00ADkelime ara\u00AD\u00ADlık`;
  const hyphAudit = auditTurkishTypography(badHyphens);
  assert.ok(hyphAudit.hyphenation.consecutiveSoftHyphenCount >= 1);
  assert.ok(hyphAudit.hyphenation.boundarySoftHyphenCount >= 1);
  assert.ok(hyphAudit.diagnostics.some((d) => d.code === 'CONSECUTIVE_SOFT_HYPHENS'));
  assert.ok(hyphAudit.diagnostics.some((d) => d.code === 'MISPLACED_SOFT_HYPHEN_BOUNDARY'));
  assert.ok(hyphAudit.diagnostics.some((d) => d.code === 'APOSTROPHE_HYPHEN_SEQUENCE'));
});

// ---------------------------------------------------------------------------
// FW-4.4.1 / FW-4.5.1: Explainable Layout Ranking & Honest Heuristic Fit
// ---------------------------------------------------------------------------

test('FW-4.4.1/4.5.1: recommendArchetypes and OfflineHeuristicPageFitAdapter remain explainable and honest', () => {
  const article: StructuredArticle = {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-tr-1',
    sourceFileId: 'file-1',
    sourceFileName: 'ornek.docx',
    sourceSha256: SHA_A,
    importedAt: '2026-12-23T12:00:00.000Z',
    title: 'İstanbul Notları',
    bylineCandidate: null,
    subtitleCandidate: null,
    editorialType: 'essay',
    segments: [
      {
        sourceBlockId: 'block-1',
        orderIndex: 0,
        role: 'headline',
        styleName: 'Heading1',
        headingLevel: 1,
        text: 'İstanbul Notları',
        charCount: 16,
        wordCount: 2,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
      {
        sourceBlockId: 'block-2',
        orderIndex: 1,
        role: 'body',
        styleName: 'Normal',
        headingLevel: null,
        text: 'Deneme metni gövdesi.',
        charCount: 21,
        wordCount: 3,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
    ],
    images: [],
    lossAccounting: {
      totalSourceBlocks: 2,
      preservedBlocks: 2,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 37,
      totalWordsExtracted: 620,
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: true,
    isSampleData: true,
  };

  const recs = recommendArchetypes(article, [
    {
      schemaVersion: SCHEMA_VERSION,
      archetypeId: 'arch-essay',
      label: 'Deneme Çift Sayfa',
      description: 'Deneme mizanpajı',
      sourceEvidence: [
        { issueId: 'issue-1', pageIndex: 0, sourceFileHash: SHA_A, spreadId: 'sp1', note: 'n' },
      ],
      contentRole: 'essay',
      expectedSlots: ['headline', 'body'],
      hardConstraints: [],
      softConstraints: [],
      adjustableGeometry: true,
      confidence: null,
      status: 'inferred-candidate',
    },
  ]);

  assert.equal(recs.length, 1);
  assert.equal(recs[0].archetypeId, 'arch-essay');
  assert.equal(recs[0].confidence, null);
  assert.equal(recs[0].reviewRequired, true);
  assert.ok(recs[0].evidence.length >= 3);

  const fit = new OfflineHeuristicPageFitAdapter().estimateFromStructuredArticle(article);
  assert.equal(fit.nativeLayoutVerified, false);
  assert.equal(fit.estimatedPages.source, 'heuristic-unmeasured');
});
