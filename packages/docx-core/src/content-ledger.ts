import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  loadAndValidateZipArchive,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';

export interface ContentLedgerOptions {
  articleId?: string;
  sourceFileId?: string;
  fileName?: string;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxSingleEntryUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
}

type XmlNode = Record<string, any> & { ':@'?: Record<string, string> };
type InlineStyle = { bold: boolean; italic: boolean; underline: boolean; characterStyle: string | null };

export interface ContentLedgerRun {
  id: string;
  sourceOrder: number;
  text: string;
  startUtf16: number;
  endUtf16: number;
  startCodePoint: number;
  endCodePoint: number;
  formatting: InlineStyle;
  revision: 'accepted-insertion' | null;
  hyperlinkTarget: string | null;
}

export interface ContentLedgerMedia {
  relationshipId: string;
  target: string | null;
  sha256: string | null;
  byteLength: number | null;
  contentType: string | null;
  captionText: string | null;
}

export interface ContentLedgerFieldReference {
  instruction: string;
  cachedResult: string;
  startUtf16: number;
  endUtf16: number;
  startCodePoint: number;
  endCodePoint: number;
  sourcePath: string;
  revision: 'accepted-insertion' | null;
}

export interface ContentLedgerParagraph {
  sourceOrder: number;
  sourcePath: string;
  styleName: string | null;
  text: string;
  runs: ContentLedgerRun[];
  hyperlinks: Array<{ relationshipId: string | null; target: string | null; displayText: string; startUtf16: number; endUtf16: number; sourcePath: string }>;
  fieldReferences?: ContentLedgerFieldReference[];
  noteReferences: Array<{ kind: 'footnote' | 'endnote'; noteId: string; startUtf16: number; endUtf16: number; sourcePath: string }>;
  media: ContentLedgerMedia[];
  revisions: ContentLedgerBlockRevision[];
  unsupportedConstructs: string[];
}

export interface ContentLedgerBlockRevision {
  kind: 'insertion' | 'deletion';
  revisionId: string | null;
  author: string | null;
  date: string | null;
  text: string;
  startUtf16: number | null;
  endUtf16: number | null;
  sourcePath: string;
}

export interface ContentLedgerCell {
  sourceOrder: number;
  text: string;
  paragraphs: ContentLedgerParagraph[];
  nestedTables: ContentLedgerTable[];
  contents: Array<{ kind: 'paragraph'; sourceOrder: number; paragraph: ContentLedgerParagraph } | { kind: 'table'; sourceOrder: number; table: ContentLedgerTable }>;
}

export interface ContentLedgerTable {
  rows: Array<{ sourceOrder: number; cells: ContentLedgerCell[] }>;
  classification: 'review-required' | 'unsupported';
  unsupportedConstructs: string[];
}

export interface ContentLedgerBlock {
  id: string;
  sourcePart: string;
  sourcePath: string;
  sourceOrder: number;
  kind: 'paragraph' | 'table';
  styleName: string | null;
  text: string;
  runs: ContentLedgerRun[];
  hyperlinks: Array<{ relationshipId: string | null; target: string | null; displayText: string; startUtf16: number; endUtf16: number; sourcePath: string }>;
  fieldReferences?: ContentLedgerFieldReference[];
  noteReferences: Array<{ kind: 'footnote' | 'endnote'; noteId: string; startUtf16: number; endUtf16: number; sourcePath: string }>;
  table: ContentLedgerTable | null;
  media: Array<{ relationshipId: string; target: string | null; sha256: string | null; byteLength: number | null; contentType: string | null; captionText: string | null }>;
  revisions: ContentLedgerBlockRevision[];
  classification: 'supported-text' | 'review-required' | 'unsupported';
  unsupportedConstructs: string[];
}

export interface ContentLedgerNote {
  kind: 'footnote' | 'endnote';
  id: string;
  text: string;
  referencedBy: string[];
  runs: ContentLedgerRun[];
  hyperlinks: ContentLedgerParagraph['hyperlinks'];
  fieldReferences?: ContentLedgerFieldReference[];
  noteReferences: ContentLedgerParagraph['noteReferences'];
  media: ContentLedgerMedia[];
  revisions: ContentLedgerBlockRevision[];
  unsupportedConstructs: string[];
}

export interface DocxContentLedger {
  format: 'folioweave-docx-content-ledger';
  version: 1;
  source: { articleId: string | null; fileId: string | null; fileName: string | null; sha256: string; byteLength: number };
  normalization: {
    unicode: 'none';
    lineEndings: 'w:br-and-w:cr-map-to-lf';
    paragraphSeparators: 'represented-by-block-boundaries';
    tabs: 'w:tab-maps-to-tab';
    offsetUnit: 'utf16-code-units-and-unicode-code-points';
    revisionView: 'accepted-insertions-included-deletions-excluded';
  };
  fingerprints: { sourceBytesSha256: string; sourceTextSha256: string; representationSha256: string };
  blocks: ContentLedgerBlock[];
  notes: ContentLedgerNote[];
  unsupportedConstructs: Array<{ sourcePath: string; construct: string; disposition: 'review-required' | 'unsupported'; evidenceText: string | null }>;
  accounting: { blockCount: number; runCount: number; topLevelRunCount: number; tableRunCount: number; noteRunCount: number; hyperlinkCount: number; noteReferenceCount: number; mediaReferenceCount: number; revisionCount: number; unsupportedConstructCount: number; reviewRequiredBlocks: number; unsupportedBlocks: number };
}

const parser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: '@_', preserveOrder: true,
  processEntities: false, trimValues: false, parseTagValue: false,
});

function tag(node: XmlNode): string | null { return Object.keys(node).find((key) => key !== ':@' && key !== '#text') ?? null; }
function children(node: XmlNode): XmlNode[] {
  const name = tag(node); if (!name) return [];
  const value = node[name]; return Array.isArray(value) ? value : [];
}
function attr(node: XmlNode, name: string): string | null {
  const attrs = node[':@'] ?? {};
  for (const [key, value] of Object.entries(attrs)) if (key === `@_${name}` || key.endsWith(`:${name}`)) return String(value);
  return null;
}
function is(node: XmlNode, name: string): boolean { const value = tag(node); return value === name || value?.endsWith(`:${name}`) === true; }
function digest(value: string | Buffer): string { return crypto.createHash('sha256').update(value).digest('hex'); }
function xmlText(nodes: XmlNode[]): string {
  return nodes.map((node) => '#text' in node ? String(node['#text']) : '').join('');
}
function collectText(nodes: XmlNode[]): string {
  let text = '';
  for (const node of nodes) {
    if (is(node, 't') || is(node, 'delText')) text += getTextElement(node);
    else if (is(node, 'tab')) text += '\t';
    else if (is(node, 'br') || is(node, 'cr')) text += '\n';
    else text += collectText(children(node));
  }
  return text;
}
function collectAcceptedText(nodes: XmlNode[]): string {
  let text = '';
  for (const node of nodes) {
    if (is(node, 'del') || is(node, 'moveFrom')) continue;
    if (is(node, 'delText')) continue;
    if (is(node, 't')) text += getTextElement(node);
    else if (is(node, 'tab')) text += '\t';
    else if (is(node, 'br') || is(node, 'cr')) text += '\n';
    else text += collectAcceptedText(children(node));
  }
  return text;
}
function getTextElement(node: XmlNode): string { return xmlText(children(node)); }
function decodeXmlAttribute(value: string): string {
  const entities: Record<string, string> = { '&quot;': '"', '&apos;': "'", '&amp;': '&', '&lt;': '<', '&gt;': '>' };
  return value.replace(/&(?:quot|apos|amp|lt|gt);/g, (entity) => entities[entity] ?? entity);
}
function isOn(node: XmlNode): boolean { const value = attr(node, 'val'); return value !== '0' && value !== 'false' && value !== 'none'; }

function parseRelationships(entries: Map<string, { buffer: Buffer }>, partPath: string): RelationshipMap {
  const slash = partPath.lastIndexOf('/');
  const relPath = `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`;
  const entry = entries.get(relPath);
  if (!entry) return new Map();
  const tree = parser.parse(entry.buffer.toString('utf8')) as XmlNode[];
  const output = new Map<string, { target: string; external: boolean; type: string | null }>();
  for (const root of tree) for (const relationship of children(root)) {
    if (!is(relationship, 'Relationship')) continue;
    const id = attr(relationship, 'Id'); const target = attr(relationship, 'Target');
    if (id && target) {
      const previous = output.get(id);
      output.set(id, { target, external: attr(relationship, 'TargetMode') === 'External', type: attr(relationship, 'Type'), ...(previous ? { ambiguous: true } : {}) });
    }
  }
  return output;
}

function resolvePartTarget(sourcePart: string, target: string): string | null {
  if (target.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const parts = `${sourcePart.slice(0, sourcePart.lastIndexOf('/') + 1)}${target}`.split('/');
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') { if (result.length === 0) return null; result.pop(); }
    else result.push(part);
  }
  return result.join('/');
}

interface ParagraphResult { text: string; runs: ContentLedgerRun[]; hyperlinks: ContentLedgerBlock['hyperlinks']; fieldReferences: ContentLedgerFieldReference[]; noteReferences: ContentLedgerBlock['noteReferences']; mediaIds: string[]; revisions: Array<Omit<ContentLedgerBlockRevision, 'sourcePath'>>; unsupported: string[]; styleName: string | null }

function parseParagraph(node: XmlNode, blockId: string, sourcePath: string, rels: RelationshipMap, unsupportedAll: ContentLedgerLedgerUnsupported): ParagraphResult {
  const out: ParagraphResult = { text: '', runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [], mediaIds: [], revisions: [], unsupported: [], styleName: null };
  let runOrder = 0;
  let codePointCursor = 0;
  const pushText = (value: string, style: InlineStyle, revision: ContentLedgerRun['revision'], hyperlinkTarget: string | null) => {
    if (!value) return;
    const startUtf16 = out.text.length; const startCodePoint = codePointCursor;
    out.text += value;
    const endUtf16 = out.text.length; codePointCursor += Array.from(value).length;
    const endCodePoint = codePointCursor;
    out.runs.push({ id: '', sourceOrder: -1, text: value, startUtf16, endUtf16, startCodePoint, endCodePoint, formatting: { ...style }, revision, hyperlinkTarget });
  };
  const walk = (nodes: XmlNode[], style: InlineStyle, revision: ContentLedgerRun['revision'], hyperlinkTarget: string | null): void => {
    for (const child of nodes) {
      if ('#text' in child) continue;
      if (is(child, 'pPr')) {
        for (const prop of children(child)) {
          if ('#text' in prop) continue;
          if (is(prop, 'pStyle')) out.styleName = attr(prop, 'val');
          else mark(sourcePath, `paragraph-property:${tag(prop) ?? 'unknown'}`, 'review-required', unsupportedAll, out.unsupported);
        }
      } else if (is(child, 'rPr')) {
        // Formatting is read inside a run, never as visible text.
      } else if (is(child, 'r')) {
        const runStyle: InlineStyle = { ...style };
        for (const item of children(child)) if (is(item, 'rPr')) for (const prop of children(item)) {
          if ('#text' in prop) continue;
          if (is(prop, 'b')) runStyle.bold = isOn(prop);
          else if (is(prop, 'i')) runStyle.italic = isOn(prop);
          else if (is(prop, 'u')) runStyle.underline = isOn(prop);
          else if (is(prop, 'rStyle')) runStyle.characterStyle = attr(prop, 'val');
          else mark(sourcePath, `run-property:${tag(prop) ?? 'unknown'}`, 'review-required', unsupportedAll, out.unsupported);
        }
        const segmentStart = out.runs.length;
        walk(children(child), runStyle, revision, hyperlinkTarget);
        const segments = out.runs.splice(segmentStart);
        if (segments.length && segments.every((segment) => segment.revision === segments[0].revision && segment.hyperlinkTarget === segments[0].hyperlinkTarget)) {
          const text = segments.map((segment) => segment.text).join('');
          out.runs.push({
            id: `${blockId}:run-${runOrder}:${digest(text).slice(0, 12)}`, sourceOrder: runOrder++, text,
            startUtf16: segments[0].startUtf16, endUtf16: segments.at(-1)!.endUtf16,
            startCodePoint: segments[0].startCodePoint, endCodePoint: segments.at(-1)!.endCodePoint,
            formatting: runStyle, revision: segments[0].revision, hyperlinkTarget: segments[0].hyperlinkTarget,
          });
        } else {
          for (const segment of segments) out.runs.push({ ...segment, sourceOrder: runOrder++ });
        }
      } else if (is(child, 't') || is(child, 'delText')) {
        const value = getTextElement(child);
        if (is(child, 'delText')) {
          const start = out.text.length;
          out.revisions.push({ kind: 'deletion', revisionId: null, author: null, date: null, text: value, startUtf16: null, endUtf16: null });
          mark(sourcePath, 'tracked-deletion', 'review-required', unsupportedAll, out.unsupported);
        } else pushText(value, style, revision, hyperlinkTarget);
      } else if (is(child, 'tab')) pushText('\t', style, revision, hyperlinkTarget);
      else if (is(child, 'br') || is(child, 'cr')) pushText('\n', style, revision, hyperlinkTarget);
      else if (is(child, 'softHyphen')) pushText('\u00ad', style, revision, hyperlinkTarget);
      else if (is(child, 'noBreakHyphen')) pushText('\u2011', style, revision, hyperlinkTarget);
      else if (is(child, 'sym')) {
        const rawChar = attr(child, 'char'); const codePoint = rawChar ? Number.parseInt(rawChar, 16) : NaN;
        if (Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)) {
          pushText(String.fromCodePoint(codePoint), style, revision, hyperlinkTarget);
          mark(sourcePath, 'symbol-font-dependent-character', 'review-required', unsupportedAll, out.unsupported);
        } else mark(sourcePath, 'symbol-character-invalid', 'unsupported', unsupportedAll, out.unsupported);
      } else if (is(child, 'ptab')) {
        pushText('\t', style, revision, hyperlinkTarget);
        mark(sourcePath, 'positional-tab-layout', 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'lastRenderedPageBreak')) mark(sourcePath, 'rendered-page-break-hint', 'review-required', unsupportedAll, out.unsupported);
      else if (is(child, 'footnoteReference') || is(child, 'endnoteReference')) {
        const noteKind = is(child, 'endnoteReference') ? 'endnote' : 'footnote'; const noteId = attr(child, 'id');
        if (noteId) out.noteReferences.push({ kind: noteKind, noteId, startUtf16: out.text.length, endUtf16: out.text.length, sourcePath });
        mark(sourcePath, `${noteKind}-reference`, 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'hyperlink')) {
        const rid = attr(child, 'id'); const relationship = rid ? rels.get(rid) : undefined;
        const target = relationship && relationship.type === HYPERLINK_RELATIONSHIP_TYPE && !relationship.ambiguous ? (relationship.external ? relationship.target : resolvePartTarget('word/document.xml', relationship.target)) : null;
        const begin = out.text.length; walk(children(child), style, revision, target);
        out.hyperlinks.push({ relationshipId: rid, target, displayText: out.text.slice(begin), startUtf16: begin, endUtf16: out.text.length, sourcePath });
        if (!target) mark(sourcePath, relationship?.ambiguous ? 'hyperlink-relationship-ambiguous' : relationship && relationship.type !== HYPERLINK_RELATIONSHIP_TYPE ? 'hyperlink-relationship-type-mismatch' : 'hyperlink-target-unresolved', 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'ins') || is(child, 'del') || is(child, 'moveTo') || is(child, 'moveFrom')) {
        const kind = is(child, 'ins') || is(child, 'moveTo') ? 'insertion' : 'deletion';
        const begin = out.text.length; const revText: string[] = [];
        if (kind === 'insertion') walk(children(child), style, 'accepted-insertion', hyperlinkTarget);
        else {
          const collectDeleted = (items: XmlNode[]) => { for (const item of items) { if (is(item, 'delText') || is(item, 't')) revText.push(getTextElement(item)); else collectDeleted(children(item)); } };
          collectDeleted(children(child));
        }
        out.revisions.push({ kind, revisionId: attr(child, 'id'), author: attr(child, 'author'), date: attr(child, 'date'), text: kind === 'insertion' ? out.text.slice(begin) : revText.join(''), startUtf16: kind === 'insertion' ? begin : null, endUtf16: kind === 'insertion' ? out.text.length : null });
        mark(sourcePath, `tracked-${kind}`, 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'drawing') || is(child, 'pict')) {
        const findBlips = (items: XmlNode[]) => { for (const item of items) { if (is(item, 'blip')) { const rid = attr(item, 'embed'); if (rid) out.mediaIds.push(rid); } else findBlips(children(item)); } };
        findBlips(children(child));
        mark(sourcePath, 'embedded-image-reference', 'review-required', unsupportedAll, out.unsupported, collectText(children(child)) || null);
      } else if (is(child, 'fldSimple')) {
        const startUtf16 = out.text.length;
        const startCodePoint = codePointCursor;
        walk(children(child), style, revision, hyperlinkTarget);
        const cachedResult = out.text.slice(startUtf16);
        const rawInstruction = attr(child, 'instr');
        const instruction = rawInstruction === null ? null : decodeXmlAttribute(rawInstruction);
        if (instruction) {
          out.fieldReferences.push({
            instruction,
            cachedResult,
            startUtf16,
            endUtf16: out.text.length,
            startCodePoint,
            endCodePoint: codePointCursor,
            sourcePath: `${sourcePath}/fldSimple[${out.fieldReferences.length}]`,
            revision,
          });
          mark(sourcePath, 'simple-field-instruction', 'review-required', unsupportedAll, out.unsupported);
        } else {
          mark(sourcePath, 'simple-field-instruction-missing', 'unsupported', unsupportedAll, out.unsupported);
        }
      } else if (is(child, 'object') || is(child, 'oMath') || is(child, 'oMathPara') || is(child, 'sdt') || is(child, 'AlternateContent')) {
        const construct = tag(child) ?? 'unknown';
        const ambiguousAlternative = is(child, 'AlternateContent');
        mark(sourcePath, construct, 'unsupported', unsupportedAll, out.unsupported, collectText(children(child)) || null);
        if (!ambiguousAlternative) walk(children(child), style, revision, hyperlinkTarget);
      } else if (is(child, 'instrText')) mark(sourcePath, 'complex-field-instruction', 'unsupported', unsupportedAll, out.unsupported);
      else if (children(child).length) walk(children(child), style, revision, hyperlinkTarget);
      else mark(sourcePath, `unhandled-word-element:${tag(child) ?? 'unknown'}`, 'review-required', unsupportedAll, out.unsupported);
    }
  };
  walk(children(node), { bold: false, italic: false, underline: false, characterStyle: null }, null, null);
  out.runs = out.runs.map((run, index) => ({ ...run, sourceOrder: index, id: `${blockId}:run-${index}:${digest(run.text).slice(0, 12)}` }));
  return out;
}

type ContentLedgerLedgerUnsupported = DocxContentLedger['unsupportedConstructs'];
function mark(sourcePath: string, construct: string, disposition: 'review-required' | 'unsupported', all: ContentLedgerLedgerUnsupported, local: string[], evidenceText: string | null = null): void {
  local.push(construct);
  if (!all.some((item) => item.sourcePath === sourcePath && item.construct === construct)) all.push({ sourcePath, construct, disposition, evidenceText });
}

type RelationshipMap = Map<string, { target: string; external: boolean; type: string | null; ambiguous?: boolean }>;
type ArchiveEntries = Map<string, { buffer: Buffer }>;
const HYPERLINK_RELATIONSHIP_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
const IMAGE_RELATIONSHIP_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';

function describeMedia(relationshipId: string, sourcePart: string, text: string, styleName: string | null, rels: RelationshipMap, entries: ArchiveEntries): ContentLedgerMedia {
  const relationship = rels.get(relationshipId);
  const target = relationship && relationship.type === IMAGE_RELATIONSHIP_TYPE && !relationship.external && !relationship.ambiguous ? resolvePartTarget(sourcePart, relationship.target) : null;
  const asset = target ? entries.get(target) : undefined;
  const extension = target?.split('.').pop()?.toLowerCase() ?? null;
  const contentType = extension === 'png' ? 'image/png' : extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : extension === 'gif' ? 'image/gif' : extension === 'tif' || extension === 'tiff' ? 'image/tiff' : null;
  const hasCaption = styleName?.toLowerCase().includes('caption') || /^(?:şekil|görsel|fotoğraf|figure|fig\.)\s*\d+/iu.test(text.trim());
  return { relationshipId, target, sha256: asset ? digest(asset.buffer) : null, byteLength: asset?.buffer.length ?? null, contentType, captionText: hasCaption ? text : null };
}

function getTableText(table: ContentLedgerTable): string {
  return table.rows.map((row) => row.cells.map((cell) => cell.text).join('\t')).join('\n');
}

function tableParagraphs(table: ContentLedgerTable): ContentLedgerParagraph[] {
  return table.rows.flatMap((row) => row.cells.flatMap((cell) => cell.contents.flatMap((content) =>
    content.kind === 'paragraph' ? [content.paragraph] : tableParagraphs(content.table)
  )));
}

function parseTable(node: XmlNode, prefix: string, rels: RelationshipMap, entries: ArchiveEntries, unsupported: ContentLedgerLedgerUnsupported): ContentLedgerTable {
  const rows: ContentLedgerTable['rows'] = [];
  const localUnsupported: string[] = [];
  let rowIndex = 0;
  for (const row of children(node).filter((item) => is(item, 'tr'))) {
    const cells: ContentLedgerCell[] = []; let cellIndex = 0;
    for (const cell of children(row).filter((item) => is(item, 'tc'))) {
      const paragraphs: ContentLedgerCell['paragraphs'] = []; const nestedTables: ContentLedgerTable[] = [];
      const contents: ContentLedgerCell['contents'] = [];
      for (const item of children(cell)) {
        if ('#text' in item) {
          const directText = String(item['#text'] ?? '');
          if (directText.trim()) mark(`${prefix}/tr[${rowIndex}]/tc[${cellIndex}]`, 'table-cell-child-unsupported:#text', 'unsupported', unsupported, localUnsupported, directText);
        } else if (is(item, 'p')) {
          const pPath = `${prefix}/tr[${rowIndex}]/tc[${cellIndex}]/p[${paragraphs.length}]`;
          const pId = `cell-${digest(pPath).slice(0, 12)}`;
          const p = parseParagraph(item, pId, pPath, rels, unsupported);
          const media = p.mediaIds.map((relationshipId) => describeMedia(relationshipId, 'word/document.xml', p.text, p.styleName, rels, entries));
          for (const asset of media) if (!asset.target || !asset.sha256) mark(pPath, `media-target-unresolved:${asset.relationshipId}`, 'review-required', unsupported, p.unsupported);
          const paragraph: ContentLedgerParagraph = {
            sourceOrder: paragraphs.length, sourcePath: pPath, styleName: p.styleName, text: p.text, runs: p.runs,
            hyperlinks: p.hyperlinks, fieldReferences: p.fieldReferences, noteReferences: p.noteReferences, media,
            revisions: p.revisions.map((revision) => ({ ...revision, sourcePath: pPath })),
            unsupportedConstructs: [...new Set(p.unsupported)],
          };
          paragraphs.push(paragraph); contents.push({ kind: 'paragraph', sourceOrder: contents.length, paragraph });
          localUnsupported.push(...p.unsupported);
        } else if (is(item, 'tbl')) {
          const nested = parseTable(item, `${prefix}/tr[${rowIndex}]/tc[${cellIndex}]/tbl[${nestedTables.length}]`, rels, entries, unsupported);
          nestedTables.push(nested); contents.push({ kind: 'table', sourceOrder: contents.length, table: nested });
          localUnsupported.push(...nested.unsupportedConstructs);
        } else if (is(item, 'tcPr')) {
          for (const property of children(item)) {
            const propertyPath = `${prefix}/tr[${rowIndex}]/tc[${cellIndex}]`;
            if (is(property, 'gridSpan') || is(property, 'vMerge') || is(property, 'hMerge')) {
              const construct = `merged-or-spanned-table-cell:${tag(property)}`;
              mark(propertyPath, construct, 'unsupported', unsupported, localUnsupported);
            } else if (!('#text' in property) && tag(property)) {
              mark(propertyPath, `table-cell-property-review:${tag(property)}`, 'review-required', unsupported, localUnsupported);
            }
          }
        } else {
          const childTag = tag(item) ?? 'unknown';
          const childPath = `${prefix}/tr[${rowIndex}]/tc[${cellIndex}]`;
          mark(childPath, `table-cell-child-unsupported:${childTag}`, 'unsupported', unsupported, localUnsupported, collectText(children(item)) || null);
        }
      }
      const cellText = contents.map((content) => content.kind === 'paragraph' ? content.paragraph.text : getTableText(content.table)).join('\n');
      cells.push({ sourceOrder: cellIndex++, text: cellText, paragraphs, nestedTables, contents });
    }
    rows.push({ sourceOrder: rowIndex++, cells });
  }
  const uniqueUnsupported = [...new Set(localUnsupported)];
  return { rows, classification: uniqueUnsupported.some((construct) => /(?:^|:)(object|oMath|oMathPara|sdt|AlternateContent|complex-field-instruction|simple-field-instruction-missing)$/.test(construct) || construct.startsWith('merged-or-spanned-table-cell:') || construct.startsWith('table-cell-child-unsupported:')) ? 'unsupported' : 'review-required', unsupportedConstructs: uniqueUnsupported };
}

function parseNotes(entries: ArchiveEntries, partPath: 'word/footnotes.xml' | 'word/endnotes.xml', kind: 'footnote' | 'endnote', unsupported: ContentLedgerLedgerUnsupported): DocxContentLedger['notes'] {
  const entry = entries.get(partPath); if (!entry) return [];
  const output: DocxContentLedger['notes'] = []; const tree = parser.parse(entry.buffer.toString('utf8')) as XmlNode[];
  for (const root of tree) for (const note of children(root)) {
    if (!is(note, kind)) continue;
    const id = attr(note, 'id'); if (!id || ['0', '-1'].includes(id) || attr(note, 'type')?.includes('Separator')) continue;
    const text: string[] = []; const runs: ContentLedgerRun[] = []; const hyperlinks: ContentLedgerNote['hyperlinks'] = [];
    const fieldReferences: ContentLedgerFieldReference[] = [];
    const noteReferences: ContentLedgerNote['noteReferences'] = []; const media: ContentLedgerMedia[] = [];
    const revisions: ContentLedgerBlockRevision[] = []; const unsupportedConstructs: string[] = [];
    const rels = parseRelationships(entries, partPath);
    for (const p of children(note).filter((item) => is(item, 'p'))) {
      const sourcePath = `${partPath}/${kind}[${id}]/p[${text.length}]`;
      const parsed = parseParagraph(p, `${kind}-${id}-p-${text.length}`, sourcePath, rels, unsupported);
      text.push(parsed.text); runs.push(...parsed.runs); hyperlinks.push(...parsed.hyperlinks); fieldReferences.push(...parsed.fieldReferences); noteReferences.push(...parsed.noteReferences);
      for (const relationshipId of parsed.mediaIds) {
        const asset = describeMedia(relationshipId, partPath, parsed.text, parsed.styleName, rels, entries);
        media.push(asset);
        if (!asset.target || !asset.sha256) mark(sourcePath, `media-target-unresolved:${relationshipId}`, 'review-required', unsupported, parsed.unsupported);
      }
      revisions.push(...parsed.revisions.map((revision) => ({ ...revision, sourcePath })));
      unsupportedConstructs.push(...parsed.unsupported);
    }
    output.push({ kind, id, text: text.join('\n'), referencedBy: [], runs, hyperlinks, fieldReferences, noteReferences, media, revisions, unsupportedConstructs: [...new Set(unsupportedConstructs)] });
  }
  return output;
}

export interface PreUnpackedDocxArchive {
  readonly entries: ReadonlyMap<string, { readonly buffer: Buffer }>;
  readonly sourceBytesSha256: string;
  readonly byteLength: number;
  readonly parsedDocumentXml?: readonly XmlNode[];
}

/**
 * Internal pre-unpacked entry point for callers (such as `compileDocxFidelity`)
 * that have already validated the DOCX ZIP archive, run `assertXmlSafeNoEntities`
 * across all `.xml`/`.rels` entries, and optionally parsed `word/document.xml`.
 */
export function buildDocxContentLedgerFromEntries(
  archive: PreUnpackedDocxArchive,
  options: ContentLedgerOptions = {}
): DocxContentLedger {
  const entries = archive.entries as ArchiveEntries;
  const partPath = 'word/document.xml';
  if (!entries.has(partPath)) throw new Error('Invalid DOCX: word/document.xml is missing.');
  const rels = parseRelationships(entries, partPath);
  const document = (archive.parsedDocumentXml ??
    (parser.parse(entries.get(partPath)!.buffer.toString('utf8')) as XmlNode[])) as XmlNode[];
  let body: XmlNode | undefined;
  for (const root of document) for (const child of children(root)) if (is(child, 'body')) body = child;
  if (!body) throw new Error('Invalid DOCX: w:body is missing.');
  const unsupported: ContentLedgerLedgerUnsupported = []; const blocks: ContentLedgerBlock[] = []; const textIdentityBlocks: string[] = [];
  let order = 0;
  for (const item of children(body)) {
    if ('#text' in item || is(item, 'sectPr')) continue;
    if (!is(item, 'p') && !is(item, 'tbl')) {
      const sourcePath = `${partPath}/body/${tag(item) ?? 'unknown'}[${order}]`;
      const construct = tag(item) ?? 'unknown'; const evidenceText = collectText(children(item)) || null;
      textIdentityBlocks.push(collectAcceptedText(children(item)));
      mark(sourcePath, construct, 'unsupported', unsupported, [], evidenceText);
      blocks.push({ id: `docx:block:${order}:${digest(`${sourcePath}\0${construct}\0${evidenceText ?? ''}`).slice(0, 16)}`, sourcePart: partPath, sourcePath, sourceOrder: order++, kind: 'paragraph', styleName: null, text: evidenceText ?? '', runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [], table: null, media: [], revisions: [], classification: 'unsupported', unsupportedConstructs: [construct] });
      continue;
    }
    const sourcePath = `${partPath}/body/${is(item, 'p') ? 'p' : 'tbl'}[${order}]`;
    const blockKind = is(item, 'p') ? 'paragraph' : 'table';
    const parsed = blockKind === 'paragraph' ? parseParagraph(item, `pending-${order}`, sourcePath, rels, unsupported) : null;
    const table = blockKind === 'table' ? parseTable(item, sourcePath, rels, entries, unsupported) : null;
    const tableText = table ? getTableText(table) : '';
    const text = parsed?.text ?? tableText;
    textIdentityBlocks.push(text);
    const id = `docx:block:${order}:${digest(`${sourcePath}\0${text}`).slice(0, 16)}`;
    if (parsed) parsed.runs = parsed.runs.map((run) => ({ ...run, id: `${id}:run-${run.sourceOrder}:${digest(run.text).slice(0, 12)}` }));
    const localUnsupported = parsed?.unsupported ?? [];
    if (table) localUnsupported.push('table-layout-requires-review', ...table.unsupportedConstructs);
    const directMedia = (parsed?.mediaIds ?? []).map((relationshipId) => describeMedia(relationshipId, partPath, parsed!.text, parsed!.styleName, rels, entries));
    for (const asset of directMedia) if (!asset.target || !asset.sha256) mark(sourcePath, `media-target-unresolved:${asset.relationshipId}`, 'review-required', unsupported, localUnsupported);
    const nestedParagraphs = table ? tableParagraphs(table) : [];
    const media = [...directMedia, ...nestedParagraphs.flatMap((paragraph) => paragraph.media)];
    const hyperlinks = [...(parsed?.hyperlinks ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.hyperlinks)];
    const fieldReferences = [...(parsed?.fieldReferences ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.fieldReferences ?? [])];
    const noteReferences = [...(parsed?.noteReferences ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.noteReferences)];
    const revisions = [...(parsed?.revisions.map((revision) => ({ ...revision, sourcePath })) ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.revisions)];
    const classification = table?.classification === 'unsupported' || localUnsupported.some((value) => /(?:^|:)(object|oMath|oMathPara|sdt|AlternateContent|complex-field-instruction|simple-field-instruction-missing)$/.test(value))
      ? 'unsupported' : localUnsupported.length > 0 || media.length > 0 || parsed?.revisions.length || parsed?.noteReferences.length || parsed?.hyperlinks.length || table
        ? 'review-required' : 'supported-text';
    const block: ContentLedgerBlock = {
      id, sourcePart: partPath, sourcePath, sourceOrder: order, kind: blockKind, styleName: parsed?.styleName ?? null,
      text, runs: parsed?.runs ?? [], hyperlinks, fieldReferences, noteReferences, table, media,
      revisions, classification, unsupportedConstructs: [...new Set(localUnsupported)],
    };
    blocks.push(block); order++;
  }
  const notes = [
    ...parseNotes(entries, 'word/footnotes.xml', 'footnote', unsupported),
    ...parseNotes(entries, 'word/endnotes.xml', 'endnote', unsupported),
  ];
  const notesByKey = new Map<string, ContentLedgerNote>();
  for (const note of notes) {
    const key = `${note.kind}:${note.id}`;
    if (!notesByKey.has(key)) notesByKey.set(key, note);
  }
  for (const block of blocks) for (const ref of block.noteReferences) {
    const note = notesByKey.get(`${ref.kind}:${ref.noteId}`);
    if (note && !note.referencedBy.includes(block.id)) note.referencedBy.push(block.id);
    if (!note) mark(block.sourcePath, `missing-${ref.kind}:${ref.noteId}`, 'review-required', unsupported, block.unsupportedConstructs);
  }
  for (const note of notes) if (note.referencedBy.length === 0) {
    const sourcePath = `word/${note.kind === 'footnote' ? 'footnotes' : 'endnotes'}.xml/${note.kind}[${note.id}]`;
    if (!note.unsupportedConstructs.includes('unlinked-note')) note.unsupportedConstructs.push('unlinked-note');
    mark(sourcePath, 'unlinked-note', 'review-required', unsupported, note.unsupportedConstructs);
  }
  // Headers, footers, comments, glossary/custom parts and similar Word XML parts
  // are not placement blocks, but any text they contain must remain explicitly visible.
  const modeledParts = new Set(['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml']);
  for (const [name, entry] of [...entries.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (!name.startsWith('word/') || !name.endsWith('.xml') || modeledParts.has(name)) continue;
    const partTree = parser.parse(entry.buffer.toString('utf8')) as XmlNode[];
    const evidenceText = collectText(partTree);
    if (!evidenceText) continue;
    textIdentityBlocks.push(collectAcceptedText(partTree));
    const sourcePath = `${name}/unmodeled-text`;
    mark(sourcePath, 'unmodeled-package-part', 'unsupported', unsupported, [], evidenceText);
    blocks.push({ id: `docx:block:${blocks.length}:${digest(`${sourcePath}\0${evidenceText}`).slice(0, 16)}`, sourcePart: name, sourcePath, sourceOrder: blocks.length, kind: 'paragraph', styleName: null, text: evidenceText, runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [], table: null, media: [], revisions: [], classification: 'unsupported', unsupportedConstructs: ['unmodeled-package-part'] });
  }
  // Hash the ordered accepted text stream and note prose with JSON boundaries; deleted
  // revision text is kept in the representation fingerprint and policy evidence.
  const sourceTextSha256 = digest(JSON.stringify({ blocks: textIdentityBlocks, notes: notes.map((note) => [note.kind, note.id, note.text]) }));
  const normalization: DocxContentLedger['normalization'] = {
    unicode: 'none', lineEndings: 'w:br-and-w:cr-map-to-lf', paragraphSeparators: 'represented-by-block-boundaries',
    tabs: 'w:tab-maps-to-tab', offsetUnit: 'utf16-code-units-and-unicode-code-points',
    revisionView: 'accepted-insertions-included-deletions-excluded',
  };
  const representation = {
    version: 1, normalization, blocks, notes,
    unsupportedConstructs: unsupported,
  };
  const representationSha256 = digest(JSON.stringify(representation));
  return {
    format: 'folioweave-docx-content-ledger', version: 1,
    source: { articleId: options.articleId ?? null, fileId: options.sourceFileId ?? null, fileName: options.fileName ?? null, sha256: archive.sourceBytesSha256, byteLength: archive.byteLength },
    normalization,
    fingerprints: { sourceBytesSha256: archive.sourceBytesSha256, sourceTextSha256, representationSha256 },
    blocks, notes, unsupportedConstructs: unsupported,
    accounting: {
      blockCount: blocks.length,
      runCount: blocks.reduce((sum, block) => sum + block.runs.length + (block.table ? tableParagraphs(block.table).reduce((count, paragraph) => count + paragraph.runs.length, 0) : 0), 0) + notes.reduce((sum, note) => sum + note.runs.length, 0),
      topLevelRunCount: blocks.reduce((sum, block) => sum + block.runs.length, 0),
      tableRunCount: blocks.reduce((sum, block) => sum + (block.table ? tableParagraphs(block.table).reduce((count, paragraph) => count + paragraph.runs.length, 0) : 0), 0),
      noteRunCount: notes.reduce((sum, note) => sum + note.runs.length, 0),
      hyperlinkCount: blocks.reduce((sum, block) => sum + block.hyperlinks.length, 0) + notes.reduce((sum, note) => sum + note.hyperlinks.length, 0),
      noteReferenceCount: blocks.reduce((sum, block) => sum + block.noteReferences.length, 0) + notes.reduce((sum, note) => sum + note.noteReferences.length, 0),
      mediaReferenceCount: blocks.reduce((sum, block) => sum + block.media.length, 0) + notes.reduce((sum, note) => sum + note.media.length, 0),
      revisionCount: blocks.reduce((sum, block) => sum + block.revisions.length, 0) + notes.reduce((sum, note) => sum + note.revisions.length, 0),
      unsupportedConstructCount: unsupported.length,
      reviewRequiredBlocks: blocks.filter((block) => block.classification === 'review-required').length,
      unsupportedBlocks: blocks.filter((block) => block.classification === 'unsupported').length,
    },
  };
}

/** Extracts a source-ordered fidelity ledger without changing source bytes or legacy Composer projections. */
export async function buildDocxContentLedger(buffer: Buffer, options: ContentLedgerOptions = {}): Promise<DocxContentLedger> {
  const maxUncompressed = options.maxUncompressedBytes ?? 60 * 1024 * 1024;
  const limits: ZipSecurityLimits = {
    archiveLabel: 'DOCX', maxCompressedBytes: options.maxCompressedBytes ?? 25 * 1024 * 1024,
    maxUncompressedBytes: maxUncompressed,
    maxSingleEntryUncompressedBytes: options.maxSingleEntryUncompressedBytes ?? Math.min(maxUncompressed, 25 * 1024 * 1024),
    maxEntries: options.maxEntries ?? 1000, maxCompressionRatio: options.maxCompressionRatio ?? 120,
  };
  const { entries } = await loadAndValidateZipArchive(buffer, limits);
  if (!entries.has('word/document.xml')) throw new Error('Invalid DOCX: word/document.xml is missing.');
  for (const [name, entry] of entries) if (name.endsWith('.xml') || name.endsWith('.rels')) assertXmlSafeNoEntities(entry.buffer.toString('utf8'), name);
  return buildDocxContentLedgerFromEntries(
    {
      entries,
      sourceBytesSha256: digest(buffer),
      byteLength: buffer.length,
    },
    options
  );
}
