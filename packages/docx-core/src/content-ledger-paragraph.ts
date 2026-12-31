import crypto from 'node:crypto';
import { DEFAULT_MAX_XML_DEPTH } from '../../idml-core/src/index.ts';
import type {
  ContentLedgerBlock,
  ContentLedgerBlockRevision,
  ContentLedgerFieldReference,
  ContentLedgerRun,
  ContentLedgerUnsupportedEntry,
} from './content-ledger.ts';
import {
  applyRunProperties,
  markLedgerConstruct,
  type InlineStyle,
  type MediaReferenceMeta,
} from './content-ledger-run-props.ts';
import { classifyParagraphProperty, classifyRunProperty } from './ooxml-property-policy.ts';
import type { DocxFidelityRunFormattingHints } from './compiler/ir-types.ts';
import {
  collectAllText,
  extractDirectText,
  extractDrawingObjectMetadata,
  extractSpecialInlineToken,
  getAttr as attr,
  getChildren as children,
  getTagName as tag,
  HYPERLINK_RELATIONSHIP_TYPE,
  isTag as is,
  resolvePartTarget,
  selectAlternateContentBranch,
  type OrderedXmlNode as XmlNode,
  type RelationshipMap,
} from './ooxml-traversal.ts';

export interface ParagraphResult {
  text: string;
  runs: ContentLedgerRun[];
  hyperlinks: ContentLedgerBlock['hyperlinks'];
  fieldReferences: ContentLedgerFieldReference[];
  noteReferences: ContentLedgerBlock['noteReferences'];
  mediaIds: MediaReferenceMeta[];
  revisions: Array<Omit<ContentLedgerBlockRevision, 'sourcePath'>>;
  unsupported: string[];
  styleName: string | null;
}

interface ParagraphWalkContext {
  blockId: string;
  sourcePath: string;
  rels: RelationshipMap;
  unsupportedAll: ContentLedgerUnsupportedEntry[];
  out: ParagraphResult;
  runOrder: number;
  codePointCursor: number;
}

interface WalkScope {
  style: InlineStyle;
  hints?: DocxFidelityRunFormattingHints;
  revision: ContentLedgerRun['revision'];
  hyperlinkTarget: string | null;
  depth: number;
}

function digest(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function collectDeletedRevisionText(items: XmlNode[], delDepth: number, revText: string[]): void {
  if (delDepth > DEFAULT_MAX_XML_DEPTH) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: OOXML silinen metin geçişi maksimum derinlik sınırını aştı (${delDepth} > ${DEFAULT_MAX_XML_DEPTH}).`,
    );
  }
  for (const item of items) {
    if (is(item, 'delText') || is(item, 't')) revText.push(extractDirectText(children(item)));
    else collectDeletedRevisionText(children(item), delDepth + 1, revText);
  }
}

interface DrawingCollectContext {
  mediaIds: MediaReferenceMeta[];
  meta: ReturnType<typeof extractDrawingObjectMetadata>;
  txbxTexts: string[];
}

function recordDrawingLeaf(item: XmlNode, ctx: DrawingCollectContext): boolean {
  if (is(item, 'txbxContent')) {
    const boxText = collectAllText(children(item));
    if (boxText) ctx.txbxTexts.push(boxText);
    return true;
  }
  if (!is(item, 'blip')) return false;
  const rid = attr(item, 'embed');
  if (rid) {
    ctx.mediaIds.push({
      relationshipId: rid,
      altText: ctx.meta.altText,
      objectTitle: ctx.meta.objectTitle,
      objectName: ctx.meta.objectName,
    });
  }
  return true;
}

function collectDrawingBlipIds(items: XmlNode[], blipDepth: number, ctx: DrawingCollectContext): void {
  if (blipDepth > DEFAULT_MAX_XML_DEPTH) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: OOXML görsel geçişi maksimum derinlik sınırını aştı (${blipDepth} > ${DEFAULT_MAX_XML_DEPTH}).`,
    );
  }
  for (const item of items) {
    if (!recordDrawingLeaf(item, ctx)) {
      collectDrawingBlipIds(children(item), blipDepth + 1, ctx);
    }
  }
}

function resolveHyperlinkIssue(relationship: ReturnType<RelationshipMap['get']>): string {
  if (relationship?.ambiguous) return 'hyperlink-relationship-ambiguous';
  if (relationship && relationship.type !== HYPERLINK_RELATIONSHIP_TYPE) return 'hyperlink-relationship-type-mismatch';
  return 'hyperlink-target-unresolved';
}

function resolveHyperlinkTarget(
  rid: string | null,
  rels: RelationshipMap,
): { target: string | null; issueConstruct: string | null } {
  const relationship = rid ? rels.get(rid) : undefined;
  if (!relationship || relationship.type !== HYPERLINK_RELATIONSHIP_TYPE || relationship.ambiguous) {
    return { target: null, issueConstruct: resolveHyperlinkIssue(relationship) };
  }
  const target = relationship.external
    ? relationship.target
    : resolvePartTarget('word/document.xml', relationship.target);
  return target ? { target, issueConstruct: null } : { target: null, issueConstruct: 'hyperlink-target-unresolved' };
}

function pushParagraphText(
  ctx: ParagraphWalkContext,
  value: string,
  scope: Pick<WalkScope, 'style' | 'hints' | 'revision' | 'hyperlinkTarget'>,
): void {
  if (!value) return;
  const { out } = ctx;
  const startUtf16 = out.text.length;
  const startCodePoint = ctx.codePointCursor;
  out.text += value;
  const endUtf16 = out.text.length;
  ctx.codePointCursor += Array.from(value).length;
  out.runs.push({
    id: '',
    sourceOrder: -1,
    text: value,
    startUtf16,
    endUtf16,
    startCodePoint,
    endCodePoint: ctx.codePointCursor,
    formatting: { ...scope.style },
    ...(scope.hints ? { formattingHints: { ...scope.hints } } : {}),
    revision: scope.revision,
    hyperlinkTarget: scope.hyperlinkTarget,
  });
}

function inspectParagraphMarkRunProperties(rPrNode: XmlNode, ctx: ParagraphWalkContext): void {
  for (const prop of children(rPrNode)) {
    if ('#text' in prop) continue;
    const decision = classifyRunProperty(prop, 'paragraph-default');
    if (decision.kind === 'review-required') {
      markLedgerConstruct(
        ctx.sourcePath,
        decision.ledgerConstruct,
        'review-required',
        ctx.unsupportedAll,
        ctx.out.unsupported,
      );
    }
  }
}

function handleSingleParagraphProp(prop: XmlNode, ctx: ParagraphWalkContext): void {
  const decision = classifyParagraphProperty(prop);
  if (decision.kind === 'paragraph-style') {
    ctx.out.styleName = attr(prop, 'val');
    return;
  }
  if (decision.kind === 'alignment' || decision.kind === 'benign') return;
  if (decision.kind === 'default-run-properties') {
    inspectParagraphMarkRunProperties(prop, ctx);
    return;
  }
  markLedgerConstruct(
    ctx.sourcePath,
    decision.ledgerConstruct,
    'review-required',
    ctx.unsupportedAll,
    ctx.out.unsupported,
  );
}

function handleParagraphProps(child: XmlNode, ctx: ParagraphWalkContext): void {
  for (const prop of children(child)) {
    if ('#text' in prop) continue;
    handleSingleParagraphProp(prop, ctx);
  }
}

function handleRunElement(child: XmlNode, ctx: ParagraphWalkContext, scope: WalkScope): void {
  const { runStyle, hints } = applyRunProperties(child, scope.style, {
    sourcePath: ctx.sourcePath,
    unsupportedAll: ctx.unsupportedAll,
    localUnsupported: ctx.out.unsupported,
  });
  const segmentStart = ctx.out.runs.length;
  walkNodes(children(child), ctx, { ...scope, style: runStyle, hints, depth: scope.depth + 1 });
  const segments = ctx.out.runs.splice(segmentStart);
  const canMerge =
    segments.length > 0 &&
    segments.every(
      (s) => s.revision === segments[0].revision && s.hyperlinkTarget === segments[0].hyperlinkTarget,
    );
  if (canMerge) {
    const text = segments.map((s) => s.text).join('');
    ctx.out.runs.push({
      id: `${ctx.blockId}:run-${ctx.runOrder}:${digest(text).slice(0, 12)}`,
      sourceOrder: ctx.runOrder++,
      text,
      startUtf16: segments[0].startUtf16,
      endUtf16: segments.at(-1)!.endUtf16,
      startCodePoint: segments[0].startCodePoint,
      endCodePoint: segments.at(-1)!.endCodePoint,
      formatting: runStyle,
      ...(hints ? { formattingHints: hints } : {}),
      revision: segments[0].revision,
      hyperlinkTarget: segments[0].hyperlinkTarget,
    });
    return;
  }
  for (const segment of segments) {
    ctx.out.runs.push({ ...segment, sourceOrder: ctx.runOrder++ });
  }
}

function handleHyperlinkElement(child: XmlNode, ctx: ParagraphWalkContext, scope: WalkScope): void {
  const rid = attr(child, 'id');
  const { target, issueConstruct } = resolveHyperlinkTarget(rid, ctx.rels);
  const begin = ctx.out.text.length;
  walkNodes(children(child), ctx, { ...scope, hyperlinkTarget: target, depth: scope.depth + 1 });
  ctx.out.hyperlinks.push({
    relationshipId: rid,
    target,
    displayText: ctx.out.text.slice(begin),
    startUtf16: begin,
    endUtf16: ctx.out.text.length,
    sourcePath: ctx.sourcePath,
  });
  if (issueConstruct) {
    markLedgerConstruct(ctx.sourcePath, issueConstruct, 'review-required', ctx.unsupportedAll, ctx.out.unsupported);
  }
}

function handleTrackedRevisionElement(child: XmlNode, ctx: ParagraphWalkContext, scope: WalkScope): void {
  const kind = is(child, 'ins') || is(child, 'moveTo') ? 'insertion' : 'deletion';
  const begin = ctx.out.text.length;
  const revText: string[] = [];
  if (kind === 'insertion') {
    walkNodes(children(child), ctx, { ...scope, revision: 'accepted-insertion', depth: scope.depth + 1 });
  } else {
    collectDeletedRevisionText(children(child), scope.depth + 1, revText);
  }
  ctx.out.revisions.push({
    kind,
    revisionId: attr(child, 'id'),
    author: attr(child, 'author'),
    date: attr(child, 'date'),
    text: kind === 'insertion' ? ctx.out.text.slice(begin) : revText.join(''),
    startUtf16: kind === 'insertion' ? begin : null,
    endUtf16: kind === 'insertion' ? ctx.out.text.length : null,
  });
  markLedgerConstruct(
    ctx.sourcePath,
    `tracked-${kind}`,
    'review-required',
    ctx.unsupportedAll,
    ctx.out.unsupported,
  );
}

function handleSimpleFieldElement(child: XmlNode, ctx: ParagraphWalkContext, scope: WalkScope): void {
  const startUtf16 = ctx.out.text.length;
  const startCodePoint = ctx.codePointCursor;
  walkNodes(children(child), ctx, { ...scope, depth: scope.depth + 1 });
  const cachedResult = ctx.out.text.slice(startUtf16);
  const instruction = attr(child, 'instr');
  if (!instruction) {
    markLedgerConstruct(ctx.sourcePath, 'simple-field-instruction-missing', 'unsupported', ctx.unsupportedAll, ctx.out.unsupported);
    return;
  }
  ctx.out.fieldReferences.push({
    instruction,
    cachedResult,
    startUtf16,
    endUtf16: ctx.out.text.length,
    startCodePoint,
    endCodePoint: ctx.codePointCursor,
    sourcePath: `${ctx.sourcePath}/fldSimple[${ctx.out.fieldReferences.length}]`,
    revision: scope.revision,
  });
  markLedgerConstruct(ctx.sourcePath, 'simple-field-instruction', 'review-required', ctx.unsupportedAll, ctx.out.unsupported);
}

function handleDrawingOrPictElement(child: XmlNode, ctx: ParagraphWalkContext, depth: number): void {
  const nodeChildren = children(child);
  const meta = extractDrawingObjectMetadata(nodeChildren);
  const txbxTexts: string[] = [];
  collectDrawingBlipIds(nodeChildren, depth + 1, { mediaIds: ctx.out.mediaIds, meta, txbxTexts });
  const evidence =
    [meta.altText, meta.objectTitle].filter(Boolean).join(' / ') ||
    collectAllText(nodeChildren) ||
    null;
  markLedgerConstruct(ctx.sourcePath, 'embedded-image-reference', 'review-required', ctx.unsupportedAll, ctx.out.unsupported, evidence);
  if (txbxTexts.length > 0) {
    markLedgerConstruct(ctx.sourcePath, 'w:txbxContent', 'unsupported', ctx.unsupportedAll, ctx.out.unsupported, txbxTexts.join('\n'));
  }
}

function handleUnsupportedContainerElement(
  child: XmlNode,
  ctx: ParagraphWalkContext,
  scope: WalkScope,
): void {
  const construct = tag(child) ?? 'unknown';
  const ambiguousAlternative = is(child, 'AlternateContent');
  const evidenceNodes = ambiguousAlternative
    ? selectAlternateContentBranch(children(child)).children
    : children(child);
  markLedgerConstruct(
    ctx.sourcePath,
    construct,
    'unsupported',
    ctx.unsupportedAll,
    ctx.out.unsupported,
    collectAllText(evidenceNodes) || null,
  );
  if (!ambiguousAlternative) {
    walkNodes(children(child), ctx, { ...scope, depth: scope.depth + 1 });
  }
}

function handleDelTextElement(child: XmlNode, ctx: ParagraphWalkContext): void {
  ctx.out.revisions.push({
    kind: 'deletion',
    revisionId: null,
    author: null,
    date: null,
    text: extractDirectText(children(child)),
    startUtf16: null,
    endUtf16: null,
  });
  markLedgerConstruct(ctx.sourcePath, 'tracked-deletion', 'review-required', ctx.unsupportedAll, ctx.out.unsupported);
}

function handleNoteReferenceElement(child: XmlNode, ctx: ParagraphWalkContext): void {
  const noteKind = is(child, 'endnoteReference') ? 'endnote' : 'footnote';
  const noteId = attr(child, 'id');
  if (noteId) {
    ctx.out.noteReferences.push({
      kind: noteKind,
      noteId,
      startUtf16: ctx.out.text.length,
      endUtf16: ctx.out.text.length,
      sourcePath: ctx.sourcePath,
    });
  }
  markLedgerConstruct(ctx.sourcePath, `${noteKind}-reference`, 'review-required', ctx.unsupportedAll, ctx.out.unsupported);
}

type NodeHandler = (child: XmlNode, ctx: ParagraphWalkContext, scope: WalkScope) => void;

const NODE_DISPATCH: Readonly<Record<string, NodeHandler>> = {
  pPr: (child, ctx) => handleParagraphProps(child, ctx),
  rPr: () => {},
  r: handleRunElement,
  t: (child, ctx, scope) => pushParagraphText(ctx, extractDirectText(children(child)), scope),
  delText: (child, ctx) => handleDelTextElement(child, ctx),
  lastRenderedPageBreak: (_child, ctx) =>
    markLedgerConstruct(ctx.sourcePath, 'rendered-page-break-hint', 'review-required', ctx.unsupportedAll, ctx.out.unsupported),
  footnoteReference: (child, ctx) => handleNoteReferenceElement(child, ctx),
  endnoteReference: (child, ctx) => handleNoteReferenceElement(child, ctx),
  hyperlink: handleHyperlinkElement,
  ins: handleTrackedRevisionElement,
  del: handleTrackedRevisionElement,
  moveTo: handleTrackedRevisionElement,
  moveFrom: handleTrackedRevisionElement,
  drawing: (child, ctx, scope) => handleDrawingOrPictElement(child, ctx, scope.depth),
  pict: (child, ctx, scope) => handleDrawingOrPictElement(child, ctx, scope.depth),
  fldSimple: handleSimpleFieldElement,
  object: handleUnsupportedContainerElement,
  oMath: handleUnsupportedContainerElement,
  oMathPara: handleUnsupportedContainerElement,
  sdt: handleUnsupportedContainerElement,
  AlternateContent: handleUnsupportedContainerElement,
  instrText: (_child, ctx) =>
    markLedgerConstruct(ctx.sourcePath, 'complex-field-instruction', 'unsupported', ctx.unsupportedAll, ctx.out.unsupported),
};

function handleParagraphChildNode(child: XmlNode, ctx: ParagraphWalkContext, scope: WalkScope): void {
  const fullTag = tag(child);
  const local = fullTag ? (fullTag.split(':').pop() ?? '') : '';
  const handler = NODE_DISPATCH[local];
  if (handler) return handler(child, ctx, scope);

  const specialToken = extractSpecialInlineToken(child);
  if (specialToken) {
    if (specialToken.text) pushParagraphText(ctx, specialToken.text, scope);
    if (specialToken.flag && specialToken.disposition) {
      markLedgerConstruct(ctx.sourcePath, specialToken.flag, specialToken.disposition, ctx.unsupportedAll, ctx.out.unsupported);
    }
    return;
  }
  if (children(child).length) {
    return walkNodes(children(child), ctx, { ...scope, depth: scope.depth + 1 });
  }
  markLedgerConstruct(
    ctx.sourcePath,
    `unhandled-word-element:${fullTag ?? 'unknown'}`,
    'review-required',
    ctx.unsupportedAll,
    ctx.out.unsupported,
  );
}

function walkNodes(nodes: XmlNode[], ctx: ParagraphWalkContext, scope: WalkScope): void {
  if (scope.depth > DEFAULT_MAX_XML_DEPTH) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: OOXML içerik defteri paragraf geçişi maksimum derinlik sınırını aştı (${scope.depth} > ${DEFAULT_MAX_XML_DEPTH}).`,
    );
  }
  for (const child of nodes) {
    if ('#text' in child) continue;
    handleParagraphChildNode(child, ctx, scope);
  }
}

export function parseLedgerParagraph(
  node: XmlNode,
  blockId: string,
  sourcePath: string,
  rels: RelationshipMap,
  unsupportedAll: ContentLedgerUnsupportedEntry[],
): ParagraphResult {
  const out: ParagraphResult = {
    text: '',
    runs: [],
    hyperlinks: [],
    fieldReferences: [],
    noteReferences: [],
    mediaIds: [],
    revisions: [],
    unsupported: [],
    styleName: null,
  };
  const ctx: ParagraphWalkContext = {
    blockId,
    sourcePath,
    rels,
    unsupportedAll,
    out,
    runOrder: 0,
    codePointCursor: 0,
  };
  walkNodes(children(node), ctx, {
    style: { bold: false, italic: false, underline: false, characterStyle: null },
    revision: null,
    hyperlinkTarget: null,
    depth: 0,
  });
  out.runs = out.runs.map((run, index) => ({
    ...run,
    sourceOrder: index,
    id: `${blockId}:run-${index}:${digest(run.text).slice(0, 12)}`,
  }));
  return out;
}
