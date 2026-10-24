import crypto from 'node:crypto';
import JSZip from 'jszip';
import { inspectIdmlBuffer, loadAndValidateZipArchive, type ZipSecurityLimits } from '../index.ts';

/** Supported offline operation: replace all text in one simple active Story with plain text. */
export interface ComposeIdmlParagraph {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
}

export interface ComposeIdmlStoryRequest {
  source: Buffer;
  storyId: string;
  /** Legacy single-paragraph form; use paragraphs to retain explicit boundaries. */
  text?: string;
  paragraphs?: Array<string | ComposeIdmlParagraph>;
  /** Default mapping used by `text` and `paragraphs: string[]`; mapped paragraph objects carry their own style. */
  paragraphStyleId?: string;
  characterStyleId?: string;
}

export interface ComposeIdmlStoryResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryId: string;
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

export interface ComposeIdmlStoriesRequest {
  source: Buffer;
  replacements: Array<{ storyId: string; paragraphs: Array<string | ComposeIdmlParagraph>; paragraphStyleId?: string; characterStyleId?: string }>;
}

export interface ComposeIdmlStoriesResult extends Omit<ComposeIdmlStoryResult, 'changedStoryId'> {
  changedStoryIds: string[];
}

const zipLimits: ZipSecurityLimits = {
  archiveLabel: 'IDML', maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024, maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500, maxCompressionRatio: 120,
};
// ZIP timestamps have a two-second DOS resolution. Pin every entry to a stable,
// ZIP-valid epoch so retries of the same approved composition produce identical
// package bytes even when they run in a later process.
const deterministicZipDate = new Date('2000-01-01T00:00:00.000Z');

function sha256(value: Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function toIdmlText(value: string): string {
  // OOXML forced line breaks are extracted as LF; IDML represents an in-paragraph
  // line break as U+2028 and a tab as U+0009 inside Content.
  return value.replace(/\r\n?|\n/g, '\u2028');
}

/**
 * Replace exactly one simple Story's single Content node. The intentionally narrow lexical
 * subset retains all surrounding XML bytes and fails closed on markup or ambiguous content.
 */
function normalizeParagraphs(request: Pick<ComposeIdmlStoryRequest, 'text' | 'paragraphs' | 'paragraphStyleId' | 'characterStyleId'>): ComposeIdmlParagraph[] {
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
  if (request.text === undefined && request.paragraphs === undefined) throw new Error('Missing required Story composition input.');
  const inputParagraphs = request.paragraphs ?? [request.text!];
  if (!Array.isArray(inputParagraphs) || inputParagraphs.length === 0) throw new Error('Paragraphs must be a non-empty ordered array.');
  const paragraphs = inputParagraphs.map((item): ComposeIdmlParagraph => {
    if (typeof item === 'string') {
      if (!request.paragraphStyleId) throw new Error('paragraphStyleId is required when paragraphs are strings.');
      return { text: item, paragraphStyleId: request.paragraphStyleId, characterStyleId: request.characterStyleId };
    }
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.paragraphStyleId) throw new Error('Mapped paragraphs require text and paragraphStyleId.');
    return { ...item, characterStyleId: item.characterStyleId ?? request.characterStyleId };
  });
  if (paragraphs.some(({ text }) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))) throw new Error('Text contains XML-invalid control characters.');
  return paragraphs;
}

function rewriteStoryXml(sourceXml: string, paragraphs: ComposeIdmlParagraph[]): string {
  let xml = sourceXml;
  if (/<(?:Table|Footnote|Note|Br|HyperlinkTextSource|TextFrame|Rectangle|ContentType|TextVariable)\b/.test(xml) || /<!\[CDATA\[|<!--/.test(xml)) {
    throw new Error('Target Story uses unsupported or ambiguous XML structure; no edit was made.');
  }
  const storyTags = [...xml.matchAll(/<Story\b[^>]*>|<\/Story>/g)];
  if (storyTags.length !== 2 || !storyTags[0][0].startsWith('<Story') || storyTags[1][0] !== '</Story>') throw new Error('Target Story XML boundaries are ambiguous.');
  const bodyStart = storyTags[0].index! + storyTags[0][0].length;
  const bodyEnd = storyTags[1].index!;
  const storyBody = xml.slice(bodyStart, bodyEnd);
  const paragraphBlocks = [...storyBody.matchAll(/<ParagraphStyleRange\b[^>]*>[\s\S]*?<\/ParagraphStyleRange>/g)];
  if (paragraphBlocks.length === 0) throw new Error('Target Story contains no supported paragraph runs.');
  let betweenParagraphs = storyBody;
  for (const block of paragraphBlocks) betweenParagraphs = betweenParagraphs.replace(block[0], '');
  if (betweenParagraphs.trim() !== '') throw new Error('Target Story has non-paragraph direct children.');
  for (const paragraphBlock of paragraphBlocks) {
    const pBodyMatch = paragraphBlock[0].match(/^<ParagraphStyleRange\b[^>]*>([\s\S]*)<\/ParagraphStyleRange>$/);
    if (!pBodyMatch) throw new Error('Target Story paragraph structure is unsupported.');
    const pBody = pBodyMatch[1];
    const ranges = [...pBody.matchAll(/<CharacterStyleRange\b[^>]*>[\s\S]*?<\/CharacterStyleRange>/g)];
    if (!ranges.length) throw new Error('Target Story paragraph has no character runs.');
    let pRemainder = pBody;
    for (const range of ranges) {
      const innerMatch = range[0].match(/^<CharacterStyleRange\b[^>]*>([\s\S]*)<\/CharacterStyleRange>$/);
      if (!innerMatch) throw new Error('Target Story character range is malformed.');
      const contentNodes = [...innerMatch[1].matchAll(/<Content(?:\s[^>]*)?>([^<]*)<\/Content>/g)];
      if (contentNodes.length !== 1 || innerMatch[1].replace(contentNodes[0][0], '').trim() !== '') throw new Error('Target Story character range contains unsupported content.');
      const content = contentNodes[0][1];
      if (/[<&]/.test(content.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, ''))) throw new Error('Target Story content contains malformed XML text.');
      pRemainder = pRemainder.replace(range[0], '');
    }
    if (pRemainder.trim() !== '') throw new Error('Target Story paragraph has unsupported child markup.');
  }
  const replacement = paragraphs.map((paragraph) => {
    const characterStyleAttribute = paragraph.characterStyleId ? ` AppliedCharacterStyle="${escapeXml(paragraph.characterStyleId)}"` : '';
    return `<ParagraphStyleRange AppliedParagraphStyle="${escapeXml(paragraph.paragraphStyleId)}"><CharacterStyleRange${characterStyleAttribute}><Content>${escapeXml(toIdmlText(paragraph.text))}</Content></CharacterStyleRange></ParagraphStyleRange>`;
  }).join('');
  return xml.slice(0, bodyStart) + replacement + xml.slice(bodyEnd);
}

/** Validate and compose a set of active Stories from the same immutable source archive. */
export async function composeIdmlStories(request: ComposeIdmlStoriesRequest): Promise<ComposeIdmlStoriesResult> {
  if (!request || !Buffer.isBuffer(request.source) || !Array.isArray(request.replacements) || request.replacements.length === 0) throw new Error('At least one Story replacement is required.');
  const ids = request.replacements.map((item) => item?.storyId);
  if (ids.some((id) => typeof id !== 'string' || !id || id.includes('/') || id.includes('\\') || id.includes('\0')) || new Set(ids).size !== ids.length) throw new Error('Duplicate or unsafe Story target.');

  // Read and validate the source exactly once. All replacement XML is derived from
  // these original entry bytes; the archive is rebuilt only after every target passes.
  const report = await inspectIdmlBuffer(request.source, { fileId: 'batch-source', fileName: 'source.idml' });
  const sourceEntries = (await loadAndValidateZipArchive(request.source, zipLimits)).entries;
  const targetXml = new Map<string, Buffer>();
  for (const replacement of request.replacements) {
    const matches = report.stories.filter((story) => story.storyId === replacement.storyId);
    if (matches.length !== 1) throw new Error(`Target Story is missing or ambiguous: ${replacement.storyId}`);
    const target = matches[0];
    if (!target.isActive || target.storyContext !== 'document-active' || target.editSafety !== 'safe-editable') {
      throw new Error(`Target Story is not an active editable document Story (${target.storyId}/${target.storyContext}/${target.editSafety}).`);
    }
    const paragraphs = normalizeParagraphs({ paragraphs: replacement.paragraphs, paragraphStyleId: replacement.paragraphStyleId, characterStyleId: replacement.characterStyleId });
    for (const paragraph of paragraphs) {
      if (!report.styles.some((style) => style.styleId === paragraph.paragraphStyleId && style.kind === 'paragraph')) throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
      if (paragraph.characterStyleId && !report.styles.some((style) => style.styleId === paragraph.characterStyleId && style.kind === 'character')) throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
    }
    const entry = sourceEntries.get(target.filePath);
    if (!entry) throw new Error(`Target Story package entry is missing: ${replacement.storyId}`);
    if (targetXml.has(target.filePath)) throw new Error(`Multiple target identities resolve to one Story entry: ${target.filePath}`);
    targetXml.set(target.filePath, Buffer.from(rewriteStoryXml(entry.buffer.toString('utf8'), paragraphs), 'utf8'));
  }

  const zip = new JSZip();
  const ordered = [...sourceEntries.entries()].sort(([a], [b]) => a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b));
  if (ordered[0]?.[0] !== 'mimetype') throw new Error('IDML mimetype entry is missing.');
  for (const [path, entry] of ordered) zip.file(path, targetXml.get(path) ?? entry.buffer, {
    compression: path === 'mimetype' ? 'STORE' : 'DEFLATE',
    date: deterministicZipDate,
    // Directory entries are optional in ZIP/IDML. The hardened source loader
    // exposes file entries only; do not let JSZip synthesize timestamped folders.
    createFolders: false,
  });
  const output = await zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/vnd.adobe.indesign-idml-package', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const outReport = await inspectIdmlBuffer(output, { fileId: 'batch-output', fileName: 'composed.idml' });
  for (const item of request.replacements) {
    const before = report.stories.find((story) => story.storyId === item.storyId)!;
    const after = outReport.stories.filter((story) => story.storyId === item.storyId);
    if (after.length !== 1 || !after[0].isActive || after[0].storyContext !== 'document-active' || after[0].editSafety !== 'safe-editable') throw new Error(`Output Story failed independent structural reinspection: ${item.storyId}`);
    if (JSON.stringify(after[0].referencedByFrameIds) !== JSON.stringify(before.referencedByFrameIds)) throw new Error(`Output Story frame identities changed: ${item.storyId}`);
    const zipPath = after[0].filePath;
    if (!targetXml.has(zipPath)) throw new Error(`Output Story path identity changed: ${item.storyId}`);
  }
  const after = await loadAndValidateZipArchive(output, zipLimits);
  for (const [path, entry] of sourceEntries) {
    const result = after.entries.get(path);
    if (!result) throw new Error(`Output package entry was removed: ${path}`);
    if (targetXml.has(path)) {
      if (!result.buffer.equals(targetXml.get(path)!)) throw new Error(`Output Story failed byte-level replacement verification: ${path}`);
    } else if (!result.buffer.equals(entry.buffer)) throw new Error(`Untouched IDML package entry changed: ${path}`);
  }
  for (const path of after.entries.keys()) if (!sourceEntries.has(path)) throw new Error(`Output package entry was added: ${path}`);
  return {
    buffer: output, sourceSha256: sha256(request.source), outputSha256: sha256(output), changedStoryIds: [...ids],
    warnings: ['Structural validation only; native InDesign layout and overset were not measured.'],
    overset: 'not-measured', nativeLayoutVerified: false, proofLabel: 'approximate-structural-idml',
  };
}

export async function composeIdmlStory(request: ComposeIdmlStoryRequest): Promise<ComposeIdmlStoryResult> {
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
  if (request.text === undefined && request.paragraphs === undefined) throw new Error('Missing required Story composition input.');
  const result = await composeIdmlStories({ source: request.source, replacements: [{
    storyId: request.storyId, paragraphs: normalizeParagraphs(request),
  }] });
  return { ...result, changedStoryId: request.storyId };
}
