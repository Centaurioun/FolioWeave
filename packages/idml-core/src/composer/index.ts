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

const zipLimits: ZipSecurityLimits = {
  archiveLabel: 'IDML', maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024, maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500, maxCompressionRatio: 120,
};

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
export async function composeIdmlStory(request: ComposeIdmlStoryRequest): Promise<ComposeIdmlStoryResult> {
  if (!request.storyId || (request.text === undefined && request.paragraphs === undefined)) throw new Error('Missing required Story composition input.');
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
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

  const report = await inspectIdmlBuffer(request.source, { fileId: 'composer-source', fileName: 'source.idml' });
  const matches = report.stories.filter((story) => story.storyId === request.storyId);
  if (matches.length !== 1) throw new Error('Target Story is missing or ambiguous.');
  const target = matches[0];
  if (!target.isActive || target.storyContext !== 'document-active' || target.editSafety !== 'safe-editable') {
    throw new Error(`Target Story is not an active editable document Story (${target.storyContext}/${target.editSafety}).`);
  }
  for (const paragraph of paragraphs) {
    if (!report.styles.some((style) => style.styleId === paragraph.paragraphStyleId && style.kind === 'paragraph')) throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
    if (paragraph.characterStyleId && !report.styles.some((style) => style.styleId === paragraph.characterStyleId && style.kind === 'character')) throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
  }
  const { entries } = await loadAndValidateZipArchive(request.source, zipLimits);
  const storyEntry = entries.get(target.filePath);
  if (!storyEntry) throw new Error('Target Story package entry is missing.');
  let xml = storyEntry.buffer.toString('utf8');
  // Accept only a Story whose direct content consists entirely of ParagraphStyleRange nodes,
  // whose children consist only of CharacterStyleRange -> plain-text Content. This admits
  // differing existing run counts while excluding objects, tables, breaks, and unknown markup.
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
  xml = xml.slice(0, bodyStart) + replacement + xml.slice(bodyEnd);

  const zip = new JSZip();
  // JSZip object enumeration order defines local-header order; mimetype is deliberately first.
  const ordered = [...entries.entries()].sort(([a], [b]) => a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b));
  if (ordered[0]?.[0] !== 'mimetype') throw new Error('IDML mimetype entry is missing.');
  for (const [path, entry] of ordered) {
    zip.file(path, path === target.filePath ? Buffer.from(xml, 'utf8') : entry.buffer, {
      compression: path === 'mimetype' ? 'STORE' : 'DEFLATE',
      ...(path === 'mimetype' ? { date: new Date('2000-01-01T00:00:00.000Z') } : {}),
    });
  }
  const output = await zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/vnd.adobe.indesign-idml-package', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const outputReport = await inspectIdmlBuffer(output, { fileId: 'composer-output', fileName: 'composed.idml' });
  const outputTarget = outputReport.stories.filter((story) => story.storyId === request.storyId);
  if (outputTarget.length !== 1 || !outputTarget[0].isActive || outputTarget[0].storyContext !== 'document-active') throw new Error('Output Story failed independent structural reinspection.');
  const reloaded = await loadAndValidateZipArchive(output, zipLimits);
  for (const [path, before] of entries) {
    if (path === target.filePath) continue;
    const after = reloaded.entries.get(path);
    if (!after || !before.buffer.equals(after.buffer)) throw new Error(`Untouched IDML package entry changed: ${path}`);
  }
  return {
    buffer: output, sourceSha256: sha256(request.source), outputSha256: sha256(output), changedStoryId: request.storyId,
    warnings: ['Structural validation only; native InDesign layout and overset were not measured.'],
    overset: 'not-measured', nativeLayoutVerified: false, proofLabel: 'approximate-structural-idml',
  };
}
