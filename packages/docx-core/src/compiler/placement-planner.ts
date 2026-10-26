import crypto from 'node:crypto';
import type {
  DocxFidelityIR,
  DocxLossAccountingReport,
  DocxMediaPlacementPlan,
  DocxNativePlacementPlan,
  DocxNotePlacementPlan,
  DocxPlacementBlock,
  DocxTablePlacementPlan,
} from './ir-types.ts';

function digest(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Generates a PR #40-compatible native placement plan and forward-compatible
 * manifests for tables, notes, and media.
 */
export function generateDocxNativePlacementPlan(
  ir: DocxFidelityIR,
  lossReport: DocxLossAccountingReport,
): DocxNativePlacementPlan {
  const placementBlocks: DocxPlacementBlock[] = [];
  const expectedTextSegments: string[] = [];

  for (const block of ir.blocks) {
    if (block.kind === 'paragraph') {
      const runs = block.runs.map((r) => ({
        text: r.text,
        bold: r.formatting.bold,
        italic: r.formatting.italic,
        underline: r.formatting.underline,
      }));

      placementBlocks.push({
        sourceOrder: block.sourceOrder,
        sourceBlockId: block.id,
        text: block.text,
        styleName: block.styleName,
        runs,
      });

      expectedTextSegments.push(block.text);
    }
  }

  const expectedCanonicalText = expectedTextSegments.join('\r');
  const expectedTextSha256 = digest(expectedCanonicalText);

  // Build forward-compatible structural manifests
  const tablePlans: DocxTablePlacementPlan[] = [];
  for (const block of ir.blocks) {
    if (block.kind === 'table') {
      tablePlans.push({
        blockId: block.id,
        sourceOrder: block.sourceOrder,
        table: block.table,
      });
    }
  }

  const notePlans: DocxNotePlacementPlan[] =
    ir.notes.references.length > 0 || ir.notes.definitions.length > 0
      ? [
          {
            references: ir.notes.references,
            definitions: ir.notes.definitions,
          },
        ]
      : [];

  const mediaPlans: DocxMediaPlacementPlan[] =
    ir.mediaLibrary.assets.length > 0
      ? [
          {
            assets: ir.mediaLibrary.assets,
          },
        ]
      : [];

  // Determine placement eligibility and block reasons
  const blockReasons: string[] = [];

  if (lossReport.overallDisposition === 'unsupported') {
    blockReasons.push('unsupported-content-present');
  }

  const unsupportedBlockCount = ir.blocks.filter(
    (b) => b.classification === 'unsupported',
  ).length;
  if (unsupportedBlockCount > 0) {
    blockReasons.push(`contains-${unsupportedBlockCount}-unsupported-blocks`);
  }

  if (tablePlans.length > 0) {
    blockReasons.push('contains-tables-requiring-native-table-engine');
  }

  if (ir.notes.references.length > 0) {
    blockReasons.push('contains-notes-requiring-native-note-engine');
  }

  const blockedMediaCount = ir.mediaLibrary.assets.filter(
    (a) => a.preparationStatus === 'blocked',
  ).length;
  if (blockedMediaCount > 0) {
    blockReasons.push(`contains-${blockedMediaCount}-blocked-media-assets`);
  }

  const reviewRequiredFieldCount = ir.blocks
    .filter((b): b is Extract<typeof b, { kind: 'paragraph' }> => b.kind === 'paragraph')
    .flatMap((b) => b.fieldReferences)
    .filter((f) => f.classification === 'review-required').length;
  if (reviewRequiredFieldCount > 0) {
    blockReasons.push('contains-field-references-requiring-review');
  }

  if (lossReport.findings.some((finding) => finding.construct.startsWith('character-style:'))) {
    blockReasons.push('contains-character-styles-not-representable-in-native-placement');
  }

  if (lossReport.findings.some((finding) => finding.construct === 'hyperlink')) {
    blockReasons.push('contains-hyperlinks-not-representable-in-native-placement');
  }

  if (
    lossReport.findings.some(
      (finding) => finding.construct.startsWith('field:') && finding.disposition === 'review-required',
    )
  ) {
    blockReasons.push('contains-fields-requiring-review');
  }

  const hasIssues = ir.notes.issues.length > 0;
  if (hasIssues) {
    blockReasons.push('contains-note-preparation-issues');
  }

  let placementEligibility: 'eligible' | 'requires-review' | 'ineligible';
  if (
    lossReport.overallDisposition === 'unsupported' ||
    unsupportedBlockCount > 0 ||
    ir.notes.issues.some(
      (i) =>
        i.code === 'missing-note-definition' ||
        i.code === 'invalid-note-anchor' ||
        i.code === 'unsupported-note-content' ||
        i.code === 'nested-note-reference',
    )
  ) {
    placementEligibility = 'ineligible';
  } else if (
    lossReport.overallDisposition === 'review-required' ||
    tablePlans.length > 0 ||
    ir.notes.references.length > 0 ||
    ir.mediaLibrary.assets.length > 0 ||
    blockReasons.length > 0
  ) {
    placementEligibility = 'requires-review';
  } else {
    placementEligibility = 'eligible';
  }

  return {
    format: 'folioweave-docx-native-placement-plan',
    version: 1,
    sourceSha256: ir.source.sha256,
    placementEligibility,
    blockReasons: [...new Set(blockReasons)].sort(),
    placementBlocks,
    expectedCanonicalText,
    expectedTextSha256,
    tablePlans,
    notePlans,
    mediaPlans,
  };
}
