import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import {
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
} from './appleevent-runner.ts';
import { buildScrubbedChildEnv } from './child-env.ts';

const execFileAsync = promisify(execFile);

const POPPLER_SEARCH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] as const;
const TRUSTED_POPPLER_PREFIXES = ['/opt/homebrew/', '/usr/local/', '/usr/', '/bin/'] as const;
const POPPLER_TIMEOUT_MS = 10_000;
const POPPLER_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const POPPLER_MAX_PAGE_COUNT = 2_000;
const POPPLER_PAGE_CONCURRENCY = 4;
const POPPLER_TOTAL_TIMEOUT_MS = 60_000;
const AUTHENTICATED_POPPLER_BRAND: unique symbol = Symbol('folioweave.authenticatedPopplerExtraction');

export type HonestProofClassification = 'native-produced-unreviewed';
export type PdfTextStatus = 'PDF_TEXT_VERIFIED' | 'PDF_TEXT_UNVERIFIED';
export type PdfExtractorTrust =
  | 'full-capability-poppler'
  | 'custom-pdf-inspector'
  | 'diagnostic-node-fallback';

/**
 * Explicit PDF text normalization contract: whitespace and line-wrap
 * normalization ONLY. PDF text extraction is non-Unicode-exact (line wraps,
 * kerning spaces, and collapsed whitespace); exact UTF-16 codepoint fidelity
 * is verified inside InDesign DOM via `verifyNativeStoryTextFidelity`.
 */
export const PDF_EXTRACTION_NORMALIZATION_CONTRACT =
  'whitespace-and-linewrap-normalized-non-unicode-exact' as const;

export interface PdfInspectionRawResult {
  readonly pageCount: number;
  readonly pagesText: readonly string[];
  readonly extractionMethod: string;
}

export type PdfFileInspector = (pdfPath: string) => Promise<PdfInspectionRawResult>;

export interface UnexpectedPdfTextSegment {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly charLength: number;
  readonly preview: string;
}

export interface PdfTextAmbiguousMatch {
  readonly paragraphIndex: number;
  readonly reason: string;
}

export interface VerifyOrderedPdfTextCoverageInput {
  readonly pagesText: readonly string[];
  readonly expectedTextParagraphs: readonly string[];
  readonly rejectUnexpectedText?: boolean;
}

export interface PdfTextCoverageResult {
  readonly normalizationContract: typeof PDF_EXTRACTION_NORMALIZATION_CONTRACT;
  readonly matchedParagraphCount: number;
  readonly perBlockPageIndices: readonly (readonly number[])[];
  readonly perPageBlockIndices: readonly (readonly number[])[];
  readonly missingParagraphIndices: readonly number[];
  readonly reorderedParagraphIndices: readonly number[];
  readonly duplicatedParagraphIndices: readonly number[];
  readonly unexpectedTextSegments: readonly UnexpectedPdfTextSegment[];
  readonly ambiguousMatches: readonly PdfTextAmbiguousMatch[];
}

export interface PdfInspectionSummary {
  readonly pageCount: number;
  readonly nonEmptyPageCount: number;
  readonly perPageCharCounts: readonly number[];
  readonly extractionMethod: string;
  readonly normalizationContract: typeof PDF_EXTRACTION_NORMALIZATION_CONTRACT;
  readonly extractorTrust: PdfExtractorTrust;
  readonly pdfTextStatus: PdfTextStatus;
  readonly orderedCoveragePassed: boolean;
  readonly textCoverageVerified: boolean;
  readonly perBlockPageIndices: readonly (readonly number[])[];
  readonly perPageBlockIndices: readonly (readonly number[])[];
  readonly missingParagraphIndices: readonly number[];
  readonly reorderedParagraphIndices: readonly number[];
  readonly duplicatedParagraphIndices: readonly number[];
  readonly unexpectedTextSegments: readonly UnexpectedPdfTextSegment[];
  readonly ambiguousMatches: readonly PdfTextAmbiguousMatch[];
}

export interface NativePdfProofRequest {
  readonly runDir: string;
  readonly targetDocument: {
    readonly nativeDocumentId: number;
    readonly filePath: string;
  };
  readonly destinationPdfPath: string;
  readonly allowedFolder: string;
  readonly pdfExportPreset?: string;
  readonly jobId: string;
  readonly sourceSha256: string;
  readonly derivativeSha256: string;
  readonly hostVersion?: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly minPageCount?: number;
  readonly expectedTextParagraphs?: readonly string[];
  readonly pdfInspector?: PdfFileInspector;
  readonly popplerSearchDirs?: readonly string[];
  readonly prohibitCustomInspector?: boolean;
  readonly allowDiagnosticFallback?: boolean;
  readonly requireFullCapabilityExtractor?: boolean;
  readonly rejectUnexpectedText?: boolean;
}

export interface NativePdfProofReceipt {
  readonly ok: true;
  readonly pdfPath: string;
  readonly pdfSha256: string;
  readonly pdfSizeBytes: number;
  readonly pdfInode: number;
  readonly pdfDevice: number;
  readonly pageCount?: number;
  readonly pdfTextStatus: PdfTextStatus;
  readonly extractorTrust?: PdfExtractorTrust;
  readonly pdfInspection?: PdfInspectionSummary;
  readonly proofClassification: HonestProofClassification;
  readonly pdfExportPreset: string;
  readonly preflightSummary: {
    readonly hasOverset: boolean;
    readonly oversetStoryIds: readonly string[];
    readonly oversetFrameIds: readonly string[];
    readonly unmeasurableOversetStoryIds: readonly string[];
    readonly unmeasurableOversetFrameIds: readonly string[];
    readonly hasMissingFonts: boolean;
    readonly missingFonts: readonly string[];
  };
  readonly provenance: {
    readonly jobId: string;
    readonly hostVersion: string;
    readonly sourceSha256: string;
    readonly derivativeSha256: string;
    readonly pdfSha256: string;
    readonly exportPreset: string;
    readonly proofClassification: HonestProofClassification;
    readonly timestamp: string;
    readonly receiptDigest: string;
  };
  readonly durationMs: number;
  readonly capturedAt: string;
}

export class PdfProofExportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PdfProofExportError';
    this.code = code;
  }
}

async function resolvePopplerBinary(
  binaryName: string,
  searchDirs: readonly string[] = POPPLER_SEARCH_DIRS,
  requireTrustedPrefix = true,
): Promise<string | null> {
  for (const dir of searchDirs) {
    const candidate = path.join(dir, binaryName);
    try {
      await access(candidate, fsConstants.X_OK);
      const canonical = await realpath(candidate);
      const st = await lstat(canonical);
      if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o002) !== 0) {
        continue;
      }
      if (
        requireTrustedPrefix &&
        !TRUSTED_POPPLER_PREFIXES.some((prefix) => canonical.startsWith(prefix))
      ) {
        continue;
      }
      return canonical;
    } catch {
      // Try next directory
    }
  }
  return null;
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
  const buf = Buffer.from(bytes);
  if (buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let j = 2; j + 1 < buf.byteLength; j += 2) {
      out += String.fromCharCode((buf[j]! << 8) | buf[j + 1]!);
    }
    return out;
  }
  return buf.toString('utf8');
}

function decodePdfHexString(hexRaw: string): string {
  const cleaned = hexRaw.replace(/\s+/g, '');
  if (!cleaned) return '';
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  const buf = Buffer.from(padded, 'hex');
  if (buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let j = 2; j + 1 < buf.byteLength; j += 2) {
      out += String.fromCharCode((buf[j]! << 8) | buf[j + 1]!);
    }
    return out;
  }
  return buf.toString('utf8');
}

type PdfTextOperand =
  | { readonly kind: 'str'; readonly value: string }
  | { readonly kind: 'num'; readonly value: number }
  | { readonly kind: 'array'; readonly items: readonly PdfTextOperand[] }
  | { readonly kind: 'other' };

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

function extractTextFromPdfContentStream(content: string): string {
  const blocks: string[] = [];
  let inTextObject = false;
  let lines: string[] = [];
  let currentLine = '';
  let operands: PdfTextOperand[] = [];
  const arrayStack: PdfTextOperand[][] = [];

  const pushOperand = (op: PdfTextOperand): void => {
    const activeArray = arrayStack[arrayStack.length - 1];
    if (activeArray) {
      activeArray.push(op);
    } else if (inTextObject) {
      operands.push(op);
    }
  };

  const flushLine = (): void => {
    if (currentLine.length > 0) {
      lines.push(currentLine);
      currentLine = '';
    }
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
      if (inTextObject) {
        pushOperand({ kind: 'str', value: decodePdfLiteralString(literal) });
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
        if (inTextObject) {
          pushOperand({ kind: 'str', value: decodePdfHexString(content.slice(i + 1, endHex)) });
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
      if (inTextObject) {
        arrayStack.push([]);
      }
      i += 1;
      continue;
    }

    if (ch === ']') {
      if (inTextObject && arrayStack.length > 0) {
        const items = arrayStack.pop()!;
        pushOperand({ kind: 'array', items });
      }
      i += 1;
      continue;
    }

    if (ch === '/') {
      let j = i + 1;
      while (j < content.length && !isPdfDelimiterOrWs(content[j])) {
        j += 1;
      }
      if (inTextObject) {
        pushOperand({ kind: 'other' });
      }
      i = j;
      continue;
    }

    // Read keyword or number token
    let j = i;
    while (j < content.length && !isPdfDelimiterOrWs(content[j])) {
      j += 1;
    }
    const token = content.slice(i, j);
    i = j > i ? j : i + 1;
    if (!token) continue;

    if (token === 'BT') {
      inTextObject = true;
      lines = [];
      currentLine = '';
      operands = [];
      arrayStack.length = 0;
      continue;
    }

    if (token === 'ET') {
      if (inTextObject) {
        flushLine();
        if (lines.length > 0) {
          blocks.push(lines.join('\n'));
        }
      }
      inTextObject = false;
      lines = [];
      currentLine = '';
      operands = [];
      arrayStack.length = 0;
      continue;
    }

    if (!inTextObject) {
      continue;
    }

    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) {
      pushOperand({ kind: 'num', value: Number(token) });
      continue;
    }

    // PDF text-showing & positioning operators inside BT ... ET
    if (token === 'Tj') {
      const last = operands[operands.length - 1];
      if (last?.kind === 'str') {
        currentLine = appendSegmentWithBoundary(currentLine, last.value);
      }
      operands = [];
    } else if (token === 'TJ') {
      const last = operands[operands.length - 1];
      if (last?.kind === 'array') {
        currentLine = appendSegmentWithBoundary(currentLine, renderTjArray(last.items));
      }
      operands = [];
    } else if (token === "'" || token === '"') {
      flushLine();
      const last = operands[operands.length - 1];
      if (last?.kind === 'str') {
        currentLine = appendSegmentWithBoundary(currentLine, last.value);
      }
      operands = [];
    } else if (token === 'T*' || token === 'Td' || token === 'TD' || token === 'Tm') {
      flushLine();
      operands = [];
    } else {
      // Other PDF operators (Tf, TL, Tc, Tw, Tz, Tr, Ts, etc.) consume their operands
      operands = [];
    }
  }

  if (inTextObject) {
    flushLine();
    if (lines.length > 0) {
      blocks.push(lines.join('\n'));
    }
  }

  return blocks.join('\n');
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

function inspectPdfPureNode(pdfBytes: Buffer): PdfInspectionRawResult {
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

  const pagesText: string[] = [];
  if (pageObjectIds.length > 0) {
    for (const pageObjId of pageObjectIds) {
      const pageBody = objects.get(pageObjId) ?? '';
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

export function normalizePdfExtractionText(text: string): string {
  return text
    .replace(/\r\n?|\n|\u2028/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findTokenBoundaryMatch(
  haystack: string,
  needle: string,
  fromIndex: number,
  endLimit: number = haystack.length,
): number {
  if (needle.length === 0) return -1;
  let searchFrom = Math.max(0, fromIndex);
  const maxStart = Math.min(endLimit, haystack.length) - needle.length;
  while (searchFrom <= maxStart) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx === -1 || idx > maxStart) return -1;
    const end = idx + needle.length;
    const validLeft = idx === 0 || haystack[idx - 1] === ' ';
    const validRight = end === haystack.length || haystack[end] === ' ';
    if (validLeft && validRight) {
      return idx;
    }
    searchFrom = idx + 1;
  }
  return -1;
}

function isWhitespaceCodeUnit(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function hasNonWhitespaceInRange(text: string, start: number, end: number): boolean {
  for (let idx = start; idx < end; idx += 1) {
    if (!isWhitespaceCodeUnit(text.charCodeAt(idx))) {
      return true;
    }
  }
  return false;
}

export function verifyOrderedPdfTextCoverage(
  input: VerifyOrderedPdfTextCoverageInput,
): PdfTextCoverageResult {
  if (input.expectedTextParagraphs.length === 0) {
    throw new PdfProofExportError(
      'PDF_TEXT_COVERAGE_FAILED',
      'Exported PDF ordered text coverage failed: expectedTextParagraphs must be non-empty.',
    );
  }

  const rejectUnexpectedText = input.rejectUnexpectedText ?? true;

  const pageStreams: Array<{
    readonly pageIndex: number;
    readonly normalizedText: string;
    readonly startOffset: number;
    readonly endOffset: number;
  }> = [];

  let combinedText = '';
  for (let pageIndex = 0; pageIndex < input.pagesText.length; pageIndex += 1) {
    const normalizedText = normalizePdfExtractionText(input.pagesText[pageIndex] ?? '');
    if (normalizedText.length === 0) continue;
    if (combinedText.length > 0) {
      combinedText += ' ';
    }
    const startOffset = combinedText.length;
    combinedText += normalizedText;
    const endOffset = combinedText.length;
    pageStreams.push({ pageIndex, normalizedText, startOffset, endOffset });
  }

  const perBlockPageIndices: number[][] = input.expectedTextParagraphs.map(() => []);
  const perPageBlockIndicesRaw: number[][] = input.pagesText.map(() => []);
  const missingParagraphIndices: number[] = [];
  const reorderedParagraphIndices: number[] = [];
  const duplicatedParagraphIndicesSet = new Set<number>();
  const unexpectedTextSegments: UnexpectedPdfTextSegment[] = [];
  const ambiguousMatches: PdfTextAmbiguousMatch[] = [];

  const expectedCounts = new Map<string, number>();
  const indicesByText = new Map<string, number[]>();
  const normalizedExpected: string[] = [];

  for (let i = 0; i < input.expectedTextParagraphs.length; i += 1) {
    const norm = normalizePdfExtractionText(input.expectedTextParagraphs[i] ?? '');
    normalizedExpected.push(norm);
    if (norm.length > 0) {
      expectedCounts.set(norm, (expectedCounts.get(norm) ?? 0) + 1);
      const list = indicesByText.get(norm) ?? [];
      list.push(i);
      indicesByText.set(norm, list);
    }
  }

  const matchedSpans: Array<{ readonly paragraphIndex: number; readonly start: number; readonly end: number }> = [];
  let cursor = 0;
  let pageCursor = 0;
  let matchedParagraphCount = 0;

  for (let i = 0; i < normalizedExpected.length; i += 1) {
    const expectedPara = normalizedExpected[i]!;
    if (expectedPara.length === 0) {
      missingParagraphIndices.push(i);
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'empty-expected-paragraph',
      });
      continue;
    }

    const matchStart = findTokenBoundaryMatch(combinedText, expectedPara, cursor);
    if (matchStart === -1) {
      if (cursor === 0 || findTokenBoundaryMatch(combinedText, expectedPara, 0) === -1) {
        missingParagraphIndices.push(i);
      } else {
        reorderedParagraphIndices.push(i);
      }
      continue;
    }

    const matchEnd = matchStart + expectedPara.length;

    const lastSpan = matchedSpans[matchedSpans.length - 1];
    const overlapsPrevious = lastSpan !== undefined && matchStart < lastSpan.end;
    if (overlapsPrevious) {
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'overlapping-match-span',
      });
      continue;
    }

    if (
      matchedSpans.length > 0 &&
      hasNonWhitespaceInRange(combinedText, cursor, matchStart) &&
      findTokenBoundaryMatch(combinedText, expectedPara, matchStart + 1) !== -1
    ) {
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'multiple-candidate-alignments-with-interior-gap',
      });
    }

    matchedSpans.push({ paragraphIndex: i, start: matchStart, end: matchEnd });
    matchedParagraphCount += 1;
    cursor = matchEnd;

    while (pageCursor < pageStreams.length && pageStreams[pageCursor]!.endOffset <= matchStart) {
      pageCursor += 1;
    }
    const touchedPages: number[] = [];
    for (let p = pageCursor; p < pageStreams.length; p += 1) {
      const ps = pageStreams[p]!;
      if (ps.startOffset >= matchEnd) {
        break;
      }
      if (ps.endOffset > matchStart) {
        touchedPages.push(ps.pageIndex);
        perPageBlockIndicesRaw[ps.pageIndex]!.push(i);
      }
    }
    perBlockPageIndices[i] = touchedPages;
  }

  // Build non-whitespace uncovered gap slices outside matchedSpans once for both duplicate
  // and unexpected-text checks, preserving exact original [start, end) offsets.
  const uncoveredRanges: Array<{ readonly start: number; readonly end: number }> = [];
  const pushNonWhitespaceGap = (start: number, end: number): void => {
    if (end > start && hasNonWhitespaceInRange(combinedText, start, end)) {
      uncoveredRanges.push({ start, end });
    }
  };
  if (matchedSpans.length === 0) {
    pushNonWhitespaceGap(0, combinedText.length);
  } else {
    pushNonWhitespaceGap(0, matchedSpans[0]!.start);
    for (let k = 0; k < matchedSpans.length - 1; k += 1) {
      pushNonWhitespaceGap(matchedSpans[k]!.end, matchedSpans[k + 1]!.start);
    }
    pushNonWhitespaceGap(matchedSpans[matchedSpans.length - 1]!.end, combinedText.length);
  }

  // Count matched occurrences per normalized expected paragraph text
  const matchedCountByText = new Map<string, number>();
  for (const span of matchedSpans) {
    const text = normalizedExpected[span.paragraphIndex]!;
    matchedCountByText.set(text, (matchedCountByText.get(text) ?? 0) + 1);
  }

  // Detect duplicated paragraphs only from extra occurrences in uncovered gap slices
  // (or if matchedSpans claimed more than expectedCount) — never penalizing substrings
  // inside another legitimately matched paragraph span.
  for (const [text, expectedCount] of expectedCounts.entries()) {
    const matchedCount = matchedCountByText.get(text) ?? 0;
    let isDuplicated = matchedCount > expectedCount;
    if (!isDuplicated && uncoveredRanges.length > 0) {
      for (const range of uncoveredRanges) {
        if (range.end - range.start < text.length) continue;
        const idx = findTokenBoundaryMatch(combinedText, text, range.start, range.end);
        if (idx !== -1) {
          isDuplicated = true;
          break;
        }
      }
    }
    if (isDuplicated) {
      for (const idx of indicesByText.get(text) ?? []) {
        duplicatedParagraphIndicesSet.add(idx);
      }
    }
  }
  const duplicatedParagraphIndices = [...duplicatedParagraphIndicesSet].sort((a, b) => a - b);

  // Detect unmatched leading, interior, and trailing non-whitespace text slices
  if (rejectUnexpectedText) {
    for (const range of uncoveredRanges) {
      const trimmed = combinedText.slice(range.start, range.end).trim();
      if (trimmed.length > 0) {
        unexpectedTextSegments.push({
          startOffset: range.start,
          endOffset: range.end,
          charLength: trimmed.length,
          preview: trimmed.slice(0, 120),
        });
      }
    }
  }

  const hasViolation =
    missingParagraphIndices.length > 0 ||
    reorderedParagraphIndices.length > 0 ||
    duplicatedParagraphIndices.length > 0 ||
    unexpectedTextSegments.length > 0 ||
    ambiguousMatches.length > 0;

  if (hasViolation) {
    throw new PdfProofExportError(
      'PDF_TEXT_COVERAGE_FAILED',
      `Exported PDF ordered text coverage failed: missing=[${missingParagraphIndices.join(', ')}], reordered=[${reorderedParagraphIndices.join(', ')}], duplicated=[${duplicatedParagraphIndices.join(', ')}], unexpectedCount=${unexpectedTextSegments.length}, ambiguousCount=${ambiguousMatches.length}.`,
    );
  }

  return {
    normalizationContract: PDF_EXTRACTION_NORMALIZATION_CONTRACT,
    matchedParagraphCount,
    perBlockPageIndices,
    perPageBlockIndices: perPageBlockIndicesRaw,
    missingParagraphIndices,
    reorderedParagraphIndices,
    duplicatedParagraphIndices,
    unexpectedTextSegments,
    ambiguousMatches,
  };
}

export interface InspectExportedPdfOptions {
  readonly searchDirs?: readonly string[];
  readonly allowDiagnosticFallback?: boolean;
  readonly maxPageCount?: number;
  readonly totalTimeoutMs?: number;
  readonly pageConcurrency?: number;
}

export async function inspectExportedPdfFile(
  pdfPath: string,
  options?: InspectExportedPdfOptions,
): Promise<PdfInspectionRawResult> {
  const usingDefaultTrustedSearchDirs = options?.searchDirs === undefined;
  const searchDirs = options?.searchDirs ?? POPPLER_SEARCH_DIRS;
  const allowDiagnosticFallback = options?.allowDiagnosticFallback ?? false;
  const maxPageCount = options?.maxPageCount ?? POPPLER_MAX_PAGE_COUNT;
  const totalTimeoutMs = options?.totalTimeoutMs ?? POPPLER_TOTAL_TIMEOUT_MS;
  const pageConcurrency = options?.pageConcurrency ?? POPPLER_PAGE_CONCURRENCY;

  if (!Number.isSafeInteger(maxPageCount) || maxPageCount < 0) {
    throw new PdfProofExportError(
      'PDF_INSPECTION_FAILED',
      `Invalid maxPageCount (${String(maxPageCount)}) for "${pdfPath}".`,
    );
  }
  if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs <= 0) {
    throw new PdfProofExportError(
      'PDF_INSPECTION_FAILED',
      `Invalid totalTimeoutMs (${String(totalTimeoutMs)}) for "${pdfPath}".`,
    );
  }

  const pdfinfoBin = await resolvePopplerBinary('pdfinfo', searchDirs, usingDefaultTrustedSearchDirs);
  const pdftotextBin = await resolvePopplerBinary('pdftotext', searchDirs, usingDefaultTrustedSearchDirs);

  if (pdfinfoBin && pdftotextBin) {
    const childEnv = buildScrubbedChildEnv();
    let infoStdout = '';
    try {
      const infoRes = await execFileAsync(pdfinfoBin, [pdfPath], {
        shell: false,
        timeout: POPPLER_TIMEOUT_MS,
        maxBuffer: POPPLER_MAX_BUFFER_BYTES,
        env: childEnv,
      });
      infoStdout = String(infoRes.stdout ?? '');
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
      if (errCode === 'ENOENT') {
        if (!allowDiagnosticFallback) {
          throw new PdfProofExportError(
            'PDF_EXTRACTOR_UNAVAILABLE',
            `Poppler binaries (pdfinfo/pdftotext) failed with ENOENT for "${pdfPath}" and allowDiagnosticFallback is false.`,
          );
        }
        const bytes = await readFile(pdfPath);
        return inspectPdfPureNode(bytes);
      }
      throw new PdfProofExportError(
        'PDF_INSPECTION_FAILED',
        `Poppler PDF inspection failed for "${pdfPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const pagesMatch = infoStdout.match(/^Pages:\s*(\d+)\b/m);
    if (!pagesMatch) {
      throw new PdfProofExportError(
        'PDF_INSPECTION_FAILED',
        `pdfinfo output did not report a valid Pages count for "${pdfPath}".`,
      );
    }
    const pageCount = Number.parseInt(pagesMatch[1]!, 10);
    if (!Number.isSafeInteger(pageCount) || pageCount < 0) {
      throw new PdfProofExportError(
        'PDF_INSPECTION_FAILED',
        `pdfinfo reported invalid Pages count (${pagesMatch[1]}) for "${pdfPath}".`,
      );
    }
    if (pageCount > maxPageCount) {
      throw new PdfProofExportError(
        'PDF_INSPECTION_FAILED',
        `pdfinfo reported ${pageCount} pages, exceeding maximum allowed page count (${maxPageCount}) for "${pdfPath}".`,
      );
    }

    const pagesText = new Array<string>(pageCount);
    if (pageCount > 0) {
      const deadlineMs = Date.now() + totalTimeoutMs;
      const workerCount = Math.max(1, Math.min(pageCount, Math.trunc(pageConcurrency)));
      let nextPage = 1;
      let aborted = false;

      const worker = async (): Promise<void> => {
        while (!aborted) {
          const pageNumber = nextPage;
          if (pageNumber > pageCount) return;
          nextPage += 1;

          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) {
            aborted = true;
            throw new PdfProofExportError(
              'PDF_INSPECTION_FAILED',
              `Poppler per-page PDF extraction exceeded total timeout budget (${totalTimeoutMs}ms) at page ${pageNumber}/${pageCount} for "${pdfPath}".`,
            );
          }

          try {
            const pageRes = await execFileAsync(
              pdftotextBin,
              ['-enc', 'UTF-8', '-f', String(pageNumber), '-l', String(pageNumber), pdfPath, '-'],
              {
                shell: false,
                timeout: Math.min(POPPLER_TIMEOUT_MS, remainingMs),
                maxBuffer: POPPLER_MAX_BUFFER_BYTES,
                env: childEnv,
              },
            );
            const rawPageText = String(pageRes.stdout ?? '');
            pagesText[pageNumber - 1] = rawPageText.endsWith('\f')
              ? rawPageText.slice(0, -1)
              : rawPageText;
          } catch (error) {
            aborted = true;
            throw error;
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } catch (error) {
        if (error instanceof PdfProofExportError) {
          throw error;
        }
        const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
        if (errCode === 'ENOENT') {
          if (!allowDiagnosticFallback) {
            throw new PdfProofExportError(
              'PDF_EXTRACTOR_UNAVAILABLE',
              `Poppler binaries (pdfinfo/pdftotext) failed with ENOENT for "${pdfPath}" and allowDiagnosticFallback is false.`,
            );
          }
          const bytes = await readFile(pdfPath);
          return inspectPdfPureNode(bytes);
        }
        throw new PdfProofExportError(
          'PDF_INSPECTION_FAILED',
          `Poppler PDF per-page extraction failed for "${pdfPath}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const result: PdfInspectionRawResult = {
      pageCount,
      pagesText,
      extractionMethod: 'poppler-pdfinfo-pdftotext',
    };
    if (usingDefaultTrustedSearchDirs) {
      Object.defineProperty(result, AUTHENTICATED_POPPLER_BRAND, {
        value: true,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    return result;
  }

  if (!allowDiagnosticFallback) {
    throw new PdfProofExportError(
      'PDF_EXTRACTOR_UNAVAILABLE',
      `Poppler binaries (pdfinfo/pdftotext) were not found in [${searchDirs.join(', ')}] and allowDiagnosticFallback is false.`,
    );
  }

  const bytes = await readFile(pdfPath);
  return inspectPdfPureNode(bytes);
}

export function assertLivePdfQualificationAcceptance(
  receipt: NativePdfProofReceipt,
  expectedTextParagraphs: readonly string[],
): void {
  if (!receipt || receipt.ok !== true || receipt.proofClassification !== 'native-produced-unreviewed') {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires a valid receipt with proofClassification === "native-produced-unreviewed".',
    );
  }

  const inspection = receipt.pdfInspection;
  if (!inspection) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires a populated pdfInspection summary.',
    );
  }

  if (
    receipt.extractorTrust !== 'full-capability-poppler' ||
    inspection.extractorTrust !== 'full-capability-poppler'
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires extractorTrust === "full-capability-poppler" (got receipt=${String(receipt.extractorTrust)}, inspection=${String(inspection.extractorTrust)}).`,
    );
  }

  if (
    receipt.pdfTextStatus !== 'PDF_TEXT_VERIFIED' ||
    inspection.pdfTextStatus !== 'PDF_TEXT_VERIFIED'
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires pdfTextStatus === "PDF_TEXT_VERIFIED" (got receipt=${String(receipt.pdfTextStatus)}, inspection=${String(inspection.pdfTextStatus)}).`,
    );
  }

  if (inspection.textCoverageVerified !== true || inspection.orderedCoveragePassed !== true) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires textCoverageVerified === true and orderedCoveragePassed === true (got textCoverageVerified=${String(inspection.textCoverageVerified)}, orderedCoveragePassed=${String(inspection.orderedCoveragePassed)}).`,
    );
  }

  if (
    expectedTextParagraphs.length === 0 ||
    inspection.perBlockPageIndices.length !== expectedTextParagraphs.length
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires non-empty expectedTextParagraphs matching perBlockPageIndices length (expected=${expectedTextParagraphs.length}, actual=${inspection.perBlockPageIndices.length}).`,
    );
  }

  for (let i = 0; i < inspection.perBlockPageIndices.length; i += 1) {
    const blockPages = inspection.perBlockPageIndices[i];
    if (!Array.isArray(blockPages) || blockPages.length === 0) {
      throw new PdfProofExportError(
        'PDF_QUALIFICATION_UNVERIFIED',
        `Block ${i} is not mapped to any PDF page in perBlockPageIndices.`,
      );
    }
    for (let k = 0; k < blockPages.length; k += 1) {
      const pageIdx = blockPages[k]!;
      if (!Number.isSafeInteger(pageIdx) || pageIdx < 0 || pageIdx >= inspection.pageCount) {
        throw new PdfProofExportError(
          'PDF_QUALIFICATION_UNVERIFIED',
          `Block ${i} contains out-of-range page index ${String(pageIdx)} (pageCount=${inspection.pageCount}).`,
        );
      }
      if (k > 0 && pageIdx < blockPages[k - 1]!) {
        throw new PdfProofExportError(
          'PDF_QUALIFICATION_UNVERIFIED',
          `Block ${i} has non-monotonic page span [${blockPages.join(', ')}].`,
        );
      }
    }
    if (i > 0) {
      const prevPages = inspection.perBlockPageIndices[i - 1]!;
      const prevLastPage = prevPages[prevPages.length - 1]!;
      if (blockPages[0]! < prevLastPage) {
        throw new PdfProofExportError(
          'PDF_QUALIFICATION_UNVERIFIED',
          `Block ${i} starts on page ${blockPages[0]!} before previous block ${i - 1} ended on page ${prevLastPage}.`,
        );
      }
    }
  }

  if (
    inspection.missingParagraphIndices.length !== 0 ||
    inspection.reorderedParagraphIndices.length !== 0 ||
    inspection.duplicatedParagraphIndices.length !== 0 ||
    inspection.unexpectedTextSegments.length !== 0 ||
    inspection.ambiguousMatches.length !== 0
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires zero missing, reordered, duplicated, unexpected, or ambiguous text coverage findings.',
    );
  }

  const preflight = receipt.preflightSummary;
  if (
    preflight.hasOverset !== false ||
    preflight.oversetStoryIds.length !== 0 ||
    preflight.oversetFrameIds.length !== 0 ||
    preflight.hasMissingFonts !== false ||
    preflight.missingFonts.length !== 0 ||
    preflight.unmeasurableOversetStoryIds.length !== 0 ||
    preflight.unmeasurableOversetFrameIds.length !== 0
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires zero overset, zero missing fonts, and zero unmeasurable overset stories/frames.',
    );
  }
}

export async function exportNativePdfProof(
  request: NativePdfProofRequest,
): Promise<NativePdfProofReceipt> {
  if (request.prohibitCustomInspector === true) {
    if (request.pdfInspector !== undefined || request.popplerSearchDirs !== undefined) {
      throw new PdfProofExportError(
        'PDF_INSPECTOR_INJECTION_FORBIDDEN',
        'Custom PDF inspector or custom Poppler search directory injection is forbidden in live qualification mode.',
      );
    }
    if (request.allowDiagnosticFallback === true) {
      throw new PdfProofExportError(
        'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
        'Diagnostic pure-Node PDF fallback is forbidden when prohibitCustomInspector is true.',
      );
    }
  }

  const preset = request.pdfExportPreset ?? '[High Quality Print]';

  // 1. Dispatch export-pdf-proof to InDesign host
  const exportDispatch = await request.runner({
    runDir: request.runDir,
    stepName: 'export-pdf-proof',
    params: {
      operation: 'export-pdf-proof',
      expectedNativeDocumentId: request.targetDocument.nativeDocumentId,
      expectedPath: request.targetDocument.filePath,
      destinationPath: request.destinationPdfPath,
      allowedFolder: request.allowedFolder,
      pdfExportPreset: preset,
    },
    timeoutMs: request.timeoutMs ?? 20_000,
  });

  const exportResult = exportDispatch.parsedResult;
  if (!exportResult || !exportResult.ok) {
    throw new PdfProofExportError(
      'PDF_EXPORT_FAILED',
      String(exportResult?.error ?? 'Failed to export native PDF proof from InDesign host'),
    );
  }

  // 2. Independent on-disk verification of the exported PDF file
  const pdfStat = await verifyAndHashRegularFile(request.destinationPdfPath);
  if (pdfStat.sizeBytes === 0) {
    throw new PdfProofExportError('PDF_EMPTY_FILE', `Exported PDF file has 0 bytes at ${request.destinationPdfPath}`);
  }

  // 3. Preflight summary extraction & fail-closed unmeasurable overset guard (R14-04)
  const rawPreflight = (exportResult.preflightSummary ?? {}) as Record<string, any>;
  const oversetStoryIds = Array.isArray(rawPreflight.oversetStoryIds) ? rawPreflight.oversetStoryIds.map(String) : [];
  const oversetFrameIds = Array.isArray(rawPreflight.oversetFrameIds) ? rawPreflight.oversetFrameIds.map(String) : [];
  const unmeasurableOversetStoryIds = Array.isArray(rawPreflight.unmeasurableOversetStoryIds)
    ? rawPreflight.unmeasurableOversetStoryIds.map(String)
    : [];
  const unmeasurableOversetFrameIds = Array.isArray(rawPreflight.unmeasurableOversetFrameIds)
    ? rawPreflight.unmeasurableOversetFrameIds.map(String)
    : [];
  const preflightSummary = {
    hasOverset: Boolean(rawPreflight.hasOverset),
    oversetStoryIds,
    oversetFrameIds,
    unmeasurableOversetStoryIds,
    unmeasurableOversetFrameIds,
    hasMissingFonts: Boolean(rawPreflight.hasMissingFonts),
    missingFonts: Array.isArray(rawPreflight.missingFonts) ? rawPreflight.missingFonts.map(String) : [],
  };

  if (unmeasurableOversetStoryIds.length > 0 || unmeasurableOversetFrameIds.length > 0) {
    throw new PdfProofExportError(
      'PDF_OVERSET_UNMEASURABLE',
      `Native PDF preflight reported unmeasurable overset state (stories=[${unmeasurableOversetStoryIds.join(', ')}], frames=[${unmeasurableOversetFrameIds.join(', ')}]).`,
    );
  }

  const nativeReportedPageCount =
    typeof exportResult.pageCount === 'number' && Number.isFinite(exportResult.pageCount)
      ? exportResult.pageCount
      : undefined;

  // 4. Conditional multi-page & ordered text-coverage PDF inspection
  const shouldInspectPdf =
    request.minPageCount !== undefined ||
    request.expectedTextParagraphs !== undefined ||
    request.pdfInspector !== undefined ||
    request.popplerSearchDirs !== undefined;

  const allowDiagnosticFallback = request.allowDiagnosticFallback ?? false;
  const requireFullCapabilityExtractor =
    request.requireFullCapabilityExtractor ??
    (request.minPageCount !== undefined ||
      request.expectedTextParagraphs !== undefined ||
      request.prohibitCustomInspector === true);

  let pdfInspection: PdfInspectionSummary | undefined;
  let extractorTrust: PdfExtractorTrust | undefined;
  let pdfTextStatus: PdfTextStatus = 'PDF_TEXT_UNVERIFIED';
  let resolvedPageCount = nativeReportedPageCount;

  if (shouldInspectPdf) {
    let inspected: PdfInspectionRawResult;
    try {
      inspected = request.pdfInspector
        ? await request.pdfInspector(pdfStat.canonicalPath)
        : await inspectExportedPdfFile(pdfStat.canonicalPath, {
            allowDiagnosticFallback,
            ...(request.popplerSearchDirs !== undefined ? { searchDirs: request.popplerSearchDirs } : {}),
          });
    } catch (error) {
      if (error instanceof PdfProofExportError) {
        throw error;
      }
      throw new PdfProofExportError(
        'PDF_INSPECTION_FAILED',
        `PDF inspection failed for "${pdfStat.canonicalPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (
      inspected.extractionMethod === 'node-pdf-structural-fallback' &&
      requireFullCapabilityExtractor &&
      !allowDiagnosticFallback
    ) {
      throw new PdfProofExportError(
        'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
        'Pure-Node structural PDF fallback is disallowed when requireFullCapabilityExtractor is true and allowDiagnosticFallback is false.',
      );
    }

    const isAuthenticatedPoppler =
      request.pdfInspector === undefined &&
      request.popplerSearchDirs === undefined &&
      Boolean((inspected as unknown as Record<symbol, unknown>)[AUTHENTICATED_POPPLER_BRAND] === true);

    extractorTrust = isAuthenticatedPoppler
      ? 'full-capability-poppler'
      : inspected.extractionMethod === 'node-pdf-structural-fallback'
        ? 'diagnostic-node-fallback'
        : 'custom-pdf-inspector';

    const perPageCharCounts = inspected.pagesText.map((pageText) => pageText.replace(/\s+/g, '').length);
    const nonEmptyPageCount = perPageCharCounts.filter((count) => count > 0).length;

    if (request.minPageCount !== undefined) {
      if (
        (nativeReportedPageCount !== undefined && nativeReportedPageCount < request.minPageCount) ||
        inspected.pageCount < request.minPageCount ||
        nonEmptyPageCount < request.minPageCount
      ) {
        throw new PdfProofExportError(
          'PDF_INSUFFICIENT_PAGES',
          `Exported PDF failed minPageCount=${request.minPageCount} check (nativePageCount=${String(nativeReportedPageCount ?? 'n/a')}, inspectedPageCount=${inspected.pageCount}, nonEmptyPageCount=${nonEmptyPageCount}).`,
        );
      }
    }

    let coverageResult: PdfTextCoverageResult | undefined;
    let orderedCoveragePassed = false;
    if (request.expectedTextParagraphs !== undefined) {
      if (request.expectedTextParagraphs.length === 0) {
        throw new PdfProofExportError(
          'PDF_TEXT_COVERAGE_FAILED',
          'Exported PDF ordered text coverage failed: expectedTextParagraphs must be non-empty.',
        );
      }
      coverageResult = verifyOrderedPdfTextCoverage({
        pagesText: inspected.pagesText,
        expectedTextParagraphs: request.expectedTextParagraphs,
        rejectUnexpectedText: request.rejectUnexpectedText,
      });
      orderedCoveragePassed = true;
      if (extractorTrust === 'full-capability-poppler') {
        pdfTextStatus = 'PDF_TEXT_VERIFIED';
      }
    }

    const textCoverageVerified =
      orderedCoveragePassed &&
      extractorTrust === 'full-capability-poppler' &&
      pdfTextStatus === 'PDF_TEXT_VERIFIED';

    pdfInspection = {
      pageCount: inspected.pageCount,
      nonEmptyPageCount,
      perPageCharCounts,
      extractionMethod: inspected.extractionMethod,
      normalizationContract: PDF_EXTRACTION_NORMALIZATION_CONTRACT,
      extractorTrust,
      pdfTextStatus,
      orderedCoveragePassed,
      textCoverageVerified,
      perBlockPageIndices: coverageResult?.perBlockPageIndices ?? [],
      perPageBlockIndices: coverageResult?.perPageBlockIndices ?? inspected.pagesText.map(() => []),
      missingParagraphIndices: coverageResult?.missingParagraphIndices ?? [],
      reorderedParagraphIndices: coverageResult?.reorderedParagraphIndices ?? [],
      duplicatedParagraphIndices: coverageResult?.duplicatedParagraphIndices ?? [],
      unexpectedTextSegments: coverageResult?.unexpectedTextSegments ?? [],
      ambiguousMatches: coverageResult?.ambiguousMatches ?? [],
    };
    if (resolvedPageCount === undefined) {
      resolvedPageCount = inspected.pageCount;
    }
  }

  // 5. Honest proof classification: strictly "native-produced-unreviewed"
  const proofClassification: HonestProofClassification = 'native-produced-unreviewed';
  const now = new Date().toISOString();
  const hostVersion = request.hostVersion ?? 'Adobe InDesign (Native Host)';

  // Build provenance receipt digest
  const receiptPayload = {
    jobId: request.jobId,
    hostVersion,
    sourceSha256: request.sourceSha256,
    derivativeSha256: request.derivativeSha256,
    pdfSha256: pdfStat.sha256,
    exportPreset: preset,
    proofClassification,
    pdfTextStatus,
    ...(extractorTrust !== undefined ? { extractorTrust } : {}),
    preflightSummary,
    ...(resolvedPageCount !== undefined ? { pageCount: resolvedPageCount } : {}),
    ...(pdfInspection !== undefined ? { pdfInspection } : {}),
    timestamp: now,
  };
  const receiptDigest = createHash('sha256').update(JSON.stringify(receiptPayload), 'utf8').digest('hex');

  return {
    ok: true,
    pdfPath: pdfStat.canonicalPath,
    pdfSha256: pdfStat.sha256,
    pdfSizeBytes: pdfStat.sizeBytes,
    pdfInode: pdfStat.inode,
    pdfDevice: pdfStat.device,
    ...(resolvedPageCount !== undefined ? { pageCount: resolvedPageCount } : {}),
    pdfTextStatus,
    ...(extractorTrust !== undefined ? { extractorTrust } : {}),
    ...(pdfInspection !== undefined ? { pdfInspection } : {}),
    proofClassification,
    pdfExportPreset: String(exportResult.pdfExportPreset ?? preset),
    preflightSummary,
    provenance: {
      jobId: request.jobId,
      hostVersion,
      sourceSha256: request.sourceSha256,
      derivativeSha256: request.derivativeSha256,
      pdfSha256: pdfStat.sha256,
      exportPreset: preset,
      proofClassification,
      timestamp: now,
      receiptDigest,
    },
    durationMs: exportDispatch.durationMs,
    capturedAt: String(exportResult.capturedAt ?? now),
  };
}
