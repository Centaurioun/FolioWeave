import { createHash } from 'node:crypto';
import { parseDocxBuffer } from '../../../packages/docx-core/src/index.ts';
import { parseSafeDocxXml } from '../../../packages/docx-core/src/safe-xml-parser.ts';
import { getChildren, getTagName, type OrderedXmlNode } from '../../../packages/docx-core/src/ooxml-traversal.ts';
import type { DocxFidelityBlock } from '../../../packages/docx-core/src/compiler/ir-types.ts';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../../packages/idml-core/src/index.ts';
import { compileArticleForComposition } from '../compiled-manuscript-composition.ts';

export const DOCUMENT_XML_PATH = 'word/document.xml';
export const DOCX_ARCHIVE_LIMITS = {
  archiveLabel: 'DOCX' as const,
  maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 60 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1000,
  maxCompressionRatio: 120,
};

const WORD_MAIN_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const SHARED_STYLE_PARTS = [
  'word/styles.xml',
  'word/stylesWithEffects.xml',
  'word/theme/theme1.xml',
  'word/fontTable.xml',
];
const UNSAFE_STRUCTURAL_MARKUP =
  /<w:(?:bookmarkStart|bookmarkEnd|sectPrChange|numPr|fldChar|fldSimple|commentRangeStart|permStart|moveFrom|moveTo|ins|del|sdt)\b/;
const SAFE_PARAGRAPH_ELEMENTS = new Set([
  'w:pPr', 'w:pStyle', 'w:spacing', 'w:ind', 'w:jc', 'w:keepNext', 'w:keepLines',
  'w:widowControl', 'w:contextualSpacing', 'w:r', 'w:rPr', 'w:rStyle', 'w:b', 'w:i', 'w:u',
  'w:sz', 'w:szCs', 'w:lang', 'w:rFonts', 'w:color', 'w:kern', 'w:vertAlign', 'w:strike',
  'w:highlight', 'w:t', 'w:tab', 'w:br', 'w:cr', 'w:noProof',
]);

export interface RevisionPatch {
  start: number;
  end: number;
  content: string;
  position: number;
  beforeCount: number;
  afterCount: number;
  previous: string;
  replacement: string;
}

export interface ValidatedWordPackage {
  entries: Awaited<ReturnType<typeof loadAndValidateZipArchive>>['entries'];
  xml: string;
  nodes: OrderedXmlNode[];
  spans: RegExpExecArray[];
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function refuseManualWordRevision(): never {
  throw new Error('MANUAL_WORD_REVISION_REQUIRED');
}

function hasUnsafeArchiveEntries(
  entries: ValidatedWordPackage['entries'],
  decoded: Map<string, string>,
): boolean {
  if ([...entries.keys()].some((name) => /_xmlsignatures|vbaProject|activeX|embeddings\//i.test(name))) {
    return true;
  }
  return [...decoded].some(([name, content]) =>
    (name.endsWith('.rels') && /TargetMode\s*=\s*["']External/i.test(content)) ||
    (name === '[Content_Types].xml' && /macroEnabled/i.test(content)),
  );
}

export async function readAndValidateWordPackage(
  bytes: Buffer,
  expectedSha: string,
): Promise<ValidatedWordPackage> {
  if (sha256(bytes) !== expectedSha) refuseManualWordRevision();
  const { entries } = await loadAndValidateZipArchive(bytes, DOCX_ARCHIVE_LIMITS);
  const decoded = scanArchiveXmlEntries(entries);
  const xml = decoded.get(DOCUMENT_XML_PATH);
  if (!xml || entries.get(DOCUMENT_XML_PATH)?.buffer.toString('utf8') !== xml) refuseManualWordRevision();
  if (/<!|<\?(?!xml\s)|<w:p(?:\s[^<>]*)?\/>/i.test(xml) || hasUnsafeArchiveEntries(entries, decoded)) {
    refuseManualWordRevision();
  }
  const doc = parseSafeDocxXml<OrderedXmlNode[]>(xml, DOCUMENT_XML_PATH).filter((n) => getTagName(n) === 'w:document');
  if (doc.length !== 1 || doc[0][':@']?.['@_xmlns:w'] !== WORD_MAIN_NS) refuseManualWordRevision();
  const bodies = getChildren(doc[0]).filter((n) => getTagName(n) === 'w:body');
  if (bodies.length !== 1) refuseManualWordRevision();

  const children = getChildren(bodies[0]).filter((n) => !('#text' in n));
  const nodes = children.filter((n) => getTagName(n) === 'w:p');
  const hasUnexpectedBodyChild = children.some((n, i) =>
    getTagName(n) !== 'w:p' && !(getTagName(n) === 'w:sectPr' && i === children.length - 1),
  );
  if (hasUnexpectedBodyChild) refuseManualWordRevision();

  const spans = [...xml.matchAll(/<w:p(?:\s[^<>]*)?>([\s\S]*?)<\/w:p>/g)];
  if (spans.length !== nodes.length || spans.some((s) => /<w:p[\s>]/.test(s[1]))) {
    refuseManualWordRevision();
  }
  return { entries, xml, nodes, spans };
}

export function assertSimpleParagraphNode(node: OrderedXmlNode): void {
  for (const child of getChildren(node)) {
    if ('#text' in child) {
      if (getTagName(node) !== 'w:t' && String(child['#text']).trim()) refuseManualWordRevision();
      continue;
    }
    const tag = getTagName(child) ?? '';
    const hasUnsupportedAttr = Object.keys(child[':@'] ?? {}).some(
      (k) => !k.startsWith('@_w:') && k !== '@_xml:space',
    );
    if (!SAFE_PARAGRAPH_ELEMENTS.has(tag) || hasUnsupportedAttr) refuseManualWordRevision();
    assertSimpleParagraphNode(child);
  }
}

export function assertSharedStylePartsIdentical(
  baseEntries: ValidatedWordPackage['entries'],
  nextEntries: ValidatedWordPackage['entries'],
): void {
  for (const key of SHARED_STYLE_PARTS) {
    const a = baseEntries.get(key)?.buffer;
    const b = nextEntries.get(key)?.buffer;
    if (!a && !b) continue;
    if (!a || !b) refuseManualWordRevision();
    if (!a.equals(b)) refuseManualWordRevision();
  }
}

function assertEditableStructure(base: ValidatedWordPackage): void {
  const hasRestrictedXml =
    UNSAFE_STRUCTURAL_MARKUP.test(base.xml) ||
    [...base.entries.keys()].some((key) => /^word\/(?:comments|people)/i.test(key));
  if (hasRestrictedXml) refuseManualWordRevision();
}

export function buildCountMismatchPatch(params: {
  change: { originalStart: number; originalCount: number; revisedStart: number; revisedCount: number };
  base: ValidatedWordPackage;
  next: ValidatedWordPackage;
  oldBlocks: DocxFidelityBlock[];
  newBlocks: DocxFidelityBlock[];
  expected: DocxFidelityBlock[];
}): RevisionPatch {
  const { change, base, next, oldBlocks, newBlocks, expected } = params;
  const left = change.originalStart - 1;
  const right = change.revisedStart - 1;
  const oldEnd = left + change.originalCount;
  const newEnd = right + change.revisedCount;
  if (!base.spans.length) refuseManualWordRevision();
  if (left < 0 || right < 0) refuseManualWordRevision();
  if (oldEnd > oldBlocks.length || newEnd > newBlocks.length) {
    refuseManualWordRevision();
  }
  assertEditableStructure(base);

  const old = oldBlocks.slice(left, oldEnd);
  const incoming = newBlocks.slice(right, newEnd);
  if ([...old, ...incoming].some((block) => block.kind !== 'paragraph')) refuseManualWordRevision();
  for (const node of base.nodes.slice(left, oldEnd)) assertSimpleParagraphNode(node);
  for (const node of next.nodes.slice(right, newEnd)) assertSimpleParagraphNode(node);

  const tail = base.spans[base.spans.length - 1];
  const start = base.spans[left]?.index ?? (tail.index! + tail[0].length);
  const last = base.spans[oldEnd - 1];
  const end = change.originalCount ? last.index! + last[0].length : start;
  const content = next.spans.slice(right, newEnd).map((span, i) => {
    const prior = i < old.length ? base.spans[left + i][0] : null;
    const tag = prior ? prior.slice(0, prior.indexOf('>') + 1) : '<w:p>';
    return `${tag}${span[1]}</w:p>`;
  }).join('');

  expected.splice(left, old.length, ...incoming);
  return {
    start,
    end,
    content,
    position: left + 1,
    beforeCount: old.length,
    afterCount: incoming.length,
    previous: old.map((block) => block.text).join('\n'),
    replacement: incoming.map((block) => block.text).join('\n'),
  };
}

export function appendEqualCountPatches(params: {
  change: { originalStart: number; originalCount: number; revisedStart: number; revisedCount: number };
  base: ValidatedWordPackage;
  next: ValidatedWordPackage;
  oldBlocks: DocxFidelityBlock[];
  newBlocks: DocxFidelityBlock[];
  expected: DocxFidelityBlock[];
  patches: RevisionPatch[];
}): void {
  const { change, base, next, oldBlocks, newBlocks, expected, patches } = params;
  for (let i = 0; i < change.originalCount; i++) {
    const left = change.originalStart - 1 + i;
    const right = change.revisedStart - 1 + i;
    const old = base.spans[left];
    const replacement = next.spans[right];
    if (!old || !replacement) refuseManualWordRevision();
    if (oldBlocks[left]?.kind !== 'paragraph' || newBlocks[right]?.kind !== 'paragraph') {
      refuseManualWordRevision();
    }
    assertSimpleParagraphNode(base.nodes[left]);
    assertSimpleParagraphNode(next.nodes[right]);
    const start = old.index! + old[0].indexOf('>') + 1;
    patches.push({
      start,
      end: start + old[1].length,
      content: replacement[1],
      position: left + 1,
      beforeCount: 1,
      afterCount: 1,
      previous: oldBlocks[left].text,
      replacement: newBlocks[right].text,
    });
    expected[left] = newBlocks[right];
    if (patches.length > 100) refuseManualWordRevision();
  }
}

export function applyXmlPatches(baseXml: string, patches: RevisionPatch[]): string {
  patches.sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = 0;
  const parts: string[] = [];
  for (const patch of patches) {
    if (patch.start < cursor) refuseManualWordRevision();
    parts.push(baseXml.slice(cursor, patch.start), patch.content);
    cursor = patch.end;
  }
  parts.push(baseXml.slice(cursor));
  const modifiedXml = parts.join('');
  if (Buffer.byteLength(modifiedXml) > DOCX_ARCHIVE_LIMITS.maxSingleEntryUncompressedBytes) {
    refuseManualWordRevision();
  }
  return modifiedXml;
}

function paragraphBlocksMatch(actual: DocxFidelityBlock, prior: DocxFidelityBlock): boolean {
  if (actual.kind !== 'paragraph' || prior.kind !== 'paragraph') return false;
  if (actual.text !== prior.text || actual.styleName !== prior.styleName) return false;
  const actualRuns = JSON.stringify(actual.runs.map((r) => [r.text, r.formatting]));
  const priorRuns = JSON.stringify(prior.runs.map((r) => [r.text, r.formatting]));
  return actualRuns === priorRuns;
}

export async function verifyRebuiltRevisionPackage(params: {
  bytes: Buffer;
  baseEntries: ValidatedWordPackage['entries'];
  modifiedXml: string;
  expected: DocxFidelityBlock[];
}): Promise<void> {
  const { bytes, baseEntries, modifiedXml, expected } = params;
  const output = await readAndValidateWordPackage(bytes, sha256(bytes));
  if (output.entries.size !== baseEntries.size || output.xml !== modifiedXml) refuseManualWordRevision();
  for (const [name, entry] of baseEntries) {
    if (name !== DOCUMENT_XML_PATH && !output.entries.get(name)?.buffer.equals(entry.buffer)) {
      refuseManualWordRevision();
    }
  }
  const article = await parseDocxBuffer(bytes, {
    articleId: 'selective-revision',
    sourceFileId: 'word-copy',
    fileName: 'revision.docx',
    isSampleData: false,
  });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const actual = compiled.compilation.ir.blocks;
  if (actual.length !== expected.length || actual.some((block, i) => !paragraphBlocksMatch(block, expected[i]))) {
    refuseManualWordRevision();
  }
}
