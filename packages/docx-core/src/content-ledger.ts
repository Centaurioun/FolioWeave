import { parseDocxDocumentBody } from './document-body.ts';
import crypto from 'node:crypto';
import {
  loadAndValidateZipArchive,
  scanArchiveXmlEntries,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';
import type { DocxFidelityRunFormattingHints } from './compiler/ir-types.ts';
import { parseLedgerParagraph } from './content-ledger-paragraph.ts';
import { describeLedgerMedia, markLedgerConstruct } from './content-ledger-run-props.ts';
import { hasLedgerBlockContent } from './paragraph-projection.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';
import {
  collectAcceptedText,
  collectAllText,
  extractRawNotes,
  getChildren as children,
  getTagName as tag,
  isTag as is,
  isUnsupportedConstructFlag,
  parseRelationships,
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
  formattingHints?: DocxFidelityRunFormattingHints;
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
  altText?: string | null;
  objectTitle?: string | null;
  objectName?: string | null;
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
  media: ContentLedgerMedia[];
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

export interface ContentLedgerUnsupportedEntry {
  sourcePath: string;
  construct: string;
  disposition: 'review-required' | 'unsupported';
  evidenceText: string | null;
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
  unsupportedConstructs: ContentLedgerUnsupportedEntry[];
  accounting: { blockCount: number; emptyParagraphCount?: number; runCount: number; topLevelRunCount: number; tableRunCount: number; noteRunCount: number; hyperlinkCount: number; noteReferenceCount: number; mediaReferenceCount: number; revisionCount: number; unsupportedConstructCount: number; reviewRequiredBlocks: number; unsupportedBlocks: number };
}

function digest(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function getTableText(table: ContentLedgerTable): string {
  return table.rows.map((row) => row.cells.map((cell) => cell.text).join('\t')).join('\n');
}

function tableParagraphs(table: ContentLedgerTable): ContentLedgerParagraph[] {
  return table.rows.flatMap((row) =>
    row.cells.flatMap((cell) =>
      cell.contents.flatMap((content) =>
        content.kind === 'paragraph' ? [content.paragraph] : tableParagraphs(content.table),
      ),
    ),
  );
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
          : { kind: 'table', sourceOrder: item.sourceOrder, table: nestedTables[nestedIdx++]! },
      );
      const cellText = contents
        .map((content) => (content.kind === 'paragraph' ? content.paragraph.text : getTableText(content.table)))
        .join('\n');
      return { sourceOrder: cell.sourceOrder, text: cellText, paragraphs: cell.paragraphs, nestedTables, contents };
    }),
  }));
  return {
    rows,
    classification: traversed.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
    unsupportedConstructs: traversed.unsupportedFlags,
  };
}

function parseTable(input: {
  node: XmlNode;
  prefix: string;
  rels: RelationshipMap;
  entries: ArchiveEntries;
  unsupported: ContentLedgerUnsupportedEntry[];
}): ContentLedgerTable {
  const { node, prefix, rels, entries, unsupported } = input;
  const traversed = traverseTableNode<ContentLedgerParagraph>(node, prefix, {
    parseParagraph: (pNode, pPath, pIndex) => {
      const pId = `cell-${digest(pPath).slice(0, 12)}`;
      const p = parseLedgerParagraph(pNode, pId, pPath, rels, unsupported);
      const media = p.mediaIds.map((mediaRef) =>
        describeLedgerMedia({ mediaRef, sourcePart: 'word/document.xml', text: p.text, styleName: p.styleName, rels, entries }),
      );
      for (const asset of media) {
        if (!asset.target || !asset.sha256) {
          markLedgerConstruct(pPath, `media-target-unresolved:${asset.relationshipId}`, 'review-required', unsupported, p.unsupported);
        }
      }
      const paragraph: ContentLedgerParagraph = {
        sourceOrder: pIndex, sourcePath: pPath, styleName: p.styleName, text: p.text, runs: p.runs,
        hyperlinks: p.hyperlinks, fieldReferences: p.fieldReferences, noteReferences: p.noteReferences,
        media, revisions: p.revisions.map((revision) => ({ ...revision, sourcePath: pPath })),
        unsupportedConstructs: [...new Set(p.unsupported)],
      };
      return { paragraph, unsupportedFlags: p.unsupported, hasUnsupportedConstruct: p.unsupported.some(isUnsupportedConstructFlag) };
    },
    onIssue: (sourcePath, construct, disposition, evidenceText) => {
      markLedgerConstruct(sourcePath, construct, disposition, unsupported, [], evidenceText);
    },
  });
  return toLedgerTable(traversed);
}

function parseNotes(input: {
  entries: ArchiveEntries;
  partPath: 'word/footnotes.xml' | 'word/endnotes.xml';
  kind: 'footnote' | 'endnote';
  unsupported: ContentLedgerUnsupportedEntry[];
  decodedXmlEntries?: ReadonlyMap<string, string>;
}): DocxContentLedger['notes'] {
  const { entries, partPath, kind, unsupported, decodedXmlEntries } = input;
  const output: DocxContentLedger['notes'] = [];
  for (const rawNote of extractRawNotes(entries, partPath, kind, decodedXmlEntries)) {
    const text: string[] = [];
    const runs: ContentLedgerRun[] = [];
    const hyperlinks: ContentLedgerNote['hyperlinks'] = [];
    const fieldReferences: ContentLedgerFieldReference[] = [];
    const noteReferences: ContentLedgerNote['noteReferences'] = [];
    const media: ContentLedgerMedia[] = [];
    const revisions: ContentLedgerBlockRevision[] = [];
    const unsupportedConstructs: string[] = [];

    for (const p of rawNote.paragraphs) {
      const sourcePath = `${partPath}/${kind}[${rawNote.id}]/p[${text.length}]`;
      const parsed = parseLedgerParagraph(p, `${kind}-${rawNote.id}-p-${text.length}`, sourcePath, rawNote.rels, unsupported);
      text.push(parsed.text);
      runs.push(...parsed.runs);
      hyperlinks.push(...parsed.hyperlinks);
      fieldReferences.push(...parsed.fieldReferences);
      noteReferences.push(...parsed.noteReferences);
      for (const mediaRef of parsed.mediaIds) {
        const asset = describeLedgerMedia({ mediaRef, sourcePart: partPath, text: parsed.text, styleName: parsed.styleName, rels: rawNote.rels, entries });
        media.push(asset);
        if (!asset.target || !asset.sha256) {
          markLedgerConstruct(sourcePath, `media-target-unresolved:${mediaRef.relationshipId}`, 'review-required', unsupported, parsed.unsupported);
        }
      }
      revisions.push(...parsed.revisions.map((revision) => ({ ...revision, sourcePath })));
      unsupportedConstructs.push(...parsed.unsupported);
    }
    output.push({
      kind, id: rawNote.id, text: text.join('\n'), referencedBy: [], runs, hyperlinks,
      fieldReferences, noteReferences, media, revisions, unsupportedConstructs: [...new Set(unsupportedConstructs)],
    });
  }
  return output;
}

export interface PreUnpackedDocxArchive {
  readonly entries: ReadonlyMap<string, { readonly buffer: Buffer }>;
  readonly sourceBytesSha256: string;
  readonly byteLength: number;
  readonly parsedDocumentXml?: readonly XmlNode[];
  readonly decodedXmlEntries?: ReadonlyMap<string, string>;
}

function findDocumentBody(document: readonly XmlNode[]): XmlNode | undefined {
  for (const root of document) {
    for (const child of children(root)) {
      if (is(child, 'body')) return child;
    }
  }
  return undefined;
}

function buildUnsupportedTopLevelBlock(input: {
  item: XmlNode;
  partPath: string;
  order: number;
  unsupported: ContentLedgerUnsupportedEntry[];
  textIdentityBlocks: string[];
}): ContentLedgerBlock {
  const { item, partPath, order, unsupported, textIdentityBlocks } = input;
  const construct = tag(item) ?? 'unknown';
  const sourcePath = `${partPath}/body/${construct}[${order}]`;
  const evidenceText = collectAllText(children(item)) || null;
  textIdentityBlocks.push(collectAcceptedText(children(item)));
  markLedgerConstruct(sourcePath, construct, 'unsupported', unsupported, [], evidenceText);
  return {
    id: `docx:block:${order}:${digest(`${sourcePath}\0${construct}\0${evidenceText ?? ''}`).slice(0, 16)}`,
    sourcePart: partPath, sourcePath, sourceOrder: order, kind: 'paragraph', styleName: null,
    text: evidenceText ?? '', runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [],
    table: null, media: [], revisions: [], classification: 'unsupported', unsupportedConstructs: [construct],
  };
}

function resolveBlockClassification(params: {
  table: ContentLedgerTable | null;
  localUnsupported: string[];
  media: ContentLedgerMedia[];
  revisions: ContentLedgerBlockRevision[];
  noteReferences: ContentLedgerBlock['noteReferences'];
  hyperlinks: ContentLedgerBlock['hyperlinks'];
}): ContentLedgerBlock['classification'] {
  const { table, localUnsupported, media, revisions, noteReferences, hyperlinks } = params;
  if (table?.classification === 'unsupported' || localUnsupported.some(isUnsupportedConstructFlag)) {
    return 'unsupported';
  }
  const hasReviewFeature =
    localUnsupported.length > 0 || media.length > 0 || revisions.length > 0 ||
    noteReferences.length > 0 || hyperlinks.length > 0 || Boolean(table);
  return hasReviewFeature ? 'review-required' : 'supported-text';
}

interface BodyBlockInput {
  item: XmlNode;
  partPath: string;
  order: number;
  rels: RelationshipMap;
  entries: ArchiveEntries;
  unsupported: ContentLedgerUnsupportedEntry[];
  textIdentityBlocks: string[];
}

function collectDirectBlockMedia(input: {
  parsed: ReturnType<typeof parseLedgerParagraph> | null;
  partPath: string;
  sourcePath: string;
  rels: RelationshipMap;
  entries: ArchiveEntries;
  unsupported: ContentLedgerUnsupportedEntry[];
  localUnsupported: string[];
}): ContentLedgerMedia[] {
  const { parsed, partPath, sourcePath, rels, entries, unsupported, localUnsupported } = input;
  const directMedia = (parsed?.mediaIds ?? []).map((mediaRef) =>
    describeLedgerMedia({ mediaRef, sourcePart: partPath, text: parsed!.text, styleName: parsed!.styleName, rels, entries }),
  );
  for (const asset of directMedia) {
    if (!asset.target || !asset.sha256) {
      markLedgerConstruct(sourcePath, `media-target-unresolved:${asset.relationshipId}`, 'review-required', unsupported, localUnsupported);
    }
  }
  return directMedia;
}

function buildBodyContentBlock(input: BodyBlockInput): ContentLedgerBlock {
  const { item, partPath, order, rels, entries, unsupported, textIdentityBlocks } = input;
  const isParagraph = is(item, 'p');
  const sourcePath = `${partPath}/body/${isParagraph ? 'p' : 'tbl'}[${order}]`;
  const parsed = isParagraph ? parseLedgerParagraph(item, `pending-${order}`, sourcePath, rels, unsupported) : null;
  const table = isParagraph ? null : parseTable({ node: item, prefix: sourcePath, rels, entries, unsupported });
  const text = parsed?.text ?? (table ? getTableText(table) : '');
  textIdentityBlocks.push(text);
  const id = `docx:block:${order}:${digest(`${sourcePath}\0${text}`).slice(0, 16)}`;
  if (parsed) {
    parsed.runs = parsed.runs.map((run) => ({ ...run, id: `${id}:run-${run.sourceOrder}:${digest(run.text).slice(0, 12)}` }));
  }
  const localUnsupported = parsed?.unsupported ?? [];
  if (table) localUnsupported.push('table-layout-requires-review', ...table.unsupportedConstructs);
  const directMedia = collectDirectBlockMedia({ parsed, partPath, sourcePath, rels, entries, unsupported, localUnsupported });
  const nestedParagraphs = table ? tableParagraphs(table) : [];
  const media = [...directMedia, ...nestedParagraphs.flatMap((p) => p.media)];
  const hyperlinks = [...(parsed?.hyperlinks ?? []), ...nestedParagraphs.flatMap((p) => p.hyperlinks)];
  const fieldReferences = [...(parsed?.fieldReferences ?? []), ...nestedParagraphs.flatMap((p) => p.fieldReferences ?? [])];
  const noteReferences = [...(parsed?.noteReferences ?? []), ...nestedParagraphs.flatMap((p) => p.noteReferences)];
  const revisions = [
    ...(parsed?.revisions.map((r) => ({ ...r, sourcePath })) ?? []),
    ...nestedParagraphs.flatMap((p) => p.revisions),
  ];
  const classification = resolveBlockClassification({ table, localUnsupported, media, revisions, noteReferences, hyperlinks });
  return {
    id, sourcePart: partPath, sourcePath, sourceOrder: order, kind: isParagraph ? 'paragraph' : 'table',
    styleName: parsed?.styleName ?? null, text, runs: parsed?.runs ?? [], hyperlinks, fieldReferences,
    noteReferences, table, media, revisions, classification, unsupportedConstructs: [...new Set(localUnsupported)],
  };
}

function linkNotesToBlocks(
  blocks: ContentLedgerBlock[],
  notes: ContentLedgerNote[],
  unsupported: ContentLedgerUnsupportedEntry[],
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
      if (!note) markLedgerConstruct(block.sourcePath, `missing-${ref.kind}:${ref.noteId}`, 'review-required', unsupported, block.unsupportedConstructs);
    }
  }
  for (const note of notes) {
    if (note.referencedBy.length > 0) continue;
    const sourcePath = `word/${note.kind === 'footnote' ? 'footnotes' : 'endnotes'}.xml/${note.kind}[${note.id}]`;
    if (!note.unsupportedConstructs.includes('unlinked-note')) note.unsupportedConstructs.push('unlinked-note');
    markLedgerConstruct(sourcePath, 'unlinked-note', 'review-required', unsupported, note.unsupportedConstructs);
  }
}

const MODELED_WORD_PARTS = new Set(['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml']);

function appendUnmodeledWordParts(
  entries: ArchiveEntries,
  blocks: ContentLedgerBlock[],
  textIdentityBlocks: string[],
  unsupported: ContentLedgerUnsupportedEntry[],
  decodedXmlEntries?: ReadonlyMap<string, string>,
): void {
  const sortedEntries = [...entries.entries()].sort(([left], [right]) => left.localeCompare(right));
  for (const [name, entry] of sortedEntries) {
    if (!name.startsWith('word/') || !name.toLowerCase().endsWith('.xml') || MODELED_WORD_PARTS.has(name)) continue;
    const prevalidatedPartXml = decodedXmlEntries?.get(name);
    const partTree =
      prevalidatedPartXml !== undefined
        ? parseSafeDocxXml<XmlNode[]>(prevalidatedPartXml, name, { prevalidated: true })
        : parseSafeDocxXml<XmlNode[]>(entry.buffer, name);
    const evidenceText = collectAllText(partTree);
    if (!evidenceText) continue;
    textIdentityBlocks.push(collectAcceptedText(partTree));
    const sourcePath = `${name}/unmodeled-text`;
    markLedgerConstruct(sourcePath, 'unmodeled-package-part', 'unsupported', unsupported, [], evidenceText);
    blocks.push({
      id: `docx:block:${blocks.length}:${digest(`${sourcePath}\0${evidenceText}`).slice(0, 16)}`,
      sourcePart: name, sourcePath, sourceOrder: blocks.length, kind: 'paragraph', styleName: null,
      text: evidenceText, runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [],
      table: null, media: [], revisions: [], classification: 'unsupported', unsupportedConstructs: ['unmodeled-package-part'],
    });
  }
}

function computeLedgerAccounting(
  blocks: readonly ContentLedgerBlock[],
  notes: readonly ContentLedgerNote[],
  unsupported: ContentLedgerUnsupportedEntry[],
): DocxContentLedger['accounting'] {
  const topLevelRunCount = blocks.reduce((sum, block) => sum + block.runs.length, 0);
  const tableRunCount = blocks.reduce(
    (sum, block) => sum + (block.table ? tableParagraphs(block.table).reduce((c, p) => c + p.runs.length, 0) : 0),
    0,
  );
  const noteRunCount = notes.reduce((sum, note) => sum + note.runs.length, 0);
  return {
    blockCount: blocks.length,
    emptyParagraphCount: blocks.filter((block) => block.kind === 'paragraph' && !hasLedgerBlockContent(block)).length,
    runCount: topLevelRunCount + tableRunCount + noteRunCount,
    topLevelRunCount,
    tableRunCount,
    noteRunCount,
    hyperlinkCount: blocks.reduce((sum, b) => sum + b.hyperlinks.length, 0) + notes.reduce((sum, n) => sum + n.hyperlinks.length, 0),
    noteReferenceCount: blocks.reduce((sum, b) => sum + b.noteReferences.length, 0) + notes.reduce((sum, n) => sum + n.noteReferences.length, 0),
    mediaReferenceCount: blocks.reduce((sum, b) => sum + b.media.length, 0) + notes.reduce((sum, n) => sum + n.media.length, 0),
    revisionCount: blocks.reduce((sum, b) => sum + b.revisions.length, 0) + notes.reduce((sum, n) => sum + n.revisions.length, 0),
    unsupportedConstructCount: unsupported.length,
    reviewRequiredBlocks: blocks.filter((b) => b.classification === 'review-required').length,
    unsupportedBlocks: blocks.filter((b) => b.classification === 'unsupported').length,
  };
}

/**
 * Internal pre-unpacked entry point for callers (such as `compileDocxFidelity`)
 * that have already validated the DOCX ZIP archive, run `scanArchiveXmlEntries`
 * across all `.xml`/`.rels` entries, and optionally parsed `word/document.xml`
 * via `parseSafeDocxXml`.
 */
export function buildDocxContentLedgerFromEntries(
  archive: PreUnpackedDocxArchive,
  options: ContentLedgerOptions = {}
): DocxContentLedger {
  const entries = archive.entries as ArchiveEntries;
  const decodedXmlEntries = archive.decodedXmlEntries;
  const partPath = 'word/document.xml';
  if (!entries.has(partPath)) throw new Error('Invalid DOCX: word/document.xml is missing.');
  const rels = parseRelationships(entries, partPath, decodedXmlEntries);
  const document = (archive.parsedDocumentXml ??
    parseDocxDocumentBody(decodedXmlEntries ?? scanArchiveXmlEntries(entries), {
      prevalidated: true,
    })) as XmlNode[];
  const body = findDocumentBody(document);
  if (!body) throw new Error('Invalid DOCX: w:body is missing.');
  const unsupported: ContentLedgerUnsupportedEntry[] = [];
  const blocks: ContentLedgerBlock[] = [];
  const textIdentityBlocks: string[] = [];
  let order = 0;
  for (const item of children(body)) {
    if ('#text' in item || is(item, 'sectPr')) continue;
    if (!is(item, 'p') && !is(item, 'tbl')) {
      blocks.push(buildUnsupportedTopLevelBlock({ item, partPath, order: order++, unsupported, textIdentityBlocks }));
      continue;
    }
    blocks.push(buildBodyContentBlock({ item, partPath, order: order++, rels, entries, unsupported, textIdentityBlocks }));
  }
  const notes = [
    ...parseNotes({ entries, partPath: 'word/footnotes.xml', kind: 'footnote', unsupported, decodedXmlEntries }),
    ...parseNotes({ entries, partPath: 'word/endnotes.xml', kind: 'endnote', unsupported, decodedXmlEntries }),
  ];
  linkNotesToBlocks(blocks, notes, unsupported);
  appendUnmodeledWordParts(entries, blocks, textIdentityBlocks, unsupported, decodedXmlEntries);
  const sourceTextSha256 = digest(JSON.stringify({ blocks: textIdentityBlocks, notes: notes.map((note) => [note.kind, note.id, note.text]) }));
  const normalization: DocxContentLedger['normalization'] = {
    unicode: 'none', lineEndings: 'w:br-and-w:cr-map-to-lf', paragraphSeparators: 'represented-by-block-boundaries',
    tabs: 'w:tab-maps-to-tab', offsetUnit: 'utf16-code-units-and-unicode-code-points',
    revisionView: 'accepted-insertions-included-deletions-excluded',
  };
  const representationSha256 = digest(JSON.stringify({ version: 1, normalization, blocks, notes, unsupportedConstructs: unsupported }));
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
  const decodedXmlEntries = scanArchiveXmlEntries(entries);
  const parsedDocumentXml = parseDocxDocumentBody(decodedXmlEntries, { prevalidated: true });
  return buildDocxContentLedgerFromEntries(
    { entries, parsedDocumentXml, sourceBytesSha256: digest(buffer), byteLength: buffer.length, decodedXmlEntries },
    options,
  );
}
