import crypto from 'node:crypto';
import {
  type StructuredArticle,
  StructuredArticleSchema,
} from '../../contracts/src/index.ts';
import type { DocxContentLedger } from './content-ledger.ts';
import {
  type DocxFidelityCompilationResult,
  DocxFidelityCompilationResultSchema,
  DocxFidelityIRSchema,
  DocxLossAccountingReportSchema,
  DocxNativePlacementPlanSchema,
} from './compiler/ir-types.ts';
import { buildArticleEditorialLedger } from './index.ts';

export type LogicalCanonicalizationMode = 'exact' | 'presentation-tolerant';

export interface CanonicalLogicalTextOptions {
  mode?: LogicalCanonicalizationMode;
  rejoinLineWrapHyphens?: boolean;
  unfoldTypographicLigatures?: boolean;
}

export interface VerifyLogicalManuscriptPreservationInput {
  article: StructuredArticle;
  sourceDocxBytes?: Buffer;
  compiled?: DocxFidelityCompilationResult;
  ledger?: DocxContentLedger;
  candidateText?: string;
  candidateParagraphs?: string[];
  allowPresentationDifferences?: boolean;
  strictBlockIdSequence?: boolean;
}

export interface LogicalManuscriptPreservationReport {
  valid: boolean;
  contractId: 'C:FW-0.4.2>FW-2.1.1';
  sourceSha256: string;
  expectedExactTextSha256: string;
  expectedLogicalTextSha256: string;
  candidateExactTextSha256: string | null;
  candidateLogicalTextSha256: string | null;
  blockCount: number;
  sourceBlockIds: string[];
  matchKind: 'not-compared' | 'exact' | 'presentation-equivalent' | 'corrupted';
  lossAccountingComplete: boolean;
  violations: string[];
}

const TYPOGRAPHIC_LIGATURES: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
  '\u0132': 'IJ',
  '\u0133': 'ij',
};

const LIGATURE_RE = /[\uFB00-\uFB06\u0132\u0133]/g;

function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Canonicalizes manuscript text while separating exact source identity from
 * presentation-only typography artifacts (soft hyphens, line-wrap hyphenation,
 * typographic ligatures, and wrapping whitespace). Turkish diacritics and
 * combining marks are never altered.
 */
export function canonicalizeLogicalManuscriptText(
  text: string,
  options: CanonicalLogicalTextOptions = {},
): string {
  const mode = options.mode ?? 'presentation-tolerant';
  if (mode === 'exact') {
    return text;
  }

  let out = text;

  if (options.unfoldTypographicLigatures !== false) {
    out = out.replace(LIGATURE_RE, (ch) => TYPOGRAPHIC_LIGATURES[ch] ?? ch);
  }

  // Strip soft hyphens (U+00AD) and any wrapping newline/space immediately following them.
  out = out.replace(/\u00AD(?:\r\n|\r|\n|\u2028)?[ \t]*/g, '');

  // Rejoin discretionary line-wrap hyphenation (e.g. "Anayasa-\nsında" -> "Anayasasında")
  // while leaving intra-line hard hyphens (e.g. "yirmi-bir") untouched.
  if (options.rejoinLineWrapHyphens !== false) {
    out = out.replace(/([\p{L}\p{N}])-(?:\r\n|\r|\n|\u2028)+[ \t]*(\p{L})/gu, '$1$2');
  }

  // Normalize presentation spaces and line wrapping to single spaces.
  out = out
    .replace(/[\u00A0\u2007\u202F]/g, ' ')
    .replace(/(?:\r\n|\r|\n|\u2028|\t)+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();

  return out;
}

/**
 * Evaluates C:FW-0.4.2>FW-2.1.1 manuscript preservation invariants across
 * StructuredArticle, optional source bytes, optional DocxContentLedger, optional
 * DocxFidelityCompilationResult, and optional candidate proof/composed text.
 */
export function evaluateLogicalManuscriptPreservation(
  input: VerifyLogicalManuscriptPreservationInput,
): LogicalManuscriptPreservationReport {
  const violations: string[] = [];

  const parsedArticleResult = StructuredArticleSchema.safeParse(input.article);
  if (!parsedArticleResult.success) {
    violations.push(`STRUCTURED_ARTICLE_SCHEMA_INVALID: ${parsedArticleResult.error.issues[0]?.message ?? 'unknown'}`);
  }
  const article = parsedArticleResult.success ? parsedArticleResult.data : input.article;

  if (!/^[a-f0-9]{64}$/i.test(article.sourceSha256 ?? '')) {
    violations.push('SOURCE_SHA256_INVALID: article.sourceSha256 must be a 64-char hex SHA-256 digest.');
  }

  if (input.sourceDocxBytes) {
    const actualBytesHash = sha256(input.sourceDocxBytes);
    if (actualBytesHash !== article.sourceSha256) {
      violations.push(
        `SOURCE_SHA256_MISMATCH: sourceDocxBytes digest ${actualBytesHash} !== article.sourceSha256 ${article.sourceSha256}.`,
      );
    }
  }

  // Verify contiguous block order and unique sourceBlockId via buildArticleEditorialLedger.
  let sourceBlockIds: string[] = [];
  try {
    const editorialLedger = buildArticleEditorialLedger(article);
    sourceBlockIds = editorialLedger.sourceBlockOrder;
    if (input.strictBlockIdSequence !== false) {
      for (let i = 0; i < article.segments.length; i++) {
        const expectedId = `block-${i + 1}`;
        if (article.segments[i]!.sourceBlockId !== expectedId) {
          violations.push(
            `SOURCE_BLOCK_ID_SEQUENCE_INVALID: expected ${expectedId} at index ${i}, got ${article.segments[i]!.sourceBlockId}.`,
          );
          break;
        }
      }
    }
  } catch (err) {
    violations.push(`EDITORIAL_LEDGER_ORDER_INVALID: ${err instanceof Error ? err.message : String(err)}`);
    sourceBlockIds = article.segments.map((s) => s.sourceBlockId);
  }

  // Verify loss-accounting completeness on StructuredArticle.
  let lossAccountingComplete = true;
  const la = article.lossAccounting;
  const preservedCount = article.segments.filter((s) => s.preservationStatus === 'preserved').length;
  const reviewCount = article.segments.filter((s) => s.preservationStatus === 'review-required').length;
  const unsupportedCount = article.segments.filter((s) => s.preservationStatus === 'unsupported').length;
  const charTotal = article.segments.reduce((sum, s) => sum + s.charCount, 0);
  const wordTotal = article.segments.reduce((sum, s) => sum + s.wordCount, 0);
  const insTotal = article.segments.reduce(
    (sum, s) => sum + (s.revisions?.filter((r) => r.type === 'insertion').length ?? 0),
    0,
  );
  const delTotal = article.segments.reduce(
    (sum, s) => sum + (s.revisions?.filter((r) => r.type === 'deletion').length ?? 0),
    0,
  );
  const tableTotal = article.segments.filter((s) => s.role === 'table').length;
  const footnoteTotal = article.segments.filter((s) => s.role === 'footnote').length;
  const unlinkedFootnoteTotal = article.segments.filter((s) => s.role === 'footnote' && s.parentBlockId === null).length;
  const endnoteTotal = article.segments.filter((s) => s.role === 'endnote').length;
  const unlinkedEndnoteTotal = article.segments.filter((s) => s.role === 'endnote' && s.parentBlockId === null).length;

  const checkCount = (label: string, actual: number, expected: number) => {
    if (actual !== expected) {
      lossAccountingComplete = false;
      violations.push(`LOSS_ACCOUNTING_MISMATCH(${label}): recorded ${actual} !== actual ${expected}.`);
    }
  };
  checkCount('totalSourceBlocks', la.totalSourceBlocks, article.segments.length);
  checkCount('preservedBlocks', la.preservedBlocks, preservedCount);
  checkCount('reviewRequiredBlocks', la.reviewRequiredBlocks, reviewCount);
  checkCount('unsupportedBlocks', la.unsupportedBlocks, unsupportedCount);
  checkCount('totalCharactersExtracted', la.totalCharactersExtracted, charTotal);
  checkCount('totalWordsExtracted', la.totalWordsExtracted, wordTotal);
  checkCount('trackedInsertionsCount', la.trackedInsertionsCount, insTotal);
  checkCount('trackedDeletionsCount', la.trackedDeletionsCount, delTotal);
  checkCount('tablesDetected', la.tablesDetected, tableTotal);
  checkCount('footnotesDetected', la.footnotesDetected, footnoteTotal);
  checkCount('unlinkedFootnotesCount', la.unlinkedFootnotesCount, unlinkedFootnoteTotal);
  if (la.endnotesDetected !== undefined || endnoteTotal > 0) {
    checkCount('endnotesDetected', la.endnotesDetected ?? 0, endnoteTotal);
  }
  if (la.unlinkedEndnotesCount !== undefined || unlinkedEndnoteTotal > 0) {
    checkCount('unlinkedEndnotesCount', la.unlinkedEndnotesCount ?? 0, unlinkedEndnoteTotal);
  }

  // Verify compiled fidelity IR, loss report, and placement plan when supplied.
  if (input.compiled) {
    const compiledCheck = DocxFidelityCompilationResultSchema.safeParse(input.compiled);
    if (!compiledCheck.success) {
      violations.push(`COMPILED_RESULT_SCHEMA_INVALID: ${compiledCheck.error.issues[0]?.message ?? 'unknown'}`);
    } else {
      const { ir, lossReport, placementPlan } = compiledCheck.data;
      DocxFidelityIRSchema.parse(ir);
      DocxLossAccountingReportSchema.parse(lossReport);
      DocxNativePlacementPlanSchema.parse(placementPlan);

      if (ir.source.sha256 !== article.sourceSha256 || ir.fingerprints.sourceBytesSha256 !== article.sourceSha256) {
        violations.push('COMPILED_SOURCE_SHA256_MISMATCH: IR source hash does not match article.sourceSha256.');
      }
      if (lossReport.sourceSha256 !== article.sourceSha256 || placementPlan.sourceSha256 !== article.sourceSha256) {
        violations.push('COMPILED_REPORT_SHA256_MISMATCH: lossReport/placementPlan sourceSha256 mismatches article.sourceSha256.');
      }
      if (placementPlan.expectedTextSha256 !== sha256(placementPlan.expectedCanonicalText)) {
        violations.push('PLACEMENT_PLAN_TEXT_HASH_MISMATCH: expectedTextSha256 does not match expectedCanonicalText.');
      }

      const seenBlockIds = new Set<string>();
      for (let i = 0; i < ir.blocks.length; i++) {
        const block = ir.blocks[i]!;
        if (block.sourceOrder !== i) {
          violations.push(`IR_BLOCK_ORDER_NOT_CONTIGUOUS: ${block.id} has sourceOrder ${block.sourceOrder}, expected ${i}.`);
          break;
        }
        if (seenBlockIds.has(block.id)) {
          violations.push(`IR_BLOCK_ID_DUPLICATE: ${block.id}.`);
          break;
        }
        seenBlockIds.add(block.id);

        // Deleted revisions must never carry non-null accepted offsets.
        if (block.kind === 'paragraph') {
          for (const rev of block.revisions) {
            if (rev.kind === 'deletion' && (rev.startUtf16 !== null || rev.endUtf16 !== null)) {
              violations.push(`TRACKED_DELETION_OFFSET_LEAK: ${block.id} deletion has accepted UTF-16 offsets.`);
            }
          }
        }
      }

      // Placement blocks must preserve paragraph block order & exact character text.
      const irParagraphs = ir.blocks.filter((b) => b.kind === 'paragraph');
      if (placementPlan.placementBlocks.length !== irParagraphs.length) {
        violations.push(
          `PLACEMENT_BLOCK_COUNT_MISMATCH: placementBlocks=${placementPlan.placementBlocks.length} !== irParagraphs=${irParagraphs.length}.`,
        );
      } else {
        for (let i = 0; i < irParagraphs.length; i++) {
          const irPara = irParagraphs[i]!;
          const placeBlock = placementPlan.placementBlocks[i]!;
          if (placeBlock.sourceBlockId !== irPara.id || placeBlock.sourceOrder !== irPara.sourceOrder || placeBlock.text !== irPara.text) {
            violations.push(`PLACEMENT_BLOCK_FIDELITY_MISMATCH: block ${irPara.id} altered in placementPlan.`);
            break;
          }
        }
      }

      // Loss report completeness & fail-closed disposition checks.
      const s = lossReport.summary;
      if (s.totalSourceBlocks !== ir.blocks.length || s.supportedBlocks + s.reviewRequiredBlocks + s.unsupportedBlocks !== s.totalSourceBlocks) {
        lossAccountingComplete = false;
        violations.push('COMPILED_LOSS_SUMMARY_BLOCK_MISMATCH: summary block counts do not partition ir.blocks.');
      }
      if (s.preservedCharacters + s.reviewRequiredCharacters + s.unsupportedCharacters !== s.totalCharacters) {
        lossAccountingComplete = false;
        violations.push('COMPILED_LOSS_SUMMARY_CHAR_MISMATCH: summary character counts do not partition totalCharacters.');
      }
      const hasUnsupported = s.unsupportedBlocks > 0 || lossReport.findings.some((f) => f.disposition === 'unsupported');
      if (hasUnsupported && lossReport.overallDisposition !== 'unsupported') {
        violations.push('FAIL_CLOSED_DISPOSITION_VIOLATION: unsupported findings require overallDisposition="unsupported".');
      }
      if (hasUnsupported && placementPlan.placementEligibility !== 'ineligible') {
        violations.push('FAIL_CLOSED_PLACEMENT_VIOLATION: unsupported findings require placementEligibility="ineligible".');
      }
      if (placementPlan.tablePlans.some((t) => t.table.nativePlacement !== 'blocked-goal-a')) {
        violations.push('TABLE_POLICY_VIOLATION: table nativePlacement must remain "blocked-goal-a".');
      }
    }
  }

  // Verify raw DocxContentLedger when supplied.
  if (input.ledger) {
    const ledger = input.ledger;
    if (ledger.fingerprints.sourceBytesSha256 !== article.sourceSha256) {
      violations.push('LEDGER_SOURCE_SHA256_MISMATCH: ledger sourceBytesSha256 mismatches article.sourceSha256.');
    }
    if (ledger.normalization.unicode !== 'none') {
      violations.push(`LEDGER_NORMALIZATION_VIOLATION: expected unicode="none", got ${ledger.normalization.unicode}.`);
    }
    if (ledger.normalization.revisionView !== 'accepted-insertions-included-deletions-excluded') {
      violations.push(`LEDGER_REVISION_VIEW_VIOLATION: unexpected revisionView ${ledger.normalization.revisionView}.`);
    }
    const seenLedgerIds = new Set<string>();
    for (let i = 0; i < ledger.blocks.length; i++) {
      const b = ledger.blocks[i]!;
      if (b.sourceOrder !== i || seenLedgerIds.has(b.id)) {
        violations.push(`LEDGER_BLOCK_ORDER_OR_ID_INVALID at index ${i}.`);
        break;
      }
      seenLedgerIds.add(b.id);
    }
    if (input.compiled) {
      if (ledger.fingerprints.sourceTextSha256 !== input.compiled.ir.fingerprints.sourceTextSha256) {
        violations.push('LEDGER_IR_TEXT_HASH_MISMATCH: ledger.sourceTextSha256 !== ir.sourceTextSha256.');
      }
      if (ledger.fingerprints.representationSha256 !== input.compiled.ir.fingerprints.representationSha256) {
        violations.push('LEDGER_IR_REPRESENTATION_HASH_MISMATCH: ledger.representationSha256 !== ir.representationSha256.');
      }
    }
  }

  // Compute expected logical text & optional candidate comparison.
  const expectedParagraphs = input.compiled
    ? input.compiled.placementPlan.placementBlocks.map((b) => b.text)
    : article.segments.map((s) => s.text);
  const expectedExactStream = input.compiled
    ? input.compiled.placementPlan.expectedCanonicalText
    : expectedParagraphs.join('\n');
  const expectedLogicalStream = canonicalizeLogicalManuscriptText(expectedParagraphs.join('\n'), {
    mode: 'presentation-tolerant',
  });

  const expectedExactTextSha256 = sha256(expectedExactStream);
  const expectedLogicalTextSha256 = sha256(expectedLogicalStream);

  let matchKind: LogicalManuscriptPreservationReport['matchKind'] = 'not-compared';
  let candidateExactTextSha256: string | null = null;
  let candidateLogicalTextSha256: string | null = null;

  if (input.candidateText !== undefined && input.candidateParagraphs !== undefined) {
    violations.push('AMBIGUOUS_CANDIDATE_INPUT: provide either candidateText or candidateParagraphs, not both.');
  } else if (input.candidateParagraphs !== undefined) {
    const candidateExactStream = input.compiled
      ? input.candidateParagraphs.join('\r')
      : input.candidateParagraphs.join('\n');
    const candidateLogicalStream = canonicalizeLogicalManuscriptText(input.candidateParagraphs.join('\n'), {
      mode: 'presentation-tolerant',
    });
    candidateExactTextSha256 = sha256(candidateExactStream);
    candidateLogicalTextSha256 = sha256(candidateLogicalStream);

    if (input.candidateParagraphs.length !== expectedParagraphs.length) {
      matchKind = 'corrupted';
      violations.push(
        `PARAGRAPH_COUNT_MISMATCH: expected ${expectedParagraphs.length} paragraphs, got ${input.candidateParagraphs.length}.`,
      );
    } else if (candidateExactStream === expectedExactStream) {
      matchKind = 'exact';
    } else {
      const allLogicallyEquivalent = expectedParagraphs.every(
        (exp, idx) =>
          canonicalizeLogicalManuscriptText(input.candidateParagraphs![idx]!, { mode: 'presentation-tolerant' }) ===
          canonicalizeLogicalManuscriptText(exp, { mode: 'presentation-tolerant' }),
      );
      if (allLogicallyEquivalent) {
        matchKind = 'presentation-equivalent';
        if (input.allowPresentationDifferences === false) {
          violations.push('EXACT_TEXT_MISMATCH: presentation differences were disallowed.');
        }
      } else {
        matchKind = 'corrupted';
        const firstDiffIdx = expectedParagraphs.findIndex(
          (exp, idx) =>
            canonicalizeLogicalManuscriptText(input.candidateParagraphs![idx]!, { mode: 'presentation-tolerant' }) !==
            canonicalizeLogicalManuscriptText(exp, { mode: 'presentation-tolerant' }),
        );
        violations.push(`PROSE_CORRUPTION_DETECTED: paragraph ${firstDiffIdx} differs logically from source manuscript.`);
      }
    }
  } else if (input.candidateText !== undefined) {
    const candidateLogicalStream = canonicalizeLogicalManuscriptText(input.candidateText, {
      mode: 'presentation-tolerant',
    });
    candidateExactTextSha256 = sha256(input.candidateText);
    candidateLogicalTextSha256 = sha256(candidateLogicalStream);

    if (input.candidateText === expectedExactStream) {
      matchKind = 'exact';
    } else if (candidateLogicalStream === expectedLogicalStream) {
      matchKind = 'presentation-equivalent';
      if (input.allowPresentationDifferences === false) {
        violations.push('EXACT_TEXT_MISMATCH: presentation differences were disallowed.');
      }
    } else {
      matchKind = 'corrupted';
      violations.push('PROSE_CORRUPTION_DETECTED: candidateText differs logically from source manuscript.');
    }
  }

  return {
    valid: violations.length === 0,
    contractId: 'C:FW-0.4.2>FW-2.1.1',
    sourceSha256: article.sourceSha256,
    expectedExactTextSha256,
    expectedLogicalTextSha256,
    candidateExactTextSha256,
    candidateLogicalTextSha256,
    blockCount: article.segments.length,
    sourceBlockIds,
    matchKind,
    lossAccountingComplete,
    violations,
  };
}

/**
 * Fail-closed verification wrapper over `evaluateLogicalManuscriptPreservation`.
 * Throws `MANUSCRIPT_PRESERVATION_VIOLATION` if any preservation invariant fails.
 */
export function verifyLogicalManuscriptPreservation(
  input: VerifyLogicalManuscriptPreservationInput,
): LogicalManuscriptPreservationReport {
  const report = evaluateLogicalManuscriptPreservation(input);
  if (!report.valid) {
    throw new Error(`MANUSCRIPT_PRESERVATION_VIOLATION: ${report.violations.join(' | ')}`);
  }
  return report;
}
