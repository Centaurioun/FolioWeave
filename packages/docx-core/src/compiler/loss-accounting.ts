import type { DocxContentLedger } from '../content-ledger.ts';
import type { DocxNotePlacementPreparation } from '../note-preparation.ts';
import type { DocxMediaLibrary } from '../media-preparation.ts';
import { isUnsupportedConstructFlag } from '../ooxml-traversal.ts';
import type {
  DocxFidelityBlock,
  DocxFidelityFieldReference,
  DocxFidelityParagraphBlock,
  DocxFidelityTableBlock,
  DocxLossAccountingReport,
  DocxLossFinding,
  DocxLossSummary,
} from './ir-types.ts';

export interface LossAccountingInput {
  ledger: DocxContentLedger;
  blocks: DocxFidelityBlock[];
  notes: DocxNotePlacementPreparation;
  mediaLibrary: DocxMediaLibrary;
}

const BENIGN_NOTE_CONSTRUCT_EXACT = new Set([
  'unhandled-word-element:w:footnoteRef',
  'unhandled-word-element:w:endnoteRef',
  'unhandled-word-element:w:proofErr',
  'rendered-page-break-hint',
  'hyperlink',
  'hyperlink-not-representable-in-native-placement',
  'hyperlink-relationship-ambiguous',
  'hyperlink-relationship-type-mismatch',
  'hyperlink-target-unresolved',
  'simple-field-instruction',
  'tracked-insertion',
  'tracked-deletion',
  'embedded-image-reference',
  'symbol-font-dependent-character',
  'positional-tab-layout',
  'unlinked-note',
]);

function isBenignNoteConstruct(construct: string): boolean {
  if (BENIGN_NOTE_CONSTRUCT_EXACT.has(construct)) return true;
  if (isUnsupportedConstructFlag(construct)) return false;
  return (
    construct.startsWith('paragraph-property:') ||
    construct.startsWith('run-property:') ||
    construct.startsWith('character-style:') ||
    construct.startsWith('character-style-not-representable-in-native-placement:') ||
    construct.startsWith('run-formatting-explicit-off-toggle:') ||
    construct.startsWith('layout-break:')
  );
}

function isNoteContentHardUnsupported(
  ledger: DocxContentLedger,
  kind: 'footnote' | 'endnote',
  noteId: string,
): boolean {
  const note = ledger.notes.find((n) => n.kind === kind && n.id === noteId);
  if (!note) return true;
  return !note.unsupportedConstructs.every(isBenignNoteConstruct);
}

function deduplicateFindings(findings: DocxLossFinding[]): DocxLossFinding[] {
  const seen = new Set<string>();
  const output: DocxLossFinding[] = [];
  for (const f of findings) {
    const key = `${f.sourcePath}\0${f.blockId ?? ''}\0${f.construct}\0${f.disposition}\0${f.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      output.push(f);
    }
  }
  return output;
}

function appendLedgerFindings(
  ledger: DocxContentLedger,
  blocks: readonly DocxFidelityBlock[],
  findings: DocxLossFinding[],
): void {
  for (const item of ledger.unsupportedConstructs) {
    let disposition = item.disposition;
    if (item.construct.startsWith('merged-or-spanned-table-cell:')) {
      const tableBlock = blocks.find((b) => b.kind === 'table' && item.sourcePath.startsWith(b.sourcePath));
      if (tableBlock && tableBlock.kind === 'table' && tableBlock.classification !== 'unsupported') {
        disposition = 'review-required';
      }
    }
    findings.push({
      sourcePath: item.sourcePath,
      blockId: null,
      construct: item.construct,
      disposition,
      reason: `Kaynak belgede ${disposition === 'unsupported' ? 'desteklenmeyen' : 'inceleme gerektiren'} öğe: ${item.construct}`,
      evidenceText: item.evidenceText ?? null,
    });
  }
}

function fieldFindingDisposition(field: DocxFidelityFieldReference): DocxLossFinding['disposition'] {
  return field.classification === 'unsupported' ? 'unsupported' : 'review-required';
}

function fieldFindingReason(field: DocxFidelityFieldReference): string {
  if (field.classification === 'unsupported') return field.reason ?? 'Desteklenmeyen alan kodu (field instruction)';
  if (field.classification === 'review-required') return field.reason ?? 'İnceleme gerektiren alan kodu (ör. yer imi başvurusu)';
  return 'Field text is preserved, but its target and field semantics are not representable by the native placement contract.';
}

function appendParagraphFindings(block: DocxFidelityParagraphBlock, findings: DocxLossFinding[]): void {
  for (const run of block.runs) {
    if (run.formatting.characterStyle === null) continue;
    findings.push({
      sourcePath: block.sourcePath,
      blockId: block.id,
      construct: `character-style:${run.formatting.characterStyle}`,
      disposition: 'review-required',
      reason: 'Character style is preserved in the fidelity IR but is not representable by the native placement contract.',
      evidenceText: run.text || null,
    });
  }
  for (const hyperlink of block.hyperlinks) {
    findings.push({
      sourcePath: hyperlink.sourcePath,
      blockId: block.id,
      construct: 'hyperlink',
      disposition: 'review-required',
      reason: 'Hyperlink target and range are preserved in the fidelity IR but are not representable by the native placement contract.',
      evidenceText: hyperlink.displayText || null,
    });
  }
  if (block.classification !== 'supported-text') {
    const disposition = block.classification === 'unsupported' ? 'unsupported' : 'review-required';
    const label = disposition === 'unsupported' ? 'desteklenmeyen' : 'inceleme gerektiren';
    for (const construct of block.unsupportedConstructs) {
      findings.push({
        sourcePath: block.sourcePath,
        blockId: block.id,
        construct,
        disposition,
        reason: `Paragrafta ${label} yapı tespit edildi: ${construct}`,
        evidenceText: block.text || null,
      });
    }
  }
  for (const field of block.fieldReferences) {
    findings.push({
      sourcePath: field.sourcePath,
      blockId: block.id,
      construct: `field:${field.kind}`,
      disposition: fieldFindingDisposition(field),
      reason: fieldFindingReason(field),
      evidenceText: field.displayText || null,
    });
  }
}

const TABLE_UNSUPPORTED_PREFIXES = ['table-xml-', 'invalid-', 'duplicate-'] as const;
const TABLE_UNSUPPORTED_SUBSTRINGS = ['mismatch', 'exceeded', 'unsafe'] as const;

function isHardUnsupportedTableConstruct(tableClass: DocxFidelityTableBlock['classification'], construct: string): boolean {
  if (tableClass === 'unsupported') return true;
  if (TABLE_UNSUPPORTED_PREFIXES.some((prefix) => construct.startsWith(prefix))) return true;
  return TABLE_UNSUPPORTED_SUBSTRINGS.some((sub) => construct.includes(sub));
}

function appendTableFindings(block: DocxFidelityTableBlock, findings: DocxLossFinding[]): void {
  for (const construct of block.unsupportedConstructs) {
    const isUnsupported = isHardUnsupportedTableConstruct(block.classification, construct);
    findings.push({
      sourcePath: block.sourcePath,
      blockId: block.id,
      construct,
      disposition: isUnsupported ? 'unsupported' : 'review-required',
      reason: `Tablo yapısında ${isUnsupported ? 'desteklenmeyen' : 'inceleme gerektiren'} yapı: ${construct}`,
      evidenceText: block.text || null,
    });
  }
}

function appendNoteFindings(
  ledger: DocxContentLedger,
  notes: DocxNotePlacementPreparation,
  findings: DocxLossFinding[],
): void {
  for (const issue of notes.issues) {
    const isUnsupported =
      issue.code === 'invalid-note-anchor' ||
      issue.code === 'nested-note-reference' ||
      (issue.code === 'unsupported-note-content' && isNoteContentHardUnsupported(ledger, issue.kind, issue.noteId));
    findings.push({
      sourcePath: issue.sourcePath,
      blockId: null,
      construct: `note:${issue.kind}:${issue.code}`,
      disposition: isUnsupported ? 'unsupported' : 'review-required',
      reason: `Dipnot/sonnot sorunu: ${issue.code} (${issue.kind} #${issue.noteId})`,
      evidenceText: null,
    });
  }
}

const MEDIA_HARD_UNSUPPORTED = new Set([
  'asset-metadata-conflict',
  'asset-byte-length-invalid',
  'image-content-type-unsupported',
  'relationship-unresolved',
]);

function appendMediaFindings(mediaLibrary: DocxMediaLibrary, findings: DocxLossFinding[]): void {
  for (const asset of mediaLibrary.assets) {
    if (asset.preparationStatus !== 'blocked') continue;
    for (const reason of asset.blockedReasons) {
      const occurrence = asset.occurrences[0];
      findings.push({
        sourcePath: occurrence ? occurrence.sourcePath : `word/media/${asset.id}`,
        blockId: occurrence ? occurrence.sourceBlockId : null,
        construct: `media:${reason}`,
        disposition: MEDIA_HARD_UNSUPPORTED.has(reason) ? 'unsupported' : 'review-required',
        reason: `Görsel varlığı engellendi: ${reason} (Varlık: ${asset.id})`,
        evidenceText: asset.captions[0]?.text ?? null,
      });
    }
  }
}

function accumulateBlockStats(blocks: readonly DocxFidelityBlock[], findings: DocxLossFinding[]) {
  const stats = {
    supportedBlocks: 0, reviewRequiredBlocks: 0, unsupportedBlocks: 0,
    totalCharacters: 0, preservedCharacters: 0, reviewRequiredCharacters: 0,
    unsupportedCharacters: 0, totalCodePoints: 0, tableCount: 0, fieldReferenceCount: 0,
  };
  for (const block of blocks) {
    const charLen = block.text.length;
    stats.totalCharacters += charLen;
    stats.totalCodePoints += Array.from(block.text).length;
    if (block.kind === 'paragraph') {
      stats.fieldReferenceCount += block.fieldReferences.length;
      appendParagraphFindings(block, findings);
      if (block.classification === 'unsupported') {
        stats.unsupportedBlocks += 1;
        stats.unsupportedCharacters += charLen;
      } else if (block.classification === 'review-required') {
        stats.reviewRequiredBlocks += 1;
        stats.reviewRequiredCharacters += charLen;
      } else {
        stats.supportedBlocks += 1;
        stats.preservedCharacters += charLen;
      }
      continue;
    }
    if (block.kind === 'table') {
      stats.tableCount += 1;
      appendTableFindings(block, findings);
      if (block.classification === 'unsupported') {
        stats.unsupportedBlocks += 1;
        stats.unsupportedCharacters += charLen;
      } else {
        stats.reviewRequiredBlocks += 1;
        stats.reviewRequiredCharacters += charLen;
      }
      continue;
    }
    stats.unsupportedBlocks += 1;
    stats.unsupportedCharacters += charLen;
    findings.push({
      sourcePath: block.sourcePath,
      blockId: block.id,
      construct: block.construct,
      disposition: 'unsupported',
      reason: `Desteklenmeyen gövde bloğu: ${block.construct}`,
      evidenceText: block.evidenceText ?? block.text ?? null,
    });
  }
  return stats;
}

export function generateDocxLossReport(input: LossAccountingInput): DocxLossAccountingReport {
  const { ledger, blocks, notes, mediaLibrary } = input;
  const findings: DocxLossFinding[] = [];
  appendLedgerFindings(ledger, blocks, findings);
  const stats = accumulateBlockStats(blocks, findings);
  appendNoteFindings(ledger, notes, findings);
  appendMediaFindings(mediaLibrary, findings);

  const uniqueFindings = deduplicateFindings(findings);
  const hasUnsupported = stats.unsupportedBlocks > 0 || uniqueFindings.some((f) => f.disposition === 'unsupported');
  const hasReviewRequired = stats.reviewRequiredBlocks > 0 || uniqueFindings.some((f) => f.disposition === 'review-required');
  const overallDisposition: 'supported' | 'review-required' | 'unsupported' = hasUnsupported
    ? 'unsupported'
    : hasReviewRequired
      ? 'review-required'
      : 'supported';

  const summary: DocxLossSummary = {
    totalSourceBlocks: blocks.length,
    supportedBlocks: stats.supportedBlocks,
    reviewRequiredBlocks: stats.reviewRequiredBlocks,
    unsupportedBlocks: stats.unsupportedBlocks,
    totalCharacters: stats.totalCharacters,
    preservedCharacters: stats.preservedCharacters,
    reviewRequiredCharacters: stats.reviewRequiredCharacters,
    unsupportedCharacters: stats.unsupportedCharacters,
    totalCodePoints: stats.totalCodePoints,
    tableCount: stats.tableCount,
    footnoteCount: notes.definitions.filter((d) => d.kind === 'footnote').length,
    endnoteCount: notes.definitions.filter((d) => d.kind === 'endnote').length,
    mediaAssetCount: mediaLibrary.assets.length,
    fieldReferenceCount: stats.fieldReferenceCount,
  };

  return {
    format: 'folioweave-docx-loss-accounting-report',
    version: 1,
    sourceSha256: ledger.fingerprints.sourceBytesSha256,
    overallDisposition,
    summary,
    findings: uniqueFindings,
  };
}
