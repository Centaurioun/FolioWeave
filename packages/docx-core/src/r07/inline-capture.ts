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

function isEnabledToggleAttr(node: OrderedXmlNode): boolean {
  const val = getAttr(node, 'val');
  return val !== '0' && val !== 'false';
}

function isEnabledUnderlineAttr(node: OrderedXmlNode): boolean {
  const val = getAttr(node, 'val');
  return val !== 'none' && val !== '0' && val !== 'false';
}

function inspectParagraphDefaultRunProperties(
  rPrNode: OrderedXmlNode,
  acc: ParagraphExtraction,
): void {
  // Paragraph-level default run properties (<w:pPr><w:rPr>) — NOT inline run formatting!
  for (const rPrChild of getChildren(rPrNode)) {
    const rTag = getTagName(rPrChild);
    if (matchesTag(rTag, 'b')) {
      if (isEnabledToggleAttr(rPrChild)) acc.hasParagraphDefaultBold = true;
    } else if (matchesTag(rTag, 'i')) {
      if (isEnabledToggleAttr(rPrChild)) acc.hasParagraphDefaultItalic = true;
    } else if (matchesTag(rTag, 'rPrChange')) {
      acc.hasTrackedChanges = true;
      acc.unsupportedFlags.add('pPr:rPrChange');
    }
  }
}

function inspectSingleParagraphProperty(
  child: OrderedXmlNode,
  acc: ParagraphExtraction,
): void {
  const tag = getTagName(child);
  if (matchesTag(tag, 'pStyle')) {
    const val = getAttr(child, 'val');
    if (val) acc.styleVal = val;
    return;
  }
  if (matchesTag(tag, 'jc')) {
    const val = getAttr(child, 'val');
    if (val) acc.alignment = val;
    return;
  }
  if (matchesTag(tag, 'rPr')) {
    inspectParagraphDefaultRunProperties(child, acc);
    return;
  }
  if (matchesTag(tag, 'pPrChange')) {
    acc.hasTrackedChanges = true;
    acc.unsupportedFlags.add('pPrChange');
    return;
  }
  if (matchesTag(tag, 'numPr')) {
    acc.unsupportedFlags.add('listNumbering(w:numPr)');
    return;
  }
  if (matchesTag(tag, 'framePr')) {
    acc.unsupportedFlags.add('textFrameProperties(w:framePr)');
  }
}

export function inspectParagraphProperties(
  pPrChildren: OrderedXmlNode[],
  acc: ParagraphExtraction,
): void {
  for (const child of pPrChildren) {
    inspectSingleParagraphProperty(child, acc);
  }
}

function inspectSingleRunProperty(
  prop: OrderedXmlNode,
  acc: ParagraphExtraction,
  flags: RunFormattingFlags,
): void {
  const pTag = getTagName(prop);
  if (matchesTag(pTag, 'b')) {
    if (isEnabledToggleAttr(prop)) flags.bold = true;
    return;
  }
  if (matchesTag(pTag, 'i')) {
    if (isEnabledToggleAttr(prop)) flags.italic = true;
    return;
  }
  if (matchesTag(pTag, 'u')) {
    if (isEnabledUnderlineAttr(prop)) flags.underline = true;
    return;
  }
  if (matchesTag(pTag, 'strike') || matchesTag(pTag, 'dstrike')) {
    acc.unsupportedFlags.add('strikethrough');
    return;
  }
  if (matchesTag(pTag, 'vertAlign')) {
    const val = getAttr(prop, 'val');
    if (val && val !== 'baseline') acc.unsupportedFlags.add(`vertAlign:${val}`);
    return;
  }
  if (matchesTag(pTag, 'highlight') || matchesTag(pTag, 'shd')) {
    acc.unsupportedFlags.add('runShadingOrHighlight');
    return;
  }
  if (matchesTag(pTag, 'rPrChange')) {
    acc.hasTrackedChanges = true;
    acc.unsupportedFlags.add('rPrChange');
  }
}

export function inspectRunProperties(
  rPrChildren: OrderedXmlNode[],
  acc: ParagraphExtraction,
  flags: RunFormattingFlags,
): void {
  for (const prop of rPrChildren) {
    inspectSingleRunProperty(prop, acc, flags);
  }
}

export function captureInlineText(
  text: string,
  acc: ParagraphExtraction,
  ctx: WalkContext,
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
  ctx: WalkContext,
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

function recordNoteReference(node: OrderedXmlNode, targetIds: string[]): void {
  const noteId = getAttr(node, 'id');
  if (noteId && !targetIds.includes(noteId)) {
    targetIds.push(noteId);
  }
}

export function captureFootnoteReference(
  node: OrderedXmlNode,
  acc: ParagraphExtraction,
): void {
  acc.hasFootnoteRefs = true;
  recordNoteReference(node, acc.footnoteIds);
}

export function captureEndnoteReference(
  node: OrderedXmlNode,
  acc: ParagraphExtraction,
): void {
  acc.hasEndnoteRefs = true;
  recordNoteReference(node, acc.endnoteIds);
  acc.unsupportedFlags.add('endnoteReference');
}

export function captureSpecialInlineToken(
  node: OrderedXmlNode,
  acc: ParagraphExtraction,
  ctx: WalkContext,
): { matched: boolean; appendedRunText: string } {
  const specialToken = extractSpecialInlineToken(node);
  if (!specialToken) {
    return { matched: false, appendedRunText: '' };
  }
  const appendedRunText =
    specialToken.text.length > 0 ? captureInlineText(specialToken.text, acc, ctx) : '';
  if (specialToken.flag) {
    acc.unsupportedFlags.add(specialToken.flag);
  }
  if (specialToken.disposition === 'unsupported') {
    acc.hasUnsupportedConstruct = true;
  }
  return { matched: true, appendedRunText };
}

function hasAnyRunFormatting(flags: RunFormattingFlags): boolean {
  return flags.bold || flags.italic || flags.underline;
}

export function finalizeRunFormatting(
  acc: ParagraphExtraction,
  ctx: WalkContext,
  runTextLength: number,
  flags: RunFormattingFlags,
): void {
  if (ctx.inDeletion || runTextLength <= 0) return;
  acc.totalTextRuns++;
  if (flags.bold) acc.hasBold = true;
  if (flags.italic) acc.hasItalic = true;
  if (flags.underline) acc.hasUnderline = true;
  if (hasAnyRunFormatting(flags)) {
    acc.formattedTextRuns++;
  }
}
