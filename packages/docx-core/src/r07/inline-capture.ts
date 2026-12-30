import type { DocxTrackedRevision } from '../../../contracts/src/index.ts';
import {
  extractSpecialInlineToken,
  getAttr,
  getChildren,
  getTagName,
  matchesTag,
  type OrderedXmlNode,
  type RelationshipMap,
} from '../ooxml-traversal.ts';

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

export interface WalkContext {
  inDeletion: boolean;
  inInsertion: boolean;
  revisionBuffer: { text: string } | null;
}

export interface RunFormattingFlags {
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

export interface TableExtractionSummary {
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

export interface ExtractedNoteData {
  text: string;
  revisions: DocxTrackedRevision[];
  unsupportedFlags: string[];
  hasUnsupportedConstruct: boolean;
  embedRelIds: string[];
  rels: RelationshipMap;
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

export function inspectParagraphProperties(
  pPrChildren: OrderedXmlNode[],
  acc: ParagraphExtraction
): void {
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

export function inspectRunProperties(
  rPrChildren: OrderedXmlNode[],
  acc: ParagraphExtraction,
  flags: RunFormattingFlags
): void {
  for (const prop of rPrChildren) {
    const pTag = getTagName(prop);
    if (matchesTag(pTag, 'b')) {
      const val = getAttr(prop, 'val');
      if (val !== '0' && val !== 'false') flags.bold = true;
    } else if (matchesTag(pTag, 'i')) {
      const val = getAttr(prop, 'val');
      if (val !== '0' && val !== 'false') flags.italic = true;
    } else if (matchesTag(pTag, 'u')) {
      const val = getAttr(prop, 'val');
      if (val !== 'none' && val !== '0' && val !== 'false') flags.underline = true;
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
}

export function captureInlineText(
  text: string,
  acc: ParagraphExtraction,
  ctx: WalkContext
): string {
  let appendedRunText = '';
  if (!ctx.inDeletion) {
    appendedRunText = text;
    acc.text += text;
  }
  if (ctx.revisionBuffer) {
    ctx.revisionBuffer.text += text;
  }
  return appendedRunText;
}

export function captureDeletedText(
  delVal: string,
  acc: ParagraphExtraction,
  ctx: WalkContext
): void {
  // Tracked deletion text: record in revision buffer ONLY, never merge into clean paragraph text!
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
}

export function captureFootnoteReference(
  node: OrderedXmlNode,
  acc: ParagraphExtraction
): void {
  acc.hasFootnoteRefs = true;
  const fnId = getAttr(node, 'id');
  if (fnId && !acc.footnoteIds.includes(fnId)) {
    acc.footnoteIds.push(fnId);
  }
}

export function captureEndnoteReference(
  node: OrderedXmlNode,
  acc: ParagraphExtraction
): void {
  acc.hasEndnoteRefs = true;
  const enId = getAttr(node, 'id');
  if (enId && !acc.endnoteIds.includes(enId)) {
    acc.endnoteIds.push(enId);
  }
  acc.unsupportedFlags.add('endnoteReference');
}

export function captureSpecialInlineToken(
  node: OrderedXmlNode,
  acc: ParagraphExtraction,
  ctx: WalkContext
): { matched: boolean; appendedRunText: string } {
  const specialToken = extractSpecialInlineToken(node);
  if (!specialToken) {
    return { matched: false, appendedRunText: '' };
  }
  let appendedRunText = '';
  if (specialToken.text.length > 0) {
    appendedRunText = captureInlineText(specialToken.text, acc, ctx);
  }
  if (specialToken.flag) {
    acc.unsupportedFlags.add(specialToken.flag);
  }
  if (specialToken.disposition === 'unsupported') {
    acc.hasUnsupportedConstruct = true;
  }
  return { matched: true, appendedRunText };
}

export function finalizeRunFormatting(
  acc: ParagraphExtraction,
  ctx: WalkContext,
  runTextLength: number,
  flags: RunFormattingFlags
): void {
  if (!ctx.inDeletion && runTextLength > 0) {
    acc.totalTextRuns++;
    if (flags.bold) acc.hasBold = true;
    if (flags.italic) acc.hasItalic = true;
    if (flags.underline) acc.hasUnderline = true;
    if (flags.bold || flags.italic || flags.underline) {
      acc.formattedTextRuns++;
    }
  }
}
