import crypto from 'node:crypto';
import {
  ContentSegment,
  ContentSegmentRole,
  DocxTrackedRevision,
  EditorialContentRole,
  SCHEMA_VERSION,
  StructuredArticle,
  StructuredArticleSchema,
} from '../../contracts/src/index.ts';
import {
  decodeAndValidateXmlBuffer,
  loadAndValidateZipArchive,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';
import {
  assertXmlNestingDepth,
  DEFAULT_MAX_XML_NESTING_DEPTH,
  parseSafeDocxXml,
} from './safe-xml-parser.ts';
import {
  formatDocxSourceBlockId,
  hasParagraphContent,
  inferDocxParagraphRoleAndHeading,
} from './paragraph-projection.ts';
import {
  extractDirectText,
  extractRawNotes,
  extractSpecialInlineToken,
  getAttr,
  getChildren,
  getTagName,
  IMAGE_RELATIONSHIP_TYPE,
  isUnsupportedConstructFlag,
  matchesTag,
  parseRelationships,
  resolvePartTarget,
  selectAlternateContentBranch,
  traverseTableNode,
  type OrderedXmlNode,
  type RelationshipMap,
  type TraversedTable,
} from './ooxml-traversal.ts';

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
  formatDocxSourceBlockId,
  hasLedgerBlockContent,
  hasParagraphContent,
  inferDocxParagraphRoleAndHeading,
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

export interface ParagraphExtraction {
  text: string;
  styleVal: string | null;
  alignment: string | null;
  hasParagraphDefaultBold: boolean;
  hasParagraphDefaultItalic: boolean;
  hasBold: boolean;
  hasItalic: boolean;
  hasUnderline: boolean;
  totalTextRuns: number;
  formattedTextRuns: number;
  hasLinks: boolean;
  hasFootnoteRefs: boolean;
  footnoteIds: string[];
  hasEndnoteRefs: boolean;
  endnoteIds: string[];
  hasDrawingOrImage: boolean;
  hasTrackedChanges: boolean;
  revisions: DocxTrackedRevision[];
  hasMath: boolean;
  hasUnsupportedConstruct: boolean;
  embedRelIds: string[];
  unsupportedFlags: Set<string>;
}

export function createEmptyParagraphExtraction(): ParagraphExtraction {
  return {
    text: '',
    styleVal: null,
    alignment: null,
    hasParagraphDefaultBold: false,
    hasParagraphDefaultItalic: false,
    hasBold: false,
    hasItalic: false,
    hasUnderline: false,
    totalTextRuns: 0,
    formattedTextRuns: 0,
    hasLinks: false,
    hasFootnoteRefs: false,
    footnoteIds: [],
    hasEndnoteRefs: false,
    endnoteIds: [],
    hasDrawingOrImage: false,
    hasTrackedChanges: false,
    revisions: [],
    hasMath: false,
    hasUnsupportedConstruct: false,
    embedRelIds: [],
    unsupportedFlags: new Set<string>(),
  };
}

function inspectParagraphProperties(pPrChildren: OrderedXmlNode[], acc: ParagraphExtraction): void {
  for (const child of pPrChildren) {
    const tag = getTagName(child);
    if (matchesTag(tag, 'pStyle')) {
      const val = getAttr(child, 'val');
      if (val) acc.styleVal = val;
    } else if (matchesTag(tag, 'jc')) {
      const val = getAttr(child, 'val');
      if (val) acc.alignment = val;
    } else if (matchesTag(tag, 'rPr')) {
      // Paragraph-level default run properties (<w:pPr><w:rPr>) — NOT inline run formatting!
      for (const rPrChild of getChildren(child)) {
        const rTag = getTagName(rPrChild);
        if (matchesTag(rTag, 'b')) {
          const val = getAttr(rPrChild, 'val');
          if (val !== '0' && val !== 'false') acc.hasParagraphDefaultBold = true;
        } else if (matchesTag(rTag, 'i')) {
          const val = getAttr(rPrChild, 'val');
          if (val !== '0' && val !== 'false') acc.hasParagraphDefaultItalic = true;
        } else if (matchesTag(rTag, 'rPrChange')) {
          acc.hasTrackedChanges = true;
          acc.unsupportedFlags.add('pPr:rPrChange');
        }
      }
    } else if (matchesTag(tag, 'pPrChange')) {
      acc.hasTrackedChanges = true;
      acc.unsupportedFlags.add('pPrChange');
    } else if (matchesTag(tag, 'numPr')) {
      acc.unsupportedFlags.add('listNumbering(w:numPr)');
    } else if (matchesTag(tag, 'framePr')) {
      acc.unsupportedFlags.add('textFrameProperties(w:framePr)');
    }
  }
}

interface WalkContext {
  inDeletion: boolean;
  inInsertion: boolean;
  revisionBuffer: { text: string } | null;
}

function walkRunNode(
  runChildren: OrderedXmlNode[],
  acc: ParagraphExtraction,
  ctx: WalkContext,
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_NESTING_DEPTH
): void {
  if (depth > maxDepth) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: OOXML paragraf yürütücü derinliği güvenlik sınırını aştı (${depth} > ${maxDepth}).`
    );
  }
  let runBold = false;
  let runItalic = false;
  let runUnderline = false;
  let runText = '';

  for (const child of runChildren) {
    const tag = getTagName(child);
    const grandChildren = getChildren(child);

    if (matchesTag(tag, 'rPr')) {
      for (const prop of grandChildren) {
        const pTag = getTagName(prop);
        if (matchesTag(pTag, 'b')) {
          const val = getAttr(prop, 'val');
          if (val !== '0' && val !== 'false') runBold = true;
        } else if (matchesTag(pTag, 'i')) {
          const val = getAttr(prop, 'val');
          if (val !== '0' && val !== 'false') runItalic = true;
        } else if (matchesTag(pTag, 'u')) {
          const val = getAttr(prop, 'val');
          if (val !== 'none' && val !== '0' && val !== 'false') runUnderline = true;
        } else if (matchesTag(pTag, 'strike') || matchesTag(pTag, 'dstrike')) {
          acc.unsupportedFlags.add('strikethrough');
        } else if (matchesTag(pTag, 'vertAlign')) {
          const val = getAttr(prop, 'val');
          if (val && val !== 'baseline') acc.unsupportedFlags.add(`vertAlign:${val}`);
        } else if (matchesTag(pTag, 'highlight') || matchesTag(pTag, 'shd')) {
          acc.unsupportedFlags.add('runShadingOrHighlight');
        } else if (matchesTag(pTag, 'rPrChange')) {
          acc.hasTrackedChanges = true;
          acc.unsupportedFlags.add('rPrChange');
        }
      }
    } else if (matchesTag(tag, 't')) {
      const tVal = extractDirectText(grandChildren);
      if (!ctx.inDeletion) {
        runText += tVal;
        acc.text += tVal;
      }
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += tVal;
      }
    } else if (matchesTag(tag, 'delText')) {
      // Tracked deletion text: record in revision buffer ONLY, never merge into clean paragraph text!
      const delVal = extractDirectText(grandChildren);
      acc.hasTrackedChanges = true;
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += delVal;
      } else {
        acc.revisions.push({
          type: 'deletion',
          author: null,
          date: null,
          text: delVal,
        });
      }
    } else if (matchesTag(tag, 'instrText')) {
      // Field instruction code (e.g. HYPERLINK / REF / PAGEREF) — do not pollute editorial prose
      acc.unsupportedFlags.add('fieldInstruction(w:instrText)');
    } else if (matchesTag(tag, 'footnoteReference')) {
      acc.hasFootnoteRefs = true;
      const fnId = getAttr(child, 'id');
      if (fnId && !acc.footnoteIds.includes(fnId)) {
        acc.footnoteIds.push(fnId);
      }
    } else if (matchesTag(tag, 'endnoteReference')) {
      acc.hasEndnoteRefs = true;
      const enId = getAttr(child, 'id');
      if (enId && !acc.endnoteIds.includes(enId)) {
        acc.endnoteIds.push(enId);
      }
      acc.unsupportedFlags.add('endnoteReference');
    } else if (matchesTag(tag, 'commentReference')) {
      acc.unsupportedFlags.add('commentReference');
    } else if (matchesTag(tag, 'drawing') || matchesTag(tag, 'pict') || matchesTag(tag, 'object')) {
      acc.hasDrawingOrImage = true;
      walkParagraphChildren(grandChildren, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'oMath') || matchesTag(tag, 'oMathPara')) {
      acc.hasMath = true;
      acc.hasUnsupportedConstruct = true;
    } else if (matchesTag(tag, 'AlternateContent')) {
      acc.unsupportedFlags.add('mc:AlternateContent');
      acc.hasUnsupportedConstruct = true;
      const selected = selectAlternateContentBranch(grandChildren);
      if (selected.children.length > 0) {
        walkRunNode(selected.children, acc, ctx, depth + 1, maxDepth);
      }
    } else if (matchesTag(tag, 'r')) {
      walkRunNode(grandChildren, acc, ctx, depth + 1, maxDepth);
    } else {
      const specialToken = extractSpecialInlineToken(child);
      if (specialToken) {
        if (specialToken.text.length > 0) {
          if (!ctx.inDeletion) {
            runText += specialToken.text;
            acc.text += specialToken.text;
          }
          if (ctx.revisionBuffer) {
            ctx.revisionBuffer.text += specialToken.text;
          }
        }
        if (specialToken.flag) {
          acc.unsupportedFlags.add(specialToken.flag);
        }
        if (specialToken.disposition === 'unsupported') {
          acc.hasUnsupportedConstruct = true;
        }
      } else if (grandChildren.length > 0) {
        walkParagraphChildren(grandChildren, acc, ctx, depth + 1, maxDepth);
      }
    }
  }

  if (!ctx.inDeletion && runText.length > 0) {
    acc.totalTextRuns++;
    if (runBold) acc.hasBold = true;
    if (runItalic) acc.hasItalic = true;
    if (runUnderline) acc.hasUnderline = true;
    if (runBold || runItalic || runUnderline) {
      acc.formattedTextRuns++;
    }
  }
}

export function walkParagraphChildren(
  nodes: OrderedXmlNode[],
  acc: ParagraphExtraction,
  ctx: WalkContext = { inDeletion: false, inInsertion: false, revisionBuffer: null },
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_NESTING_DEPTH
): void {
  if (depth > maxDepth) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: OOXML paragraf yürütücü derinliği güvenlik sınırını aştı (${depth} > ${maxDepth}).`
    );
  }
  for (const node of nodes) {
    if ('#text' in node) {
      continue;
    }
    const tag = getTagName(node);
    const children = getChildren(node);

    if (matchesTag(tag, 'pPr')) {
      inspectParagraphProperties(children, acc);
    } else if (matchesTag(tag, 'r')) {
      walkRunNode(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'ins')) {
      acc.hasTrackedChanges = true;
      const author = getAttr(node, 'author');
      const date = getAttr(node, 'date');
      const revBuf = { text: '' };
      walkParagraphChildren(
        children,
        acc,
        {
          inDeletion: false,
          inInsertion: true,
          revisionBuffer: revBuf,
        },
        depth + 1,
        maxDepth
      );
      acc.revisions.push({
        type: 'insertion',
        author,
        date,
        text: revBuf.text,
      });
    } else if (matchesTag(tag, 'del')) {
      acc.hasTrackedChanges = true;
      const author = getAttr(node, 'author');
      const date = getAttr(node, 'date');
      const revBuf = { text: '' };
      walkParagraphChildren(
        children,
        acc,
        {
          inDeletion: true,
          inInsertion: false,
          revisionBuffer: revBuf,
        },
        depth + 1,
        maxDepth
      );
      acc.revisions.push({
        type: 'deletion',
        author,
        date,
        text: revBuf.text,
      });
    } else if (matchesTag(tag, 'moveFrom')) {
      acc.hasTrackedChanges = true;
      acc.unsupportedFlags.add('moveFrom');
      const author = getAttr(node, 'author');
      const date = getAttr(node, 'date');
      const revBuf = { text: '' };
      walkParagraphChildren(
        children,
        acc,
        {
          inDeletion: true,
          inInsertion: false,
          revisionBuffer: revBuf,
        },
        depth + 1,
        maxDepth
      );
      acc.revisions.push({
        type: 'deletion',
        author,
        date,
        text: revBuf.text,
      });
    } else if (matchesTag(tag, 'moveTo')) {
      acc.hasTrackedChanges = true;
      acc.unsupportedFlags.add('moveTo');
      const author = getAttr(node, 'author');
      const date = getAttr(node, 'date');
      const revBuf = { text: '' };
      walkParagraphChildren(
        children,
        acc,
        {
          inDeletion: false,
          inInsertion: true,
          revisionBuffer: revBuf,
        },
        depth + 1,
        maxDepth
      );
      acc.revisions.push({
        type: 'insertion',
        author,
        date,
        text: revBuf.text,
      });
    } else if (matchesTag(tag, 'hyperlink')) {
      acc.hasLinks = true;
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'fldSimple')) {
      acc.unsupportedFlags.add('fldSimple');
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'sdt')) {
      acc.unsupportedFlags.add('structuredDocumentTag(w:sdt)');
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'smartTag')) {
      acc.unsupportedFlags.add('smartTag');
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'drawing') || matchesTag(tag, 'pict')) {
      acc.hasDrawingOrImage = true;
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'blip')) {
      const embed = getAttr(node, 'embed');
      if (embed) acc.embedRelIds.push(embed);
    } else if (matchesTag(tag, 'oMath') || matchesTag(tag, 'oMathPara')) {
      acc.hasMath = true;
      acc.hasUnsupportedConstruct = true;
    } else if (matchesTag(tag, 'AlternateContent')) {
      acc.unsupportedFlags.add('mc:AlternateContent');
      acc.hasUnsupportedConstruct = true;
      const selected = selectAlternateContentBranch(children);
      if (selected.children.length > 0) {
        walkParagraphChildren(selected.children, acc, ctx, depth + 1, maxDepth);
      }
    } else if (children.length > 0) {
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    }
  }
}

interface TableExtractionSummary {
  text: string;
  rows: number;
  cols: number;
  revisions: DocxTrackedRevision[];
  footnoteIds: string[];
  endnoteIds: string[];
  embedRelIds: string[];
  hasMath: boolean;
  hasBold: boolean;
  hasItalic: boolean;
  hasUnderline: boolean;
  hasLinks: boolean;
  hasDrawingOrImage: boolean;
  unsupportedFlags: string[];
  hasUnsupportedConstruct: boolean;
}

function formatTraversedTableText(table: TraversedTable<ParagraphExtraction>): string {
  return table.rows
    .map((row) =>
      row.cells
        .map((cell) =>
          cell.contents
            .map((content) =>
              content.kind === 'paragraph'
                ? content.paragraph.text.replace(/\r\n/g, '\n')
                : formatTraversedTableText(content.table)
            )
            .join(' / ')
        )
        .join(' | ')
    )
    .join('\n');
}

function collectTraversedTableParagraphs(
  table: TraversedTable<ParagraphExtraction>
): ParagraphExtraction[] {
  const out: ParagraphExtraction[] = [];
  for (const row of table.rows) {
    for (const cell of row.cells) {
      for (const content of cell.contents) {
        if (content.kind === 'paragraph') {
          out.push(content.paragraph);
        } else {
          out.push(...collectTraversedTableParagraphs(content.table));
        }
      }
    }
  }
  return out;
}

function extractTableSummary(
  tblNode: OrderedXmlNode,
  prefix: string,
  maxXmlDepth = DEFAULT_MAX_XML_NESTING_DEPTH
): TableExtractionSummary {
  const traversed = traverseTableNode<ParagraphExtraction>(
    tblNode,
    prefix,
    {
      parseParagraph: (pNode) => {
        const acc = createEmptyParagraphExtraction();
        walkParagraphChildren(
          getChildren(pNode),
          acc,
          { inDeletion: false, inInsertion: false, revisionBuffer: null },
          0,
          maxXmlDepth
        );
        const flags = Array.from(acc.unsupportedFlags);
        return {
          paragraph: acc,
          unsupportedFlags: flags,
          hasUnsupportedConstruct:
            acc.hasMath ||
            acc.hasUnsupportedConstruct ||
            flags.some(isUnsupportedConstructFlag),
        };
      },
    },
    0,
    maxXmlDepth
  );

  const allParagraphs = collectTraversedTableParagraphs(traversed);
  const revisions: DocxTrackedRevision[] = [];
  const footnoteIds: string[] = [];
  const endnoteIds: string[] = [];
  const embedRelIds: string[] = [];
  const unsupportedFlags = new Set<string>(traversed.unsupportedFlags);
  let hasMath = false;
  let hasBold = false;
  let hasItalic = false;
  let hasUnderline = false;
  let hasLinks = false;
  let hasDrawingOrImage = false;
  let hasUnsupportedConstruct = traversed.hasUnsupportedConstruct;

  for (const p of allParagraphs) {
    revisions.push(...p.revisions);
    for (const fnId of p.footnoteIds) {
      if (!footnoteIds.includes(fnId)) footnoteIds.push(fnId);
    }
    for (const enId of p.endnoteIds) {
      if (!endnoteIds.includes(enId)) endnoteIds.push(enId);
    }
    embedRelIds.push(...p.embedRelIds);
    if (p.hasMath) {
      hasMath = true;
      unsupportedFlags.add('oMath');
      hasUnsupportedConstruct = true;
    }
    if (p.hasBold) hasBold = true;
    if (p.hasItalic) hasItalic = true;
    if (p.hasUnderline) hasUnderline = true;
    if (p.hasLinks) hasLinks = true;
    if (p.hasDrawingOrImage) hasDrawingOrImage = true;
    if (p.hasUnsupportedConstruct) hasUnsupportedConstruct = true;
    for (const flag of p.unsupportedFlags) unsupportedFlags.add(flag);
  }

  return {
    text: formatTraversedTableText(traversed),
    rows: traversed.rowCount,
    cols: traversed.maxCols,
    revisions,
    footnoteIds,
    endnoteIds,
    embedRelIds,
    hasMath,
    hasBold,
    hasItalic,
    hasUnderline,
    hasLinks,
    hasDrawingOrImage,
    unsupportedFlags: Array.from(unsupportedFlags),
    hasUnsupportedConstruct,
  };
}

function inferEditorialType(segments: ContentSegment[]): EditorialContentRole {
  const bodySegments = segments.filter((s) => s.role === 'body' || s.role === 'lead');
  const fullText = segments.map((s) => s.text).join('\n');

  const speakerLines = bodySegments.filter((s) =>
    /^([A-ZÇĞİÖŞÜ][a-zçğıöşüA-ZÇĞİÖŞÜ\s.]{1,28})\s*:\s+\S/.test(s.text.trim())
  );
  if (speakerLines.length >= 2 || /söyleşi|röportaj/i.test(fullText)) {
    return 'interview';
  }
  if (
    bodySegments.length >= 4 &&
    bodySegments.every((s) => s.wordCount > 0 && s.wordCount <= 14)
  ) {
    return 'poetry';
  }
  if (/kitap incelemesi|eleştiri|isbn|yayınları/i.test(fullText)) {
    return 'review';
  }
  if (/dosya|özel bölüm/i.test(fullText)) {
    return 'dossier';
  }
  return 'essay';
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

  const { entries } = await loadAndValidateZipArchive(buffer, limits);

  if (!entries.has('word/document.xml')) {
    throw new Error(
      'GECERSIZ_DOCX_YAPISI: Arşivde "word/document.xml" bulunamadı; geçerli bir Word (.docx) belgesi değil.'
    );
  }

  const maxXmlDepth = options.maxXmlDepth ?? DEFAULT_MAX_XML_NESTING_DEPTH;

  let embeddedMediaCount = 0;
  let docXmlText: string | undefined;
  for (const [name, entry] of entries.entries()) {
    if (name.startsWith('word/media/')) {
      embeddedMediaCount++;
    }
    const lowerName = name.toLowerCase();
    if (lowerName.endsWith('.xml') || lowerName.endsWith('.rels')) {
      const xmlStr = decodeAndValidateXmlBuffer(entry.buffer, name);
      if (name === 'word/document.xml') {
        docXmlText = xmlStr;
      }
    }
  }

  const resolvedDocXmlText =
    docXmlText ?? decodeAndValidateXmlBuffer(entries.get('word/document.xml')!.buffer, 'word/document.xml');

  // Retain full RelationshipEntry metadata (`external`, `type`, `ambiguous`) for safe image resolution
  const relEntries = parseRelationships(entries, 'word/document.xml', maxXmlDepth);

  interface ExtractedNoteData {
    text: string;
    revisions: DocxTrackedRevision[];
    unsupportedFlags: string[];
    hasUnsupportedConstruct: boolean;
    embedRelIds: string[];
    rels: RelationshipMap;
  }

  const loadNoteMap = (
    partPath: 'word/footnotes.xml' | 'word/endnotes.xml',
    kind: 'footnote' | 'endnote'
  ): Map<string, ExtractedNoteData> => {
    const map = new Map<string, ExtractedNoteData>();
    for (const rawNote of extractRawNotes(entries, partPath, kind, maxXmlDepth)) {
      const paraTexts: string[] = [];
      const noteRevisions: DocxTrackedRevision[] = [];
      const noteUnsupported = new Set<string>();
      const noteEmbedRelIds: string[] = [];
      let noteHasUnsupported = false;
      for (const pNode of rawNote.paragraphs) {
        const acc = createEmptyParagraphExtraction();
        walkParagraphChildren(
          getChildren(pNode),
          acc,
          { inDeletion: false, inInsertion: false, revisionBuffer: null },
          0,
          maxXmlDepth
        );
        if (acc.text.length > 0) {
          paraTexts.push(acc.text.replace(/\r\n/g, '\n'));
        }
        noteRevisions.push(...acc.revisions);
        noteEmbedRelIds.push(...acc.embedRelIds);
        if (acc.hasMath || acc.hasUnsupportedConstruct) {
          noteHasUnsupported = true;
        }
        for (const flag of acc.unsupportedFlags) {
          noteUnsupported.add(flag);
          if (isUnsupportedConstructFlag(flag)) {
            noteHasUnsupported = true;
          }
        }
      }
      const combinedText = paraTexts.join('\n');
      if (combinedText.length > 0 || noteRevisions.length > 0 || noteEmbedRelIds.length > 0 || noteHasUnsupported) {
        map.set(rawNote.id, {
          text: combinedText,
          revisions: noteRevisions,
          unsupportedFlags: Array.from(noteUnsupported),
          hasUnsupportedConstruct: noteHasUnsupported,
          embedRelIds: noteEmbedRelIds,
          rels: rawNote.rels,
        });
      }
    }
    return map;
  };

  // Parse footnotes and endnotes into separate maps so IDs never cross-wire
  const footnoteDataById = loadNoteMap('word/footnotes.xml', 'footnote');
  const endnoteDataById = loadNoteMap('word/endnotes.xml', 'endnote');

  const docTree = parseSafeDocxXml<OrderedXmlNode[]>(resolvedDocXmlText, 'word/document.xml', {
    maxNestingDepth: maxXmlDepth,
  });
  let bodyChildren: OrderedXmlNode[] = [];
  for (const rootNode of docTree) {
    if (matchesTag(getTagName(rootNode), 'document')) {
      for (const child of getChildren(rootNode)) {
        if (matchesTag(getTagName(child), 'body')) {
          bodyChildren = getChildren(child);
          break;
        }
      }
    }
  }

  const segments: ContentSegment[] = [];
  const images: StructuredArticle['images'] = [];
  const warnings: string[] = [];
  let blockCounter = 0;
  let nonEmptyParagraphIndex = 0;
  let tablesDetected = 0;
  let footnotesDetected = 0;
  let endnotesDetected = 0;
  let trackedInsertionsCount = 0;
  let trackedDeletionsCount = 0;
  const consumedFootnoteIds = new Set<string>();
  const consumedEndnoteIds = new Set<string>();
  const pendingEndnoteRefs: Array<{ parentBlockId: string; endnoteId: string }> = [];
  const recordedImageTargets = new Set<string>();

  const resolveSafeEmbeddedImageTarget = (
    rId: string,
    sourcePart: string,
    primaryRels: RelationshipMap,
    fallbackRels?: RelationshipMap
  ): string | null => {
    const rel = primaryRels.get(rId) ?? fallbackRels?.get(rId);
    if (!rel) {
      return `word/media/${rId}`;
    }
    if (rel.external || rel.ambiguous) {
      warnings.push(
        `Güvenlik/bütünlük nedeniyle "${rId}" görsel ilişkisi (${rel.external ? 'harici hedef' : 'çakışan/belirsiz ilişki'}) gömülü görsel olarak yoksayıldı.`
      );
      return null;
    }
    if (!resolvePartTarget(sourcePart, rel.target)) {
      warnings.push(
        `Güvenlik/bütünlük nedeniyle "${rId}" görsel hedefi ("${rel.target}") geçersiz paket yolu olduğundan yoksayıldı.`
      );
      return null;
    }
    if (rel.type && rel.type !== IMAGE_RELATIONSHIP_TYPE) {
      warnings.push(
        `"${rId}" ilişkisi görsel türünde olmadığı için (${rel.type}) inceleme gerektiriyor.`
      );
    }
    return rel.target;
  };

  const recordEmbeddedImage = (
    targetPath: string,
    captionCandidate: string | null,
    deduplicateExisting = false
  ): void => {
    if (deduplicateExisting && recordedImageTargets.has(targetPath)) return;
    recordedImageTargets.add(targetPath);
    images.push({
      imageId: `img-${images.length + 1}`,
      targetPath,
      captionCandidate,
      status: 'embedded-reference',
    });
  };

  const emitLinkedNotes = (
    parentBlockId: string,
    footnoteIds: string[],
    endnoteIds: string[]
  ): void => {
    for (const fnId of footnoteIds) {
      if (consumedFootnoteIds.has(fnId)) continue;
      consumedFootnoteIds.add(fnId);
      const fnData = footnoteDataById.get(fnId);
      if (fnData) {
        footnotesDetected++;
        blockCounter++;
        const fnBlockId = `block-${blockCounter}`;
        const fnWords = fnData.text.trim()
          ? fnData.text.trim().split(/\s+/).filter(Boolean)
          : [];
        trackedInsertionsCount += fnData.revisions.filter((r) => r.type === 'insertion').length;
        trackedDeletionsCount += fnData.revisions.filter((r) => r.type === 'deletion').length;
        for (const rId of fnData.embedRelIds) {
          const targetPath = resolveSafeEmbeddedImageTarget(rId, 'word/footnotes.xml', fnData.rels, relEntries);
          if (targetPath) {
            recordEmbeddedImage(targetPath, fnData.text.trim() || null);
          }
        }

        segments.push({
          sourceBlockId: fnBlockId,
          orderIndex: segments.length,
          role: 'footnote',
          styleName: `Footnote #${fnId}`,
          headingLevel: null,
          text: fnData.text,
          charCount: fnData.text.length,
          wordCount: fnWords.length,
          inlineFormatting: {
            hasBold: false,
            hasItalic: false,
            hasUnderline: false,
            hasLinks: false,
            hasFootnoteRefs: false,
            hasEndnoteRefs: false,
            isPartialRunFormatting: false,
          },
          paragraphFormatting: {
            alignment: null,
            hasParagraphDefaultBold: false,
            hasParagraphDefaultItalic: false,
          },
          unsupportedFormattingFlags: fnData.unsupportedFlags,
          revisions: fnData.revisions,
          referencedFootnoteIds: [],
          referencedEndnoteIds: [],
          footnoteId: fnId,
          endnoteId: null,
          noteKind: 'footnote',
          parentBlockId,
          tableMetadata: null,
          preservationStatus: fnData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
          notes: [`Üst blok ${parentBlockId} içindeki #${fnId} numaralı dipnot metni.`],
        });
      } else {
        const missingMsg = `${parentBlockId}: Paragraf içinde referans verilen #${fnId} numaralı dipnot "word/footnotes.xml" içinde bulunamadı.`;
        warnings.push(missingMsg);
      }
    }

    for (const enId of endnoteIds) {
      if (consumedEndnoteIds.has(enId)) continue;
      consumedEndnoteIds.add(enId);
      pendingEndnoteRefs.push({ parentBlockId, endnoteId: enId });
    }
  };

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
      const hasAnyContent = hasParagraphContent({
        text: rawText,
        revisionCount: acc.revisions.length,
        hasMedia: acc.hasDrawingOrImage,
        hasMath: acc.hasMath,
        hasNoteReferences: acc.hasFootnoteRefs || acc.hasEndnoteRefs,
        unsupportedConstructCount: acc.unsupportedFlags.size,
      });

      if (!hasAnyContent) {
        continue;
      }

      const sourceBlockId = formatDocxSourceBlockId(blockCounter);
      blockCounter++;
      const notes: string[] = [];
      let preservationStatus: ContentSegment['preservationStatus'] = 'preserved';

      const insCount = acc.revisions.filter((r) => r.type === 'insertion').length;
      const delCount = acc.revisions.filter((r) => r.type === 'deletion').length;
      trackedInsertionsCount += insCount;
      trackedDeletionsCount += delCount;

      if (acc.hasTrackedChanges || acc.revisions.length > 0) {
        preservationStatus = 'review-required';
        const msg = `${sourceBlockId}: İzlenen değişiklik (Track Changes: ${insCount} ekleme, ${delCount} silme) tespit edildi; silinen metinler ana metne karıştırılmadan ayrı revizyon kaydı olarak korundu.`;
        notes.push(msg);
        warnings.push(msg);
      }
      if (acc.hasMath) {
        preservationStatus = 'unsupported';
        const msg = `${sourceBlockId}: Word matematiksel denklem (oMath) öğesi tespit edildi; InDesign dizgisi için manuel kontrol gerekir.`;
        notes.push(msg);
        warnings.push(msg);
      }
      if (acc.hasDrawingOrImage) {
        preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
        const msg = `${sourceBlockId}: Paragraf içi gömülü görsel/çizim referansı tespit edildi.`;
        notes.push(msg);
        for (const rId of acc.embedRelIds) {
          const targetPath = resolveSafeEmbeddedImageTarget(rId, 'word/document.xml', relEntries);
          if (targetPath) {
            recordEmbeddedImage(targetPath, rawText.trim() || null);
          }
        }
      }
      if (acc.hasFootnoteRefs) {
        preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
        notes.push(`${sourceBlockId}: Dipnot referansı (#${acc.footnoteIds.join(', #')}) içeriyor.`);
      }
      if (acc.hasEndnoteRefs) {
        preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
        notes.push(`${sourceBlockId}: Sonnot referansı (#${acc.endnoteIds.join(', #')}) içeriyor.`);
      }
      if (acc.unsupportedFlags.size > 0) {
        const flagArray = Array.from(acc.unsupportedFlags);
        const hasHardUnsupported =
          acc.hasUnsupportedConstruct || flagArray.some(isUnsupportedConstructFlag);
        if (hasHardUnsupported) {
          preservationStatus = 'unsupported';
        } else {
          preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
        }
        const flagList = flagArray.join(', ');
        const msg = `${sourceBlockId}: Ek biçimlendirme/alan bayrakları tespit edildi (${flagList}); inceleme önerilir.`;
        notes.push(msg);
        warnings.push(msg);
      } else if (acc.hasUnsupportedConstruct) {
        preservationStatus = 'unsupported';
      }

      const { role, headingLevel } = inferDocxParagraphRoleAndHeading(
        acc.styleVal,
        rawText,
        nonEmptyParagraphIndex
      );
      if (rawText.trim().length > 0) nonEmptyParagraphIndex++;

      const words = rawText.trim() ? rawText.trim().split(/\s+/).filter(Boolean) : [];
      const isPartialRunFormatting =
        acc.formattedTextRuns > 0 && acc.formattedTextRuns < acc.totalTextRuns;

      const displayOrRawText =
        rawText.length > 0
          ? rawText
          : acc.revisions.some((r) => r.type === 'deletion')
          ? ''
          : '[Gömülü Nesne / Görsel Bloğu]';

      segments.push({
        sourceBlockId,
        orderIndex: segments.length,
        role: acc.hasMath && rawText.length === 0 ? 'unsupported' : role,
        styleName: acc.styleVal,
        headingLevel,
        text: displayOrRawText,
        charCount: rawText.length,
        wordCount: words.length,
        inlineFormatting: {
          hasBold: acc.hasBold,
          hasItalic: acc.hasItalic,
          hasUnderline: acc.hasUnderline,
          hasLinks: acc.hasLinks,
          hasFootnoteRefs: acc.hasFootnoteRefs,
          hasEndnoteRefs: acc.hasEndnoteRefs,
          isPartialRunFormatting,
        },
        paragraphFormatting: {
          alignment: acc.alignment,
          hasParagraphDefaultBold: acc.hasParagraphDefaultBold,
          hasParagraphDefaultItalic: acc.hasParagraphDefaultItalic,
        },
        unsupportedFormattingFlags: Array.from(acc.unsupportedFlags),
        revisions: acc.revisions,
        referencedFootnoteIds: [...acc.footnoteIds],
        referencedEndnoteIds: [...acc.endnoteIds],
        footnoteId: null,
        endnoteId: null,
        noteKind: null,
        parentBlockId: null,
        tableMetadata: null,
        preservationStatus,
        notes,
      });

      // Immediately append any referenced footnotes and endnotes in deterministic order
      emitLinkedNotes(sourceBlockId, acc.footnoteIds, acc.endnoteIds);
    } else if (matchesTag(tag, 'tbl')) {
      tablesDetected++;
      blockCounter++;
      const sourceBlockId = `block-${blockCounter}`;
      const tblSummary = extractTableSummary(
        blockNode,
        `word/document.xml/body/tbl[${tablesDetected - 1}]`,
        maxXmlDepth
      );
      trackedInsertionsCount += tblSummary.revisions.filter((r) => r.type === 'insertion').length;
      trackedDeletionsCount += tblSummary.revisions.filter((r) => r.type === 'deletion').length;
      const words = tblSummary.text.trim()
        ? tblSummary.text.trim().split(/\s+/).filter(Boolean)
        : [];
      const tableNotes: string[] = [];
      const warnMsg = `${sourceBlockId}: Tablo yapısı (${tblSummary.rows} satır x ${tblSummary.cols} sütun) tespit edildi. InDesign tablo stili eşleştirmesi için inceleme gerekir.`;
      warnings.push(warnMsg);
      tableNotes.push(warnMsg);

      for (const rId of tblSummary.embedRelIds) {
        const targetPath = resolveSafeEmbeddedImageTarget(rId, 'word/document.xml', relEntries);
        if (targetPath) {
          recordEmbeddedImage(targetPath, tblSummary.text.trim() || null, true);
        }
      }
      if (tblSummary.hasMath) {
        const mathMsg = `${sourceBlockId}: Tablo hücresinde Word matematiksel denklem (oMath) öğesi tespit edildi; manuel kontrol gerekir.`;
        warnings.push(mathMsg);
        tableNotes.push(mathMsg);
      }
      if (tblSummary.unsupportedFlags.length > 0) {
        const flagMsg = `${sourceBlockId}: Tablo içi ek/desteklenmeyen yapı bayrakları tespit edildi (${tblSummary.unsupportedFlags.join(', ')}).`;
        warnings.push(flagMsg);
        tableNotes.push(flagMsg);
      }

      const tablePreservationStatus: ContentSegment['preservationStatus'] =
        tblSummary.hasMath ||
        tblSummary.hasUnsupportedConstruct ||
        tblSummary.unsupportedFlags.some(isUnsupportedConstructFlag)
          ? 'unsupported'
          : 'review-required';

      segments.push({
        sourceBlockId,
        orderIndex: segments.length,
        role: 'table',
        styleName: 'TableGrid',
        headingLevel: null,
        text: tblSummary.text || '[Boş Tablo]',
        charCount: tblSummary.text.length,
        wordCount: words.length,
        inlineFormatting: {
          hasBold: tblSummary.hasBold,
          hasItalic: tblSummary.hasItalic,
          hasUnderline: tblSummary.hasUnderline,
          hasLinks: tblSummary.hasLinks,
          hasFootnoteRefs: tblSummary.footnoteIds.length > 0,
          hasEndnoteRefs: tblSummary.endnoteIds.length > 0,
          isPartialRunFormatting: false,
        },
        paragraphFormatting: {
          alignment: null,
          hasParagraphDefaultBold: false,
          hasParagraphDefaultItalic: false,
        },
        unsupportedFormattingFlags: tblSummary.unsupportedFlags,
        revisions: tblSummary.revisions,
        referencedFootnoteIds: [...tblSummary.footnoteIds],
        referencedEndnoteIds: [...tblSummary.endnoteIds],
        footnoteId: null,
        endnoteId: null,
        noteKind: null,
        parentBlockId: null,
        tableMetadata: {
          rows: tblSummary.rows,
          cols: tblSummary.cols,
        },
        preservationStatus: tablePreservationStatus,
        notes: tableNotes,
      });

      // Immediately append any footnotes or endnotes referenced inside table cells
      emitLinkedNotes(sourceBlockId, tblSummary.footnoteIds, tblSummary.endnoteIds);
    } else {
      blockCounter++;
      const sourceBlockId = `block-${blockCounter}`;
      const warnMsg = `${sourceBlockId}: Desteklenmeyen üst düzey DOCX yapı öğesi (<${tag}>) tespit edildi.`;
      warnings.push(warnMsg);
      segments.push({
        sourceBlockId,
        orderIndex: segments.length,
        role: 'unsupported',
        styleName: tag,
        headingLevel: null,
        text: `[Desteklenmeyen Yapı: <${tag}>]`,
        charCount: 0,
        wordCount: 0,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
        paragraphFormatting: {
          alignment: null,
          hasParagraphDefaultBold: false,
          hasParagraphDefaultItalic: false,
        },
        unsupportedFormattingFlags: [tag],
        revisions: [],
        referencedFootnoteIds: [],
        footnoteId: null,
        parentBlockId: null,
        tableMetadata: null,
        preservationStatus: 'unsupported',
        notes: [warnMsg],
      });
    }
  }

  // Account for any unreferenced footnotes in word/footnotes.xml so no footnote prose is silently lost
  let unlinkedFootnotesCount = 0;
  for (const [fnId, fnData] of footnoteDataById.entries()) {
    if (!consumedFootnoteIds.has(fnId)) {
      unlinkedFootnotesCount++;
      footnotesDetected++;
      blockCounter++;
      const fnBlockId = `block-${blockCounter}`;
      const fnWords = fnData.text.trim() ? fnData.text.trim().split(/\s+/).filter(Boolean) : [];
      trackedInsertionsCount += fnData.revisions.filter((r) => r.type === 'insertion').length;
      trackedDeletionsCount += fnData.revisions.filter((r) => r.type === 'deletion').length;
      const warnMsg = `${fnBlockId}: word/footnotes.xml içinde yer alan #${fnId} numaralı dipnot ana metindeki hiçbir paragraf tarafından referans alınmıyor (bağsız dipnot).`;
      warnings.push(warnMsg);
      segments.push({
        sourceBlockId: fnBlockId,
        orderIndex: segments.length,
        role: 'footnote',
        styleName: `Unlinked Footnote #${fnId}`,
        headingLevel: null,
        text: fnData.text,
        charCount: fnData.text.length,
        wordCount: fnWords.length,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          hasEndnoteRefs: false,
          isPartialRunFormatting: false,
        },
        paragraphFormatting: {
          alignment: null,
          hasParagraphDefaultBold: false,
          hasParagraphDefaultItalic: false,
        },
        unsupportedFormattingFlags: ['unlinkedFootnote', ...fnData.unsupportedFlags],
        revisions: fnData.revisions,
        referencedFootnoteIds: [],
        referencedEndnoteIds: [],
        footnoteId: fnId,
        endnoteId: null,
        noteKind: 'footnote',
        parentBlockId: null,
        tableMetadata: null,
        preservationStatus: fnData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
        notes: [warnMsg],
      });
    }
  }

  // Emit linked endnotes at the end of the document in deterministic reference order
  for (const { parentBlockId, endnoteId: enId } of pendingEndnoteRefs) {
    const enData = endnoteDataById.get(enId);
    if (enData) {
      endnotesDetected++;
      blockCounter++;
      const enBlockId = `block-${blockCounter}`;
      const enWords = enData.text.trim()
        ? enData.text.trim().split(/\s+/).filter(Boolean)
        : [];
      trackedInsertionsCount += enData.revisions.filter((r) => r.type === 'insertion').length;
      trackedDeletionsCount += enData.revisions.filter((r) => r.type === 'deletion').length;
      for (const rId of enData.embedRelIds) {
        const targetPath = resolveSafeEmbeddedImageTarget(rId, 'word/endnotes.xml', enData.rels, relEntries);
        if (targetPath) {
          recordEmbeddedImage(targetPath, enData.text.trim() || null);
        }
      }

      segments.push({
        sourceBlockId: enBlockId,
        orderIndex: segments.length,
        role: 'endnote',
        styleName: `Endnote #${enId}`,
        headingLevel: null,
        text: enData.text,
        charCount: enData.text.length,
        wordCount: enWords.length,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          hasEndnoteRefs: false,
          isPartialRunFormatting: false,
        },
        paragraphFormatting: {
          alignment: null,
          hasParagraphDefaultBold: false,
          hasParagraphDefaultItalic: false,
        },
        unsupportedFormattingFlags: enData.unsupportedFlags,
        revisions: enData.revisions,
        referencedFootnoteIds: [],
        referencedEndnoteIds: [],
        footnoteId: null,
        endnoteId: enId,
        noteKind: 'endnote',
        parentBlockId,
        tableMetadata: null,
        preservationStatus: enData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
        notes: [`Üst blok ${parentBlockId} içindeki #${enId} numaralı sonnot metni.`],
      });
    } else {
      const missingMsg = `${parentBlockId}: Paragraf içinde referans verilen #${enId} numaralı sonnot "word/endnotes.xml" içinde bulunamadı.`;
      warnings.push(missingMsg);
    }
  }

  // Account for any unreferenced endnotes in word/endnotes.xml so no endnote prose is silently lost
  let unlinkedEndnotesCount = 0;
  for (const [enId, enData] of endnoteDataById.entries()) {
    if (!consumedEndnoteIds.has(enId)) {
      unlinkedEndnotesCount++;
      endnotesDetected++;
      blockCounter++;
      const enBlockId = `block-${blockCounter}`;
      const enWords = enData.text.trim() ? enData.text.trim().split(/\s+/).filter(Boolean) : [];
      trackedInsertionsCount += enData.revisions.filter((r) => r.type === 'insertion').length;
      trackedDeletionsCount += enData.revisions.filter((r) => r.type === 'deletion').length;
      const warnMsg = `${enBlockId}: word/endnotes.xml içinde yer alan #${enId} numaralı sonnot ana metindeki hiçbir paragraf tarafından referans alınmıyor (bağsız sonnot).`;
      warnings.push(warnMsg);
      segments.push({
        sourceBlockId: enBlockId,
        orderIndex: segments.length,
        role: 'endnote',
        styleName: `Unlinked Endnote #${enId}`,
        headingLevel: null,
        text: enData.text,
        charCount: enData.text.length,
        wordCount: enWords.length,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          hasEndnoteRefs: false,
          isPartialRunFormatting: false,
        },
        paragraphFormatting: {
          alignment: null,
          hasParagraphDefaultBold: false,
          hasParagraphDefaultItalic: false,
        },
        unsupportedFormattingFlags: ['unlinkedEndnote', ...enData.unsupportedFlags],
        revisions: enData.revisions,
        referencedFootnoteIds: [],
        referencedEndnoteIds: [],
        footnoteId: null,
        endnoteId: enId,
        noteKind: 'endnote',
        parentBlockId: null,
        tableMetadata: null,
        preservationStatus: enData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
        notes: [warnMsg],
      });
    }
  }

  const headlineSeg = segments.find((s) => s.role === 'headline') ?? segments[0];
  const subtitleSeg = segments.find((s) => s.role === 'subtitle') ?? null;
  const bylineSeg = segments.find((s) => s.role === 'byline') ?? null;

  const title =
    headlineSeg?.text?.trim()?.slice(0, 180) || options.fileName.replace(/\.docx$/i, '');
  const editorialType = inferEditorialType(segments);

  const preservedBlocks = segments.filter((s) => s.preservationStatus === 'preserved').length;
  const reviewRequiredBlocks = segments.filter((s) => s.preservationStatus === 'review-required').length;
  const unsupportedBlocks = segments.filter((s) => s.preservationStatus === 'unsupported').length;

  const totalCharactersExtracted = segments.reduce((sum, s) => sum + s.charCount, 0);
  const totalWordsExtracted = segments.reduce((sum, s) => sum + s.wordCount, 0);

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
    segments,
    images,
    lossAccounting: {
      totalSourceBlocks: segments.length,
      preservedBlocks,
      reviewRequiredBlocks,
      unsupportedBlocks,
      totalCharactersExtracted,
      totalWordsExtracted,
      footnotesDetected,
      unlinkedFootnotesCount,
      endnotesDetected,
      unlinkedEndnotesCount,
      trackedInsertionsCount,
      trackedDeletionsCount,
      tablesDetected,
      embeddedMediaCount,
      warnings,
    },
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
