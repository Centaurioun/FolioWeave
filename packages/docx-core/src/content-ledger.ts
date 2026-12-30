import crypto from 'node:crypto';
import {
  DEFAULT_MAX_XML_DEPTH,
  loadAndValidateZipArchive,
  scanArchiveXmlEntries,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';
import { hasLedgerBlockContent } from './paragraph-projection.ts';
import { classifyParagraphProperty, classifyRunProperty } from './ooxml-property-policy.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';
import {
  collectAcceptedText,
  collectAllText,
  extractDirectText,
  extractRawNotes,
  extractSpecialInlineToken,
  getAttr as attr,
  getChildren as children,
  getTagName as tag,
  HYPERLINK_RELATIONSHIP_TYPE,
  IMAGE_RELATIONSHIP_TYPE,
  isTag as is,
  isTogglePropertyOn as isOn,
  isUnsupportedConstructFlag,
  parseRelationships,
  resolvePartTarget,
  selectAlternateContentBranch,
  traverseTableNode,
  type ArchiveEntries,
  type OrderedXmlNode as XmlNode,
  type RelationshipMap,
  type TraversedTable,
} from './ooxml-traversal.ts';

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
  accounting: { blockCount: number; emptyParagraphCount?: number; runCount: number; topLevelRunCount: number; tableRunCount: number; noteRunCount: number; hyperlinkCount: number; noteReferenceCount: number; mediaReferenceCount: number; revisionCount: number; unsupportedConstructCount: number; reviewRequiredBlocks: number; unsupportedBlocks: number };
}

function digest(value: string | Buffer): string { return crypto.createHash('sha256').update(value).digest('hex'); }
function getTextElement(node: XmlNode): string { return extractDirectText(children(node)); }

interface ParagraphResult { text: string; runs: ContentLedgerRun[]; hyperlinks: ContentLedgerBlock['hyperlinks']; fieldReferences: ContentLedgerFieldReference[]; noteReferences: ContentLedgerBlock['noteReferences']; mediaIds: string[]; revisions: Array<Omit<ContentLedgerBlockRevision, 'sourcePath'>>; unsupported: string[]; styleName: string | null }

function inspectParagraphMarkRunProperties(
  rPrNode: XmlNode,
  sourcePath: string,
  unsupportedAll: ContentLedgerLedgerUnsupported,
  localUnsupported: string[],
): void {
  for (const prop of children(rPrNode)) {
    if ('#text' in prop) continue;
    const decision = classifyRunProperty(prop, 'paragraph-default');
    if (decision.kind === 'review-required') {
      mark(sourcePath, decision.ledgerConstruct, 'review-required', unsupportedAll, localUnsupported);
    }
  }
}

function applyParagraphProperties(
  pPrNode: XmlNode,
  out: ParagraphResult,
  sourcePath: string,
  unsupportedAll: ContentLedgerLedgerUnsupported,
): void {
  for (const prop of children(pPrNode)) {
    if ('#text' in prop) continue;
    const decision = classifyParagraphProperty(prop);
    if (decision.kind === 'paragraph-style') out.styleName = attr(prop, 'val');
    else if (decision.kind === 'alignment' || decision.kind === 'benign') continue;
    else if (decision.kind === 'default-run-properties') {
      inspectParagraphMarkRunProperties(prop, sourcePath, unsupportedAll, out.unsupported);
    } else {
      mark(sourcePath, decision.ledgerConstruct, 'review-required', unsupportedAll, out.unsupported);
    }
  }
}

function applyRunProperties(
  runNode: XmlNode,
  baseStyle: InlineStyle,
  sourcePath: string,
  unsupportedAll: ContentLedgerLedgerUnsupported,
  localUnsupported: string[],
): InlineStyle {
  const runStyle: InlineStyle = { ...baseStyle };
  const explicitOffToggles: string[] = [];
  for (const item of children(runNode)) {
    if (!is(item, 'rPr')) continue;
    for (const prop of children(item)) {
      if ('#text' in prop) continue;
      const decision = classifyRunProperty(prop, 'run');
      if (decision.kind === 'bold') {
        runStyle.bold = isOn(prop);
        if (!runStyle.bold) explicitOffToggles.push('bold');
      } else if (decision.kind === 'italic') {
        runStyle.italic = isOn(prop);
        if (!runStyle.italic) explicitOffToggles.push('italic');
      } else if (decision.kind === 'underline') {
        runStyle.underline = isOn(prop);
        if (!runStyle.underline) explicitOffToggles.push('underline');
      } else if (decision.kind === 'character-style') {
        runStyle.characterStyle = attr(prop, 'val');
      } else if (decision.kind === 'benign') {
        continue;
      } else {
        mark(sourcePath, decision.ledgerConstruct, 'review-required', unsupportedAll, localUnsupported);
      }
    }
  }
  if (explicitOffToggles.length > 0) {
    mark(
      sourcePath,
      `run-formatting-explicit-off-toggle:${[...new Set(explicitOffToggles)].sort().join(',')}`,
      'review-required',
      unsupportedAll,
      localUnsupported,
    );
  }
  return runStyle;
}

function collectDeletedRevisionText(items: XmlNode[], delDepth: number, revText: string[]): void {
  if (delDepth > DEFAULT_MAX_XML_DEPTH) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: OOXML silinen metin geçişi maksimum derinlik sınırını aştı (${delDepth} > ${DEFAULT_MAX_XML_DEPTH}).`
    );
  }
  for (const item of items) {
    if (is(item, 'delText') || is(item, 't')) revText.push(getTextElement(item));
    else collectDeletedRevisionText(children(item), delDepth + 1, revText);
  }
}

function collectDrawingBlipIds(items: XmlNode[], blipDepth: number, mediaIds: string[]): void {
  if (blipDepth > DEFAULT_MAX_XML_DEPTH) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: OOXML görsel geçişi maksimum derinlik sınırını aştı (${blipDepth} > ${DEFAULT_MAX_XML_DEPTH}).`
    );
  }
  for (const item of items) {
    if (is(item, 'blip')) {
      const rid = attr(item, 'embed');
      if (rid) mediaIds.push(rid);
    } else {
      collectDrawingBlipIds(children(item), blipDepth + 1, mediaIds);
    }
  }
}

function resolveHyperlinkTarget(rid: string | null, rels: RelationshipMap): { target: string | null; issueConstruct: string | null } {
  const relationship = rid ? rels.get(rid) : undefined;
  const target =
    relationship && relationship.type === HYPERLINK_RELATIONSHIP_TYPE && !relationship.ambiguous
      ? (relationship.external ? relationship.target : resolvePartTarget('word/document.xml', relationship.target))
      : null;
  if (target) return { target, issueConstruct: null };
  const issueConstruct = relationship?.ambiguous
    ? 'hyperlink-relationship-ambiguous'
    : relationship && relationship.type !== HYPERLINK_RELATIONSHIP_TYPE
      ? 'hyperlink-relationship-type-mismatch'
      : 'hyperlink-target-unresolved';
  return { target: null, issueConstruct };
}

function parseParagraph(node: XmlNode, blockId: string, sourcePath: string, rels: RelationshipMap, unsupportedAll: ContentLedgerLedgerUnsupported): ParagraphResult {
  const out: ParagraphResult = { text: '', runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [], mediaIds: [], revisions: [], unsupported: [], styleName: null };
  let runOrder = 0;
  let codePointCursor = 0;
  const pushText = (value: string, style: InlineStyle, revision: ContentLedgerRun['revision'], hyperlinkTarget: string | null) => {
    if (!value) return;
    const startUtf16 = out.text.length;
    const startCodePoint = codePointCursor;
    out.text += value;
    const endUtf16 = out.text.length;
    codePointCursor += Array.from(value).length;
    const endCodePoint = codePointCursor;
    out.runs.push({ id: '', sourceOrder: -1, text: value, startUtf16, endUtf16, startCodePoint, endCodePoint, formatting: { ...style }, revision, hyperlinkTarget });
  };
  const walk = (nodes: XmlNode[], style: InlineStyle, revision: ContentLedgerRun['revision'], hyperlinkTarget: string | null, depth = 0): void => {
    if (depth > DEFAULT_MAX_XML_DEPTH) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_DEPTH: OOXML içerik defteri paragraf geçişi maksimum derinlik sınırını aştı (${depth} > ${DEFAULT_MAX_XML_DEPTH}).`
      );
    }
    for (const child of nodes) {
      if ('#text' in child) continue;
      if (is(child, 'pPr')) {
        applyParagraphProperties(child, out, sourcePath, unsupportedAll);
        continue;
      }
      if (is(child, 'rPr')) {
        // Formatting is read inside a run, never as visible text.
        continue;
      }
      if (is(child, 'r')) {
        const runStyle = applyRunProperties(child, style, sourcePath, unsupportedAll, out.unsupported);
        const segmentStart = out.runs.length;
        walk(children(child), runStyle, revision, hyperlinkTarget, depth + 1);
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
        continue;
      }
      if (is(child, 't') || is(child, 'delText')) {
        const value = getTextElement(child);
        if (is(child, 'delText')) {
          out.revisions.push({ kind: 'deletion', revisionId: null, author: null, date: null, text: value, startUtf16: null, endUtf16: null });
          mark(sourcePath, 'tracked-deletion', 'review-required', unsupportedAll, out.unsupported);
        } else {
          pushText(value, style, revision, hyperlinkTarget);
        }
        continue;
      }
      const specialToken = extractSpecialInlineToken(child);
      if (specialToken) {
        if (specialToken.text) pushText(specialToken.text, style, revision, hyperlinkTarget);
        if (specialToken.flag && specialToken.disposition) {
          mark(sourcePath, specialToken.flag, specialToken.disposition, unsupportedAll, out.unsupported);
        }
        continue;
      }
      if (is(child, 'lastRenderedPageBreak')) {
        mark(sourcePath, 'rendered-page-break-hint', 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'footnoteReference') || is(child, 'endnoteReference')) {
        const noteKind = is(child, 'endnoteReference') ? 'endnote' : 'footnote';
        const noteId = attr(child, 'id');
        if (noteId) out.noteReferences.push({ kind: noteKind, noteId, startUtf16: out.text.length, endUtf16: out.text.length, sourcePath });
        mark(sourcePath, `${noteKind}-reference`, 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'hyperlink')) {
        const rid = attr(child, 'id');
        const { target, issueConstruct } = resolveHyperlinkTarget(rid, rels);
        const begin = out.text.length;
        walk(children(child), style, revision, target, depth + 1);
        out.hyperlinks.push({ relationshipId: rid, target, displayText: out.text.slice(begin), startUtf16: begin, endUtf16: out.text.length, sourcePath });
        if (issueConstruct) mark(sourcePath, issueConstruct, 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'ins') || is(child, 'del') || is(child, 'moveTo') || is(child, 'moveFrom')) {
        const kind = is(child, 'ins') || is(child, 'moveTo') ? 'insertion' : 'deletion';
        const begin = out.text.length;
        const revText: string[] = [];
        if (kind === 'insertion') walk(children(child), style, 'accepted-insertion', hyperlinkTarget, depth + 1);
        else collectDeletedRevisionText(children(child), depth + 1, revText);
        out.revisions.push({ kind, revisionId: attr(child, 'id'), author: attr(child, 'author'), date: attr(child, 'date'), text: kind === 'insertion' ? out.text.slice(begin) : revText.join(''), startUtf16: kind === 'insertion' ? begin : null, endUtf16: kind === 'insertion' ? out.text.length : null });
        mark(sourcePath, `tracked-${kind}`, 'review-required', unsupportedAll, out.unsupported);
      } else if (is(child, 'drawing') || is(child, 'pict')) {
        collectDrawingBlipIds(children(child), depth + 1, out.mediaIds);
        mark(sourcePath, 'embedded-image-reference', 'review-required', unsupportedAll, out.unsupported, collectAllText(children(child)) || null);
      } else if (is(child, 'fldSimple')) {
        const startUtf16 = out.text.length;
        const startCodePoint = codePointCursor;
        walk(children(child), style, revision, hyperlinkTarget, depth + 1);
        const cachedResult = out.text.slice(startUtf16);
        const instruction = attr(child, 'instr');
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
        const evidenceNodes = ambiguousAlternative
          ? selectAlternateContentBranch(children(child)).children
          : children(child);
        mark(sourcePath, construct, 'unsupported', unsupportedAll, out.unsupported, collectAllText(evidenceNodes) || null);
        if (!ambiguousAlternative) walk(children(child), style, revision, hyperlinkTarget, depth + 1);
      } else if (is(child, 'instrText')) {
        mark(sourcePath, 'complex-field-instruction', 'unsupported', unsupportedAll, out.unsupported);
      } else if (children(child).length) {
        walk(children(child), style, revision, hyperlinkTarget, depth + 1);
      } else {
        mark(sourcePath, `unhandled-word-element:${tag(child) ?? 'unknown'}`, 'review-required', unsupportedAll, out.unsupported);
      }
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

function toLedgerTable(traversed: TraversedTable<ContentLedgerParagraph>): ContentLedgerTable {
  const rows: ContentLedgerTable['rows'] = traversed.rows.map((row) => ({
    sourceOrder: row.sourceOrder,
    cells: row.cells.map((cell) => {
      const nestedTables = cell.nestedTables.map(toLedgerTable);
      let nestedIdx = 0;
      const contents: ContentLedgerCell['contents'] = cell.contents.map((item) =>
        item.kind === 'paragraph'
          ? { kind: 'paragraph', sourceOrder: item.sourceOrder, paragraph: item.paragraph }
          : { kind: 'table', sourceOrder: item.sourceOrder, table: nestedTables[nestedIdx++]! }
      );
      const cellText = contents
        .map((content) => (content.kind === 'paragraph' ? content.paragraph.text : getTableText(content.table)))
        .join('\n');
      return {
        sourceOrder: cell.sourceOrder,
        text: cellText,
        paragraphs: cell.paragraphs,
        nestedTables,
        contents,
      };
    }),
  }));
  return {
    rows,
    classification: traversed.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
    unsupportedConstructs: traversed.unsupportedFlags,
  };
}

function parseTable(node: XmlNode, prefix: string, rels: RelationshipMap, entries: ArchiveEntries, unsupported: ContentLedgerLedgerUnsupported): ContentLedgerTable {
  const traversed = traverseTableNode<ContentLedgerParagraph>(node, prefix, {
    parseParagraph: (pNode, pPath, pIndex) => {
      const pId = `cell-${digest(pPath).slice(0, 12)}`;
      const p = parseParagraph(pNode, pId, pPath, rels, unsupported);
      const media = p.mediaIds.map((relationshipId) => describeMedia(relationshipId, 'word/document.xml', p.text, p.styleName, rels, entries));
      for (const asset of media) if (!asset.target || !asset.sha256) mark(pPath, `media-target-unresolved:${asset.relationshipId}`, 'review-required', unsupported, p.unsupported);
      const paragraph: ContentLedgerParagraph = {
        sourceOrder: pIndex,
        sourcePath: pPath,
        styleName: p.styleName,
        text: p.text,
        runs: p.runs,
        hyperlinks: p.hyperlinks,
        fieldReferences: p.fieldReferences,
        noteReferences: p.noteReferences,
        media,
        revisions: p.revisions.map((revision) => ({ ...revision, sourcePath: pPath })),
        unsupportedConstructs: [...new Set(p.unsupported)],
      };
      return {
        paragraph,
        unsupportedFlags: p.unsupported,
        hasUnsupportedConstruct: p.unsupported.some(isUnsupportedConstructFlag),
      };
    },
    onIssue: (sourcePath, construct, disposition, evidenceText) => {
      mark(sourcePath, construct, disposition, unsupported, [], evidenceText);
    },
  });
  return toLedgerTable(traversed);
}

function parseNotes(entries: ArchiveEntries, partPath: 'word/footnotes.xml' | 'word/endnotes.xml', kind: 'footnote' | 'endnote', unsupported: ContentLedgerLedgerUnsupported): DocxContentLedger['notes'] {
  const rawNotes = extractRawNotes(entries, partPath, kind);
  const output: DocxContentLedger['notes'] = [];
  for (const rawNote of rawNotes) {
    const text: string[] = []; const runs: ContentLedgerRun[] = []; const hyperlinks: ContentLedgerNote['hyperlinks'] = [];
    const fieldReferences: ContentLedgerFieldReference[] = [];
    const noteReferences: ContentLedgerNote['noteReferences'] = []; const media: ContentLedgerMedia[] = [];
    const revisions: ContentLedgerBlockRevision[] = []; const unsupportedConstructs: string[] = [];
    for (const p of rawNote.paragraphs) {
      const sourcePath = `${partPath}/${kind}[${rawNote.id}]/p[${text.length}]`;
      const parsed = parseParagraph(p, `${kind}-${rawNote.id}-p-${text.length}`, sourcePath, rawNote.rels, unsupported);
      text.push(parsed.text); runs.push(...parsed.runs); hyperlinks.push(...parsed.hyperlinks); fieldReferences.push(...parsed.fieldReferences); noteReferences.push(...parsed.noteReferences);
      for (const relationshipId of parsed.mediaIds) {
        const asset = describeMedia(relationshipId, partPath, parsed.text, parsed.styleName, rawNote.rels, entries);
        media.push(asset);
        if (!asset.target || !asset.sha256) mark(sourcePath, `media-target-unresolved:${relationshipId}`, 'review-required', unsupported, parsed.unsupported);
      }
      revisions.push(...parsed.revisions.map((revision) => ({ ...revision, sourcePath })));
      unsupportedConstructs.push(...parsed.unsupported);
    }
    output.push({ kind, id: rawNote.id, text: text.join('\n'), referencedBy: [], runs, hyperlinks, fieldReferences, noteReferences, media, revisions, unsupportedConstructs: [...new Set(unsupportedConstructs)] });
  }
  return output;
}

export interface PreUnpackedDocxArchive {
  readonly entries: ReadonlyMap<string, { readonly buffer: Buffer }>;
  readonly sourceBytesSha256: string;
  readonly byteLength: number;
  readonly parsedDocumentXml?: readonly XmlNode[];
}

function findDocumentBody(document: readonly XmlNode[]): XmlNode | undefined {
  let body: XmlNode | undefined;
  for (const root of document) {
    for (const child of children(root)) {
      if (is(child, 'body')) body = child;
    }
  }
  return body;
}

function buildUnsupportedTopLevelBlock(
  item: XmlNode,
  partPath: string,
  order: number,
  unsupported: ContentLedgerLedgerUnsupported,
  textIdentityBlocks: string[],
): ContentLedgerBlock {
  const construct = tag(item) ?? 'unknown';
  const sourcePath = `${partPath}/body/${construct}[${order}]`;
  const evidenceText = collectAllText(children(item)) || null;
  textIdentityBlocks.push(collectAcceptedText(children(item)));
  mark(sourcePath, construct, 'unsupported', unsupported, [], evidenceText);
  return {
    id: `docx:block:${order}:${digest(`${sourcePath}\0${construct}\0${evidenceText ?? ''}`).slice(0, 16)}`,
    sourcePart: partPath,
    sourcePath,
    sourceOrder: order,
    kind: 'paragraph',
    styleName: null,
    text: evidenceText ?? '',
    runs: [],
    hyperlinks: [],
    fieldReferences: [],
    noteReferences: [],
    table: null,
    media: [],
    revisions: [],
    classification: 'unsupported',
    unsupportedConstructs: [construct],
  };
}

function buildBodyContentBlock(
  item: XmlNode,
  partPath: string,
  order: number,
  rels: RelationshipMap,
  entries: ArchiveEntries,
  unsupported: ContentLedgerLedgerUnsupported,
  textIdentityBlocks: string[],
): ContentLedgerBlock {
  const isParagraph = is(item, 'p');
  const sourcePath = `${partPath}/body/${isParagraph ? 'p' : 'tbl'}[${order}]`;
  const blockKind: ContentLedgerBlock['kind'] = isParagraph ? 'paragraph' : 'table';
  const parsed = blockKind === 'paragraph' ? parseParagraph(item, `pending-${order}`, sourcePath, rels, unsupported) : null;
  const table = blockKind === 'table' ? parseTable(item, sourcePath, rels, entries, unsupported) : null;
  const tableText = table ? getTableText(table) : '';
  const text = parsed?.text ?? tableText;
  textIdentityBlocks.push(text);
  const id = `docx:block:${order}:${digest(`${sourcePath}\0${text}`).slice(0, 16)}`;
  if (parsed) {
    parsed.runs = parsed.runs.map((run) => ({ ...run, id: `${id}:run-${run.sourceOrder}:${digest(run.text).slice(0, 12)}` }));
  }
  const localUnsupported = parsed?.unsupported ?? [];
  if (table) localUnsupported.push('table-layout-requires-review', ...table.unsupportedConstructs);
  const directMedia = (parsed?.mediaIds ?? []).map((relationshipId) => describeMedia(relationshipId, partPath, parsed!.text, parsed!.styleName, rels, entries));
  for (const asset of directMedia) {
    if (!asset.target || !asset.sha256) mark(sourcePath, `media-target-unresolved:${asset.relationshipId}`, 'review-required', unsupported, localUnsupported);
  }
  const nestedParagraphs = table ? tableParagraphs(table) : [];
  const media = [...directMedia, ...nestedParagraphs.flatMap((paragraph) => paragraph.media)];
  const hyperlinks = [...(parsed?.hyperlinks ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.hyperlinks)];
  const fieldReferences = [...(parsed?.fieldReferences ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.fieldReferences ?? [])];
  const noteReferences = [...(parsed?.noteReferences ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.noteReferences)];
  const revisions = [...(parsed?.revisions.map((revision) => ({ ...revision, sourcePath })) ?? []), ...nestedParagraphs.flatMap((paragraph) => paragraph.revisions)];
  const classification = table?.classification === 'unsupported' || localUnsupported.some(isUnsupportedConstructFlag)
    ? 'unsupported'
    : localUnsupported.length > 0 || media.length > 0 || parsed?.revisions.length || parsed?.noteReferences.length || parsed?.hyperlinks.length || table
      ? 'review-required'
      : 'supported-text';
  return {
    id, sourcePart: partPath, sourcePath, sourceOrder: order, kind: blockKind, styleName: parsed?.styleName ?? null,
    text, runs: parsed?.runs ?? [], hyperlinks, fieldReferences, noteReferences, table, media,
    revisions, classification, unsupportedConstructs: [...new Set(localUnsupported)],
  };
}

function linkNotesToBlocks(
  blocks: ContentLedgerBlock[],
  notes: ContentLedgerNote[],
  unsupported: ContentLedgerLedgerUnsupported,
): void {
  const notesByKey = new Map<string, ContentLedgerNote>();
  for (const note of notes) {
    const key = `${note.kind}:${note.id}`;
    if (!notesByKey.has(key)) notesByKey.set(key, note);
  }
  for (const block of blocks) {
    for (const ref of block.noteReferences) {
      const note = notesByKey.get(`${ref.kind}:${ref.noteId}`);
      if (note && !note.referencedBy.includes(block.id)) note.referencedBy.push(block.id);
      if (!note) mark(block.sourcePath, `missing-${ref.kind}:${ref.noteId}`, 'review-required', unsupported, block.unsupportedConstructs);
    }
  }
  for (const note of notes) {
    if (note.referencedBy.length === 0) {
      const sourcePath = `word/${note.kind === 'footnote' ? 'footnotes' : 'endnotes'}.xml/${note.kind}[${note.id}]`;
      if (!note.unsupportedConstructs.includes('unlinked-note')) note.unsupportedConstructs.push('unlinked-note');
      mark(sourcePath, 'unlinked-note', 'review-required', unsupported, note.unsupportedConstructs);
    }
  }
}

function appendUnmodeledWordParts(
  entries: ArchiveEntries,
  blocks: ContentLedgerBlock[],
  textIdentityBlocks: string[],
  unsupported: ContentLedgerLedgerUnsupported,
): void {
  // Headers, footers, comments, glossary/custom parts and similar Word XML parts
  // are not placement blocks, but any text they contain must remain explicitly visible.
  const modeledParts = new Set(['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml']);
  for (const [name, entry] of [...entries.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (!name.startsWith('word/') || !name.toLowerCase().endsWith('.xml') || modeledParts.has(name)) continue;
    const partTree = parseSafeDocxXml<XmlNode[]>(entry.buffer, name);
    const evidenceText = collectAllText(partTree);
    if (!evidenceText) continue;
    textIdentityBlocks.push(collectAcceptedText(partTree));
    const sourcePath = `${name}/unmodeled-text`;
    mark(sourcePath, 'unmodeled-package-part', 'unsupported', unsupported, [], evidenceText);
    blocks.push({
      id: `docx:block:${blocks.length}:${digest(`${sourcePath}\0${evidenceText}`).slice(0, 16)}`,
      sourcePart: name,
      sourcePath,
      sourceOrder: blocks.length,
      kind: 'paragraph',
      styleName: null,
      text: evidenceText,
      runs: [],
      hyperlinks: [],
      fieldReferences: [],
      noteReferences: [],
      table: null,
      media: [],
      revisions: [],
      classification: 'unsupported',
      unsupportedConstructs: ['unmodeled-package-part'],
    });
  }
}

function computeLedgerAccounting(
  blocks: readonly ContentLedgerBlock[],
  notes: readonly ContentLedgerNote[],
  unsupported: ContentLedgerLedgerUnsupported,
): DocxContentLedger['accounting'] {
  const topLevelRunCount = blocks.reduce((sum, block) => sum + block.runs.length, 0);
  const tableRunCount = blocks.reduce((sum, block) => sum + (block.table ? tableParagraphs(block.table).reduce((count, paragraph) => count + paragraph.runs.length, 0) : 0), 0);
  const noteRunCount = notes.reduce((sum, note) => sum + note.runs.length, 0);
  return {
    blockCount: blocks.length,
    emptyParagraphCount: blocks.filter((block) => block.kind === 'paragraph' && !hasLedgerBlockContent(block)).length,
    runCount: topLevelRunCount + tableRunCount + noteRunCount,
    topLevelRunCount,
    tableRunCount,
    noteRunCount,
    hyperlinkCount: blocks.reduce((sum, block) => sum + block.hyperlinks.length, 0) + notes.reduce((sum, note) => sum + note.hyperlinks.length, 0),
    noteReferenceCount: blocks.reduce((sum, block) => sum + block.noteReferences.length, 0) + notes.reduce((sum, note) => sum + note.noteReferences.length, 0),
    mediaReferenceCount: blocks.reduce((sum, block) => sum + block.media.length, 0) + notes.reduce((sum, note) => sum + note.media.length, 0),
    revisionCount: blocks.reduce((sum, block) => sum + block.revisions.length, 0) + notes.reduce((sum, note) => sum + note.revisions.length, 0),
    unsupportedConstructCount: unsupported.length,
    reviewRequiredBlocks: blocks.filter((block) => block.classification === 'review-required').length,
    unsupportedBlocks: blocks.filter((block) => block.classification === 'unsupported').length,
  };
}

/**
 * Internal pre-unpacked entry point for callers (such as `compileDocxFidelity`)
 * that have already validated the DOCX ZIP archive, run `assertXmlSafeNoEntities`
 * across all `.xml`/`.rels` entries, and optionally parsed `word/document.xml`
 * via `parseSafeDocxXml`.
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
    parseSafeDocxXml<XmlNode[]>(entries.get(partPath)!.buffer, partPath)) as XmlNode[];
  const body = findDocumentBody(document);
  if (!body) throw new Error('Invalid DOCX: w:body is missing.');
  const unsupported: ContentLedgerLedgerUnsupported = [];
  const blocks: ContentLedgerBlock[] = [];
  const textIdentityBlocks: string[] = [];
  let order = 0;
  for (const item of children(body)) {
    if ('#text' in item || is(item, 'sectPr')) continue;
    if (!is(item, 'p') && !is(item, 'tbl')) {
      blocks.push(buildUnsupportedTopLevelBlock(item, partPath, order++, unsupported, textIdentityBlocks));
      continue;
    }
    blocks.push(buildBodyContentBlock(item, partPath, order++, rels, entries, unsupported, textIdentityBlocks));
  }
  const notes = [
    ...parseNotes(entries, 'word/footnotes.xml', 'footnote', unsupported),
    ...parseNotes(entries, 'word/endnotes.xml', 'endnote', unsupported),
  ];
  linkNotesToBlocks(blocks, notes, unsupported);
  appendUnmodeledWordParts(entries, blocks, textIdentityBlocks, unsupported);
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
    accounting: computeLedgerAccounting(blocks, notes, unsupported),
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
  scanArchiveXmlEntries(entries);
  return buildDocxContentLedgerFromEntries(
    {
      entries,
      sourceBytesSha256: digest(buffer),
      byteLength: buffer.length,
    },
    options
  );
}
