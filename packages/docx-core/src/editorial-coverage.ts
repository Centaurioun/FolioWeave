import { inventoryWordTextBoxes } from './text-box-inventory.ts';
import { findEmptyMarginParts, omitEmptyMarginReferences } from './empty-margin-parts.ts';
import { parseDocxDocumentBody } from './document-body.ts';
import { createHash } from 'node:crypto';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../idml-core/src/index.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';
import {
  extractSpecialInlineToken,
  getAttr,
  getChildren,
  getTagName,
  hasUnmappedNoteContent,
  type OrderedXmlNode,
} from './ooxml-traversal.ts';
import type { DocxFidelityBlock } from './compiler/ir-types.ts';

const FEATURES = {
  'w:comment': 'comment',
  'w:commentReference': 'comment_anchor',
  'w:commentRangeStart': 'comment_range',
  'w:txbxContent': 'text_box',
  'w:altChunk': 'external_content',
  'w:object': 'embedded_object',
  'w:subDoc': 'external_content',
  'w:contentPart': 'embedded_object',
  'w:pict': 'legacy_graphic',
  'w:sdt': 'content_control',
  'w:smartTag': 'smart_tag',
  'w:customXml': 'custom_xml',
  'w:moveFrom': 'tracked_move',
  'w:moveTo': 'tracked_move',
  'w:del': 'deletion',
  'w:ins': 'insertion',
  'w:rPrChange': 'tracked_format',
  'w:pPrChange': 'tracked_format',
  'w:tblPrChange': 'tracked_format',
  'w:sectPrChange': 'tracked_format',
  'w:trPrChange': 'tracked_format',
  'w:tcPrChange': 'tracked_format',
  'w:tblGridChange': 'tracked_format',
  'w:tblPrExChange': 'tracked_format',
  'w:numberingChange': 'tracked_format',
  'w:cellIns': 'insertion',
  'w:cellDel': 'deletion',
  'w:cellMerge': 'tracked_format',
  'w:moveFromRangeStart': 'tracked_move',
  'w:moveToRangeStart': 'tracked_move',
  'w:moveFromRangeEnd': 'tracked_move',
  'w:moveToRangeEnd': 'tracked_move',
  'w:delText': 'deleted_text',
  'w:delInstrText': 'deleted_field',
  'w:numPr': 'numbering',
  'w:sym': 'symbol',
  'w:ptab': 'positioned_tab',
  'w:vanish': 'hidden_text',
  'w:webHidden': 'hidden_text',
  'w:specVanish': 'hidden_text',
  'w:ruby': 'ruby',
  'w:fldSimple': 'field',
  'w:fldChar': 'field_boundary',
  'w:instrText': 'field_instruction',
  'w:hyperlink': 'hyperlink',
  'w:footnoteReference': 'footnote',
  'w:endnoteReference': 'endnote',
  'w:tbl': 'table',
  'w:drawing': 'drawing',
  'w:footnoteRef': 'note_marker',
  'w:endnoteRef': 'note_marker',
  'w:pgNum': 'page_number',
  'mc:AlternateContent': 'alternate_content',
  'm:oMath': 'equation',
  'm:oMathPara': 'equation_paragraph',
  'o:OLEObject': 'embedded_object',
  'w:headerReference': 'header_reference',
  'w:footerReference': 'footer_reference',
  'w:separator': 'note_separator',
  'w:continuationSeparator': 'note_separator',
} as const;

const CAPTURABLE_KINDS = new Set(['text_box', 'equation', 'comment', 'content_control']);
const CAPTURE_TEXT_TAGS = new Set(['w:t', 'm:t', 'w:delText']);
const NON_TEXT_CONTAINER_TAGS = new Set([
  'w:pPr',
  'w:rPr',
  'w:sectPr',
  'w:del',
  'w:moveFrom',
  'w:delText',
  'w:instrText',
  'w:delInstrText',
  'w:drawing',
  'w:pict',
  'w:txbxContent',
  'mc:AlternateContent',
]);
const INLINE_LITERAL_CHARS: Record<string, string> = {
  'w:tab': '\t',
  'w:noBreakHyphen': '\u2011',
  'w:softHyphen': '\u00ad',
};
const FRAGMENT_CONTROL_CHARS: Record<string, string> = {
  ...INLINE_LITERAL_CHARS,
  'w:ptab': '\t',
  'w:br': '\n',
  'w:cr': '\n',
};
const DEFAULT_TRUE_VALUES = new Set(['1', 'true', 'on']);
const STYLE_TYPES = new Set(['paragraph', 'character']);
const MAIN_DOCUMENT_PATH = 'word/document.xml';
const WORD_NAMESPACE = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const BIBLIOGRAPHY_ATTRS = new Set([
  '@_xmlns:b',
  '@_SelectedStyle',
  '@_StyleName',
  '@_Version',
  '@_xmlns',
]);

const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

interface FindingRow {
  kind: string;
  part: string;
  count: number;
  positions: number[];
}

interface ParagraphSummary {
  position: number;
  sha256: string;
  codePoints: number;
  tabs: number;
  breaks: number;
  spaces: number;
  nonbreakingSpaces: number;
  matchesCompiler: boolean;
}

interface ReviewFragment {
  part: string;
  position: number | null;
  kind: string;
  text: string;
}

interface CoverageState {
  findings: Map<string, FindingRow>;
  paragraphs: ParagraphSummary[];
  reviewFragments: ReviewFragment[];
  captured: number;
  omittedFragments: number;
  visited: number;
  ignoredMarginParts: Set<string>;
  usedStyles: Map<string, number>;
  styles: Map<string, { base: string | null; features: string[] }>;
}

interface WalkTarget {
  part: string;
  position: number;
  text?: string[];
}

function emptyBibliography(xml: string, path: string): boolean {
  const roots = parseSafeDocxXml<OrderedXmlNode[]>(xml, path).filter(
    (n) => getTagName(n) !== '?xml'
  );
  if (roots.length !== 1 || getTagName(roots[0]) !== 'b:Sources') return false;
  const attrs = roots[0][':@'] ?? {};
  const isBibNs =
    attrs['@_xmlns:b'] === 'http://schemas.openxmlformats.org/officeDocument/2006/bibliography';
  if (!isBibNs) return false;
  if (!Object.keys(attrs).every((k) => BIBLIOGRAPHY_ATTRS.has(k))) return false;
  return getChildren(roots[0]).every((n) => '#text' in n && !String(n['#text']).trim());
}

function flagFinding(state: CoverageState, kind: string, part: string, position = 0): void {
  const key = part + '/' + kind;
  const row = state.findings.get(key) ?? { kind, part, count: 0, positions: [] };
  row.count++;
  state.findings.set(key, row);
  if (position <= 0 || row.positions.length >= 12) return;
  if (!row.positions.includes(position)) row.positions.push(position);
}

function collectFragmentText(current: OrderedXmlNode, parts: string[]): void {
  const name = getTagName(current);
  if (name && Object.hasOwn(FRAGMENT_CONTROL_CHARS, name)) {
    parts.push(FRAGMENT_CONTROL_CHARS[name]);
  }
  const shouldCaptureText = Boolean(name && CAPTURE_TEXT_TAGS.has(name));
  for (const child of getChildren(current)) {
    if (!('#text' in child)) {
      collectFragmentText(child, parts);
      continue;
    }
    if (shouldCaptureText) parts.push(String(child['#text']));
  }
  if (name === 'w:p') parts.push('\n');
}

function captureReviewFragment(
  state: CoverageState,
  node: OrderedXmlNode,
  meta: { kind: string; part: string; position: number }
): void {
  if (state.captured >= 2000000 || state.reviewFragments.length >= 10000) {
    state.omittedFragments++;
    return;
  }
  const parts: string[] = [];
  collectFragmentText(node, parts);
  const text = parts.join('');
  if (state.captured + text.length > 2000000) {
    state.omittedFragments++;
    return;
  }
  state.captured += text.length;
  state.reviewFragments.push({
    part: meta.part,
    position: meta.position || null,
    kind: meta.kind,
    text,
  });
}

function recordFeatureForTag(
  state: CoverageState,
  node: OrderedXmlNode,
  tag: string,
  target: WalkTarget
): void {
  if (!Object.hasOwn(FEATURES, tag)) return;
  const kind = FEATURES[tag as keyof typeof FEATURES];
  flagFinding(state, kind, target.part, target.position);
  if (CAPTURABLE_KINDS.has(kind)) {
    captureReviewFragment(state, node, { kind, part: target.part, position: target.position });
  }
}

function handleTextNodeTag(
  state: CoverageState,
  node: OrderedXmlNode,
  target: WalkTarget
): void {
  for (const child of getChildren(node)) {
    if ('#text' in child) target.text?.push(String(child['#text']));
    else flagFinding(state, 'nested_text', target.part, target.position);
  }
}

function handleVertAlignTag(
  state: CoverageState,
  node: OrderedXmlNode,
  target: WalkTarget
): void {
  const value = getAttr(node, 'w:val');
  if (value === 'baseline') return;
  const kind = value === 'superscript' || value === 'subscript' ? value : 'vertical_position';
  flagFinding(state, kind, target.part, target.position);
}

function handleStyleRefTag(
  state: CoverageState,
  node: OrderedXmlNode,
  target: WalkTarget
): void {
  const id = getAttr(node, 'w:val');
  if (id && !state.usedStyles.has(id)) state.usedStyles.set(id, target.position);
}

function handleBreakTag(
  state: CoverageState,
  node: OrderedXmlNode,
  target: WalkTarget
): void {
  const type = getAttr(node, 'w:type');
  if (type && type !== 'textWrapping') {
    flagFinding(state, 'layout_break', target.part, target.position);
  }
  target.text?.push('\n');
}

function handleInlineControlTag(
  state: CoverageState,
  node: OrderedXmlNode,
  tag: string,
  target: WalkTarget
): void {
  if (tag === 'w:vertAlign') {
    handleVertAlignTag(state, node, target);
    return;
  }
  if (tag === 'w:pStyle' || tag === 'w:rStyle') {
    handleStyleRefTag(state, node, target);
    return;
  }
  if (tag === 'w:cr' || tag === 'w:br') {
    handleBreakTag(state, node, target);
    return;
  }
  if (Object.hasOwn(INLINE_LITERAL_CHARS, tag)) {
    target.text?.push(INLINE_LITERAL_CHARS[tag]);
    return;
  }
  if (tag === 'w:sym' || tag === 'w:ptab') {
    const token = extractSpecialInlineToken(node);
    if (token?.text) target.text?.push(token.text);
  }
}

function checkNodeNamespace(
  state: CoverageState,
  node: OrderedXmlNode,
  target: WalkTarget
): void {
  const nsAttr = node[':@']?.['@_xmlns:w'];
  if (nsAttr && nsAttr !== WORD_NAMESPACE) {
    flagFinding(state, 'namespace', target.part, target.position);
  }
}

function walkXmlNode(state: CoverageState, node: OrderedXmlNode, target: WalkTarget): void {
  if (++state.visited > 500000) throw new Error('EDITORIAL_XML_NODE_LIMIT');
  const tag = getTagName(node);
  if (!tag) return;
  checkNodeNamespace(state, node, target);
  recordFeatureForTag(state, node, tag, target);
  if (tag === 'w:t' || tag === 'm:t') {
    handleTextNodeTag(state, node, target);
    return;
  }
  handleInlineControlTag(state, node, tag, target);
  const nextTarget: WalkTarget = NON_TEXT_CONTAINER_TAGS.has(tag)
    ? { part: target.part, position: target.position }
    : target;
  for (const child of getChildren(node)) {
    walkXmlNode(state, child, nextTarget);
  }
}

function resolveDocumentBodyNode(
  state: CoverageState,
  xml: ReadonlyMap<string, string>
): OrderedXmlNode {
  const roots = parseDocxDocumentBody(xml).filter(
    (n) => getTagName(n) === 'w:document'
  );
  if (roots.length !== 1) throw new Error('WORD_DOCUMENT_AMBIGUOUS');
  if (roots[0][':@']?.['@_xmlns:w'] !== WORD_NAMESPACE) flagFinding(state, 'namespace', 'body');
  for (const path of omitEmptyMarginReferences(roots[0]!, findEmptyMarginParts(xml))) state.ignoredMarginParts.add(path);
  const bodies = getChildren(roots[0]).filter((n) => getTagName(n) === 'w:body');
  if (bodies.length !== 1) throw new Error('WORD_BODY_AMBIGUOUS');
  return bodies[0];
}

function buildParagraphSummary(
  position: number,
  value: string,
  matchesCompiler: boolean
): ParagraphSummary {
  return {
    position,
    sha256: hash(value),
    codePoints: Array.from(value).length,
    tabs: value.split('\t').length - 1,
    breaks: value.split('\n').length - 1,
    spaces: value.split(' ').length - 1,
    nonbreakingSpaces: value.split('\u00a0').length - 1,
    matchesCompiler,
  };
}

function scanBodyParagraph(
  state: CoverageState,
  child: OrderedXmlNode,
  position: number,
  block: DocxFidelityBlock | undefined
): void {
  const parts: string[] = [];
  walkXmlNode(state, child, { part: 'body', position, text: parts });
  const value = parts.join('');
  const matchesCompiler = block?.kind === 'paragraph' && block.text === value;
  if (!matchesCompiler) flagFinding(state, 'source_text_mismatch', 'body', position);
  state.paragraphs.push(buildParagraphSummary(position, value, matchesCompiler));
}

function scanNonParagraphBodyChild(
  state: CoverageState,
  child: OrderedXmlNode,
  name: string,
  position: number
): void {
  if (name !== 'w:tbl') flagFinding(state, 'unmapped_block', 'body', position);
  walkXmlNode(state, child, { part: 'body', position });
}

function scanBodyChild(
  state: CoverageState,
  child: OrderedXmlNode,
  blocks: readonly DocxFidelityBlock[],
  position: number
): number {
  const name = getTagName(child);
  if (!name) {
    if (String(child['#text'] ?? '').trim()) flagFinding(state, 'unassigned_text', 'body');
    return position;
  }
  if (name === 'w:sectPr') {
    walkXmlNode(state, child, { part: 'body', position: 0 });
    return position;
  }
  const nextPosition = position + 1;
  if (name !== 'w:p') {
    scanNonParagraphBodyChild(state, child, name, nextPosition);
    return nextPosition;
  }
  scanBodyParagraph(state, child, nextPosition, blocks[nextPosition - 1]);
  return nextPosition;
}

function scanDocumentBody(
  state: CoverageState,
  xml: ReadonlyMap<string, string>,
  blocks: readonly DocxFidelityBlock[]
): number {
  const body = resolveDocumentBodyNode(state, xml);
  const bodyBlocks = blocks.filter((block) => block.sourcePart === MAIN_DOCUMENT_PATH);
  let position = 0;
  for (const child of getChildren(body)) {
    position = scanBodyChild(state, child, bodyBlocks, position);
  }
  if (position !== bodyBlocks.length) flagFinding(state, 'source_block_count', 'body');
  return position;
}

function startsWithAutomaticMarker(note: OrderedXmlNode, part: 'footnotes' | 'endnotes') {
  const paragraph = getChildren(note).find(n => getTagName(n) === 'w:p');
  const run = paragraph && getChildren(paragraph).find(n => getTagName(n) === 'w:r');
  const first = run && getChildren(run).find(n => getTagName(n) && getTagName(n) !== 'w:rPr');
  return first && getTagName(first) === (part === 'footnotes' ? 'w:footnoteRef' : 'w:endnoteRef');
}

function scanAuxiliaryNoteRoot(
  state: CoverageState,
  root: OrderedXmlNode,
  part: 'footnotes' | 'endnotes'
): void {
  const expectedTag = part === 'footnotes' ? 'w:footnote' : 'w:endnote';
  for (const note of getChildren(root)) {
    if (getTagName(note) !== expectedTag) continue;
    const type = getAttr(note, 'w:type');
    if (type === 'separator' || type === 'continuationSeparator') continue;
    flagFinding(state, 'note_definition', part);
    if (!startsWithAutomaticMarker(note, part)) flagFinding(state, 'note_marker_position', part);
    if (hasUnmappedNoteContent(note)) {
      const kind = 'unmapped_note_content';
      flagFinding(state, kind, part);
      captureReviewFragment(state, note, { kind, part, position: 0 });
    }
    walkXmlNode(state, note, { part, position: 0 });
  }
}

function scanAuxiliaryPartRoot(
  state: CoverageState,
  root: OrderedXmlNode,
  part: string
): void {
  if (!getTagName(root)?.startsWith('w:')) return;
  if (part === 'footnotes' || part === 'endnotes') {
    scanAuxiliaryNoteRoot(state, root, part);
    return;
  }
  if (part !== 'comments') {
    flagFinding(state, 'separate_story', part);
    captureReviewFragment(state, root, { kind: 'separate_story', part, position: 0 });
  }
  walkXmlNode(state, root, { part, position: 0 });
}

function scanAuxiliaryParts(state: CoverageState, xml: ReadonlyMap<string, string>): void {
  for (const [path, content] of xml) {
    if (state.ignoredMarginParts.has(path)) continue;
    const match = /^word\/(header|footer|comments|footnotes|endnotes)\d*\.xml$/i.exec(path);
    if (!match) continue;
    const part = match[1].toLowerCase();
    for (const root of parseSafeDocxXml<OrderedXmlNode[]>(content, path)) {
      scanAuxiliaryPartRoot(state, root, part);
    }
  }
}

function classifyStyleProperty(prop: OrderedXmlNode): string | null {
  const name = getTagName(prop);
  const value = getAttr(prop, 'w:val');
  if (name === 'w:numPr') return 'numbering';
  if (name === 'w:vertAlign' && value !== 'baseline') return 'vertical_position';
  if (name === 'w:vanish' && !['0', 'off', 'false'].includes(value ?? '')) return 'hidden_text';
  return null;
}

function extractStyleSpecialFeatures(styleNode: OrderedXmlNode): string[] {
  const properties = getChildren(styleNode)
    .filter((c) => ['w:pPr', 'w:rPr'].includes(getTagName(c) ?? ''))
    .flatMap(getChildren);
  return properties
    .map(classifyStyleProperty)
    .filter((feature): feature is string => feature !== null);
}

function isDefaultParagraphOrCharacterStyle(style: OrderedXmlNode): boolean {
  if (!DEFAULT_TRUE_VALUES.has(getAttr(style, 'w:default') ?? '')) return false;
  return STYLE_TYPES.has(getAttr(style, 'w:type') ?? '');
}

function registerStyleDefinition(state: CoverageState, style: OrderedXmlNode): void {
  if (getTagName(style) !== 'w:style') return;
  const id = getAttr(style, 'w:styleId');
  if (!id) return;
  const parent = getChildren(style).find((c) => getTagName(c) === 'w:basedOn');
  if (state.styles.has(id)) flagFinding(state, 'ambiguous_style', 'styles');
  state.styles.set(id, {
    base: parent ? getAttr(parent, 'w:val') : null,
    features: extractStyleSpecialFeatures(style),
  });
  if (isDefaultParagraphOrCharacterStyle(style) && !state.usedStyles.has(id)) {
    state.usedStyles.set(id, 0);
  }
}

function collectStyleDefinitions(state: CoverageState, styleXml: string): void {
  for (const root of parseSafeDocxXml<OrderedXmlNode[]>(styleXml, 'word/styles.xml')) {
    for (const style of getChildren(root)) {
      registerStyleDefinition(state, style);
    }
  }
}

function traceInheritedStyleFeatures(state: CoverageState, styleId: string, pos: number): void {
  const seen = new Set<string>();
  let key: string | null = styleId;
  while (key) {
    if (seen.has(key) || seen.size >= 64) {
      flagFinding(state, 'style_cycle', 'styles', pos);
      return;
    }
    seen.add(key);
    const style = state.styles.get(key);
    if (!style) return;
    for (const kind of style.features) flagFinding(state, 'inherited_' + kind, 'styles', pos);
    key = style.base;
  }
}

function scanStylesPart(state: CoverageState, xml: ReadonlyMap<string, string>): void {
  const styleXml = xml.get('word/styles.xml');
  if (!styleXml) return;
  collectStyleDefinitions(state, styleXml);
  for (const [id, pos] of state.usedStyles) {
    traceInheritedStyleFeatures(state, id, pos);
  }
}

function isNonEmptyBibliographyEntry(name: string, content: string | undefined): boolean {
  if (!content) return false;
  if (!/^customXml\/item\d+\.xml$/i.test(name)) return false;
  if (!/bibliography/i.test(content)) return false;
  return !emptyBibliography(content, name);
}

function inspectPackageEntry(
  state: CoverageState,
  name: string,
  content: string | undefined
): void {
  if (/^word\/embeddings\//i.test(name)) flagFinding(state, 'attachment', 'package');
  if (/^word\/(?:activeX\/|vbaProject\.bin)/i.test(name)) {
    flagFinding(state, 'active_content', 'package');
  }
  if (isNonEmptyBibliographyEntry(name, content)) {
    flagFinding(state, 'bibliography', 'package');
  }
}

function scanPackageEntries(
  state: CoverageState,
  entryNames: Iterable<string>,
  xml: ReadonlyMap<string, string>
): void {
  for (const name of entryNames) {
    inspectPackageEntry(state, name, xml.get(name));
  }
}

export async function editorialCoverage(bytes: Buffer, blocks: readonly DocxFidelityBlock[]) {
  const { entries } = await loadAndValidateZipArchive(bytes, {
    archiveLabel: 'DOCX',
    maxCompressedBytes: 25 * 1024 * 1024,
    maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
    maxEntries: 1000,
    maxCompressionRatio: 120,
  });
  const xml = scanArchiveXmlEntries(entries);
  const state: CoverageState = {
    findings: new Map(),
    paragraphs: [],
    reviewFragments: [],
    captured: 0,
    omittedFragments: 0,
    visited: 0,
    ignoredMarginParts: new Set(),
    usedStyles: new Map(),
    styles: new Map(),
  };

  const bodyBlocks = scanDocumentBody(state, xml, blocks);
  scanAuxiliaryParts(state, xml);
  scanStylesPart(state, xml);
  scanPackageEntries(state, entries.keys(), xml);

  return {
    sourceSha256: createHash('sha256').update(bytes).digest('hex'),
    bodyBlocks,
    paragraphs: state.paragraphs,
    reviewFragments: state.reviewFragments,
    textBoxes: inventoryWordTextBoxes(xml),
    omittedFragments: state.omittedFragments,
    findings: [...state.findings.values()],
    requiresReview: state.findings.size > 0,
    scope: 'word-source-only' as const,
  };
}
