import crypto from 'node:crypto';
import {
  SCHEMA_VERSION,
  StructuredArticle,
  StructuredArticleSchema,
} from '../../contracts/src/index.ts';
import {
  loadAndValidateZipArchive,
  scanArchiveXmlEntries,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';
import { DEFAULT_MAX_XML_NESTING_DEPTH } from './safe-xml-parser.ts';
import { parseDocxDocumentBody } from './document-body.ts';
import { hasParagraphContent } from './paragraph-projection.ts';
import {
  getChildren,
  getTagName,
  matchesTag,
  parseRelationships,
  type OrderedXmlNode,
} from './ooxml-traversal.ts';
import { createEmptyParagraphExtraction } from './r07/inline-capture.ts';
import {
  extractDocumentBodyChildren,
  extractTableSummary,
  loadNoteMap,
  walkParagraphChildren,
} from './r07/ooxml-node-traversal.ts';
import {
  accountParagraphBlock,
  accountTableBlock,
  accountUnsupportedTopLevelBlock,
  buildLossAccounting,
  createDocxAccountingState,
  emitTrailingNotes,
  inferEditorialType,
} from './r07/unsupported-accounting.ts';

export { createEmptyParagraphExtraction, walkParagraphChildren };

export {
  assertXmlNestingDepth,
  DEFAULT_MAX_XML_NESTING_DEPTH,
  parseSafeDocxXml,
  createBoundedXmlEntityDecoder,
  SAFE_DOCX_XML_ENTITY_LIMITS,
} from './safe-xml-parser.ts';
export type { SafeDocxXmlParserOptions } from './safe-xml-parser.ts';

export { decodeXmlEntities } from './xml-entities.ts';
export { buildDocxContentLedger } from './content-ledger.ts';
export {
  reconcileDocxCompilation,
  projectAgentSafeReconciliationSummary,
} from './reconciliation.ts';
export type {
  CompiledParagraphLike,
  ManuscriptReconciliationReport,
  ReconcileDocxInput,
  ReconciledBlockEntry,
  ReconciliationReviewCategory,
} from './reconciliation.ts';
export {
  formatDocxSourceBlockId,
  hasLedgerBlockContent,
  hasParagraphContent,
  inferDocxParagraphRoleAndHeading,
  isMetadataOnlySpacerBlock,
  isMetadataOnlySpacerConstruct,
  projectDocxLedgerParagraphs,
} from './paragraph-projection.ts';
export type {
  DocxLedgerProjectionResult,
  ParagraphContentPresence,
  ProjectedDocxBlock,
} from './paragraph-projection.ts';
export type {
  ContentLedgerBlock,
  ContentLedgerCell,
  ContentLedgerParagraph,
  ContentLedgerMedia,
  ContentLedgerFieldReference,
  ContentLedgerBlockRevision,
  ContentLedgerNote,
  ContentLedgerRun,
  ContentLedgerTable,
  ContentLedgerOptions,
  DocxContentLedger,
} from './content-ledger.ts';
export { prepareCharacterRunMapping } from './run-fidelity.ts';
export type { CharacterRunMapping, PreparedCharacterRun } from './run-fidelity.ts';
export { prepareDocxTablePlacement } from './table-preparation.ts';
export type { PreparedDocxTable, PreparedDocxTableCell } from './table-preparation.ts';
export { prepareDocxNotePlacement } from './note-preparation.ts';
export type { DocxNotePlacementPreparation, DocxNotePreparationIssue, PreparedDocxNoteDefinition, PreparedDocxNoteReference } from './note-preparation.ts';
export { prepareDocxFieldReference } from './reference-preparation.ts';
export type { DocxFieldReferenceInput, DocxFieldReferenceKind, DocxFieldReferencePreparation } from './reference-preparation.ts';
export { buildDocxMediaLibrary, assertDocxMediaPreparationReady } from './media-preparation.ts';
export type { DocxMediaAsset, DocxMediaCaptionCandidate, DocxMediaLibrary, DocxMediaOccurrence, DocxMediaPreparationOptions, DocxMediaRightsDeclaration } from './media-preparation.ts';
export {
  canonicalizeLogicalManuscriptText,
  evaluateLogicalManuscriptPreservation,
  verifyLogicalManuscriptPreservation,
} from './preservation.ts';
export type {
  CanonicalLogicalTextOptions,
  LogicalCanonicalizationMode,
  LogicalManuscriptPreservationReport,
  VerifyLogicalManuscriptPreservationInput,
} from './preservation.ts';

export { compileDocxFidelity } from './compiler/docx-fidelity-compiler.ts';
export { generateDocxLossReport } from './compiler/loss-accounting.ts';
export { generateDocxNativePlacementPlan } from './compiler/placement-planner.ts';
export {
  SCHEMA_VERSION as DOCX_FIDELITY_IR_SCHEMA_VERSION,
  DocxFidelityIRSchema,
  DocxFidelityBlockSchema,
  DocxFidelityParagraphBlockSchema,
  DocxFidelityTableBlockSchema,
  DocxFidelityUnsupportedBlockSchema,
  DocxFidelityRunSchema,
  DocxFidelityRunFormattingSchema,
  DocxFidelityFieldReferenceSchema,
  DocxFidelityNotesRegistrySchema,
  DocxFidelityMediaLibrarySchema,
  DocxLossAccountingReportSchema,
  DocxLossFindingSchema,
  DocxLossSummarySchema,
  DocxNativePlacementPlanSchema,
  DocxPlacementBlockSchema,
  DocxPlacementRunSchema,
  DocxTablePlacementPlanSchema,
  DocxNotePlacementPlanSchema,
  DocxMediaPlacementPlanSchema,
  DocxFidelityCompilationResultSchema,
  DocxFidelityCompilerOptionsSchema,
} from './compiler/ir-types.ts';
export type {
  DocxFidelityIR,
  DocxFidelityBlock,
  DocxFidelityParagraphBlock,
  DocxFidelityTableBlock,
  DocxFidelityUnsupportedBlock,
  DocxFidelityRun,
  DocxFidelityRunFormatting,
  DocxFidelityNoteReferenceRef,
  DocxFidelityFieldReference,
  DocxFidelityHyperlink,
  DocxFidelityMediaOccurrence,
  DocxFidelityRevision,
  DocxFidelityNotesRegistry,
  DocxLossAccountingReport,
  DocxLossFinding,
  DocxLossSummary,
  DocxNativePlacementPlan,
  DocxPlacementBlock,
  DocxPlacementRun,
  DocxTablePlacementPlan,
  DocxNotePlacementPlan,
  DocxMediaPlacementPlan,
  DocxFidelityCompilationResult,
  DocxFidelityCompilerOptions,
} from './compiler/ir-types.ts';

export interface DocxParseOptions {
  articleId: string;
  sourceFileId: string;
  fileName: string;
  isSampleData?: boolean;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxSingleEntryUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
  maxXmlDepth?: number;
}

const METADATA_ONLY_PARSER_FLAGS = new Set([
  'pPrChange',
  'pPr:rPrChange',
  'rPrChange',
  'listNumbering(w:numPr)',
  'textFrameProperties(w:framePr)',
  'strikethrough',
  'runShadingOrHighlight',
]);

function isMetadataOnlyParserFlag(flag: string): boolean {
  return METADATA_ONLY_PARSER_FLAGS.has(flag) || flag.startsWith('vertAlign:');
}

export async function parseDocxBuffer(
  buffer: Buffer,
  options: DocxParseOptions
): Promise<StructuredArticle> {
  const maxUncompressed = options.maxUncompressedBytes ?? 60 * 1024 * 1024;
  const limits: ZipSecurityLimits = {
    archiveLabel: 'DOCX',
    maxCompressedBytes: options.maxCompressedBytes ?? 25 * 1024 * 1024,
    maxUncompressedBytes: maxUncompressed,
    maxSingleEntryUncompressedBytes:
      options.maxSingleEntryUncompressedBytes ?? Math.min(maxUncompressed, 25 * 1024 * 1024),
    maxEntries: options.maxEntries ?? 1000,
    maxCompressionRatio: options.maxCompressionRatio ?? 120,
  };

  const sourceSha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  const { entries, directoryEntries } = await loadAndValidateZipArchive(buffer, limits, {
    entryFilter: (entry) => !entry.path.startsWith('word/media/'),
    copyStoreEntries: false,
  });

  if (!entries.has('word/document.xml')) {
    throw new Error(
      'GECERSIZ_DOCX_YAPISI: Arşivde "word/document.xml" bulunamadı; geçerli bir Word (.docx) belgesi değil.'
    );
  }

  const maxXmlDepth = options.maxXmlDepth ?? DEFAULT_MAX_XML_NESTING_DEPTH;
  const decodedXmlEntries = scanArchiveXmlEntries(entries, { maxDepth: maxXmlDepth });

  const embeddedMediaCount = directoryEntries.filter(
    (entry) => !entry.isDirectory && entry.path.startsWith('word/media/')
  ).length;

  // Parse relationship map if present using canonical case-insensitive OOXML relationship parser
  const relEntries = parseRelationships(entries, 'word/document.xml', maxXmlDepth);

  // Parse footnotes and endnotes into separate maps so IDs never cross-wire
  const footnoteDataById = loadNoteMap(entries, 'word/footnotes.xml', 'footnote', maxXmlDepth);
  const endnoteDataById = loadNoteMap(entries, 'word/endnotes.xml', 'endnote', maxXmlDepth);

  const docTree = parseDocxDocumentBody(decodedXmlEntries, {
    maxDepth: maxXmlDepth,
  });
  const bodyChildren = extractDocumentBodyChildren(docTree);

  const state = createDocxAccountingState(relEntries, footnoteDataById, endnoteDataById);

  for (const blockNode of bodyChildren) {
    const tag = getTagName(blockNode);
    if (!tag || matchesTag(tag, 'sectPr')) continue;

    if (matchesTag(tag, 'p')) {
      const acc = createEmptyParagraphExtraction();
      walkParagraphChildren(
        getChildren(blockNode),
        acc,
        { inDeletion: false, inInsertion: false, revisionBuffer: null },
        0,
        maxXmlDepth
      );

      // Preserve exact source text without trimming leading/trailing spaces!
      const rawText = acc.text.replace(/\r\n/g, '\n');
      const nonMetadataUnsupportedCount = [...acc.unsupportedFlags].filter(
        (flag) => !isMetadataOnlyParserFlag(flag),
      ).length;
      const hasAnyContent = hasParagraphContent({
        text: rawText,
        revisionCount: acc.revisions.length,
        hasMedia: acc.hasDrawingOrImage,
        hasMath: acc.hasMath,
        hasNoteReferences: acc.hasFootnoteRefs || acc.hasEndnoteRefs,
        unsupportedConstructCount: nonMetadataUnsupportedCount,
      });

      if (!hasAnyContent) {
        continue;
      }

      accountParagraphBlock(state, acc, rawText);
    } else if (matchesTag(tag, 'tbl')) {
      state.tablesDetected++;
      const tblSummary = extractTableSummary(
        blockNode,
        `word/document.xml/body/tbl[${state.tablesDetected - 1}]`,
        maxXmlDepth
      );
      accountTableBlock(state, tblSummary);
    } else {
      accountUnsupportedTopLevelBlock(state, tag);
    }
  }

  emitTrailingNotes(state);

  const headlineSeg = state.segments.find((s) => s.role === 'headline' && s.charCount > 0 && s.text.trim());
  const subtitleSeg = state.segments.find((s) => s.role === 'subtitle') ?? null;
  const bylineSeg = state.segments.find((s) => s.role === 'byline') ?? null;

  // Only the fallback excerpt is bounded. An authored title can be longer.
  const excerpt = state.segments[0]?.text.trim().slice(0, 180).replace(/[\uD800-\uDBFF]$/u, '');
  const title = headlineSeg?.text.trim() || excerpt || options.fileName.replace(/\.docx$/i, '');
  const editorialType = inferEditorialType(state.segments);
  const lossAccounting = buildLossAccounting(state, embeddedMediaCount);

  const article: StructuredArticle = {
    schemaVersion: SCHEMA_VERSION,
    articleId: options.articleId,
    sourceFileId: options.sourceFileId,
    sourceFileName: options.fileName,
    sourceSha256,
    importedAt: new Date().toISOString(),
    editorialType,
    title,
    bylineCandidate: bylineSeg?.text ?? null,
    subtitleCandidate: subtitleSeg?.text ?? null,
    segments: state.segments,
    images: state.images,
    lossAccounting,
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: true,
    isSampleData: Boolean(options.isSampleData),
  };

  return StructuredArticleSchema.parse(article);
}

/**
 * Creates a source-ordered editorial ledger sidecar without rewriting prose.
 * `segments` retain parser order and their original strings, including leading
 * and trailing whitespace. Any source block ordering defect fails closed.
 */
export function buildArticleEditorialLedger(article: StructuredArticle): {
  format: 'folioweave-editorial-ledger';
  formatVersion: 1;
  articleId: string;
  source: { fileId: string; fileName: string; sha256: string };
  editorialType: StructuredArticle['editorialType'];
  title: string;
  bylineCandidate: string | null;
  subtitleCandidate: string | null;
  sourceBlockOrder: string[];
  segments: StructuredArticle['segments'];
  lossAccounting: StructuredArticle['lossAccounting'];
  classificationMethod: StructuredArticle['classificationMethod'];
  classificationReviewRequired: boolean;
} {
  const seen = new Set<string>();
  for (const [index, segment] of article.segments.entries()) {
    if (segment.orderIndex !== index) {
      throw new Error(`DOCX source order is not contiguous at ${segment.sourceBlockId}`);
    }
    if (seen.has(segment.sourceBlockId)) {
      throw new Error(`Duplicate DOCX source block identity: ${segment.sourceBlockId}`);
    }
    seen.add(segment.sourceBlockId);
  }
  return {
    format: 'folioweave-editorial-ledger',
    formatVersion: 1,
    articleId: article.articleId,
    source: {
      fileId: article.sourceFileId,
      fileName: article.sourceFileName,
      sha256: article.sourceSha256,
    },
    editorialType: article.editorialType,
    title: article.title,
    bylineCandidate: article.bylineCandidate,
    subtitleCandidate: article.subtitleCandidate,
    sourceBlockOrder: article.segments.map(segment => segment.sourceBlockId),
    segments: article.segments.map(segment => ({ ...segment })),
    lossAccounting: { ...article.lossAccounting, warnings: [...article.lossAccounting.warnings] },
    classificationMethod: article.classificationMethod,
    classificationReviewRequired: article.classificationReviewRequired,
  };
}

export { embeddedObjectLabel, unsupportedBlockLabel } from './r07/unsupported-accounting.ts';
