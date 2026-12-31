import { z } from 'zod';
import type { PreparedCharacterRun } from '../run-fidelity.ts';
import type { PreparedDocxTable, PreparedDocxTableCell } from '../table-preparation.ts';
import type {
  DocxNotePreparationIssue,
  PreparedDocxNoteDefinition,
  PreparedDocxNoteReference,
} from '../note-preparation.ts';
import type { DocxFieldReferencePreparation } from '../reference-preparation.ts';
import type {
  DocxMediaAsset,
  DocxMediaLibrary,
  DocxMediaOccurrence,
  DocxMediaRightsDeclaration,
} from '../media-preparation.ts';

export const SCHEMA_VERSION = '1.0.0' as const;

// ---------------------------------------------------------------------------
// 1. Run & Text Formatting Schemas
// ---------------------------------------------------------------------------

export const DocxFidelityRunFormattingSchema = z.object({
  bold: z.boolean(),
  italic: z.boolean(),
  underline: z.boolean(),
  characterStyle: z.string().nullable(),
});

export type DocxFidelityRunFormatting = z.infer<typeof DocxFidelityRunFormattingSchema>;

export const DocxFidelityRunFormattingHintsSchema = z.object({
  smallCaps: z.boolean().optional(),
  allCaps: z.boolean().optional(),
  vertAlign: z.enum(['superscript', 'subscript', 'baseline']).optional(),
  color: z.string().optional(),
  highlight: z.string().optional(),
  fontHint: z.string().optional(),
  fontSizeHalfPoints: z.number().int().positive().optional(),
  rtl: z.boolean().optional(),
  complexScript: z.boolean().optional(),
});

export type DocxFidelityRunFormattingHints = z.infer<typeof DocxFidelityRunFormattingHintsSchema>;

export const DocxFidelityRunSchema = z.object({
  id: z.string(),
  sourceOrder: z.number().int().nonnegative(),
  text: z.string(),
  startUtf16: z.number().int().nonnegative(),
  endUtf16: z.number().int().nonnegative(),
  startCodePoint: z.number().int().nonnegative(),
  endCodePoint: z.number().int().nonnegative(),
  formatting: DocxFidelityRunFormattingSchema,
  formattingHints: DocxFidelityRunFormattingHintsSchema.optional(),
  revision: z.enum(['accepted-insertion', 'deletion']).nullable().optional(),
});

export type DocxFidelityRun = z.infer<typeof DocxFidelityRunSchema>;

// ---------------------------------------------------------------------------
// 2. Note Reference & Anchor Schemas
// ---------------------------------------------------------------------------

export const DocxFidelityNoteReferenceRefSchema = z.object({
  kind: z.enum(['footnote', 'endnote']),
  noteId: z.string(),
  anchorUtf16: z.number().int().nonnegative(),
  anchorCodePoint: z.number().int().nonnegative().nullable(),
  sourcePath: z.string(),
  tableCoordinates: z.array(z.number().int().nonnegative()).nullable().optional(),
});

export type DocxFidelityNoteReferenceRef = z.infer<typeof DocxFidelityNoteReferenceRefSchema>;

// ---------------------------------------------------------------------------
// 3. Field Reference & Hyperlink Schemas
// ---------------------------------------------------------------------------

export const DocxFidelityFieldTargetSchema = z.object({
  type: z.enum(['uri', 'bookmark']),
  value: z.string(),
  anchor: z.string().nullable(),
});

export type DocxFidelityFieldTarget = z.infer<typeof DocxFidelityFieldTargetSchema>;

export const DocxFidelityFieldReferenceSchema = z.object({
  instruction: z.string(),
  kind: z.enum(['hyperlink', 'reference', 'page-reference', 'unknown']),
  displayText: z.string(),
  target: DocxFidelityFieldTargetSchema.nullable(),
  range: z.object({
    startUtf16: z.number().int().nonnegative(),
    endUtf16: z.number().int().nonnegative(),
    startCodePoint: z.number().int().nonnegative(),
    endCodePoint: z.number().int().nonnegative(),
  }),
  classification: z.enum(['supported-text', 'review-required', 'unsupported']),
  sourcePath: z.string(),
  revision: z.literal('accepted-insertion').nullable().optional(),
  reason: z.string().nullable(),
});

export type DocxFidelityFieldReference = z.infer<typeof DocxFidelityFieldReferenceSchema>;

export const DocxFidelityHyperlinkSchema = z.object({
  relationshipId: z.string().nullable(),
  target: z.string().nullable(),
  displayText: z.string(),
  startUtf16: z.number().int().nonnegative(),
  endUtf16: z.number().int().nonnegative(),
  sourcePath: z.string(),
});

export type DocxFidelityHyperlink = z.infer<typeof DocxFidelityHyperlinkSchema>;

// ---------------------------------------------------------------------------
// 4. Revision & Media Schemas
// ---------------------------------------------------------------------------

export const DocxFidelityRevisionSchema = z.object({
  kind: z.enum(['insertion', 'deletion']),
  revisionId: z.string().nullable(),
  author: z.string().nullable(),
  date: z.string().nullable(),
  text: z.string(),
  startUtf16: z.number().int().nonnegative().nullable(),
  endUtf16: z.number().int().nonnegative().nullable(),
  sourcePath: z.string(),
});

export type DocxFidelityRevision = z.infer<typeof DocxFidelityRevisionSchema>;

export const DocxFidelityMediaOccurrenceSchema = z.object({
  sourceBlockId: z.string(),
  sourceOrder: z.number().int().nonnegative(),
  sourcePath: z.string(),
  relationshipId: z.string(),
});

export type DocxFidelityMediaOccurrence = z.infer<typeof DocxFidelityMediaOccurrenceSchema>;

// ---------------------------------------------------------------------------
// 5. Table Schemas
// ---------------------------------------------------------------------------

export const MergeStateSchema = z.enum(['none', 'restart', 'continue']);
export type MergeState = z.infer<typeof MergeStateSchema>;

const indexValue = z.number().int().nonnegative();
const cellNote = z.object({
  kind:z.enum(['footnote','endnote']), noteId:z.string(), anchorUtf16:indexValue,
  contentOrder:indexValue, paragraphIndex:indexValue, sourcePath:z.string(), tableCoordinates:z.array(indexValue),
});
const cellParagraph = z.object({
  sourceOrder:indexValue, contentOrder:indexValue, sourcePath:z.string(), text:z.string(),
  isEmpty:z.boolean(), noteReferences:z.array(cellNote),
});
const cellMap = z.object({
  cellPath:z.string(),tablePath:z.string(),nestingDepth:indexValue,rowIndex:indexValue,cellIndex:indexValue,
  gridStart:indexValue,gridEnd:indexValue,gridSpan:z.number().int().positive(),rowSpan:indexValue,
  horizontalMerge:MergeStateSchema,verticalMerge:MergeStateSchema,mergeOriginCellPath:z.string().nullable(),
  isEmpty:z.boolean(),text:z.string(),sourceOrderPath:z.array(indexValue),
  contentOrder:z.array(z.object({kind:z.enum(['paragraph','table']),sourceOrder:indexValue,sourcePath:z.string()})),
  paragraphs:z.array(cellParagraph),nestedTablePaths:z.array(z.string()),noteReferences:z.array(cellNote),
  mappingStatus:z.enum(['mapped','ambiguous']),ambiguousReasons:z.array(z.string()),
});

export const PreparedDocxTableCellSchema: z.ZodType<PreparedDocxTableCell> = z.lazy(() =>
  z.object({
    sourceOrder: z.number().int().nonnegative(),
    gridStart: z.number().int().nonnegative(),
    gridSpan: z.number().int().positive(),
    horizontalMerge: MergeStateSchema,
    verticalMerge: MergeStateSchema,
    text: z.string(),
    contents: z.array(
      z.object({
        kind: z.enum(['paragraph', 'table']),
        sourceOrder: z.number().int().nonnegative(),
      }),
    ),
    nestedTables: z.array(PreparedDocxTableSchema),
    cellPath:z.string().optional(), rowSpan:indexValue.optional(), mergeOriginCellPath:z.string().nullable().optional(),
    isEmpty:z.boolean().optional(), paragraphs:z.array(cellParagraph).optional(), noteReferences:z.array(cellNote).optional(),
  }),
);

export const PreparedDocxTableSchema: z.ZodType<PreparedDocxTable> = z.lazy(() =>
  z.object({
    classification: z.enum(['preparation-ready', 'review-required', 'unsupported']),
    nativePlacement: z.literal('blocked-goal-a'),
    gridColumnCount:indexValue.optional(),cellSourceMap:z.array(cellMap).optional(),
    headerRowIndices: z.array(indexValue).optional(),
    rows: z.array(
      z.object({
        sourceOrder: z.number().int().nonnegative(),
        cells: z.array(PreparedDocxTableCellSchema),
      }),
    ),
    unsupportedConstructs: z.array(z.string()),
  }),
);

// ---------------------------------------------------------------------------
// 6. Block Schemas (Paragraph, Table, Unsupported)
// ---------------------------------------------------------------------------

export const DocxFidelityParagraphBlockSchema = z.object({
  kind: z.literal('paragraph'),
  id: z.string(),
  sourceOrder: z.number().int().nonnegative(),
  sourcePart: z.string(),
  sourcePath: z.string(),
  styleName: z.string().nullable(),
  text: z.string(),
  codePointCount: z.number().int().nonnegative(),
  runs: z.array(DocxFidelityRunSchema),
  hyperlinks: z.array(DocxFidelityHyperlinkSchema),
  fieldReferences: z.array(DocxFidelityFieldReferenceSchema),
  noteReferences: z.array(DocxFidelityNoteReferenceRefSchema),
  media: z.array(DocxFidelityMediaOccurrenceSchema),
  revisions: z.array(DocxFidelityRevisionSchema),
  classification: z.enum(['supported-text', 'review-required', 'unsupported']),
  unsupportedConstructs: z.array(z.string()),
});

export type DocxFidelityParagraphBlock = z.infer<typeof DocxFidelityParagraphBlockSchema>;

export const DocxFidelityTableBlockSchema = z.object({
  kind: z.literal('table'),
  id: z.string(),
  sourceOrder: z.number().int().nonnegative(),
  sourcePart: z.string(),
  sourcePath: z.string(),
  text: z.string(),
  table: PreparedDocxTableSchema,
  classification: z.enum(['preparation-ready', 'review-required', 'unsupported']),
  unsupportedConstructs: z.array(z.string()),
});

export type DocxFidelityTableBlock = z.infer<typeof DocxFidelityTableBlockSchema>;

export const DocxFidelityUnsupportedBlockSchema = z.object({
  kind: z.literal('unsupported'),
  id: z.string(),
  sourceOrder: z.number().int().nonnegative(),
  sourcePart: z.string(),
  sourcePath: z.string(),
  text: z.string(),
  construct: z.string(),
  evidenceText: z.string().nullable(),
  classification: z.literal('unsupported'),
  unsupportedConstructs: z.array(z.string()),
});

export type DocxFidelityUnsupportedBlock = z.infer<typeof DocxFidelityUnsupportedBlockSchema>;

export const DocxFidelityBlockSchema = z.discriminatedUnion('kind', [
  DocxFidelityParagraphBlockSchema,
  DocxFidelityTableBlockSchema,
  DocxFidelityUnsupportedBlockSchema,
]);

export type DocxFidelityBlock = z.infer<typeof DocxFidelityBlockSchema>;

// ---------------------------------------------------------------------------
// 7. Notes Registry Schemas
// ---------------------------------------------------------------------------

export const PreparedDocxNoteReferenceSchema = z.object({
  kind: z.enum(['footnote', 'endnote']),
  noteId: z.string(),
  noteText: z.string().nullable(),
  resolution: z.enum(['resolved', 'missing-note', 'ambiguous-note']),
  source: z.object({
    blockId: z.string(),
    blockOrder: z.number().int().nonnegative(),
    sourcePath: z.string(),
    tableCoordinates: z.array(z.number().int().nonnegative()).nullable(),
    anchorUtf16: z.number().int().nonnegative(),
    anchorCodePoint: z.number().int().nonnegative().nullable(),
    anchorValid: z.boolean(),
  }),
});

export const PreparedDocxNoteDefinitionSchema = z.object({
  kind: z.enum(['footnote', 'endnote']),
  id: z.string(),
  text: z.string(),
  referencedByBlockIds: z.array(z.string()),
  resolution: z.enum(['linked', 'unlinked', 'ambiguous']),
});

export const DocxNotePreparationIssueSchema = z.object({
  code: z.enum([
    'missing-note-definition',
    'ambiguous-note-definition',
    'unlinked-note-definition',
    'invalid-note-anchor',
    'unsupported-note-content',
    'nested-note-reference',
  ]),
  kind: z.enum(['footnote', 'endnote']),
  noteId: z.string(),
  sourcePath: z.string(),
});

export const DocxFidelityNotesRegistrySchema = z.object({
  references: z.array(PreparedDocxNoteReferenceSchema),
  definitions: z.array(PreparedDocxNoteDefinitionSchema),
  unlinkedNotes: z.array(PreparedDocxNoteDefinitionSchema),
  issues: z.array(DocxNotePreparationIssueSchema),
});

export type DocxFidelityNotesRegistry = z.infer<typeof DocxFidelityNotesRegistrySchema>;

// ---------------------------------------------------------------------------
// 8. Media Library Schemas
// ---------------------------------------------------------------------------

export const DocxMediaCaptionCandidateSchema = z.object({
  text: z.string(),
  evidencePath: z.string(),
  method: z.literal('content-ledger-caption-heuristic'),
  status: z.literal('candidate'),
});

export const DocxMediaAssetSchema = z.object({
  id: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  byteLength: z.number().int().positive().nullable(),
  contentType: z.string().nullable(),
  sourceTargets: z.array(z.string()),
  occurrences: z.array(DocxFidelityMediaOccurrenceSchema),
  captions: z.array(DocxMediaCaptionCandidateSchema),
  altText: z.string().nullable().optional(),
  objectTitle: z.string().nullable().optional(),
  objectName: z.string().nullable().optional(),
  rights: z.object({
    status: z.enum(['unknown', 'cleared', 'restricted']),
    rightsHolder: z.string().nullable(),
    evidence: z.string().nullable(),
    provenance: z.enum(['not-present-in-source-ledger', 'explicit-preparation-input']),
  }),
  preparationStatus: z.enum(['ready', 'blocked']),
  blockedReasons: z.array(z.string()),
});

export const DocxFidelityMediaLibrarySchema = z.object({
  format: z.literal('folioweave-docx-media-library'),
  version: z.literal(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  assets: z.array(DocxMediaAssetSchema),
  accounting: z.object({
    uniqueAssets: z.number().int().nonnegative(),
    occurrences: z.number().int().nonnegative(),
    captionCandidates: z.number().int().nonnegative(),
    blockedAssets: z.number().int().nonnegative(),
  }),
});

// ---------------------------------------------------------------------------
// 9. Root Intermediate Representation: DocxFidelityIR
// ---------------------------------------------------------------------------

export const DocxFidelityIRSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal('folioweave-docx-fidelity-ir'),
  source: z.object({
    articleId: z.string().nullable(),
    fileId: z.string().nullable(),
    fileName: z.string().nullable(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    byteLength: z.number().int().nonnegative(),
    importedAt: z.string(),
  }),
  fingerprints: z.object({
    sourceBytesSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sourceTextSha256: z.string().regex(/^[a-f0-9]{64}$/),
    representationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  blocks: z.array(DocxFidelityBlockSchema),
  notes: DocxFidelityNotesRegistrySchema,
  mediaLibrary: DocxFidelityMediaLibrarySchema,
  accounting: z.object({
    totalBlocks: z.number().int().nonnegative(),
    paragraphBlocks: z.number().int().nonnegative(),
    tableBlocks: z.number().int().nonnegative(),
    unsupportedBlocks: z.number().int().nonnegative(),
    totalCharacters: z.number().int().nonnegative(),
    totalCodePoints: z.number().int().nonnegative(),
    totalRuns: z.number().int().nonnegative(),
    footnoteCount: z.number().int().nonnegative(),
    endnoteCount: z.number().int().nonnegative(),
    mediaAssetCount: z.number().int().nonnegative(),
    fieldReferenceCount: z.number().int().nonnegative(),
  }),
});

export type DocxFidelityIR = z.infer<typeof DocxFidelityIRSchema>;

// ---------------------------------------------------------------------------
// 10. Loss Accounting Report Schemas
// ---------------------------------------------------------------------------

export const DocxLossFindingSchema = z.object({
  sourcePath: z.string(),
  blockId: z.string().nullable(),
  construct: z.string(),
  disposition: z.enum(['supported', 'review-required', 'unsupported']),
  reason: z.string(),
  evidenceText: z.string().nullable(),
});

export type DocxLossFinding = z.infer<typeof DocxLossFindingSchema>;

export const DocxLossSummarySchema = z.object({
  totalSourceBlocks: z.number().int().nonnegative(),
  supportedBlocks: z.number().int().nonnegative(),
  reviewRequiredBlocks: z.number().int().nonnegative(),
  unsupportedBlocks: z.number().int().nonnegative(),
  totalCharacters: z.number().int().nonnegative(),
  preservedCharacters: z.number().int().nonnegative(),
  reviewRequiredCharacters: z.number().int().nonnegative(),
  unsupportedCharacters: z.number().int().nonnegative(),
  totalCodePoints: z.number().int().nonnegative(),
  tableCount: z.number().int().nonnegative(),
  footnoteCount: z.number().int().nonnegative(),
  endnoteCount: z.number().int().nonnegative(),
  mediaAssetCount: z.number().int().nonnegative(),
  fieldReferenceCount: z.number().int().nonnegative(),
});

export type DocxLossSummary = z.infer<typeof DocxLossSummarySchema>;

export const DocxLossAccountingReportSchema = z.object({
  format: z.literal('folioweave-docx-loss-accounting-report'),
  version: z.literal(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  overallDisposition: z.enum(['supported', 'review-required', 'unsupported']),
  summary: DocxLossSummarySchema,
  findings: z.array(DocxLossFindingSchema),
});

export type DocxLossAccountingReport = z.infer<typeof DocxLossAccountingReportSchema>;

// ---------------------------------------------------------------------------
// 11. Native Placement Plan Schemas (PR #40 Compatible)
// ---------------------------------------------------------------------------

/** Matches PR #40's `DocxPlacementBlock` contract exactly. */
export const DocxPlacementRunSchema = z.object({
  text: z.string(),
  bold: z.boolean(),
  italic: z.boolean(),
  underline: z.boolean(),
});

export type DocxPlacementRun = z.infer<typeof DocxPlacementRunSchema>;

export const DocxPlacementBlockSchema = z.object({
  sourceOrder: z.number().int().nonnegative(),
  sourceBlockId: z.string(),
  text: z.string(),
  styleName: z.string().nullable(),
  runs: z.array(DocxPlacementRunSchema).optional(),
});

export type DocxPlacementBlock = z.infer<typeof DocxPlacementBlockSchema>;

export const DocxTablePlacementPlanSchema = z.object({
  blockId: z.string(),
  sourceOrder: z.number().int().nonnegative(),
  table: PreparedDocxTableSchema,
});

export type DocxTablePlacementPlan = z.infer<typeof DocxTablePlacementPlanSchema>;

export const DocxNotePlacementPlanSchema = z.object({
  references: z.array(PreparedDocxNoteReferenceSchema),
  definitions: z.array(PreparedDocxNoteDefinitionSchema),
});

export type DocxNotePlacementPlan = z.infer<typeof DocxNotePlacementPlanSchema>;

export const DocxMediaPlacementPlanSchema = z.object({
  assets: z.array(DocxMediaAssetSchema),
});

export type DocxMediaPlacementPlan = z.infer<typeof DocxMediaPlacementPlanSchema>;

export const DocxNativePlacementPlanSchema = z.object({
  format: z.literal('folioweave-docx-native-placement-plan'),
  version: z.literal(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  placementEligibility: z.enum(['eligible', 'requires-review', 'ineligible']),
  blockReasons: z.array(z.string()),
  placementBlocks: z.array(DocxPlacementBlockSchema),
  expectedCanonicalText: z.string(),
  expectedTextSha256: z.string().regex(/^[a-f0-9]{64}$/),
  tablePlans: z.array(DocxTablePlacementPlanSchema),
  notePlans: z.array(DocxNotePlacementPlanSchema),
  mediaPlans: z.array(DocxMediaPlacementPlanSchema),
});

export type DocxNativePlacementPlan = z.infer<typeof DocxNativePlacementPlanSchema>;

// ---------------------------------------------------------------------------
// 12. Compilation Result & Options
// ---------------------------------------------------------------------------

export const DocxFidelityCompilationResultSchema = z.object({
  ir: DocxFidelityIRSchema,
  lossReport: DocxLossAccountingReportSchema,
  placementPlan: DocxNativePlacementPlanSchema,
  compilationTimestamp: z.string(),
});

export type DocxFidelityCompilationResult = z.infer<typeof DocxFidelityCompilationResultSchema>;

export const DocxMediaRightsDeclarationSchema = z.object({
  status: z.enum(['cleared', 'restricted']),
  rightsHolder: z.string().min(1),
  evidence: z.string().min(1),
});

export const DocxFidelityCompilerOptionsSchema = z.object({
  articleId: z.string().optional(),
  sourceFileId: z.string().optional(),
  fileName: z.string().optional(),
  rightsBySha256: z.record(z.string(), DocxMediaRightsDeclarationSchema).optional(),
  maxCompressedBytes: z.number().optional(),
  maxUncompressedBytes: z.number().optional(),
  maxSingleEntryUncompressedBytes: z.number().optional(),
  maxEntries: z.number().optional(),
  maxCompressionRatio: z.number().optional(),
  maxXmlDepth: z.number().optional(),
});

export type DocxFidelityCompilerOptions = z.infer<typeof DocxFidelityCompilerOptionsSchema>;
