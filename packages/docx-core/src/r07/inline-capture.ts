import type { DocxTrackedRevision } from '../../../contracts/src/index.ts';
import {
  extractSpecialInlineToken,
  getAttr,
  getChildren,
  isTogglePropertyOn,
  type OrderedXmlNode,
  type RelationshipMap,
} from '../ooxml-traversal.ts';
import {
  classifyParagraphProperty,
  classifyRunProperty,
} from '../ooxml-property-policy.ts';

export const TEXT_BOX_REVIEW_FLAG = 'textBox(w:txbxContent)';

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

function inspectParagraphDefaultRunProperties(
  rPrNode: OrderedXmlNode,
  acc: ParagraphExtraction,
): void {
  // Paragraph-level default run properties (<w:pPr><w:rPr>) — NOT inline run formatting!
  for (const rPrChild of getChildren(rPrNode)) {
    if ('#text' in rPrChild) continue;
    const rDecision = classifyRunProperty(rPrChild, 'paragraph-default');
    if (rDecision.kind === 'bold') {
      acc.hasParagraphDefaultBold = isTogglePropertyOn(rPrChild);
    } else if (rDecision.kind === 'italic') {
      acc.hasParagraphDefaultItalic = isTogglePropertyOn(rPrChild);
    } else if (rDecision.kind === 'underline' || rDecision.kind === 'character-style' || rDecision.kind === 'benign') {
      continue;
    } else {
      if (rDecision.isTrackedChange) {
        acc.hasTrackedChanges = true;
      }
      acc.unsupportedFlags.add(rDecision.parserFlag);
    }
  }
}

function inspectSingleParagraphProperty(
  child: OrderedXmlNode,
  acc: ParagraphExtraction,
): void {
  if ('#text' in child) return;
  const decision = classifyParagraphProperty(child);
  if (decision.kind === 'paragraph-style' || decision.kind === 'alignment') {
    const value = getAttr(child, 'val');
    if (value) acc[decision.kind === 'paragraph-style' ? 'styleVal' : 'alignment'] = value;
    return;
  }
  if (decision.kind === 'default-run-properties') {
    inspectParagraphDefaultRunProperties(child, acc);
    return;
  }
  if (decision.kind === 'benign') {
    return;
  }
  if (decision.isTrackedChange) {
    acc.hasTrackedChanges = true;
  }
  acc.unsupportedFlags.add(decision.parserFlag);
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
  if ('#text' in prop) return;
  const rDecision = classifyRunProperty(prop, 'run');
  if (rDecision.kind === 'bold') {
    flags.bold = isTogglePropertyOn(prop);
    return;
  }
  if (rDecision.kind === 'italic') {
    flags.italic = isTogglePropertyOn(prop);
    return;
  }
  if (rDecision.kind === 'underline') {
    flags.underline = isTogglePropertyOn(prop);
    return;
  }
  if (rDecision.kind === 'character-style' || rDecision.kind === 'benign') {
    return;
  }
  if (rDecision.isTrackedChange) {
    acc.hasTrackedChanges = true;
  }
  acc.unsupportedFlags.add(rDecision.parserFlag);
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
