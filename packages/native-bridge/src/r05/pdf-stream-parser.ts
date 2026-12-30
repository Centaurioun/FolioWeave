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

function decodePdfBytes(buf: Buffer): string {
  if (buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let j = 2; j + 1 < buf.byteLength; j += 2) {
      out += String.fromCharCode((buf[j]! << 8) | buf[j + 1]!);
    }
    return out;
  }
  return buf.toString('utf8');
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
    const esc = rawInsideParens[i]!;
    if (esc === 'n') bytes.push(0x0a);
    else if (esc === 'r') bytes.push(0x0d);
    else if (esc === 't') bytes.push(0x09);
    else if (esc === 'b') bytes.push(0x08);
    else if (esc === 'f') bytes.push(0x0c);
    else if (esc === '\n') {
      // line continuation
    } else if (esc === '\r') {
      if (rawInsideParens[i + 1] === '\n') i += 1;
    } else if (esc >= '0' && esc <= '7') {
      let oct = esc;
      for (let k = 0; k < 2 && i + 1 < rawInsideParens.length; k += 1) {
        const nextCh = rawInsideParens[i + 1]!;
        if (nextCh >= '0' && nextCh <= '7') {
          oct += nextCh;
          i += 1;
        } else {
          break;
        }
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
    } else {
      bytes.push(esc.charCodeAt(0) & 0xff);
    }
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
    } else if (item.kind === 'num' && item.value <= -120) {
      if (out.length > 0 && !/\s$/.test(out)) {
        out += ' ';
      }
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

function resetTextObject(state: TextObjectState, inTextObject: boolean): void {
  state.inTextObject = inTextObject;
  state.lines = [];
  state.currentLine = '';
  state.operands = [];
  state.arrayStack.length = 0;
}

function applyTextOperator(state: TextObjectState, token: string): void {
  if (token === 'Tj') {
    const last = state.operands[state.operands.length - 1];
    if (last?.kind === 'str') {
      state.currentLine = appendSegmentWithBoundary(state.currentLine, last.value);
    }
    state.operands = [];
  } else if (token === 'TJ') {
    const last = state.operands[state.operands.length - 1];
    if (last?.kind === 'array') {
      state.currentLine = appendSegmentWithBoundary(state.currentLine, renderTjArray(last.items));
    }
    state.operands = [];
  } else if (token === "'" || token === '"') {
    flushTextLine(state);
    const last = state.operands[state.operands.length - 1];
    if (last?.kind === 'str') {
      state.currentLine = appendSegmentWithBoundary(state.currentLine, last.value);
    }
    state.operands = [];
  } else if (token === 'T*' || token === 'Td' || token === 'TD' || token === 'Tm') {
    flushTextLine(state);
    state.operands = [];
  } else {
    // Other PDF operators (Tf, TL, Tc, Tw, Tz, Tr, Ts, etc.) consume their operands
    state.operands = [];
  }
}

function handleTextToken(state: TextObjectState, token: string): void {
  if (token === 'BT') {
    resetTextObject(state, true);
    return;
  }

  if (token === 'ET') {
    if (state.inTextObject) {
      flushTextLine(state);
      if (state.lines.length > 0) {
        state.blocks.push(state.lines.join('\n'));
      }
    }
    resetTextObject(state, false);
    return;
  }

  if (!state.inTextObject) {
    return;
  }

  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) {
    pushTextOperand(state, { kind: 'num', value: Number(token) });
    return;
  }

  applyTextOperator(state, token);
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
    const ch = content[i]!;

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '%') {
      const nl = content.indexOf('\n', i + 1);
      i = nl >= 0 ? nl + 1 : content.length;
      continue;
    }

    if (ch === '(') {
      const endIdx = readPdfLiteralEnd(content, i);
      const literal = content.slice(i + 1, Math.max(i + 1, endIdx - 1));
      if (state.inTextObject) {
        pushTextOperand(state, { kind: 'str', value: decodePdfLiteralString(literal) });
      }
      i = endIdx;
      continue;
    }

    if (ch === '<') {
      if (content[i + 1] === '<') {
        i += 2;
        continue;
      }
      const endHex = content.indexOf('>', i + 1);
      if (endHex > i) {
        if (state.inTextObject) {
          pushTextOperand(state, { kind: 'str', value: decodePdfHexString(content.slice(i + 1, endHex)) });
        }
        i = endHex + 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '>' && content[i + 1] === '>') {
      i += 2;
      continue;
    }

    if (ch === '[') {
      if (state.inTextObject) {
        state.arrayStack.push([]);
      }
      i += 1;
      continue;
    }

    if (ch === ']') {
      if (state.inTextObject && state.arrayStack.length > 0) {
        const items = state.arrayStack.pop()!;
        pushTextOperand(state, { kind: 'array', items });
      }
      i += 1;
      continue;
    }

    if (ch === '/') {
      let j = i + 1;
      while (j < content.length && !isPdfDelimiterOrWs(content[j])) {
        j += 1;
      }
      if (state.inTextObject) {
        pushTextOperand(state, { kind: 'other' });
      }
      i = j;
      continue;
    }

    let j = i;
    while (j < content.length && !isPdfDelimiterOrWs(content[j])) {
      j += 1;
    }
    const token = content.slice(i, j);
    i = j > i ? j : i + 1;
    if (token) {
      handleTextToken(state, token);
    }
  }

  if (state.inTextObject) {
    flushTextLine(state);
    if (state.lines.length > 0) {
      state.blocks.push(state.lines.join('\n'));
    }
  }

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

export function inspectPdfPureNode(pdfBytes: Buffer): PdfInspectionRawResult {
  const latin1 = pdfBytes.toString('latin1');
  if (!latin1.includes('%PDF-')) {
    throw new PdfProofExportError('PDF_INSPECTION_FAILED', 'Exported file does not contain a %PDF- header.');
  }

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

  const rawPageMatches = latin1.match(/\/Type\s*\/Page\b(?![sS])/g);
  const pageCount = pageObjectIds.length > 0 ? pageObjectIds.length : (rawPageMatches?.length ?? 0);
  const streamTextByObjId = collectStreamTextByObjId(objects);

  const pagesText: string[] = [];
  for (const pageObjId of pageObjectIds) {
    const contentIds = extractPageContentIds(objects.get(pageObjId) ?? '');
    if (contentIds.length > 0) {
      const text = contentIds
        .map((cid) => streamTextByObjId.get(cid) ?? '')
        .filter((t) => t.length > 0)
        .join('\n');
      pagesText.push(text);
    } else {
      pagesText.push('');
    }
  }

  // If no per-page /Contents references resolved, fall back to stream/inline BT..ET extraction
  if (pagesText.every((t) => t.length === 0) && pageCount > 0) {
    const allStreamTexts = [...streamTextByObjId.values()].filter((t) => t.length > 0);
    if (allStreamTexts.length === pageCount) {
      pagesText.splice(0, pagesText.length, ...allStreamTexts);
    } else {
      const wholeText = allStreamTexts.length > 0
        ? allStreamTexts.join('\n')
        : extractTextFromPdfContentStream(latin1);
      while (pagesText.length < pageCount) pagesText.push('');
      if (wholeText.length > 0) {
        pagesText[0] = wholeText;
      }
    }
  }

  return {
    pageCount,
    pagesText,
    extractionMethod: 'node-pdf-structural-fallback',
  };
}
