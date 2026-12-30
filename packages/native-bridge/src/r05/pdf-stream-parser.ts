import { inflateSync } from 'node:zlib';
import { PdfProofExportError, type PdfInspectionRawResult } from './contracts.ts';

type PdfTextOperand =
  | { readonly kind: 'str'; readonly value: string }
  | { readonly kind: 'num'; readonly value: number }
  | { readonly kind: 'array'; readonly items: readonly PdfTextOperand[] }
  | { readonly kind: 'other' };

interface TextObjectState {
  inTextObject: boolean;
  lines: string[];
  currentLine: string;
  operands: PdfTextOperand[];
  readonly arrayStack: PdfTextOperand[][];
  readonly blocks: string[];
}

const SIMPLE_PDF_ESCAPES: Readonly<Record<string, number>> = {
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  b: 0x08,
  f: 0x0c,
};

const LINE_BREAK_TEXT_OPERATORS = new Set(['T*', 'Td', 'TD', 'Tm']);

function hasUtf16BeBom(buf: Buffer): boolean {
  return buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff;
}

function decodePdfBytes(buf: Buffer): string {
  if (hasUtf16BeBom(buf)) {
    let out = '';
    for (let j = 2; j + 1 < buf.byteLength; j += 2) {
      out += String.fromCharCode((buf[j]! << 8) | buf[j + 1]!);
    }
    return out;
  }
  return buf.toString('utf8');
}

function isOctalDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '7';
}

function readOctalEscape(raw: string, startIdx: number): { byte: number; lastIdx: number } {
  let oct = raw[startIdx]!;
  let idx = startIdx;
  for (let k = 0; k < 2 && isOctalDigit(raw[idx + 1]); k += 1) {
    idx += 1;
    oct += raw[idx]!;
  }
  return { byte: Number.parseInt(oct, 8) & 0xff, lastIdx: idx };
}

function decodePdfEscapeSequence(raw: string, escIdx: number, bytes: number[]): number {
  const esc = raw[escIdx]!;
  const simpleByte = SIMPLE_PDF_ESCAPES[esc];
  if (simpleByte !== undefined) {
    bytes.push(simpleByte);
    return escIdx;
  }
  if (esc === '\n') return escIdx;
  if (esc === '\r') return raw[escIdx + 1] === '\n' ? escIdx + 1 : escIdx;
  if (isOctalDigit(esc)) {
    const octal = readOctalEscape(raw, escIdx);
    bytes.push(octal.byte);
    return octal.lastIdx;
  }
  bytes.push(esc.charCodeAt(0) & 0xff);
  return escIdx;
}

function decodePdfLiteralString(rawInsideParens: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < rawInsideParens.length; i += 1) {
    const ch = rawInsideParens[i]!;
    if (ch !== '\\') {
      bytes.push(rawInsideParens.charCodeAt(i) & 0xff);
      continue;
    }
    i += 1;
    if (i >= rawInsideParens.length) break;
    i = decodePdfEscapeSequence(rawInsideParens, i, bytes);
  }
  return decodePdfBytes(Buffer.from(bytes));
}

function decodePdfHexString(hexRaw: string): string {
  const cleaned = hexRaw.replace(/\s+/g, '');
  if (!cleaned) return '';
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  return decodePdfBytes(Buffer.from(padded, 'hex'));
}

function appendSegmentWithBoundary(currentLine: string, segment: string): string {
  if (!segment) return currentLine;
  if (!currentLine) return segment;
  if (/\s$/.test(currentLine) || /^\s/.test(segment)) {
    return currentLine + segment;
  }
  return `${currentLine} ${segment}`;
}

function renderTjArray(items: readonly PdfTextOperand[]): string {
  let out = '';
  for (const item of items) {
    if (item.kind === 'str') {
      out += item.value;
    } else if (item.kind === 'num' && item.value <= -120 && out.length > 0 && !/\s$/.test(out)) {
      out += ' ';
    }
  }
  return out;
}

function readPdfLiteralEnd(content: string, openParenIdx: number): number {
  let depth = 1;
  let j = openParenIdx + 1;
  while (j < content.length && depth > 0) {
    if (content[j] === '\\') {
      j += 2;
      continue;
    }
    if (content[j] === '(') depth += 1;
    else if (content[j] === ')') depth -= 1;
    j += 1;
  }
  return j;
}

function isPdfDelimiterOrWs(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  return /\s/.test(ch) || '()<>[]{}/%'.includes(ch);
}

function pushTextOperand(state: TextObjectState, op: PdfTextOperand): void {
  const activeArray = state.arrayStack[state.arrayStack.length - 1];
  if (activeArray) {
    activeArray.push(op);
  } else if (state.inTextObject) {
    state.operands.push(op);
  }
}

function flushTextLine(state: TextObjectState): void {
  if (state.currentLine.length > 0) {
    state.lines.push(state.currentLine);
    state.currentLine = '';
  }
}

function flushTextBlock(state: TextObjectState): void {
  if (!state.inTextObject) return;
  flushTextLine(state);
  if (state.lines.length > 0) {
    state.blocks.push(state.lines.join('\n'));
  }
}

function resetTextObject(state: TextObjectState, inTextObject: boolean): void {
  state.inTextObject = inTextObject;
  state.lines = [];
  state.currentLine = '';
  state.operands = [];
  state.arrayStack.length = 0;
}

function appendLastStringOperand(state: TextObjectState): void {
  const last = state.operands[state.operands.length - 1];
  if (last?.kind === 'str') {
    state.currentLine = appendSegmentWithBoundary(state.currentLine, last.value);
  }
}

function appendLastArrayOperand(state: TextObjectState): void {
  const last = state.operands[state.operands.length - 1];
  if (last?.kind === 'array') {
    state.currentLine = appendSegmentWithBoundary(state.currentLine, renderTjArray(last.items));
  }
}

function applyTextOperator(state: TextObjectState, token: string): void {
  if (token === 'Tj') {
    appendLastStringOperand(state);
  } else if (token === 'TJ') {
    appendLastArrayOperand(state);
  } else if (token === "'" || token === '"') {
    flushTextLine(state);
    appendLastStringOperand(state);
  } else if (LINE_BREAK_TEXT_OPERATORS.has(token)) {
    flushTextLine(state);
  }
  // All PDF operators (Tj, TJ, Tf, TL, Tc, Tw, Tz, Tr, Ts, etc.) consume their operands
  state.operands = [];
}

function handleTextToken(state: TextObjectState, token: string): void {
  if (token === 'BT') {
    resetTextObject(state, true);
    return;
  }
  if (token === 'ET') {
    flushTextBlock(state);
    resetTextObject(state, false);
    return;
  }
  if (!state.inTextObject) return;
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) {
    pushTextOperand(state, { kind: 'num', value: Number(token) });
    return;
  }
  applyTextOperator(state, token);
}

function scanPdfWordEnd(content: string, start: number): number {
  let j = start;
  while (j < content.length && !isPdfDelimiterOrWs(content[j])) {
    j += 1;
  }
  return j;
}

function consumeAngleToken(content: string, i: number, state: TextObjectState): number {
  if (content[i + 1] === '<') return i + 2;
  const endHex = content.indexOf('>', i + 1);
  if (endHex <= i) return i + 1;
  if (state.inTextObject) {
    pushTextOperand(state, { kind: 'str', value: decodePdfHexString(content.slice(i + 1, endHex)) });
  }
  return endHex + 1;
}

function consumeBracketToken(ch: '[' | ']', i: number, state: TextObjectState): number {
  if (ch === '[' && state.inTextObject) {
    state.arrayStack.push([]);
  } else if (ch === ']' && state.inTextObject && state.arrayStack.length > 0) {
    const items = state.arrayStack.pop()!;
    pushTextOperand(state, { kind: 'array', items });
  }
  return i + 1;
}

function consumePdfTokenAt(content: string, i: number, state: TextObjectState): number {
  const ch = content[i]!;
  if (/\s/.test(ch)) return i + 1;
  if (ch === '%') {
    const nl = content.indexOf('\n', i + 1);
    return nl >= 0 ? nl + 1 : content.length;
  }
  if (ch === '(') {
    const endIdx = readPdfLiteralEnd(content, i);
    const literal = content.slice(i + 1, Math.max(i + 1, endIdx - 1));
    if (state.inTextObject) pushTextOperand(state, { kind: 'str', value: decodePdfLiteralString(literal) });
    return endIdx;
  }
  if (ch === '<') return consumeAngleToken(content, i, state);
  if (ch === '>' && content[i + 1] === '>') return i + 2;
  if (ch === '[' || ch === ']') return consumeBracketToken(ch, i, state);
  if (ch === '/') {
    const endIdx = scanPdfWordEnd(content, i + 1);
    if (state.inTextObject) pushTextOperand(state, { kind: 'other' });
    return endIdx;
  }
  const endIdx = scanPdfWordEnd(content, i);
  const token = content.slice(i, endIdx);
  if (token) handleTextToken(state, token);
  return endIdx > i ? endIdx : i + 1;
}

export function extractTextFromPdfContentStream(content: string): string {
  const state: TextObjectState = {
    inTextObject: false,
    lines: [],
    currentLine: '',
    operands: [],
    arrayStack: [],
    blocks: [],
  };

  let i = 0;
  while (i < content.length) {
    i = consumePdfTokenAt(content, i, state);
  }
  flushTextBlock(state);
  return state.blocks.join('\n');
}

function decodePdfStreamBody(dictHeader: string, rawStreamLatin1: string): string {
  let trimmed = rawStreamLatin1;
  if (trimmed.startsWith('\r\n')) trimmed = trimmed.slice(2);
  else if (trimmed.startsWith('\n') || trimmed.startsWith('\r')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('\r\n')) trimmed = trimmed.slice(0, -2);
  else if (trimmed.endsWith('\n') || trimmed.endsWith('\r')) trimmed = trimmed.slice(0, -1);

  const rawBuf = Buffer.from(trimmed, 'latin1');
  if (/\/FlateDecode\b/.test(dictHeader)) {
    try {
      return inflateSync(rawBuf).toString('latin1');
    } catch {
      return rawBuf.toString('latin1');
    }
  }
  return rawBuf.toString('latin1');
}

function extractPageContentIds(pageBody: string): string[] {
  const contentsArrayMatch = pageBody.match(/\/Contents\s*\[([^\]]+)\]/);
  const contentsSingleMatch = pageBody.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
  const contentIds: string[] = [];
  if (contentsArrayMatch) {
    const refRegex = /(\d+)\s+\d+\s+R/g;
    let refMatch: RegExpExecArray | null;
    while ((refMatch = refRegex.exec(contentsArrayMatch[1]!)) !== null) {
      contentIds.push(refMatch[1]!);
    }
  } else if (contentsSingleMatch) {
    contentIds.push(contentsSingleMatch[1]!);
  }
  return contentIds;
}

function collectStreamTextByObjId(objects: ReadonlyMap<string, string>): Map<string, string> {
  const streamTextByObjId = new Map<string, string>();
  for (const [objId, body] of objects.entries()) {
    const streamIdx = body.indexOf('stream');
    const endStreamIdx = body.lastIndexOf('endstream');
    if (streamIdx >= 0 && endStreamIdx > streamIdx) {
      const dictHeader = body.slice(0, streamIdx);
      const streamBody = body.slice(streamIdx + 'stream'.length, endStreamIdx);
      const decoded = decodePdfStreamBody(dictHeader, streamBody);
      streamTextByObjId.set(objId, extractTextFromPdfContentStream(decoded));
    }
  }
  return streamTextByObjId;
}

function parsePdfObjects(latin1: string): { objects: Map<string, string>; pageObjectIds: string[] } {
  const objRegex = /(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g;
  const objects = new Map<string, string>();
  const pageObjectIds: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = objRegex.exec(latin1)) !== null) {
    const objId = match[1]!;
    const body = match[2] ?? '';
    objects.set(objId, body);
    if (/\/Type\s*\/Page\b(?![sS])/.test(body)) {
      pageObjectIds.push(objId);
    }
  }
  return { objects, pageObjectIds };
}

function buildPerPageTexts(
  pageObjectIds: readonly string[],
  objects: ReadonlyMap<string, string>,
  streamTextByObjId: ReadonlyMap<string, string>,
): string[] {
  return pageObjectIds.map((pageObjId) => {
    const contentIds = extractPageContentIds(objects.get(pageObjId) ?? '');
    if (contentIds.length === 0) return '';
    return contentIds
      .map((cid) => streamTextByObjId.get(cid) ?? '')
      .filter((t) => t.length > 0)
      .join('\n');
  });
}

function applyFallbackPageTexts(
  pagesText: string[],
  pageCount: number,
  streamTextByObjId: ReadonlyMap<string, string>,
  latin1: string,
): void {
  if (!pagesText.every((t) => t.length === 0) || pageCount <= 0) return;
  const allStreamTexts = [...streamTextByObjId.values()].filter((t) => t.length > 0);
  if (allStreamTexts.length === pageCount) {
    pagesText.splice(0, pagesText.length, ...allStreamTexts);
    return;
  }
  const wholeText = allStreamTexts.length > 0 ? allStreamTexts.join('\n') : extractTextFromPdfContentStream(latin1);
  while (pagesText.length < pageCount) pagesText.push('');
  if (wholeText.length > 0) pagesText[0] = wholeText;
}

export function inspectPdfPureNode(pdfBytes: Buffer): PdfInspectionRawResult {
  const latin1 = pdfBytes.toString('latin1');
  if (!latin1.includes('%PDF-')) {
    throw new PdfProofExportError('PDF_INSPECTION_FAILED', 'Exported file does not contain a %PDF- header.');
  }

  const { objects, pageObjectIds } = parsePdfObjects(latin1);
  const rawPageMatches = latin1.match(/\/Type\s*\/Page\b(?![sS])/g);
  const pageCount = pageObjectIds.length > 0 ? pageObjectIds.length : (rawPageMatches?.length ?? 0);
  const streamTextByObjId = collectStreamTextByObjId(objects);
  const pagesText = buildPerPageTexts(pageObjectIds, objects, streamTextByObjId);

  // If no per-page /Contents references resolved, fall back to stream/inline BT..ET extraction
  applyFallbackPageTexts(pagesText, pageCount, streamTextByObjId, latin1);

  return {
    pageCount,
    pagesText,
    extractionMethod: 'node-pdf-structural-fallback',
  };
}
