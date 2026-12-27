import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
} from './appleevent-runner.ts';
import { buildScrubbedChildEnv } from './child-env.ts';
import { inspectPdfPureNode as inspectPdfPureNodeRaw } from './pdf-structural-fallback.ts';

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

function inspectPdfPureNode(pdfBytes: Buffer): PdfInspectionRawResult {
  return inspectPdfPureNodeRaw(
    pdfBytes,
    (message) => new PdfProofExportError('PDF_INSPECTION_FAILED', message),
  );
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
