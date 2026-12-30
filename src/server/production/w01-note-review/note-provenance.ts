import {
  MAX_NOTE_PARAGRAPHS,
  MAX_NOTE_RUNS,
  MAX_NOTE_TEXT_CHARS,
  type NoteRun,
  type NoteSource,
} from './types.ts';

const ALLOWED_PARAGRAPH_PROP = /^paragraph-property:w:(rPr|jc|spacing|ind|autoSpaceDE|autoSpaceDN|adjustRightInd)$/;
const ALLOWED_RUN_PROP = /^run-property:w:(rFonts|sz|szCs|lang|kern|iCs|bCs|color)$/;
const NOTE_RUN_PROVENANCE_SUFFIX = /^(0|[1-9]\d*):run-(0|[1-9]\d*):([0-9a-f]{12})$/;
const NOTE_PREFIX_PATTERN = /^(?:footnote|endnote)-/;

function isAllowedNoteConstruct(construct: string, marker: string): boolean {
  if (construct === marker) return true;
  if (construct === 'unhandled-word-element:w:proofErr') return true;
  if (ALLOWED_PARAGRAPH_PROP.test(construct)) return true;
  return ALLOWED_RUN_PROP.test(construct);
}

function hasAllowedNoteConstructs(source: NoteSource): boolean {
  const marker = 'unhandled-word-element:w:' + source.kind + 'Ref';
  if (!source.unsupportedConstructs.includes(marker)) return false;
  return source.unsupportedConstructs.every((c) => isAllowedNoteConstruct(c, marker));
}

function hasCleanNoteAttachments(source: NoteSource): boolean {
  if (source.hyperlinks.length > 0) return false;
  if ((source.fieldReferences?.length ?? 0) > 0) return false;
  if (source.noteReferences.length > 0) return false;
  if (source.media.length > 0) return false;
  return source.revisions.length === 0;
}

function hasValidNoteIdentity(source: NoteSource, text: string): boolean {
  if (!source || !source.id) return false;
  if (source.kind !== 'footnote' && source.kind !== 'endnote') return false;
  if (!text || text.length > MAX_NOTE_TEXT_CHARS) return false;
  if (source.text !== text) return false;
  return source.referencedBy.length === 1;
}

function hasSafeNoteRunsArray(source: NoteSource): boolean {
  if (!Array.isArray(source.runs)) return false;
  if (source.runs.length === 0 || source.runs.length > MAX_NOTE_RUNS) return false;
  return !source.runs.some((run) => Boolean(run.revision || run.hyperlinkTarget));
}

export function isEligibleNoteSource(source: NoteSource, text: string): boolean {
  if (!hasValidNoteIdentity(source, text)) return false;
  if (!hasCleanNoteAttachments(source)) return false;
  if (!hasSafeNoteRunsArray(source)) return false;
  return hasAllowedNoteConstructs(source);
}

function parseNoteRunProvenance(source: NoteSource, run: NoteRun) {
  const prefix = source.kind + '-' + source.id + '-p-';
  if (!run.id.startsWith(prefix)) return null;
  const match = NOTE_RUN_PROVENANCE_SUFFIX.exec(run.id.slice(prefix.length));
  if (!match) return null;
  const paragraphIndex = Number(match[1]);
  const runIndex = Number(match[2]);
  if (!Number.isSafeInteger(paragraphIndex) || !Number.isSafeInteger(runIndex)) return null;
  if (runIndex !== run.sourceOrder) return null;
  return { paragraphIndex, runIndex };
}

function hasValidRunUtf16(run: NoteRun, expectedUtf16: number): boolean {
  if (!Number.isInteger(run.startUtf16) || !Number.isInteger(run.endUtf16)) return false;
  return run.startUtf16 === expectedUtf16 && run.endUtf16 === expectedUtf16 + run.text.length;
}

function hasValidRunCodePoints(run: NoteRun, expectedCodePoint: number, cpLen: number): boolean {
  if (!Number.isInteger(run.startCodePoint) || !Number.isInteger(run.endCodePoint)) return false;
  return run.startCodePoint === expectedCodePoint && run.endCodePoint === expectedCodePoint + cpLen;
}

function validateParagraphRuns(runs: readonly NoteRun[]): boolean {
  let utf16 = 0;
  let codePoint = 0;
  let combined = '';
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (run.sourceOrder !== i || run.text.length === 0) return false;
    if (!hasValidRunUtf16(run, utf16)) return false;
    const cpLen = Array.from(run.text).length;
    if (!hasValidRunCodePoints(run, codePoint, cpLen)) return false;
    utf16 = run.endUtf16;
    codePoint = run.endCodePoint;
    combined += run.text;
  }
  return Array.from(combined).length === codePoint;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function isParagraphIndexInRange(pIdx: number, lastParagraphIndex: number, maxNewlines: number): boolean {
  if (pIdx < lastParagraphIndex) return false;
  if (pIdx > maxNewlines) return false;
  return pIdx < MAX_NOTE_PARAGRAPHS;
}

function groupPrefixedRuns(source: NoteSource, maxNewlines: number): NoteRun[][] | null {
  const paragraphs: NoteRun[][] = [];
  let lastParagraphIndex = -1;
  for (const run of source.runs) {
    const parsed = parseNoteRunProvenance(source, run);
    if (!parsed) return null;
    const pIdx = parsed.paragraphIndex;
    if (!isParagraphIndexInRange(pIdx, lastParagraphIndex, maxNewlines)) return null;
    while (paragraphs.length <= pIdx) paragraphs.push([]);
    paragraphs[pIdx].push(run);
    lastParagraphIndex = pIdx;
  }
  return paragraphs;
}

function appendTrailingEmptyParagraphs(paragraphs: NoteRun[][], text: string): boolean {
  const joined = paragraphs.map((pRuns) => pRuns.map((r) => r.text).join('')).join('\n');
  if (joined === text) return true;
  if (!text.startsWith(joined)) return false;
  const tail = text.slice(joined.length);
  if (!/^\n+$/.test(tail)) return false;
  if (paragraphs.length + tail.length > MAX_NOTE_PARAGRAPHS) return false;
  for (let i = 0; i < tail.length; i++) paragraphs.push([]);
  return true;
}

export function reconstructNoteParagraphs(source: NoteSource, text: string): NoteRun[][] | null {
  const hasNotePrefix = source.runs.some((run) => NOTE_PREFIX_PATTERN.test(run.id));
  if (!hasNotePrefix) {
    if (!validateParagraphRuns(source.runs)) return null;
    return source.runs.map((r) => r.text).join('') === text ? [source.runs] : null;
  }
  const paragraphs = groupPrefixedRuns(source, countNewlines(text));
  if (!paragraphs) return null;
  if (!paragraphs.every(validateParagraphRuns)) return null;
  if (!appendTrailingEmptyParagraphs(paragraphs, text)) return null;
  return paragraphs;
}
