import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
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
  assertXmlSafeNoEntities,
  loadAndValidateZipArchive,
  ZipSecurityLimits,
} from '../../idml-core/src/index.ts';

export { buildDocxContentLedger } from './content-ledger.ts';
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
}

interface OrderedXmlNode {
  [tagName: string]: any;
  ':@'?: Record<string, string>;
}

function getTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') return key;
  }
  return null;
}

function getChildren(node: OrderedXmlNode): OrderedXmlNode[] {
  const tag = getTagName(node);
  if (!tag) return [];
  const val = node[tag];
  return Array.isArray(val) ? val : [];
}

function getAttr(node: OrderedXmlNode, attrName: string): string | null {
  const attrs = node[':@'];
  if (!attrs) return null;
  if (attrs[`@_${attrName}`] !== undefined) return String(attrs[`@_${attrName}`]);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.endsWith(`:${attrName}`) || k === `@_${attrName}`) {
      return String(v);
    }
  }
  return null;
}

function matchesTag(tag: string | null, localName: string): boolean {
  if (!tag) return false;
  return tag === localName || tag === `w:${localName}` || tag.endsWith(`:${localName}`);
}

// NOTE (Dual-Parser Maintenance): This file (`parseDocxBuffer`) and
// `packages/docx-core/src/content-ledger.ts` (`buildDocxContentLedger`) remain
// separate OOXML parser implementations. Future OOXML element, note, table,
// or fidelity updates MUST keep both implementations aligned to prevent drift.

interface ParagraphExtraction {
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

function createEmptyParagraphExtraction(): ParagraphExtraction {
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

function selectAlternateContentBranch(altChildren: OrderedXmlNode[]): OrderedXmlNode[] {
  const fallback = altChildren.find((child) => matchesTag(getTagName(child), 'Fallback'));
  if (fallback) {
    return getChildren(fallback);
  }
  const choice = altChildren.find((child) => matchesTag(getTagName(child), 'Choice'));
  if (choice) {
    return getChildren(choice);
  }
  return [];
}

function extractDirectTextChildren(nodes: OrderedXmlNode[]): string {
  let out = '';
  for (const n of nodes) {
    if ('#text' in n && n['#text'] !== undefined) {
      out += String(n['#text']);
    }
  }
  return out;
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

function walkRunNode(runChildren: OrderedXmlNode[], acc: ParagraphExtraction, ctx: WalkContext): void {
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
      const tVal = extractDirectTextChildren(grandChildren);
      if (!ctx.inDeletion) {
        runText += tVal;
        acc.text += tVal;
      }
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += tVal;
      }
    } else if (matchesTag(tag, 'delText')) {
      // Tracked deletion text: record in revision buffer ONLY, never merge into clean paragraph text!
      const delVal = extractDirectTextChildren(grandChildren);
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
    } else if (matchesTag(tag, 'br') || matchesTag(tag, 'cr')) {
      if (!ctx.inDeletion) {
        runText += '\n';
        acc.text += '\n';
      }
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += '\n';
      }
    } else if (matchesTag(tag, 'tab')) {
      if (!ctx.inDeletion) {
        runText += '\t';
        acc.text += '\t';
      }
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += '\t';
      }
    } else if (matchesTag(tag, 'softHyphen')) {
      if (!ctx.inDeletion) {
        runText += '\u00ad';
        acc.text += '\u00ad';
      }
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += '\u00ad';
      }
    } else if (matchesTag(tag, 'noBreakHyphen')) {
      if (!ctx.inDeletion) {
        runText += '\u2011';
        acc.text += '\u2011';
      }
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += '\u2011';
      }
    } else if (matchesTag(tag, 'sym')) {
      const rawChar = getAttr(child, 'char');
      const codePoint = rawChar ? Number.parseInt(rawChar, 16) : NaN;
      if (
        Number.isInteger(codePoint) &&
        codePoint > 0 &&
        codePoint <= 0x10ffff &&
        !(codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        const symChar = String.fromCodePoint(codePoint);
        if (!ctx.inDeletion) {
          runText += symChar;
          acc.text += symChar;
        }
        if (ctx.revisionBuffer) {
          ctx.revisionBuffer.text += symChar;
        }
        acc.unsupportedFlags.add('symbolFontCharacter(w:sym)');
      } else {
        acc.unsupportedFlags.add('symbolCharacterInvalid(w:sym)');
        acc.hasUnsupportedConstruct = true;
      }
    } else if (matchesTag(tag, 'ptab')) {
      if (!ctx.inDeletion) {
        runText += '\t';
        acc.text += '\t';
      }
      if (ctx.revisionBuffer) {
        ctx.revisionBuffer.text += '\t';
      }
      acc.unsupportedFlags.add('positionalTab(w:ptab)');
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
      walkParagraphChildren(grandChildren, acc, ctx);
    } else if (matchesTag(tag, 'AlternateContent')) {
      acc.unsupportedFlags.add('mc:AlternateContent');
      acc.hasUnsupportedConstruct = true;
      const branchChildren = selectAlternateContentBranch(grandChildren);
      if (branchChildren.length > 0) {
        walkRunNode(branchChildren, acc, ctx);
      }
    } else if (matchesTag(tag, 'r')) {
      walkRunNode(grandChildren, acc, ctx);
    } else if (grandChildren.length > 0) {
      walkParagraphChildren(grandChildren, acc, ctx);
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

function walkParagraphChildren(
  nodes: OrderedXmlNode[],
  acc: ParagraphExtraction,
  ctx: WalkContext = { inDeletion: false, inInsertion: false, revisionBuffer: null }
): void {
  for (const node of nodes) {
    if ('#text' in node) {
      continue;
    }
    const tag = getTagName(node);
    const children = getChildren(node);

    if (matchesTag(tag, 'pPr')) {
      inspectParagraphProperties(children, acc);
    } else if (matchesTag(tag, 'r')) {
      walkRunNode(children, acc, ctx);
    } else if (matchesTag(tag, 'ins')) {
      acc.hasTrackedChanges = true;
      const author = getAttr(node, 'author');
      const date = getAttr(node, 'date');
      const revBuf = { text: '' };
      walkParagraphChildren(children, acc, {
        inDeletion: false,
        inInsertion: true,
        revisionBuffer: revBuf,
      });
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
      walkParagraphChildren(children, acc, {
        inDeletion: true,
        inInsertion: false,
        revisionBuffer: revBuf,
      });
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
      walkParagraphChildren(children, acc, {
        inDeletion: true,
        inInsertion: false,
        revisionBuffer: revBuf,
      });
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
      walkParagraphChildren(children, acc, {
        inDeletion: false,
        inInsertion: true,
        revisionBuffer: revBuf,
      });
      acc.revisions.push({
        type: 'insertion',
        author,
        date,
        text: revBuf.text,
      });
    } else if (matchesTag(tag, 'hyperlink')) {
      acc.hasLinks = true;
      walkParagraphChildren(children, acc, ctx);
    } else if (matchesTag(tag, 'fldSimple')) {
      acc.unsupportedFlags.add('fldSimple');
      walkParagraphChildren(children, acc, ctx);
    } else if (matchesTag(tag, 'sdt')) {
      acc.unsupportedFlags.add('structuredDocumentTag(w:sdt)');
      walkParagraphChildren(children, acc, ctx);
    } else if (matchesTag(tag, 'smartTag')) {
      acc.unsupportedFlags.add('smartTag');
      walkParagraphChildren(children, acc, ctx);
    } else if (matchesTag(tag, 'drawing') || matchesTag(tag, 'pict')) {
      acc.hasDrawingOrImage = true;
      walkParagraphChildren(children, acc, ctx);
    } else if (matchesTag(tag, 'blip')) {
      const embed = getAttr(node, 'embed');
      if (embed) acc.embedRelIds.push(embed);
    } else if (matchesTag(tag, 'oMath') || matchesTag(tag, 'oMathPara')) {
      acc.hasMath = true;
    } else if (matchesTag(tag, 'AlternateContent')) {
      acc.unsupportedFlags.add('mc:AlternateContent');
      acc.hasUnsupportedConstruct = true;
      const branchChildren = selectAlternateContentBranch(children);
      if (branchChildren.length > 0) {
        walkParagraphChildren(branchChildren, acc, ctx);
      }
    } else if (children.length > 0) {
      walkParagraphChildren(children, acc, ctx);
    }
  }
}

interface TableSummaryExtraction {
  text: string;
  rows: number;
  cols: number;
  revisions: DocxTrackedRevision[];
  hasNestedTable: boolean;
  footnoteIds: string[];
  endnoteIds: string[];
  hasDrawingOrImage: boolean;
  embedRelIds: string[];
  hasMath: boolean;
  hasUnsupportedConstruct: boolean;
  unsupportedFlags: string[];
}

function extractTableSummary(tblChildren: OrderedXmlNode[]): TableSummaryExtraction {
  let rows = 0;
  let maxCols = 0;
  const rowTexts: string[] = [];
  const revisions: DocxTrackedRevision[] = [];
  let hasNestedTable = false;
  const footnoteIds: string[] = [];
  const endnoteIds: string[] = [];
  let hasDrawingOrImage = false;
  const embedRelIds: string[] = [];
  let hasMath = false;
  let hasUnsupportedConstruct = false;
  const unsupportedFlags = new Set<string>();

  for (const child of tblChildren) {
    const tag = getTagName(child);
    if (matchesTag(tag, 'tr')) {
      rows++;
      let colsInRow = 0;
      const cellTexts: string[] = [];
      for (const trChild of getChildren(child)) {
        if (matchesTag(getTagName(trChild), 'tc')) {
          colsInRow++;
          const cellParagraphTexts: string[] = [];
          for (const tcChild of getChildren(trChild)) {
            const tcChildTag = getTagName(tcChild);
            if (matchesTag(tcChildTag, 'p')) {
              const acc = createEmptyParagraphExtraction();
              walkParagraphChildren(getChildren(tcChild), acc);
              cellParagraphTexts.push(acc.text.replace(/\r\n/g, '\n'));
              revisions.push(...acc.revisions);
              for (const fnId of acc.footnoteIds) {
                if (!footnoteIds.includes(fnId)) footnoteIds.push(fnId);
                unsupportedFlags.add('tableCellFootnote');
              }
              for (const enId of acc.endnoteIds) {
                if (!endnoteIds.includes(enId)) endnoteIds.push(enId);
                unsupportedFlags.add('tableCellEndnote');
              }
              if (acc.hasDrawingOrImage) {
                hasDrawingOrImage = true;
                embedRelIds.push(...acc.embedRelIds);
                unsupportedFlags.add('tableCellImage');
              }
              if (acc.hasMath) {
                hasMath = true;
                hasUnsupportedConstruct = true;
                unsupportedFlags.add('tableCellMath(oMath)');
              }
              if (acc.hasUnsupportedConstruct) {
                hasUnsupportedConstruct = true;
              }
              for (const flag of acc.unsupportedFlags) {
                unsupportedFlags.add(flag);
              }
            } else if (matchesTag(tcChildTag, 'tbl')) {
              hasNestedTable = true;
              hasUnsupportedConstruct = true;
              unsupportedFlags.add('nestedTable(w:tbl)');
              const nested = extractTableSummary(getChildren(tcChild));
              if (nested.text.length > 0) {
                cellParagraphTexts.push(nested.text);
              }
              revisions.push(...nested.revisions);
              for (const fnId of nested.footnoteIds) {
                if (!footnoteIds.includes(fnId)) footnoteIds.push(fnId);
              }
              for (const enId of nested.endnoteIds) {
                if (!endnoteIds.includes(enId)) endnoteIds.push(enId);
              }
              if (nested.hasDrawingOrImage) {
                hasDrawingOrImage = true;
                embedRelIds.push(...nested.embedRelIds);
              }
              if (nested.hasMath) {
                hasMath = true;
              }
              if (nested.hasUnsupportedConstruct) {
                hasUnsupportedConstruct = true;
              }
              for (const flag of nested.unsupportedFlags) {
                unsupportedFlags.add(flag);
              }
            } else if (matchesTag(tcChildTag, 'tcPr')) {
              for (const prop of getChildren(tcChild)) {
                const propTag = getTagName(prop);
                if (
                  matchesTag(propTag, 'gridSpan') ||
                  matchesTag(propTag, 'vMerge') ||
                  matchesTag(propTag, 'hMerge')
                ) {
                  unsupportedFlags.add(`mergedOrSpannedTableCell(${propTag})`);
                  hasUnsupportedConstruct = true;
                }
              }
            }
          }
          cellTexts.push(cellParagraphTexts.join(' / '));
        }
      }
      if (colsInRow > maxCols) maxCols = colsInRow;
      rowTexts.push(cellTexts.join(' | '));
    }
  }

  return {
    text: rowTexts.join('\n'),
    rows,
    cols: maxCols,
    revisions,
    hasNestedTable,
    footnoteIds,
    endnoteIds,
    hasDrawingOrImage,
    embedRelIds,
    hasMath,
    hasUnsupportedConstruct,
    unsupportedFlags: Array.from(unsupportedFlags),
  };
}

function inferRoleAndHeading(
  styleVal: string | null,
  text: string,
  nonEmptyParagraphIndex: number
): { role: ContentSegmentRole; headingLevel: number | null } {
  const s = (styleVal ?? '').toLowerCase();
  const trimmedForHeuristic = text.trim();
  if (s === 'title' || s === 'baslik' || s === 'headline') {
    return { role: 'headline', headingLevel: 1 };
  }
  if (s === 'subtitle' || s === 'altbaslik' || s === 'deck') {
    return { role: 'subtitle', headingLevel: 2 };
  }
  if (s.includes('byline') || s.includes('author') || s.includes('yazar')) {
    return { role: 'byline', headingLevel: null };
  }
  if (s.includes('quote') || s.includes('alinti') || s.includes('pullquote')) {
    return { role: 'pullQuote', headingLevel: null };
  }
  if (s.includes('caption') || s.includes('resimalti') || s.includes('figure')) {
    return { role: 'caption', headingLevel: null };
  }
  if (s.includes('lead') || s.includes('spot')) {
    return { role: 'lead', headingLevel: null };
  }
  const headingMatch = s.match(/heading\s*([1-6])/i) || s.match(/^h([1-6])$/i);
  if (headingMatch) {
    const level = Number(headingMatch[1]);
    if (level === 1 && nonEmptyParagraphIndex === 0) {
      return { role: 'headline', headingLevel: 1 };
    }
    return { role: 'heading', headingLevel: level };
  }

  if (
    nonEmptyParagraphIndex === 0 &&
    trimmedForHeuristic.length > 0 &&
    trimmedForHeuristic.length <= 160
  ) {
    return { role: 'headline', headingLevel: 1 };
  }
  if (
    nonEmptyParagraphIndex === 1 &&
    trimmedForHeuristic.length > 0 &&
    trimmedForHeuristic.length <= 90 &&
    (/^(söyleşi|röportaj|yazı|metin|fotoğraf|hazırlayan|by)\s*[:—-]/i.test(trimmedForHeuristic) ||
      trimmedForHeuristic.split(/\s+/).length <= 6)
  ) {
    return { role: 'byline', headingLevel: null };
  }

  return { role: 'body', headingLevel: null };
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

  let embeddedMediaCount = 0;
  for (const [name, entry] of entries.entries()) {
    if (name.startsWith('word/media/')) {
      embeddedMediaCount++;
    }
    if (name.endsWith('.xml') || name.endsWith('.rels')) {
      const xmlStr = entry.buffer.toString('utf8');
      assertXmlSafeNoEntities(xmlStr, name);
    }
  }

  const docXmlText = entries.get('word/document.xml')!.buffer.toString('utf8');

  const orderedParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder: true,
    processEntities: false,
    trimValues: false,
    parseTagValue: false,
  });

  // Parse relationship map if present
  const relMap = new Map<string, string>();
  if (entries.has('word/_rels/document.xml.rels')) {
    const relsXml = entries.get('word/_rels/document.xml.rels')!.buffer.toString('utf8');
    const flatParser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      processEntities: false,
    });
    const relsObj = flatParser.parse(relsXml);
    const relList = relsObj?.Relationships?.Relationship;
    const arr = Array.isArray(relList) ? relList : relList ? [relList] : [];
    for (const r of arr) {
      if (r['@_Id'] && r['@_Target']) {
        relMap.set(String(r['@_Id']), String(r['@_Target']));
      }
    }
  }

  interface ExtractedNoteData {
    text: string;
    revisions: DocxTrackedRevision[];
    unsupportedFlags: string[];
    hasUnsupportedConstruct: boolean;
  }

  const parseNotePart = (
    partPath: 'word/footnotes.xml' | 'word/endnotes.xml',
    rootTag: 'footnotes' | 'endnotes',
    itemTag: 'footnote' | 'endnote'
  ): Map<string, ExtractedNoteData> => {
    const noteMap = new Map<string, ExtractedNoteData>();
    if (!entries.has(partPath)) {
      return noteMap;
    }
    const noteXml = entries.get(partPath)!.buffer.toString('utf8');
    const noteTree = orderedParser.parse(noteXml) as OrderedXmlNode[];
    for (const rootNode of noteTree) {
      if (matchesTag(getTagName(rootNode), rootTag)) {
        for (const noteNode of getChildren(rootNode)) {
          if (matchesTag(getTagName(noteNode), itemTag)) {
            const id = getAttr(noteNode, 'id');
            const typeAttr = getAttr(noteNode, 'type');
            if (
              !id ||
              id === '0' ||
              id === '-1' ||
              typeAttr === 'separator' ||
              typeAttr === 'continuationSeparator'
            ) {
              continue;
            }
            const paraTexts: string[] = [];
            const noteRevisions: DocxTrackedRevision[] = [];
            const noteUnsupported = new Set<string>();
            let noteHasUnsupported = false;
            for (const noteChild of getChildren(noteNode)) {
              if (matchesTag(getTagName(noteChild), 'p')) {
                const acc = createEmptyParagraphExtraction();
                walkParagraphChildren(getChildren(noteChild), acc);
                if (acc.text.length > 0) {
                  paraTexts.push(acc.text.replace(/\r\n/g, '\n'));
                }
                noteRevisions.push(...acc.revisions);
                if (acc.hasUnsupportedConstruct || acc.hasMath) {
                  noteHasUnsupported = true;
                }
                for (const flag of acc.unsupportedFlags) noteUnsupported.add(flag);
              }
            }
            const combinedNoteText = paraTexts.join('\n');
            if (combinedNoteText.length > 0 || noteRevisions.length > 0 || noteHasUnsupported) {
              noteMap.set(id, {
                text: combinedNoteText,
                revisions: noteRevisions,
                unsupportedFlags: Array.from(noteUnsupported),
                hasUnsupportedConstruct: noteHasUnsupported,
              });
            }
          }
        }
      }
    }
    return noteMap;
  };

  // Parse footnotes and endnotes into separate ID namespaces so Footnote #N and Endnote #N never collide
  const footnoteDataById = parseNotePart('word/footnotes.xml', 'footnotes', 'footnote');
  const endnoteDataById = parseNotePart('word/endnotes.xml', 'endnotes', 'endnote');

  const docTree = orderedParser.parse(docXmlText) as OrderedXmlNode[];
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
  let trackedInsertionsCount = 0;
  let trackedDeletionsCount = 0;
  const consumedFootnoteIds = new Set<string>();
  const consumedEndnoteIds = new Set<string>();
  const pendingReferencedEndnotes: Array<{ enId: string; parentBlockId: string }> = [];

  const appendReferencedFootnote = (fnId: string, parentBlockId: string): void => {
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
        footnoteId: fnId,
        parentBlockId,
        tableMetadata: null,
        preservationStatus: fnData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
        notes: [`Üst blok ${parentBlockId} içindeki #${fnId} numaralı dipnot metni.`],
      });
    } else {
      const missingMsg = `${parentBlockId}: Paragraf içinde referans verilen #${fnId} numaralı dipnot "word/footnotes.xml" içinde bulunamadı.`;
      warnings.push(missingMsg);
    }
  };

  const appendReferencedEndnote = (enId: string, parentBlockId: string): void => {
    consumedEndnoteIds.add(enId);
    const enData = endnoteDataById.get(enId);
    if (enData) {
      blockCounter++;
      const enBlockId = `block-${blockCounter}`;
      const enWords = enData.text.trim()
        ? enData.text.trim().split(/\s+/).filter(Boolean)
        : [];
      trackedInsertionsCount += enData.revisions.filter((r) => r.type === 'insertion').length;
      trackedDeletionsCount += enData.revisions.filter((r) => r.type === 'deletion').length;

      segments.push({
        sourceBlockId: enBlockId,
        orderIndex: segments.length,
        role: 'footnote',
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
          isPartialRunFormatting: false,
        },
        paragraphFormatting: {
          alignment: null,
          hasParagraphDefaultBold: false,
          hasParagraphDefaultItalic: false,
        },
        unsupportedFormattingFlags: ['endnote', ...enData.unsupportedFlags],
        revisions: enData.revisions,
        referencedFootnoteIds: [],
        footnoteId: `endnote:${enId}`,
        parentBlockId,
        tableMetadata: null,
        preservationStatus: enData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
        notes: [`Üst blok ${parentBlockId} içindeki #${enId} numaralı sonnot metni.`],
      });
    } else {
      const missingMsg = `${parentBlockId}: Paragraf içinde referans verilen #${enId} numaralı sonnot "word/endnotes.xml" içinde bulunamadı.`;
      warnings.push(missingMsg);
    }
  };

  for (const blockNode of bodyChildren) {
    const tag = getTagName(blockNode);
    if (!tag || matchesTag(tag, 'sectPr')) continue;

    if (matchesTag(tag, 'p')) {
      const acc = createEmptyParagraphExtraction();
      walkParagraphChildren(getChildren(blockNode), acc);

      // Preserve exact source text without trimming leading/trailing spaces!
      const rawText = acc.text.replace(/\r\n/g, '\n');
      const hasAnyContent =
        rawText.length > 0 ||
        acc.revisions.length > 0 ||
        acc.hasDrawingOrImage ||
        acc.hasMath ||
        acc.hasFootnoteRefs ||
        acc.hasEndnoteRefs ||
        acc.unsupportedFlags.size > 0;

      if (!hasAnyContent) {
        continue;
      }

      blockCounter++;
      const sourceBlockId = `block-${blockCounter}`;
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
          const targetPath = relMap.get(rId) ?? `word/media/${rId}`;
          images.push({
            imageId: `img-${images.length + 1}`,
            targetPath,
            captionCandidate: rawText.trim() || null,
            status: 'embedded-reference',
          });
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
      if (acc.hasUnsupportedConstruct) {
        preservationStatus = 'unsupported';
      }
      if (acc.unsupportedFlags.size > 0) {
        preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
        const flagList = Array.from(acc.unsupportedFlags).join(', ');
        const msg = `${sourceBlockId}: Ek biçimlendirme/alan bayrakları tespit edildi (${flagList}); inceleme önerilir.`;
        notes.push(msg);
        warnings.push(msg);
      }

      const { role, headingLevel } = inferRoleAndHeading(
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
        footnoteId: null,
        parentBlockId: null,
        tableMetadata: null,
        preservationStatus,
        notes,
      });

      // Immediately append any referenced footnotes in deterministic order with explicit bidirectional link;
      // queue referenced endnotes to append after the body so body block IDs remain stable.
      for (const fnId of acc.footnoteIds) {
        appendReferencedFootnote(fnId, sourceBlockId);
      }
      for (const enId of acc.endnoteIds) {
        pendingReferencedEndnotes.push({ enId, parentBlockId: sourceBlockId });
      }
    } else if (matchesTag(tag, 'tbl')) {
      tablesDetected++;
      blockCounter++;
      const sourceBlockId = `block-${blockCounter}`;
      const tblSummary = extractTableSummary(getChildren(blockNode));
      trackedInsertionsCount += tblSummary.revisions.filter((r) => r.type === 'insertion').length;
      trackedDeletionsCount += tblSummary.revisions.filter((r) => r.type === 'deletion').length;
      const words = tblSummary.text.trim()
        ? tblSummary.text.trim().split(/\s+/).filter(Boolean)
        : [];
      const warnMsg = `${sourceBlockId}: Tablo yapısı (${tblSummary.rows} satır x ${tblSummary.cols} sütun) tespit edildi. InDesign tablo stili eşleştirmesi için inceleme gerekir.`;
      warnings.push(warnMsg);

      const tableNotes: string[] = [warnMsg];
      let tableStatus: ContentSegment['preservationStatus'] = 'review-required';

      if (tblSummary.hasNestedTable) {
        tableStatus = 'unsupported';
        const msg = `${sourceBlockId}: Tablo hücresi içinde iç içe tablo (w:tbl) tespit edildi; düz metin özeti korundu ancak manuel inceleme gerekir.`;
        tableNotes.push(msg);
        warnings.push(msg);
      }
      if (tblSummary.hasMath) {
        tableStatus = 'unsupported';
        const msg = `${sourceBlockId}: Tablo hücresi içinde Word matematiksel denklem (oMath) tespit edildi; manuel kontrol gerekir.`;
        tableNotes.push(msg);
        warnings.push(msg);
      }
      if (tblSummary.hasUnsupportedConstruct) {
        tableStatus = 'unsupported';
      }
      if (tblSummary.hasDrawingOrImage) {
        const msg = `${sourceBlockId}: Tablo hücresi içinde gömülü görsel/çizim referansı tespit edildi.`;
        tableNotes.push(msg);
        warnings.push(msg);
        for (const rId of tblSummary.embedRelIds) {
          const targetPath = relMap.get(rId) ?? `word/media/${rId}`;
          if (!images.some((img) => img.targetPath === targetPath)) {
            images.push({
              imageId: `img-${images.length + 1}`,
              targetPath,
              captionCandidate: null,
              status: 'embedded-reference',
            });
          }
        }
      }
      if (tblSummary.footnoteIds.length > 0) {
        const msg = `${sourceBlockId}: Tablo hücresi içinde dipnot referansı (#${tblSummary.footnoteIds.join(', #')}) tespit edildi.`;
        tableNotes.push(msg);
        warnings.push(msg);
      }
      if (tblSummary.endnoteIds.length > 0) {
        const msg = `${sourceBlockId}: Tablo hücresi içinde sonnot referansı (#${tblSummary.endnoteIds.join(', #')}) tespit edildi.`;
        tableNotes.push(msg);
        warnings.push(msg);
      }
      if (tblSummary.unsupportedFlags.length > 0) {
        const msg = `${sourceBlockId}: Tablo hücrelerinde ek/desteklenmeyen yapı bayrakları tespit edildi (${tblSummary.unsupportedFlags.join(', ')}).`;
        tableNotes.push(msg);
        warnings.push(msg);
      }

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
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: tblSummary.footnoteIds.length > 0,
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
        footnoteId: null,
        parentBlockId: null,
        tableMetadata: {
          rows: tblSummary.rows,
          cols: tblSummary.cols,
        },
        preservationStatus: tableStatus,
        notes: tableNotes,
      });

      for (const fnId of tblSummary.footnoteIds) {
        if (!consumedFootnoteIds.has(fnId)) {
          appendReferencedFootnote(fnId, sourceBlockId);
        }
      }
      for (const enId of tblSummary.endnoteIds) {
        if (!pendingReferencedEndnotes.some((item) => item.enId === enId)) {
          pendingReferencedEndnotes.push({ enId, parentBlockId: sourceBlockId });
        }
      }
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
        footnoteId: fnId,
        parentBlockId: null,
        tableMetadata: null,
        preservationStatus: fnData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
        notes: [warnMsg],
      });
    }
  }

  // Append referenced endnotes in deterministic reference order after body blocks
  for (const { enId, parentBlockId } of pendingReferencedEndnotes) {
    appendReferencedEndnote(enId, parentBlockId);
  }

  // Account for any unreferenced endnotes in word/endnotes.xml so no endnote prose is silently lost
  for (const [enId, enData] of endnoteDataById.entries()) {
    if (!consumedEndnoteIds.has(enId)) {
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
        role: 'footnote',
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
          isPartialRunFormatting: false,
        },
        paragraphFormatting: {
          alignment: null,
          hasParagraphDefaultBold: false,
          hasParagraphDefaultItalic: false,
        },
        unsupportedFormattingFlags: ['unlinkedEndnote', 'endnote', ...enData.unsupportedFlags],
        revisions: enData.revisions,
        referencedFootnoteIds: [],
        footnoteId: `endnote:${enId}`,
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
