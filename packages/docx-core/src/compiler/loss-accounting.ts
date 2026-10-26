import type { DocxContentLedger, ContentLedgerBlock } from '../content-ledger.ts';
import type { DocxNotePlacementPreparation } from '../note-preparation.ts';
import type { DocxMediaLibrary } from '../media-preparation.ts';
import type {
  DocxFidelityBlock,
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

export function generateDocxLossReport(input: LossAccountingInput): DocxLossAccountingReport {
  const { ledger, blocks, notes, mediaLibrary } = input;
  const findings: DocxLossFinding[] = [];

  // 1. Findings from ledger-level unsupported constructs
  for (const item of ledger.unsupportedConstructs) {
    let disposition = item.disposition;
    if (item.construct.startsWith('merged-or-spanned-table-cell:')) {
      const tableBlock = blocks.find(
        (b) => b.kind === 'table' && item.sourcePath.startsWith(b.sourcePath),
      );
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

  // 2. Findings from blocks (paragraphs, tables, unsupported blocks)
  let supportedBlocks = 0;
  let reviewRequiredBlocks = 0;
  let unsupportedBlocks = 0;

  let totalCharacters = 0;
  let preservedCharacters = 0;
  let reviewRequiredCharacters = 0;
  let unsupportedCharacters = 0;
  let totalCodePoints = 0;

  let tableCount = 0;
  let fieldReferenceCount = 0;

  for (const block of blocks) {
    const charLen = block.text.length;
    const codePointLen = Array.from(block.text).length;
    totalCharacters += charLen;
    totalCodePoints += codePointLen;

    if (block.kind === 'paragraph') {
      fieldReferenceCount += block.fieldReferences.length;

      // Preserve detailed inline fidelity in the IR while explicitly recording
      // constructs that the native placement block cannot carry.
      for (const run of block.runs) {
        if (run.formatting.characterStyle !== null) {
          findings.push({
            sourcePath: block.sourcePath,
            blockId: block.id,
            construct: `character-style:${run.formatting.characterStyle}`,
            disposition: 'review-required',
            reason: 'Character style is preserved in the fidelity IR but is not representable by the native placement contract.',
            evidenceText: run.text || null,
          });
        }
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

      // Check paragraph classification
      if (block.classification === 'unsupported') {
        unsupportedBlocks += 1;
        unsupportedCharacters += charLen;
        for (const construct of block.unsupportedConstructs) {
          findings.push({
            sourcePath: block.sourcePath,
            blockId: block.id,
            construct,
            disposition: 'unsupported',
            reason: `Paragrafta desteklenmeyen yapı tespit edildi: ${construct}`,
            evidenceText: block.text || null,
          });
        }
      } else if (block.classification === 'review-required') {
        reviewRequiredBlocks += 1;
        reviewRequiredCharacters += charLen;
        for (const construct of block.unsupportedConstructs) {
          findings.push({
            sourcePath: block.sourcePath,
            blockId: block.id,
            construct,
            disposition: 'review-required',
            reason: `Paragrafta inceleme gerektiren yapı tespit edildi: ${construct}`,
            evidenceText: block.text || null,
          });
        }
      } else {
        supportedBlocks += 1;
        preservedCharacters += charLen;
      }

      // Check field references within paragraph
      for (const field of block.fieldReferences) {
        if (field.classification === 'unsupported') {
          findings.push({
            sourcePath: field.sourcePath,
            blockId: block.id,
            construct: `field:${field.kind}`,
            disposition: 'unsupported',
            reason: field.reason ?? 'Desteklenmeyen alan kodu (field instruction)',
            evidenceText: field.displayText || null,
          });
        } else if (field.classification === 'review-required') {
          findings.push({
            sourcePath: field.sourcePath,
            blockId: block.id,
            construct: `field:${field.kind}`,
            disposition: 'review-required',
            reason: field.reason ?? 'İnceleme gerektiren alan kodu (ör. yer imi başvurusu)',
            evidenceText: field.displayText || null,
          });
        } else {
          // Supported field text can be placed as plain text, but the native
          // block cannot preserve its target or field semantics.
          findings.push({
            sourcePath: field.sourcePath,
            blockId: block.id,
            construct: `field:${field.kind}`,
            disposition: 'review-required',
            reason: 'Field text is preserved, but its target and field semantics are not representable by the native placement contract.',
            evidenceText: field.displayText || null,
          });
        }
      }
    } else if (block.kind === 'table') {
      tableCount += 1;
      if (block.classification === 'unsupported') {
        unsupportedBlocks += 1;
        unsupportedCharacters += charLen;
      } else {
        // Tables are marked 'preparation-ready' or 'review-required' structurally,
        // but require review for native placement.
        reviewRequiredBlocks += 1;
        reviewRequiredCharacters += charLen;
      }

      for (const construct of block.unsupportedConstructs) {
        const isUnsupported =
          block.classification === 'unsupported' ||
          construct.startsWith('table-xml-') ||
          construct.startsWith('invalid-') ||
          construct.startsWith('duplicate-') ||
          construct.includes('mismatch') ||
          construct.includes('exceeded') ||
          construct.includes('unsafe');

        findings.push({
          sourcePath: block.sourcePath,
          blockId: block.id,
          construct,
          disposition: isUnsupported ? 'unsupported' : 'review-required',
          reason: `Tablo yapısında ${isUnsupported ? 'desteklenmeyen' : 'inceleme gerektiren'} yapı: ${construct}`,
          evidenceText: block.text || null,
        });
      }
    } else if (block.kind === 'unsupported') {
      unsupportedBlocks += 1;
      unsupportedCharacters += charLen;
      findings.push({
        sourcePath: block.sourcePath,
        blockId: block.id,
        construct: block.construct,
        disposition: 'unsupported',
        reason: `Desteklenmeyen gövde bloğu: ${block.construct}`,
        evidenceText: block.evidenceText ?? block.text ?? null,
      });
    }
  }

  // 3. Findings from notes
  for (const issue of notes.issues) {
    const isUnsupported =
      issue.code === 'invalid-note-anchor' ||
      issue.code === 'unsupported-note-content' ||
      issue.code === 'nested-note-reference';

    findings.push({
      sourcePath: issue.sourcePath,
      blockId: null,
      construct: `note:${issue.kind}:${issue.code}`,
      disposition: isUnsupported ? 'unsupported' : 'review-required',
      reason: `Dipnot/sonnot sorunu: ${issue.code} (${issue.kind} #${issue.noteId})`,
      evidenceText: null,
    });
  }

  // 4. Findings from media library
  for (const asset of mediaLibrary.assets) {
    if (asset.preparationStatus === 'blocked') {
      for (const reason of asset.blockedReasons) {
        const isUnsupported =
          reason === 'asset-metadata-conflict' ||
          reason === 'asset-byte-length-invalid' ||
          reason === 'image-content-type-unsupported' ||
          reason === 'relationship-unresolved';

        const occurrence = asset.occurrences[0];
        findings.push({
          sourcePath: occurrence ? occurrence.sourcePath : `word/media/${asset.id}`,
          blockId: occurrence ? occurrence.sourceBlockId : null,
          construct: `media:${reason}`,
          disposition: isUnsupported ? 'unsupported' : 'review-required',
          reason: `Görsel varlığı engellendi: ${reason} (Varlık: ${asset.id})`,
          evidenceText: asset.captions[0]?.text ?? null,
        });
      }
    }
  }

  // 5. Compute overall disposition (fail-closed)
  const uniqueFindings = deduplicateFindings(findings);
  const hasUnsupported =
    unsupportedBlocks > 0 ||
    uniqueFindings.some((f) => f.disposition === 'unsupported');

  const hasReviewRequired =
    reviewRequiredBlocks > 0 ||
    uniqueFindings.some((f) => f.disposition === 'review-required');

  const overallDisposition: 'supported' | 'review-required' | 'unsupported' = hasUnsupported
    ? 'unsupported'
    : hasReviewRequired
    ? 'review-required'
    : 'supported';

  const footnoteCount = notes.definitions.filter((d) => d.kind === 'footnote').length;
  const endnoteCount = notes.definitions.filter((d) => d.kind === 'endnote').length;

  const summary: DocxLossSummary = {
    totalSourceBlocks: blocks.length,
    supportedBlocks,
    reviewRequiredBlocks,
    unsupportedBlocks,
    totalCharacters,
    preservedCharacters,
    reviewRequiredCharacters,
    unsupportedCharacters,
    totalCodePoints,
    tableCount,
    footnoteCount,
    endnoteCount,
    mediaAssetCount: mediaLibrary.assets.length,
    fieldReferenceCount,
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
