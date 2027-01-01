import {frozenMetadata} from '../production/frozen-word-fields.ts';
import {scriptEquation} from '../../../packages/docx-core/src/script-equation.ts';
import { createHash } from 'node:crypto';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../../packages/idml-core/src/index.ts';
import { parseDocxDocumentBody } from '../../../packages/docx-core/src/document-body.ts';
import { parseSafeDocxXml } from '../../../packages/docx-core/src/safe-xml-parser.ts';
import { extractRawNotes, getAttr, getChildren, getTagName, type OrderedXmlNode } from '../../../packages/docx-core/src/ooxml-traversal.ts';
import { TransferReviewRequired } from '../word-template-transfer.ts';

const PARAGRAPH_PROPERTIES = new Set([
  'w:spacing', 'w:ind', 'w:jc', 'w:contextualSpacing', 'w:widowControl',
  'w:keepLines', 'w:keepNext', 'w:snapToGrid', 'w:adjustRightInd',
]);
const RUN_PROPERTIES = new Set([
  'w:rFonts', 'w:sz', 'w:szCs', 'w:lang', 'w:noProof', 'w:kern', 'w:color', 'w:spacing',
]);
const META_ELEMENTS = new Set(['w:proofErr', 'w:lastRenderedPageBreak']);
const INLINE_RUN_ELEMENTS = new Set(['w:b', 'w:i', 'w:u', 'w:rStyle']);
const SCRIPT_TOGGLES = new Set(['w:bCs', 'w:iCs']);
const PARAGRAPH_MARK_TOGGLES = new Set(['w:b', 'w:i', ...SCRIPT_TOGGLES]);

export function refuseTransfer(reason: TransferReviewRequired['reason'] = 'word_structure'): never {
  throw new TransferReviewRequired(reason);
}

function childElements(parent: OrderedXmlNode): OrderedXmlNode[] {
  return getChildren(parent).filter((node) => {
    if (!('#text' in node)) return true;
    if (String(node['#text']).trim()) refuseTransfer();
    return false;
  });
}

function assertLeaf(node: OrderedXmlNode): void {
  if (getChildren(node).length) refuseTransfer();
}

function assertMatchingScriptToggle(nodes: OrderedXmlNode[], tag: string): void {
  const base = tag.slice(0, -2);
  for (const name of [base, tag]) {
    const matches = nodes.filter((n) => getTagName(n) === name);
    if (matches.length !== 1) refuseTransfer('complex_script_format');
    const attrs = matches[0][':@'] ?? {};
    const hasUnexpectedAttr = Object.keys(attrs).some((k) => k !== '@_w:val');
    const val = String(attrs['@_w:val'] ?? '1');
    if (hasUnexpectedAttr || !/^(1|true|on)$/.test(val)) {
      refuseTransfer('complex_script_format');
    }
  }
}

function assertCursorBookmarkPair(start: OrderedXmlNode, end?: OrderedXmlNode): void {
  if (!end || getTagName(end) !== 'w:bookmarkEnd') refuseTransfer('bookmark');
  assertLeaf(start);
  assertLeaf(end);
  const a = start[':@'] ?? {};
  const b = end[':@'] ?? {};
  const validShape = Object.keys(a).length === 2 && Object.keys(b).length === 1;
  const validIds = a['@_w:name'] === '_GoBack' && /^\d+$/.test(String(a['@_w:id'])) && a['@_w:id'] === b['@_w:id'];
  if (!validShape || !validIds) refuseTransfer('bookmark');
}

function hasExactAttributes(node: OrderedXmlNode, expected: Record<string, string>): boolean {
  const attrs = node[':@'] ?? {};
  if (Object.keys(attrs).length !== Object.keys(expected).length) return false;
  return Object.entries(expected).every(([key, value]) => attrs[`@_${key}`] === value);
}

function inspectTabStops(node: OrderedXmlNode): string {
  if (Object.keys(node[':@'] ?? {}).length) refuseTransfer('property');
  const stops = childElements(node);
  if (!stops.length || stops.length > 12) refuseTransfer('property');
  const positions = stops.map((stop) => {
    assertLeaf(stop);
    const pos = stop[':@']?.['@_w:pos'] ?? '';
    const valid = getTagName(stop) === 'w:tab' && /^\d{1,5}$/.test(pos) &&
      hasExactAttributes(stop, { 'w:val': 'left', 'w:pos': pos });
    if (!valid) refuseTransfer('property');
    return pos;
  });
  return `left-tab-stops-twips/${positions.join(',')}`;
}

function classifyPresentationNode(
  node: OrderedXmlNode,
  group: 'paragraph' | 'run',
  position: number,
): string | null {
  const tag = getTagName(node);
  if (tag === 'w:tabs' && group === 'paragraph') return inspectTabStops(node);
  assertLeaf(node);
  if (tag === 'w:shd' && hasExactAttributes(node, { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': 'FFFFFF' })) {
    return 'white-background';
  }
  if (group === 'run') {
    if (tag === 'w:bdr' && hasExactAttributes(node, {
      'w:val': 'none', 'w:sz': '0', 'w:space': '0', 'w:color': 'auto', 'w:frame': '1',
    })) return 'no-border';
    if (tag !== 'w14:ligatures') return null;
    if (hasExactAttributes(node, { 'w14:val': 'standardContextual' })) return 'ligatures-standard-contextual';
    return hasExactAttributes(node, { 'w14:val': 'none' }) ? 'ligatures-disabled' : null;
  }
  return classifyParagraphPresentation(node, position);
}

function classifyParagraphPresentation(node: OrderedXmlNode, position: number): string | null {
  const tag = getTagName(node);
  if (tag === 'w:autoSpaceDN' || tag === 'w:autoSpaceDE') {
    return hasExactAttributes(node, { 'w:val': '0' }) ? `${tag.slice(2)}/disabled` : null;
  }
  const level = node[':@']?.['@_w:val'] ?? '';
  if (tag !== 'w:outlineLvl') return null;
  if (/^[0-8]$/.test(level) && hasExactAttributes(node, { 'w:val': level })) {
    return `outline/${level}/paragraph/${position}`;
  }
  return null;
}

interface TransferInspectionState {
  allowed: Set<string>;
  properties: Set<string>;
  paragraphs: string[];
  cursorStart?: OrderedXmlNode;
  cursorRangeClosed?: boolean;
  usesDisabledRunDirection?: boolean;
}

function recordParagraphMarkToggle(
  node: OrderedXmlNode,
  tag: string,
  state: TransferInspectionState,
): void {
  const attrs = node[':@'] ?? {};
  const value = String(attrs['@_w:val'] ?? '1');
  if (Object.keys(attrs).some((key) => key !== '@_w:val') || !/^(0|1|true|false|on|off)$/.test(value)) {
    refuseTransfer();
  }
  state.properties.add(`paragraph-mark/${tag.slice(2)}/${value}`);
}

function recordDirectionProperty(
  node: OrderedXmlNode,
  group: 'paragraph' | 'run',
  paragraphMark: boolean,
  state: TransferInspectionState,
): void {
  if (getTagName(node) !== 'w:rtl') refuseTransfer('text_direction');
  if (group !== 'run' || paragraphMark) refuseTransfer('text_direction');
  if (!isExplicitlyDisabledRtl(node)) refuseTransfer('text_direction');
  state.usesDisabledRunDirection = true;
  state.allowed.add('run-property:w:rtl');
  state.properties.add('run/rtl/disabled-on-latin-text');
}

interface PropertyInspection {
  node: OrderedXmlNode;
  siblings: OrderedXmlNode[];
  group: 'run' | 'paragraph';
  paragraphMark: boolean;
  state: TransferInspectionState;
}

function inspectSinglePropertyNode(params: PropertyInspection): void {
  const { node, group, paragraphMark, state } = params;
  const tag = getTagName(node) ?? '';
  if (group === 'paragraph' && tag === 'w:rPr') {
    inspectPropertyContainer(node, 'run', state, true);
    state.allowed.add('paragraph-property:w:rPr');
    return;
  }
  if (group === 'paragraph' && tag === 'w:sectPr') refuseTransfer('section_layout');
  if (tag === 'w:rtl' || tag === 'w:bidi') {
    recordDirectionProperty(node, group, paragraphMark, state);
    return;
  }
  const choice = classifyPresentationNode(node, group, state.paragraphs.length + 1);
  if (choice) return recordPresentationProperty(params, tag, choice);
  recordStandardProperty(params, tag);
}

function recordPresentationProperty(params: PropertyInspection, tag: string, choice: string) {
  const { group, paragraphMark, state } = params;
  if (!paragraphMark) state.allowed.add(`${group}-property:${tag}`);
  state.properties.add(`${paragraphMark ? 'paragraph-mark' : group}/${choice}`);
  if (state.properties.size > 64) refuseTransfer('property');
}

function isStyleOrInlineFormatting({ group, paragraphMark }: PropertyInspection, tag: string): boolean {
  if (group === 'paragraph') return tag === 'w:pStyle';
  return !paragraphMark && INLINE_RUN_ELEMENTS.has(tag);
}

function recordStandardProperty(params: PropertyInspection, tag: string) {
  const { node, group, paragraphMark, state } = params;
  if (paragraphMark && PARAGRAPH_MARK_TOGGLES.has(tag)) {
    return recordParagraphMarkToggle(node, tag, state);
  }
  if (SCRIPT_TOGGLES.has(tag)) return recordScriptToggle(params, tag);
  if (isStyleOrInlineFormatting(params, tag)) return;
  const permittedSet = group === 'paragraph' ? PARAGRAPH_PROPERTIES : RUN_PROPERTIES;
  if (!permittedSet.has(tag)) refuseTransfer('property');
  if (!paragraphMark) state.allowed.add(`${group}-property:${tag}`);
  state.properties.add(`${group}/${tag.slice(2)}`);
}

function recordScriptToggle(params: PropertyInspection, tag: string) {
  const { siblings, group, paragraphMark, state } = params;
  if (group !== 'run' || paragraphMark) refuseTransfer('complex_script_format');
  assertMatchingScriptToggle(siblings, tag);
  state.allowed.add(`run-property:${tag}`);
  state.properties.add(`run/${tag.slice(2)}/mirrored`);
}

function inspectPropertyContainer(
  parent: OrderedXmlNode,
  group: 'run' | 'paragraph',
  state: TransferInspectionState,
  paragraphMark = false,
): void {
  const siblings = childElements(parent);
  for (const node of siblings) {
    inspectSinglePropertyNode({ node, siblings, group, paragraphMark, state });
  }
}

function extractRunTextNode(part: OrderedXmlNode): string {
  let out = '';
  for (const textNode of getChildren(part)) {
    if (!('#text' in textNode)) refuseTransfer();
    out += String(textNode['#text']);
  }
  return out;
}

function inspectRunPart(part: OrderedXmlNode, state: TransferInspectionState): string {
  const tag = getTagName(part) ?? '';
  if (tag === 'w:rPr') {
    inspectPropertyContainer(part, 'run', state);
    return '';
  }
  if (tag === 'w:t') return extractRunTextNode(part);
  assertLeaf(part);
  if (tag === 'w:tab') return '\t';
  if (tag === 'w:cr') return '\n';
  if (tag === 'w:br' && !part[':@']) return '\n';
  if (META_ELEMENTS.has(tag)) {
    state.properties.add(`metadata/${tag.slice(2)}`);
    state.allowed.add(
      tag === 'w:lastRenderedPageBreak' ? 'rendered-page-break-hint' : 'unhandled-word-element:w:proofErr',
    );
    return '';
  }
  refuseTransfer();
}

function inspectRunElement(runNode: OrderedXmlNode, state: TransferInspectionState): string {
  const parts = childElements(runNode);
  if (parts.filter((p) => getTagName(p) === 'w:rPr').length > 1) refuseTransfer();
  let text = '';
  for (const part of parts) {
    text += inspectRunPart(part, state);
  }
  return text;
}

function recordCursorMarker(node: OrderedXmlNode, state: TransferInspectionState): void {
  if (getTagName(node) === 'w:bookmarkStart') {
    if (state.cursorStart) refuseTransfer('bookmark');
    state.cursorStart = node;
    return;
  }
  if (!state.cursorStart || state.cursorRangeClosed) refuseTransfer('bookmark');
  assertCursorBookmarkPair(state.cursorStart, node);
  state.cursorRangeClosed = true;
  state.properties.add('metadata/GoBack');
  state.allowed.add('unhandled-word-element:w:bookmarkStart');
  state.allowed.add('unhandled-word-element:w:bookmarkEnd');
}

function inspectParagraphElement(paragraphNode: OrderedXmlNode, state: TransferInspectionState): string {
  let text = '';
  const children = childElements(paragraphNode);
  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    const name = getTagName(child);
    if (name === 'w:bookmarkStart' || name === 'w:bookmarkEnd') {
      recordCursorMarker(child, state);
      continue;
    }
    if (name === 'w:pPr') {
      inspectPropertyContainer(child, 'paragraph', state);
      continue;
    }
    if (name === 'w:proofErr') {
      assertLeaf(child);
      state.allowed.add('unhandled-word-element:w:proofErr');
      state.properties.add('metadata/proofErr');
      continue;
    }
    if (name !== 'w:r') {
      refuseTransfer();
    }
    text += inspectRunElement(child, state);
  }
  return text;
}

async function openTransferXml(bytes: Buffer, ignoreBodyCursor = false) {
  const { entries } = await loadAndValidateZipArchive(bytes, {
    archiveLabel: 'DOCX',
    maxCompressedBytes: 25 * 1024 * 1024,
    maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
    maxEntries: 1000,
    maxCompressionRatio: 120,
  });
  const parts = scanArchiveXmlEntries(entries);
  const xml = parts.get('word/document.xml');
  if (!xml) refuseTransfer();
  const roots = (ignoreBodyCursor ? parseDocxDocumentBody(parts) : parseSafeDocxXml<OrderedXmlNode[]>(xml, 'word/document.xml'))
    .filter((n) => getTagName(n) === 'w:document');
  if (roots.length !== 1) refuseTransfer();
  const bodies = childElements(roots[0]).filter((node) => getTagName(node) === 'w:body');
  if (bodies.length !== 1) refuseTransfer();

  return { entries, body: bodies[0], document: roots[0], settings:parts.get('word/settings.xml') };
}

// Bind every non-body part, all properties and run boundaries. Mask only
// direct text of w:t nodes in body paragraphs, never fields or metadata.
export async function revisionStructure(bytes: Buffer) {
  const { entries, body, document } = await openTransferXml(bytes);
  for (const paragraph of childElements(body)) {
    if (getTagName(paragraph) !== 'w:p') continue;
    for (const run of childElements(paragraph)) {
      if (getTagName(run) !== 'w:r') continue;
      for (const part of childElements(run)) {
        if (getTagName(part) !== 'w:t') continue;
        for (const text of getChildren(part)) {
          if (typeof text['#text'] !== 'string') refuseTransfer();
          text['#text'] = '';
        }
      }
    }
  }
  const parts = [...entries.keys()].sort().filter(name => name !== 'word/document.xml')
    .map(name => [name, createHash('sha256').update(entries.get(name)!.buffer).digest('hex')]);
  return createHash('sha256').update(JSON.stringify([document,parts])).digest('hex');
}

function isExplicitlyDisabledRtl(node: OrderedXmlNode): boolean {
  assertLeaf(node);
  const value = String(node[':@']?.['@_w:val']);
  return /^(0|false|off)$/.test(value) && hasExactAttributes(node, { 'w:val': value });
}

function hasUnsupportedDirection(nodes: OrderedXmlNode[]): boolean {
  return nodes.some((node) => {
    const tag = getTagName(node) ?? '';
    if (/(?:^|:)(?:rtl|bidi)$/.test(tag)) return tag !== 'w:rtl' || !isExplicitlyDisabledRtl(node);
    return hasUnsupportedDirection(getChildren(node));
  });
}

function assertNeutralDirectionInSource(xmlParts: ReadonlyMap<string, string>, paragraphs: readonly string[]): void {
  // A disabled local run override is redundant only when no part establishes
  // direction and the transferred text is Latin/Common without bidi controls.
  const latinText = paragraphs.every((text) => /^[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]*$/u.test(text)
    && !/\p{Bidi_Control}/u.test(text));
  if (!latinText) refuseTransfer('text_direction');
  for (const [name, xml] of xmlParts) {
    if (!/(?:rtl|bidi)/i.test(xml)) continue;
    if (hasUnsupportedDirection(parseSafeDocxXml<OrderedXmlNode[]>(xml, name))) refuseTransfer('text_direction');
  }
}

function verifyTransferMetadata(state: TransferInspectionState, entries: Awaited<ReturnType<typeof openTransferXml>>['entries']): void {
  if (!state.cursorStart && !state.usesDisabledRunDirection) return;
  const xmlParts = scanArchiveXmlEntries(entries);
  if (state.cursorStart) verifyCursorReferenceCount(state, xmlParts);
  if (state.usesDisabledRunDirection) assertNeutralDirectionInSource(xmlParts, state.paragraphs);
}

function verifyCursorReferenceCount(state: TransferInspectionState, xmlParts: ReadonlyMap<string, string>): void {
  if (!state.cursorRangeClosed) refuseTransfer('bookmark');
  const mentions = [...xmlParts.values()].reduce((count, xml) => count + (xml.match(/_GoBack/g)?.length ?? 0), 0);
  if (mentions !== 1) refuseTransfer('bookmark');
}

export async function inspectTransferXml(bytes: Buffer) {
  const {body, entries} = await openTransferXml(bytes, true);
  const state: TransferInspectionState = {
    allowed: new Set<string>(),
    properties: new Set<string>(),
    paragraphs: [],
  };
  for (const node of childElements(body)) {
    const tag = getTagName(node);
    if (tag === 'w:sectPr') continue;
    if (tag !== 'w:p') refuseTransfer();
    state.paragraphs.push(inspectParagraphElement(node, state));
  }
  verifyTransferMetadata(state, entries);
  return {
    paragraphs: state.paragraphs,
    properties: [...state.properties].sort(),
    allowed: state.allowed,
  };
}

// Inspect typography independently of object placement. Drawings, notes and
// tables must also be reconciled by the native projection against the ledger.
function assertNativeRunValue(prop: OrderedXmlNode, tag: string) {
  const value = getAttr(prop, 'w:val');
  if (tag === 'w:color') {
    if (!['auto', '000000'].includes(value ?? '')) refuseTransfer('property');
    return;
  }
  if (!['w:u', 'w:b', 'w:i'].includes(tag)) return;
  if (Object.keys(prop[':@'] ?? {}).some(name => name !== '@_w:val')) refuseTransfer('property');
  if (value === null) return;
  const supported = tag === 'w:u' ? value === 'single' : /^(1|true|on)$/.test(value);
  if (!supported) refuseTransfer('property');
}

function recordNativeVerticalAlignment(prop: OrderedXmlNode, state: TransferInspectionState) {
  const value = getAttr(prop, 'w:val');
  if (!['superscript', 'subscript', 'baseline'].includes(value ?? '')) refuseTransfer('property');
  assertLeaf(prop);
  state.allowed.add('run-property:w:vertAlign');
}

function inspectNativeRunProperties(node: OrderedXmlNode, state: TransferInspectionState) {
  const siblings = childElements(node);
  const seen = new Set<string>();
  for (const prop of siblings) {
    const tag = getTagName(prop) ?? '';
    if (seen.has(tag)) refuseTransfer('property');
    seen.add(tag);
    if (tag === 'w:vertAlign') {
      recordNativeVerticalAlignment(prop, state);
      continue;
    }
    assertNativeRunValue(prop, tag);
    inspectSinglePropertyNode({ node: prop, siblings, group: 'run', paragraphMark: false, state });
  }
}

function inspectLink(node: OrderedXmlNode, state: TransferInspectionState) {
  const attrs = node[':@'] ?? {};
  if (!attrs['@_r:id'] || Object.keys(attrs).some(k => k !== '@_r:id' && k !== '@_w:history')) refuseTransfer();
  const runs = childElements(node);
  if (!runs.length || runs.some(run => getTagName(run) !== 'w:r')) refuseTransfer();
  const text = runs.map(run => inspectNativeRun(run,state)).join('');
  if (!text) refuseTransfer();
  return text;
}

function inspectStaticField(child: OrderedXmlNode, state: TransferInspectionState) {
  const runs = childElements(child);
  const attrs = child[':@'] ?? {};
  if (Object.keys(attrs).some(k=>k!=='@_w:instr' && k!=='@_w:fldLock')) refuseTransfer();
  if (frozenMetadata(String(attrs['@_w:instr'] ?? ''))) {
    if (!['true','1','on'].includes(String(attrs['@_w:fldLock']))) refuseTransfer();
    state.properties.add('metadata/frozen-field');
  }
  if (!runs.length || runs.some(run=>getTagName(run)!=='w:r')) refuseTransfer();
  return runs.map(run=>inspectNativeRun(run,state)).join('');
}

type Scripts = NonNullable<ReturnType<typeof scriptEquation>>['spans'];

function inspectMath(child:OrderedXmlNode, offset:number, scripts?:Scripts) {
  const value = scriptEquation(child,offset);
  if (!value || !scripts) refuseTransfer();
  scripts.push(...value.spans);
  return value.text;
}

function inspectNativeParagraph(node: OrderedXmlNode, state: TransferInspectionState, scripts?:Scripts): string {
  let text = '';
  for (const child of childElements(node)) {
    const name = getTagName(child);
    if (name === 'w:pPr') inspectPropertyContainer(child, 'paragraph', state);
    else if (name === 'w:bookmarkStart' || name === 'w:bookmarkEnd') recordCursorMarker(child, state);
    else if (name === 'w:proofErr') inspectRunPart(child, state);
    else if (name === 'w:r') text += inspectNativeRun(child, state);
    else if (name === 'w:hyperlink') text += inspectLink(child,state);
    else if (name === 'w:fldSimple') text += inspectStaticField(child,state);
    else if (name === 'm:oMath') text += inspectMath(child,text.length,scripts);
    else if (name !== 'mc:AlternateContent') refuseTransfer();
  }
  state.paragraphs.push(text);
  return text;
}

function inspectNativeRun(run: OrderedXmlNode, state: TransferInspectionState): string {
  const parts = childElements(run);
  if (parts.filter(p => getTagName(p) === 'w:rPr').length > 1) refuseTransfer('property');
  let text = '';
  for (const part of parts) {
    switch (getTagName(part)) {
      case 'w:rPr': inspectNativeRunProperties(part, state); break;
      case 'w:endnoteReference':
      case 'w:footnoteReference':
        if (getAttr(part, 'w:customMarkFollows') !== null) refuseTransfer();
        assertLeaf(part);
        break;
      case 'w:endnoteRef':
      case 'w:footnoteRef': assertLeaf(part); break;
      case 'w:drawing':
      case 'mc:AlternateContent': break;
      default: text += inspectRunPart(part, state);
    }
  }
  return text;
}

function inspectTableTypography(node: OrderedXmlNode, state: TransferInspectionState) {
  for (const child of childElements(node)) {
    const tag = getTagName(child);
    if (tag === 'w:p') inspectNativeParagraph(child, state);
    if (tag === 'w:tr' || tag === 'w:tc' || tag === 'w:tbl') inspectTableTypography(child, state);
  }
}

function inspectBodyTypography(body: OrderedXmlNode, state: TransferInspectionState) {
  const bodyText = new Map<number, string>();
  const scripts = new Map<number,Scripts>();
  let position = 0;
  for (const node of childElements(body)) {
    const tag = getTagName(node);
    if (tag === 'w:sectPr') continue;
    if (tag === 'w:p') {
      const ranges:Scripts=[];
      bodyText.set(position, inspectNativeParagraph(node, state, ranges));
      scripts.set(position,ranges);
    }
    else if (tag === 'w:tbl') inspectTableTypography(node, state);
    else refuseTransfer();
    position++;
  }
  return {bodyText,scripts};
}

// Adobe generates the label at the start of the note. A displaced or
// repeated marker cannot be represented by that native label.
function assertNoteLabel(paragraphs: OrderedXmlNode[], kind: string) {
  const first = paragraphs[0];
  if (!first) refuseTransfer();
  const parts = childElements(first).filter(node => getTagName(node) === 'w:r')
    .flatMap(childElements).filter(part => getTagName(part) !== 'w:rPr');
  if (!parts.length || getTagName(parts[0]) !== 'w:' + kind + 'Ref') refuseTransfer();
}

// InDesign generates its own note labels. Explicit source numbering cannot
// silently inherit a different template convention.
function inspectNoteNumbering(body: OrderedXmlNode, settings: string | undefined, kinds: Set<string>) {
  const roots = settings ? parseSafeDocxXml<OrderedXmlNode[]>(settings,'word/settings.xml') : [];
  const sections = childElements(body).filter(n=>getTagName(n)==='w:sectPr');
  const properties = [...roots,...sections].flatMap(childElements).filter(n=>kinds.has(String(getTagName(n))));
  const starts = new Map<string,number>();
  for (const property of properties) {
    const tag = String(getTagName(property));
    for (const item of childElements(property)) {
      const name = getTagName(item);
      if (name==='w:numFmt' || name==='w:numRestart') refuseTransfer();
      if (name!=='w:numStart') continue;
      const value = Number(getAttr(item,'w:val'));
      if (!Number.isInteger(value) || value<1 || value>999 || starts.has(tag)) refuseTransfer();
      starts.set(tag,value);
    }
  }
  return starts;
}

export async function inspectNativeTypography(bytes: Buffer) {
  const { body, entries, settings } = await openTransferXml(bytes, true);
  const state: TransferInspectionState = { allowed: new Set(), properties: new Set(), paragraphs: [] };
  const {bodyText,scripts} = inspectBodyTypography(body, state);
  const noteParagraphs = new Map<string, string[]>();
  for (const kind of ['footnote','endnote'] as const) {
    for (const note of extractRawNotes(entries, `word/${kind}s.xml`, kind)) {
      const key = kind + ':' + note.id;
      if (note.unmappedContent || noteParagraphs.has(key)) refuseTransfer();
      assertNoteLabel(note.paragraphs, kind);
      noteParagraphs.set(key, note.paragraphs.map(p => inspectNativeParagraph(p, state)));
    }
  }
  verifyTransferMetadata(state, entries);
  const kinds = new Set([...noteParagraphs.keys()].map(key=>'w:'+key.split(':')[0]+'Pr'));
  const starts = kinds.size ? inspectNoteNumbering(body,settings,kinds) : new Map<string,number>();
  const equations = childElements(body).filter(n=>getTagName(n)==='w:p')
    .flatMap(childElements).filter(n=>getTagName(n)==='m:oMath').length;
  return { bodyText, scripts, starts, noteParagraphs, equations, allowed: state.allowed, properties: [...state.properties].sort() };
}
