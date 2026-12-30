import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { parseDocxBuffer } from '../../packages/docx-core/src/index.ts';
import { parseSafeDocxXml } from '../../packages/docx-core/src/safe-xml-parser.ts';
import { getChildren, getTagName, type OrderedXmlNode } from '../../packages/docx-core/src/ooxml-traversal.ts';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../packages/idml-core/src/index.ts';
import { compareManuscripts } from './manuscript-revisions.ts';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';
import type { DocxFidelityBlock } from '../../packages/docx-core/src/compiler/ir-types.ts';

const source = z.object({ fileId: ProposalId, sourceSha256: ProposalHash }).strict();
export const SelectiveRevision = z.object({
  projectId: ProposalId, original: source, revised: source,
  ranges: z.array(z.number().int().min(0).max(1000000)).min(1).max(100),
  approvedDigest: ProposalHash.optional(),
}).strict();
const path = 'word/document.xml';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const limits = { archiveLabel: 'DOCX' as const, maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 60 * 1024 * 1024, maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1000, maxCompressionRatio: 120 };
function refuse(): never { throw new Error('MANUAL_WORD_REVISION_REQUIRED'); }

async function readPackage(bytes: Buffer, expected: string) {
  if (sha(bytes) !== expected) refuse();
  const { entries } = await loadAndValidateZipArchive(bytes, limits);
  const decoded = scanArchiveXmlEntries(entries);
  const xml = decoded.get(path);
  if (!xml || entries.get(path)?.buffer.toString('utf8') !== xml ||
      /<!|<\?(?!xml\s)|<w:p(?:\s[^<>]*)?\/>/i.test(xml) ||
      [...entries.keys()].some(name => /_xmlsignatures|vbaProject|activeX|embeddings\//i.test(name)) ||
      [...decoded].some(([name, content]) => (name.endsWith('.rels') && /TargetMode\s*=\s*["']External/i.test(content)) ||
        (name === '[Content_Types].xml' && /macroEnabled/i.test(content)))) refuse();
  const doc = parseSafeDocxXml<OrderedXmlNode[]>(xml, path).filter(n => getTagName(n) === 'w:document');
  if (doc.length !== 1 || doc[0][':@']?.['@_xmlns:w'] !== 'http://schemas.openxmlformats.org/wordprocessingml/2006/main') refuse();
  const bodies = getChildren(doc[0]).filter(n => getTagName(n) === 'w:body');
  if (bodies.length !== 1) refuse();
  const children = getChildren(bodies[0]).filter(n => !('#text' in n));
  const nodes = children.filter(n => getTagName(n) === 'w:p');
  if (children.some((n, i) => getTagName(n) !== 'w:p' && !(getTagName(n) === 'w:sectPr' && i === children.length - 1))) refuse();
  const spans = [...xml.matchAll(/<w:p(?:\s[^<>]*)?>([\s\S]*?)<\/w:p>/g)];
  if (spans.length !== nodes.length || spans.some(s => /<w:p[\s>]/.test(s[1]))) refuse();
  return { entries, xml, nodes, spans };
}

const safeElements = new Set(['w:pPr','w:pStyle','w:spacing','w:ind','w:jc','w:keepNext','w:keepLines',
  'w:widowControl','w:contextualSpacing','w:r','w:rPr','w:rStyle','w:b','w:i','w:u','w:sz','w:szCs','w:lang',
  'w:rFonts','w:color','w:kern','w:vertAlign','w:strike','w:highlight','w:t','w:tab','w:br','w:cr','w:noProof']);
function simpleParagraph(node: OrderedXmlNode) {
  for (const child of getChildren(node)) {
    if ('#text' in child) {
      if (getTagName(node) !== 'w:t' && String(child['#text']).trim()) refuse();
      continue;
    }
    if (!safeElements.has(getTagName(child) ?? '') ||
        Object.keys(child[':@'] ?? {}).some(k => !k.startsWith('@_w:') && k !== '@_xml:space')) refuse();
    simpleParagraph(child);
  }
}

export async function selectiveWordRevision(repo: ProjectRepository, input: z.infer<typeof SelectiveRevision>) {
  const { projectId, original, revised, ranges } = input;
  if (new Set(ranges).size !== ranges.length || original.sourceSha256 === revised.sourceSha256 ||
      repo.getProject(projectId)?.isSampleData !== false) refuse();
  let oldBlocks: DocxFidelityBlock[] = [], newBlocks: DocxFidelityBlock[] = [];
  const diff = await compareManuscripts(repo, projectId, original, revised, (a, b) => { oldBlocks = a; newBlocks = b; });
  const first = repo.getFileBuffer(original.fileId), second = repo.getFileBuffer(revised.fileId);
  if (!first || !second || diff.summary.needsObjectReview || diff.summary.noteRecordsDiffer ||
      diff.summary.media.added || diff.summary.media.removed || diff.summary.media.unresolved) refuse();
  const base = await readPackage(first, original.sourceSha256);
  const next = await readPackage(second, revised.sourceSha256);
  if (oldBlocks.length !== base.nodes.length || newBlocks.length !== next.nodes.length) refuse();
  for (const key of ['word/styles.xml', 'word/stylesWithEffects.xml', 'word/theme/theme1.xml', 'word/fontTable.xml']) {
    const a = base.entries.get(key)?.buffer, b = next.entries.get(key)?.buffer;
    if ((a || b) && (!a || !b || !a.equals(b))) refuse();
  }
  const expected = [...oldBlocks];
  const patches = [];
  let affected = 0;
  for (const index of [...ranges].sort((a, b) => b - a)) {
    const change = diff.changes[index];
    if (!change || !(change.originalCount || change.revisedCount)) refuse();
    affected += Math.max(change.originalCount, change.revisedCount);
    if (affected > 100) refuse();
    if (change.originalCount !== change.revisedCount) {
      const left = change.originalStart - 1, right = change.revisedStart - 1;
      const oldEnd = left + change.originalCount, newEnd = right + change.revisedCount;
      if (left < 0 || right < 0 || oldEnd > oldBlocks.length || newEnd > newBlocks.length || !base.spans.length) refuse();
      if (/<w:(?:bookmarkStart|bookmarkEnd|sectPrChange|numPr|fldChar|fldSimple|commentRangeStart|permStart|moveFrom|moveTo|ins|del|sdt)\b/.test(base.xml) ||
          [...base.entries.keys()].some(key => /^word\/(?:comments|people)/i.test(key))) refuse();
      const old = oldBlocks.slice(left, oldEnd), incoming = newBlocks.slice(right, newEnd);
      if ([...old, ...incoming].some(block => block.kind !== 'paragraph')) refuse();
      for (const node of base.nodes.slice(left, oldEnd)) simpleParagraph(node);
      for (const node of next.nodes.slice(right, newEnd)) simpleParagraph(node);
      const tail = base.spans[base.spans.length - 1];
      const start = base.spans[left]?.index ?? (tail.index! + tail[0].length);
      const last = base.spans[oldEnd - 1];
      const end = change.originalCount ? last.index! + last[0].length : start;
      const content = next.spans.slice(right, newEnd).map((span, i) => {
        const prior = i < old.length ? base.spans[left + i][0] : null;
        const tag = prior ? prior.slice(0, prior.indexOf('>') + 1) : '<w:p>';
        return tag + span[1] + '</w:p>';
      }).join('');
      patches.push({ start, end, content, position: left + 1,
        beforeCount: old.length, afterCount: incoming.length,
        previous: old.map(block => block.text).join('\n'), replacement: incoming.map(block => block.text).join('\n') });
      expected.splice(left, old.length, ...incoming);
      continue;
    }
    for (let i = 0; i < change.originalCount; i++) {
      const left = change.originalStart - 1 + i, right = change.revisedStart - 1 + i;
      const old = base.spans[left], replacement = next.spans[right];
      if (!old || !replacement || oldBlocks[left]?.kind !== 'paragraph' || newBlocks[right]?.kind !== 'paragraph') refuse();
      simpleParagraph(base.nodes[left]);
      simpleParagraph(next.nodes[right]);
      const start = old.index! + old[0].indexOf('>') + 1;
      patches.push({ start, end: start + old[1].length, content: replacement[1], position: left + 1,
        beforeCount: 1, afterCount: 1, previous: oldBlocks[left].text, replacement: newBlocks[right].text });
      expected[left] = newBlocks[right];
      if (patches.length > 100) refuse();
    }
  }
  if (!expected.length) refuse();
  patches.sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = 0;
  const parts = [];
  for (const patch of patches) {
    if (patch.start < cursor) refuse();
    parts.push(base.xml.slice(cursor, patch.start), patch.content);
    cursor = patch.end;
  }
  parts.push(base.xml.slice(cursor));
  const modifiedXml = parts.join('');
  if (Buffer.byteLength(modifiedXml) > limits.maxSingleEntryUncompressedBytes) refuse();
  const digest = sha(JSON.stringify([projectId, original, revised, ranges, sha(modifiedXml)]));
  if (!input.approvedDigest) {
    const excerpts = patches.map(({ position, beforeCount, afterCount, previous, replacement }) => ({ position, beforeCount, afterCount, previous, replacement }));
    if (Buffer.byteLength(JSON.stringify(excerpts)) > 256 * 1024) refuse();
    return { kind: 'preview' as const, digest, excerpts };
  }
  if (input.approvedDigest !== digest) refuse();
  const zip = new JSZip();
  for (const [name, entry] of base.entries) zip.file(name, name === path ? modifiedXml : entry.buffer,
    { date: new Date('2000-01-01T00:00:00Z'), createFolders: false });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const output = await readPackage(bytes, sha(bytes));
  if (output.entries.size !== base.entries.size || output.xml !== modifiedXml) refuse();
  for (const [name, entry] of base.entries) if (name !== path && !output.entries.get(name)?.buffer.equals(entry.buffer)) refuse();
  const article = await parseDocxBuffer(bytes, { articleId: 'selective-revision', sourceFileId: 'word-copy',
    fileName: 'revision.docx', isSampleData: false });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const actual = compiled.compilation.ir.blocks;
  if (actual.length !== expected.length || actual.some((block, i) => {
    const prior = expected[i];
    if (block.kind !== 'paragraph' || prior.kind !== 'paragraph') return true;
    return block.text !== prior.text || block.styleName !== prior.styleName ||
      JSON.stringify(block.runs.map(r => [r.text, r.formatting])) !== JSON.stringify(prior.runs.map(r => [r.text, r.formatting]));
  })) refuse();
  return { kind: 'copy' as const, bytes, sha256: sha(bytes), validationStatus: 'structural' as const };
}
