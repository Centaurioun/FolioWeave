import {scriptEquation} from '../script-equation.ts';
import type { DocxTrackedRevision } from '../../../contracts/src/index.ts';
import {
  assertXmlTraversalDepth,
  DEFAULT_MAX_XML_DEPTH,
} from '../../../idml-core/src/index.ts';
import {
  extractDirectText,
  extractRawNotes,
  getAttr,
  getChildren,
  getTagName,
  isUnsupportedConstructFlag,
  matchesTag,
  selectAlternateContentBranch,
  traverseTableNode,
  type OrderedXmlNode,
  type TraversedTable,
} from '../ooxml-traversal.ts';
import {
  captureDeletedText,
  captureEndnoteReference,
  captureFootnoteReference,
  captureInlineText,
  captureSpecialInlineToken,
  createEmptyParagraphExtraction,
  finalizeRunFormatting,
  inspectParagraphProperties,
  inspectRunProperties,
  TEXT_BOX_REVIEW_FLAG,
  type ExtractedNoteData,
  type ParagraphExtraction,
  type RunFormattingFlags,
  type TableExtractionSummary,
  type WalkContext,
} from './inline-capture.ts';

interface TraversalState {
  acc: ParagraphExtraction;
  ctx: WalkContext;
  depth: number;
  maxDepth: number;
}

interface TrackedRevisionSpec {
  inDeletion: boolean;
  unsupportedFlag: string | null;
}

const TRACKED_REVISION_SPECS: ReadonlyArray<{ tag: string; spec: TrackedRevisionSpec }> = [
  { tag: 'ins', spec: { inDeletion: false, unsupportedFlag: null } },
  { tag: 'del', spec: { inDeletion: true, unsupportedFlag: null } },
  { tag: 'moveFrom', spec: { inDeletion: true, unsupportedFlag: 'moveFrom' } },
  { tag: 'moveTo', spec: { inDeletion: false, unsupportedFlag: 'moveTo' } },
];

const UNSUPPORTED_CONTAINER_FLAGS: ReadonlyArray<{ tag: string; flag: string }> = [
  { tag: 'fldSimple', flag: 'fldSimple' },
  { tag: 'sdt', flag: 'structuredDocumentTag(w:sdt)' },
  { tag: 'smartTag', flag: 'smartTag' },
];

function walkTrackedRevisionNode(
  node: OrderedXmlNode,
  state: TraversalState,
  spec: TrackedRevisionSpec
): void {
  const { acc, depth, maxDepth } = state;
  acc.hasTrackedChanges = true;
  if (spec.unsupportedFlag) {
    acc.unsupportedFlags.add(spec.unsupportedFlag);
  }
  const author = getAttr(node, 'author');
  const date = getAttr(node, 'date');
  const revBuf = { text: '' };
  walkParagraphChildren(
    getChildren(node),
    acc,
    {
      inDeletion: spec.inDeletion,
      inInsertion: !spec.inDeletion,
      revisionBuffer: revBuf,
    },
    depth + 1,
    maxDepth
  );
  acc.revisions.push({
    type: spec.inDeletion ? 'deletion' : 'insertion',
    author,
    date,
    text: revBuf.text,
  });
}

function isMediaContainerTag(tag: string | null): boolean {
  return matchesTag(tag, 'drawing') || matchesTag(tag, 'pict') || matchesTag(tag, 'object');
}

function isMathTag(tag: string | null): boolean {
  return matchesTag(tag, 'oMath') || matchesTag(tag, 'oMathPara');
}

// Box paragraphs belong to a separate story. Their text, formatting and anchors
// live in editorial coverage and the box inventory. Keep their references and
// tracked changes in source accounting without inheriting their paragraph style.
function walkTextBox(children: OrderedXmlNode[], state: TraversalState): void {
  const { acc, depth, maxDepth } = state;
  const box = {
    ...createEmptyParagraphExtraction(),
    footnoteIds: acc.footnoteIds,
    endnoteIds: acc.endnoteIds,
    revisions: acc.revisions,
    embedRelIds: acc.embedRelIds,
    unsupportedFlags: acc.unsupportedFlags,
  };
  walkParagraphChildren(children, box, undefined, depth + 1, maxDepth);
  acc.unsupportedFlags.add(TEXT_BOX_REVIEW_FLAG);
  acc.hasUnsupportedConstruct ||= box.hasUnsupportedConstruct;
  acc.hasDrawingOrImage = true;
  acc.hasTrackedChanges ||= box.hasTrackedChanges;
  acc.hasFootnoteRefs ||= box.hasFootnoteRefs;
  acc.hasEndnoteRefs ||= box.hasEndnoteRefs;
  acc.hasMath ||= box.hasMath;
}

function walkAlternateContentNode(
  children: OrderedXmlNode[],
  state: TraversalState,
  mode: 'run' | 'paragraph'
): void {
  const { acc, ctx, depth, maxDepth } = state;
  acc.unsupportedFlags.add('mc:AlternateContent');
  acc.hasUnsupportedConstruct = true;
  const selected = selectAlternateContentBranch(children);
  if (selected.children.length === 0) return;
  if (mode === 'run') {
    walkRunNode(selected.children, { acc, ctx, depth: depth + 1, maxDepth });
  } else {
    walkParagraphChildren(selected.children, acc, ctx, depth + 1, maxDepth);
  }
}

function tryWalkRunTextChild(params: {
  tag: string | null;
  grandChildren: OrderedXmlNode[];
  state: TraversalState;
  flags: RunFormattingFlags;
}): { handled: boolean; text: string } {
  const { tag, grandChildren, state, flags } = params;
  if (matchesTag(tag, 'rPr')) {
    inspectRunProperties(grandChildren, state.acc, flags);
    return { handled: true, text: '' };
  }
  if (matchesTag(tag, 't')) {
    return { handled: true, text: captureInlineText(extractDirectText(grandChildren), state.acc, state.ctx) };
  }
  if (matchesTag(tag, 'delText')) {
    captureDeletedText(extractDirectText(grandChildren), state.acc, state.ctx);
    return { handled: true, text: '' };
  }
  if (matchesTag(tag, 'instrText')) {
    // Field instruction code (e.g. HYPERLINK / REF / PAGEREF) — do not pollute editorial prose
    state.acc.unsupportedFlags.add('fieldInstruction(w:instrText)');
    return { handled: true, text: '' };
  }
  return { handled: false, text: '' };
}

function tryWalkRunReferenceChild(
  child: OrderedXmlNode,
  tag: string | null,
  acc: ParagraphExtraction
): boolean {
  if (matchesTag(tag, 'footnoteReference')) {
    captureFootnoteReference(child, acc);
    return true;
  }
  if (matchesTag(tag, 'endnoteReference')) {
    captureEndnoteReference(child, acc);
    return true;
  }
  if (matchesTag(tag, 'commentReference')) {
    acc.unsupportedFlags.add('commentReference');
    return true;
  }
  return false;
}

function tryWalkRunContainerChild(
  tag: string | null,
  grandChildren: OrderedXmlNode[],
  state: TraversalState
): boolean {
  const { acc, ctx, depth, maxDepth } = state;
  if (matchesTag(tag, 'txbxContent')) {
    walkTextBox(grandChildren, state);
    return true;
  }
  if (isMediaContainerTag(tag)) {
    acc.hasDrawingOrImage = true;
    walkParagraphChildren(grandChildren, acc, ctx, depth + 1, maxDepth);
    return true;
  }
  if (isMathTag(tag)) {
    acc.hasMath = true;
    acc.hasUnsupportedConstruct = true;
    return true;
  }
  if (matchesTag(tag, 'AlternateContent')) {
    walkAlternateContentNode(grandChildren, state, 'run');
    return true;
  }
  if (matchesTag(tag, 'r')) {
    walkRunNode(grandChildren, { acc, ctx, depth: depth + 1, maxDepth });
    return true;
  }
  return false;
}

function walkRunChild(
  child: OrderedXmlNode,
  state: TraversalState,
  flags: RunFormattingFlags
): string {
  const tag = getTagName(child);
  const grandChildren = getChildren(child);

  const textResult = tryWalkRunTextChild({ tag, grandChildren, state, flags });
  if (textResult.handled) return textResult.text;
  if (tryWalkRunReferenceChild(child, tag, state.acc)) return '';
  if (tryWalkRunContainerChild(tag, grandChildren, state)) return '';

  const special = captureSpecialInlineToken(child, state.acc, state.ctx);
  if (special.matched) return special.appendedRunText;
  if (grandChildren.length > 0) {
    walkParagraphChildren(grandChildren, state.acc, state.ctx, state.depth + 1, state.maxDepth);
  }
  return '';
}

function walkRunNode(runChildren: OrderedXmlNode[], state: TraversalState): void {
  assertXmlTraversalDepth(state.depth, state.maxDepth, 'OOXML run traversal');
  const flags: RunFormattingFlags = { bold: false, italic: false, underline: false };
  let runText = '';
  for (const child of runChildren) {
    runText += walkRunChild(child, state, flags);
  }
  finalizeRunFormatting(state.acc, state.ctx, runText.length, flags);
}

function tryWalkParagraphAnnotationChild(
  tag: string | null,
  children: OrderedXmlNode[],
  state: TraversalState
): boolean {
  const { acc, ctx, depth, maxDepth } = state;
  if (matchesTag(tag, 'hyperlink')) {
    acc.hasLinks = true;
    walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    return true;
  }
  const unsupportedEntry = UNSUPPORTED_CONTAINER_FLAGS.find((entry) => matchesTag(tag, entry.tag));
  if (unsupportedEntry) {
    acc.unsupportedFlags.add(unsupportedEntry.flag);
    walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    return true;
  }
  if (matchesTag(tag, 'drawing') || matchesTag(tag, 'pict')) {
    acc.hasDrawingOrImage = true;
    walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    return true;
  }
  return false;
}

function captureLiteralMath(node: OrderedXmlNode, state: TraversalState) {
  const literal = getTagName(node)==='m:oMath' ? scriptEquation(node,0)?.text ?? null : null;
  if (literal !== null) captureInlineText(literal, state.acc, state.ctx);
}

function tryWalkParagraphMediaOrMathChild(
  node: OrderedXmlNode,
  tag: string | null,
  children: OrderedXmlNode[],
  state: TraversalState
): boolean {
  if (matchesTag(tag, 'blip')) {
    const embed = getAttr(node, 'embed');
    if (embed) state.acc.embedRelIds.push(embed);
    return true;
  }
  if (isMathTag(tag)) {
    captureLiteralMath(node, state);
    state.acc.hasMath = true;
    state.acc.hasUnsupportedConstruct = true;
    return true;
  }
  if (matchesTag(tag, 'AlternateContent')) {
    walkAlternateContentNode(children, state, 'paragraph');
    return true;
  }
  return false;
}

function walkParagraphChild(node: OrderedXmlNode, state: TraversalState): void {
  const { acc, ctx, depth, maxDepth } = state;
  const tag = getTagName(node);
  const children = getChildren(node);

  if (matchesTag(tag, 'txbxContent')) {
    walkTextBox(children, state);
    return;
  }
  if (matchesTag(tag, 'pPr')) {
    inspectParagraphProperties(children, acc);
    return;
  }
  if (matchesTag(tag, 'r')) {
    walkRunNode(children, { acc, ctx, depth: depth + 1, maxDepth });
    return;
  }
  const revisionEntry = TRACKED_REVISION_SPECS.find((entry) => matchesTag(tag, entry.tag));
  if (revisionEntry) {
    walkTrackedRevisionNode(node, state, revisionEntry.spec);
    return;
  }
  if (tryWalkParagraphAnnotationChild(tag, children, state)) return;
  if (tryWalkParagraphMediaOrMathChild(node, tag, children, state)) return;
  if (children.length > 0) {
    walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
  }
}

export function walkParagraphChildren(
  nodes: OrderedXmlNode[],
  acc: ParagraphExtraction,
  ctx: WalkContext = { inDeletion: false, inInsertion: false, revisionBuffer: null },
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): void {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML paragraph traversal');
  const state: TraversalState = { acc, ctx, depth, maxDepth };
  for (const node of nodes) {
    if ('#text' in node) continue;
    walkParagraphChild(node, state);
  }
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

function collectCellParagraphs(
  cell: TraversedTable<ParagraphExtraction>['rows'][number]['cells'][number],
  out: ParagraphExtraction[]
): void {
  for (const content of cell.contents) {
    if (content.kind === 'paragraph') {
      out.push(content.paragraph);
    } else {
      out.push(...collectTraversedTableParagraphs(content.table));
    }
  }
}

function collectTraversedTableParagraphs(
  table: TraversedTable<ParagraphExtraction>
): ParagraphExtraction[] {
  const out: ParagraphExtraction[] = [];
  for (const row of table.rows) {
    for (const cell of row.cells) {
      collectCellParagraphs(cell, out);
    }
  }
  return out;
}

interface TableAggregationState {
  revisions: DocxTrackedRevision[];
  footnoteIds: string[];
  endnoteIds: string[];
  embedRelIds: string[];
  unsupportedFlags: Set<string>;
  hasMath: boolean;
  hasBold: boolean;
  hasItalic: boolean;
  hasUnderline: boolean;
  hasLinks: boolean;
  hasDrawingOrImage: boolean;
  hasUnsupportedConstruct: boolean;
}

function appendUniqueIds(target: string[], incoming: readonly string[]): void {
  for (const id of incoming) {
    if (!target.includes(id)) target.push(id);
  }
}

function mergeTableFormattingFlags(
  agg: TableAggregationState,
  p: ParagraphExtraction
): void {
  agg.hasBold = agg.hasBold || p.hasBold;
  agg.hasItalic = agg.hasItalic || p.hasItalic;
  agg.hasUnderline = agg.hasUnderline || p.hasUnderline;
  agg.hasLinks = agg.hasLinks || p.hasLinks;
  agg.hasDrawingOrImage = agg.hasDrawingOrImage || p.hasDrawingOrImage;
  agg.hasUnsupportedConstruct = agg.hasUnsupportedConstruct || p.hasUnsupportedConstruct;
}

function mergeParagraphIntoTableAggregation(
  agg: TableAggregationState,
  p: ParagraphExtraction
): void {
  agg.revisions.push(...p.revisions);
  appendUniqueIds(agg.footnoteIds, p.footnoteIds);
  appendUniqueIds(agg.endnoteIds, p.endnoteIds);
  agg.embedRelIds.push(...p.embedRelIds);
  if (p.hasMath) {
    agg.hasMath = true;
    agg.unsupportedFlags.add('oMath');
    agg.hasUnsupportedConstruct = true;
  }
  mergeTableFormattingFlags(agg, p);
  for (const flag of p.unsupportedFlags) agg.unsupportedFlags.add(flag);
}

function createInitialTableAggregation(
  traversed: TraversedTable<ParagraphExtraction>
): TableAggregationState {
  return {
    revisions: [],
    footnoteIds: [],
    endnoteIds: [],
    embedRelIds: [],
    unsupportedFlags: new Set<string>(traversed.unsupportedFlags),
    hasMath: false,
    hasBold: false,
    hasItalic: false,
    hasUnderline: false,
    hasLinks: false,
    hasDrawingOrImage: false,
    hasUnsupportedConstruct: traversed.hasUnsupportedConstruct,
  };
}

export function extractTableSummary(
  tblNode: OrderedXmlNode,
  prefix: string,
  maxDepth = DEFAULT_MAX_XML_DEPTH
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
          maxDepth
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
    maxDepth
  );

  const agg = createInitialTableAggregation(traversed);
  for (const p of collectTraversedTableParagraphs(traversed)) {
    mergeParagraphIntoTableAggregation(agg, p);
  }

  return {
    text: formatTraversedTableText(traversed),
    rows: traversed.rowCount,
    cols: traversed.maxCols,
    revisions: agg.revisions,
    footnoteIds: agg.footnoteIds,
    endnoteIds: agg.endnoteIds,
    embedRelIds: agg.embedRelIds,
    hasMath: agg.hasMath,
    hasBold: agg.hasBold,
    hasItalic: agg.hasItalic,
    hasUnderline: agg.hasUnderline,
    hasLinks: agg.hasLinks,
    hasDrawingOrImage: agg.hasDrawingOrImage,
    unsupportedFlags: Array.from(agg.unsupportedFlags),
    hasUnsupportedConstruct: agg.hasUnsupportedConstruct,
  };
}

export function extractDocumentBodyChildren(docTree: OrderedXmlNode[]): OrderedXmlNode[] {
  let bodyChildren: OrderedXmlNode[] = [];
  for (const rootNode of docTree) {
    if (!matchesTag(getTagName(rootNode), 'document')) continue;
    const bodyNode = getChildren(rootNode).find((child) => matchesTag(getTagName(child), 'body'));
    if (bodyNode) bodyChildren = getChildren(bodyNode);
  }
  return bodyChildren;
}

interface NoteAccumulationState {
  paraTexts: string[];
  revisions: DocxTrackedRevision[];
  unsupported: Set<string>;
  embedRelIds: string[];
  hasUnsupported: boolean;
}

function accumulateNoteParagraph(
  pNode: OrderedXmlNode,
  noteState: NoteAccumulationState,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): void {
  const acc = createEmptyParagraphExtraction();
  walkParagraphChildren(
    getChildren(pNode),
    acc,
    { inDeletion: false, inInsertion: false, revisionBuffer: null },
    0,
    maxDepth
  );
  noteState.paraTexts.push(acc.text.replace(/\r\n/g, '\n'));
  noteState.revisions.push(...acc.revisions);
  noteState.embedRelIds.push(...acc.embedRelIds);
  if (acc.hasMath || acc.hasUnsupportedConstruct) {
    noteState.hasUnsupported = true;
  }
  for (const flag of acc.unsupportedFlags) {
    noteState.unsupported.add(flag);
    if (isUnsupportedConstructFlag(flag)) {
      noteState.hasUnsupported = true;
    }
  }
}

function extractSingleNoteData(
  rawNote: ReturnType<typeof extractRawNotes>[number],
  maxDepth = DEFAULT_MAX_XML_DEPTH
): ExtractedNoteData | null {
  const noteState: NoteAccumulationState = {
    paraTexts: [],
    revisions: [],
    unsupported: new Set<string>(),
    embedRelIds: [],
    hasUnsupported: rawNote.unmappedContent,
  };

  if (rawNote.unmappedContent) noteState.unsupported.add('unmapped-note-content');
  for (const pNode of rawNote.paragraphs) {
    accumulateNoteParagraph(pNode, noteState, maxDepth);
  }

  if (!noteState.paraTexts.length && !noteState.hasUnsupported) return null;

  return {
    text: noteState.paraTexts.join('\n'),
    revisions: noteState.revisions,
    unsupportedFlags: Array.from(noteState.unsupported),
    hasUnsupportedConstruct: noteState.hasUnsupported,
    embedRelIds: noteState.embedRelIds,
    rels: rawNote.rels,
  };
}

export function loadNoteMap(
  entries: Parameters<typeof extractRawNotes>[0],
  partPath: 'word/footnotes.xml' | 'word/endnotes.xml',
  kind: 'footnote' | 'endnote',
  maxDepth = DEFAULT_MAX_XML_DEPTH
): Map<string, ExtractedNoteData> {
  const map = new Map<string, ExtractedNoteData>();
  for (const rawNote of extractRawNotes(entries, partPath, kind, maxDepth)) {
    const data = extractSingleNoteData(rawNote, maxDepth);
    if (data) map.set(rawNote.id, data);
  }
  return map;
}
