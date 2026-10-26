import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  classifyArticleStructure,
  ArticleClassificationReportSchema,
  ManuscriptMetricsSchema,
  type StructuredArticle,
} from '../packages/issue-planner/src/index.ts';

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.getOwnPropertyNames(obj)) {
    const val = (obj as any)[key];
    if (val !== null && (typeof val === 'object' || typeof val === 'function') && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

function sha256Json(val: unknown): string {
  return createHash('sha256').update(JSON.stringify(val)).digest('hex');
}

const FIXTURES = ['fidelity-ledger', 'simple-article', 'complex-article', 'revisions-and-formatting', 'plain-article'] as const;

function defaultOptions(name: string) {
  return {
    articleId: `oracle-${name}`,
    sourceFileId: `file-${name}`,
    fileName: `${name}.docx`,
    isSampleData: true,
  };
}

test('ORACLE 1: classifyArticleStructure NEVER mutates input StructuredArticle or DocxContentLedger (Deep Freeze + Hash Invariant)', async () => {
  for (const fixtureName of FIXTURES) {
    const buffer = await buildSyntheticDocxBuffer(fixtureName);
    const article = await parseDocxBuffer(buffer, defaultOptions(fixtureName));
    const ledger = await buildDocxContentLedger(buffer, {
      articleId: article.articleId,
      sourceFileId: article.sourceFileId,
      fileName: article.sourceFileName,
    });

    const articleHashBefore = sha256Json(article);
    const ledgerHashBefore = sha256Json(ledger);

    // Deep freeze both inputs - any attempt to assign, mutate, push, reorder, or delete
    // will throw an uncatchable TypeError in strict mode!
    deepFreeze(article);
    deepFreeze(ledger);

    let report: any;
    assert.doesNotThrow(() => {
      report = classifyArticleStructure(article, ledger);
    }, `classifyArticleStructure must not attempt mutation on frozen input for fixture: ${fixtureName}`);

    assert.ok(report);
    const articleHashAfter = sha256Json(article);
    const ledgerHashAfter = sha256Json(ledger);

    assert.equal(articleHashAfter, articleHashBefore, `Article SHA-256 changed after classification for fixture ${fixtureName}`);
    assert.equal(ledgerHashAfter, ledgerHashBefore, `Ledger SHA-256 changed after classification for fixture ${fixtureName}`);
  }
});

test('ORACLE 2: sourceBlockId evidence links point strictly to genuine blocks in input with exact metadata fidelity', async () => {
  for (const fixtureName of FIXTURES) {
    const buffer = await buildSyntheticDocxBuffer(fixtureName);
    const article = await parseDocxBuffer(buffer, defaultOptions(fixtureName));
    const ledger = await buildDocxContentLedger(buffer, {
      articleId: article.articleId,
      sourceFileId: article.sourceFileId,
      fileName: article.sourceFileName,
    });

    const report = classifyArticleStructure(article, ledger);
    ArticleClassificationReportSchema.parse(report);

    const validBlockMap = new Map(article.segments.map((s) => [s.sourceBlockId, s]));
    const validBlockIds = new Set(validBlockMap.keys());

    function verifyEvidence(evidenceList: Array<{ sourceBlockId: string; orderIndex: number; parentSourceBlockId?: string; ledgerBlockId?: string; basis: string }>, context: string) {
      for (const ev of evidenceList) {
        assert.ok(
          validBlockIds.has(ev.sourceBlockId),
          `Context [${context}] contains fabricated or unknown sourceBlockId: '${ev.sourceBlockId}' (fixture: ${fixtureName})`
        );
        const segment = validBlockMap.get(ev.sourceBlockId)!;
        assert.equal(
          ev.orderIndex,
          segment.orderIndex,
          `Context [${context}] orderIndex mismatch for block '${ev.sourceBlockId}': expected ${segment.orderIndex}, got ${ev.orderIndex}`
        );
        if (ev.parentSourceBlockId) {
          assert.equal(
            ev.parentSourceBlockId,
            segment.parentBlockId,
            `Context [${context}] parentSourceBlockId mismatch for block '${ev.sourceBlockId}'`
          );
        }
        if (ev.ledgerBlockId) {
          const ledgerBlock = ledger.blocks.find((b) => b.id === ev.ledgerBlockId);
          assert.ok(
            ledgerBlock,
            `Context [${context}] references non-existent ledger block '${ev.ledgerBlockId}'`
          );
          assert.equal(
            ledgerBlock.text,
            segment.text,
            `Context [${context}] ledger block text mismatch for block '${ev.sourceBlockId}'`
          );
        }
      }
    }

    verifyEvidence(report.headline.evidence, 'headline');
    if (report.subtitleSpot) verifyEvidence(report.subtitleSpot.evidence, 'subtitleSpot');
    if (report.byline) verifyEvidence(report.byline.evidence, 'byline');
    verifyEvidence(report.body.evidence, 'body');
    verifyEvidence(report.articleType.evidence, 'articleType');
    if (report.sectionRole) verifyEvidence(report.sectionRole.evidence, 'sectionRole');
    verifyEvidence(report.captions.evidence, 'captions');

    // Verify body.value contains only valid block IDs
    if (report.body.value) {
      for (const blockId of report.body.value) {
        assert.ok(validBlockIds.has(blockId), `body.value contains invalid sourceBlockId '${blockId}'`);
      }
    }

    // Verify editorialRoles
    for (const assignment of report.editorialRoles) {
      assert.ok(validBlockIds.has(assignment.sourceBlockId), `editorialRoles has invalid sourceBlockId '${assignment.sourceBlockId}'`);
      verifyEvidence(assignment.evidence, `editorialRole:${assignment.role}:${assignment.sourceBlockId}`);
    }

    // Verify images
    for (const img of report.images) {
      for (const blockId of img.sourceBlockIds) {
        assert.ok(validBlockIds.has(blockId), `images[${img.imageId}] has invalid sourceBlockId '${blockId}'`);
      }
    }

    // Verify uncertainty
    for (const unc of report.uncertainty) {
      for (const blockId of unc.sourceBlockIds) {
        assert.ok(validBlockIds.has(blockId), `uncertainty[${unc.field}] has invalid sourceBlockId '${blockId}'`);
      }
    }
  }
});

test('ORACLE 3: Refusal behaviors correctly set reviewRequired: true and emit refusalReasons', async () => {
  // Subtest 3.1: Unsupported segment preservationStatus
  {
    const buffer = await buildSyntheticDocxBuffer('simple-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('unsupported-status'));
    article.segments[1] = { ...article.segments[1], preservationStatus: 'unsupported' };
    const report = classifyArticleStructure(article);
    assert.equal(report.reviewRequired, true, 'Unsupported preservationStatus must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('unsupported content segments')));
  }

  // Subtest 3.2: Unsupported segment role
  {
    const buffer = await buildSyntheticDocxBuffer('simple-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('unsupported-role'));
    article.segments[1] = { ...article.segments[1], role: 'unsupported' as any };
    const report = classifyArticleStructure(article);
    assert.equal(report.reviewRequired, true, 'Unsupported role must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('unsupported content segments')));
  }

  // Subtest 3.3: Loss accounting unsupported blocks
  {
    const buffer = await buildSyntheticDocxBuffer('simple-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('unsupported-blocks'));
    article.lossAccounting.unsupportedBlocks = 2;
    const report = classifyArticleStructure(article);
    assert.equal(report.reviewRequired, true, 'lossAccounting.unsupportedBlocks must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('unsupported blocks detected')));
  }

  // Subtest 3.4: Tracked insertions
  {
    const buffer = await buildSyntheticDocxBuffer('simple-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('tracked-insertions'));
    article.lossAccounting.trackedInsertionsCount = 1;
    const report = classifyArticleStructure(article);
    assert.equal(report.reviewRequired, true, 'trackedInsertionsCount must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('tracked changes')));
  }

  // Subtest 3.5: Tracked deletions
  {
    const buffer = await buildSyntheticDocxBuffer('simple-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('tracked-deletions'));
    article.lossAccounting.trackedDeletionsCount = 3;
    const report = classifyArticleStructure(article);
    assert.equal(report.reviewRequired, true, 'trackedDeletionsCount must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('tracked changes')));
  }

  // Subtest 3.6: Ambiguous image relationships
  {
    const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
    const article = await parseDocxBuffer(buffer, defaultOptions('fidelity-ledger'));
    const ledger = await buildDocxContentLedger(buffer);
    const report = classifyArticleStructure(article, ledger);
    // fidelity-ledger has an ambiguous image relationship because kapak.png is referenced from 2 places
    assert.ok(report.images.some((img) => img.relationship === 'ambiguous'));
    assert.equal(report.reviewRequired, true, 'Ambiguous image relationship must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('ambiguous source block')));
  }

  // Subtest 3.7: Uncertain headline
  {
    const buffer = await buildSyntheticDocxBuffer('plain-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('plain-article'));
    article.segments[0] = { ...article.segments[0], styleName: null };
    const report = classifyArticleStructure(article);
    assert.equal(report.headline.status, 'uncertain');
    assert.equal(report.reviewRequired, true, 'Uncertain headline must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('Headline could not be deterministically classified')));
  }

  // Subtest 3.8: Uncertain article type
  {
    const buffer = await buildSyntheticDocxBuffer('plain-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('plain-article'));
    article.segments[0] = { ...article.segments[0], styleName: null };
    const report = classifyArticleStructure(article);
    assert.equal(report.articleType.status, 'uncertain');
    assert.equal(report.reviewRequired, true, 'Uncertain articleType must trigger reviewRequired');
    assert.ok(report.refusalReasons?.some((r) => r.includes('Editorial article type is uncertain')));
  }

  // Subtest 3.9: Mismatched ledger SHA-256 fail-closed
  {
    const buffer = await buildSyntheticDocxBuffer('simple-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('mismatch-article'));
    const ledger = await buildDocxContentLedger(buffer);
    ledger.source.sha256 = 'e'.repeat(64);
    assert.throws(
      () => classifyArticleStructure(article, ledger),
      /DOCX_CONTENT_LEDGER_SOURCE_MISMATCH/
    );
  }
});

test('ORACLE 4: Adversarial Stress & Edge Cases', async () => {
  // Edge Case 4.1: Empty article (0 segments)
  {
    const emptyArticle: StructuredArticle = {
      schemaVersion: '1.0.0',
      articleId: 'empty-test',
      sourceFileId: 'empty-file',
      sourceFileName: 'empty.docx',
      sourceSha256: 'a'.repeat(64),
      importedAt: new Date().toISOString(),
      editorialType: 'essay',
      title: 'Boş Belge',
      bylineCandidate: null,
      subtitleCandidate: null,
      segments: [],
      images: [],
      lossAccounting: {
        totalSourceBlocks: 0,
        preservedBlocks: 0,
        reviewRequiredBlocks: 0,
        unsupportedBlocks: 0,
        totalCharactersExtracted: 0,
        totalWordsExtracted: 0,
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

    const report = classifyArticleStructure(emptyArticle);
    assert.doesNotThrow(() => ArticleClassificationReportSchema.parse(report));
    assert.equal(report.headline.status, 'not-found');
    assert.equal(report.body.status, 'not-found');
    assert.equal(report.reviewRequired, true);
    assert.equal(report.manuscriptMetrics.wordCount, 0);
    assert.equal(report.manuscriptMetrics.paragraphCount, 0);
  }

  // Edge Case 4.2: Large manuscript workload (1,000 blocks stress test)
  {
    const largeSegments: StructuredArticle['segments'] = [];
    for (let i = 0; i < 1000; i++) {
      largeSegments.push({
        sourceBlockId: `block-${i}`,
        orderIndex: i,
        text: `Paragraf ${i}: Türk edebiyatının klasikleri ve çağdaş estetik ilkeleri üzerine detaylı değerlendirme.`,
        role: i === 0 ? 'headline' : 'body',
        styleName: i === 0 ? 'Title' : 'Normal',
        headingLevel: i === 0 ? 1 : null,
        wordCount: 12,
        charCount: 88,
        inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        footnoteId: null,
        parentBlockId: null,
        tableMetadata: null,
        preservationStatus: 'preserved',
        notes: [],
      });
    }

    const largeArticle: StructuredArticle = {
      schemaVersion: '1.0.0',
      articleId: 'stress-1000-blocks',
      sourceFileId: 'stress-file',
      sourceFileName: 'stress.docx',
      sourceSha256: 'b'.repeat(64),
      importedAt: new Date().toISOString(),
      editorialType: 'essay',
      title: 'Büyük Makale',
      bylineCandidate: null,
      subtitleCandidate: null,
      segments: largeSegments,
      images: [],
      lossAccounting: {
        totalSourceBlocks: 1000,
        preservedBlocks: 1000,
        reviewRequiredBlocks: 0,
        unsupportedBlocks: 0,
        totalCharactersExtracted: 88000,
        totalWordsExtracted: 12000,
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
      isSampleData: true,
    };

    const startTime = performance.now();
    deepFreeze(largeArticle);
    const report = classifyArticleStructure(largeArticle);
    const duration = performance.now() - startTime;

    assert.doesNotThrow(() => ArticleClassificationReportSchema.parse(report));
    assert.equal(report.manuscriptMetrics.paragraphCount, 1000);
    assert.equal(report.manuscriptMetrics.wordCount, 12000);
    assert.equal(report.headline.status, 'classified');
    assert.equal(report.body.status, 'classified');
    assert.ok(duration < 500, `Large article (1000 blocks) classification must complete quickly (< 500ms), took ${duration.toFixed(2)}ms`);
  }

  // Edge Case 4.3: Zero prose rewrite verification - ensure strings in report are identical or subsets
  {
    const buffer = await buildSyntheticDocxBuffer('simple-article');
    const article = await parseDocxBuffer(buffer, defaultOptions('simple-article'));
    const report = classifyArticleStructure(article);

    if (report.headline.value) {
      const match = article.segments.some((s) => s.text === report.headline.value);
      assert.ok(match, `Headline value '${report.headline.value}' was rewritten or did not exist verbatim in source segments`);
    }
    if (report.subtitleSpot?.value) {
      const match = article.segments.some((s) => s.text === report.subtitleSpot?.value);
      assert.ok(match, `Subtitle spot value '${report.subtitleSpot.value}' did not exist verbatim in source segments`);
    }
  }
});
