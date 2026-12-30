import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildScrubbedChildEnv } from '../child-env.ts';
import {
  PdfProofExportError,
  type InspectExportedPdfOptions,
  type PdfInspectionRawResult,
} from './contracts.ts';
import { inspectPdfPureNode } from './pdf-stream-parser.ts';

const execFileAsync = promisify(execFile);

const POPPLER_SEARCH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] as const;
const TRUSTED_POPPLER_PREFIXES = ['/opt/homebrew/', '/usr/local/', '/usr/', '/bin/'] as const;
const POPPLER_TIMEOUT_MS = 10_000;
const POPPLER_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const POPPLER_MAX_PAGE_COUNT = 2_000;
const POPPLER_PAGE_CONCURRENCY = 4;
const POPPLER_TOTAL_TIMEOUT_MS = 60_000;
const AUTHENTICATED_POPPLER_BRAND: unique symbol = Symbol('folioweave.authenticatedPopplerExtraction');

const PNG_MAGIC_HEX = '89504e470d0a1a0a';
const PNG_IEND_HEX = '49454e44ae426082';
const PNG_MIN_LENGTH_BYTES = 45;

export function hasAuthenticatedPopplerBrand(result: PdfInspectionRawResult): boolean {
  return Boolean((result as unknown as Record<symbol, unknown>)[AUTHENTICATED_POPPLER_BRAND] === true);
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

function parsePopplerPageCount(infoStdout: string, pdfPath: string): number {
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
  return pageCount;
}

interface PopplerExtractionLimits {
  readonly maxPageCount: number;
  readonly totalTimeoutMs: number;
  readonly pageConcurrency: number;
}

function resolvePopplerLimits(
  pdfPath: string,
  options?: InspectExportedPdfOptions,
): PopplerExtractionLimits {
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

  return { maxPageCount, totalTimeoutMs, pageConcurrency };
}

async function handlePopplerExecutionError(
  error: unknown,
  pdfPath: string,
  allowDiagnosticFallback: boolean,
  failureContext: string,
): Promise<PdfInspectionRawResult> {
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
    `${failureContext} for "${pdfPath}": ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function extractSinglePopplerPage(input: {
  readonly pdftotextBin: string;
  readonly pdfPath: string;
  readonly pageNumber: number;
  readonly pageCount: number;
  readonly deadlineMs: number;
  readonly totalTimeoutMs: number;
  readonly childEnv: NodeJS.ProcessEnv;
}): Promise<string> {
  const remainingMs = input.deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new PdfProofExportError(
      'PDF_INSPECTION_FAILED',
      `Poppler per-page PDF extraction exceeded total timeout budget (${input.totalTimeoutMs}ms) at page ${input.pageNumber}/${input.pageCount} for "${input.pdfPath}".`,
    );
  }
  const pageRes = await execFileAsync(
    input.pdftotextBin,
    ['-enc', 'UTF-8', '-f', String(input.pageNumber), '-l', String(input.pageNumber), input.pdfPath, '-'],
    {
      shell: false,
      timeout: Math.min(POPPLER_TIMEOUT_MS, remainingMs),
      maxBuffer: POPPLER_MAX_BUFFER_BYTES,
      env: input.childEnv,
    },
  );
  const rawPageText = String(pageRes.stdout ?? '');
  return rawPageText.endsWith('\f') ? rawPageText.slice(0, -1) : rawPageText;
}

async function extractPopplerPagesIndividually(input: {
  readonly pdftotextBin: string;
  readonly pdfPath: string;
  readonly pageCount: number;
  readonly limits: PopplerExtractionLimits;
  readonly childEnv: NodeJS.ProcessEnv;
}): Promise<string[]> {
  const pagesText = new Array<string>(input.pageCount);
  if (input.pageCount === 0) {
    return pagesText;
  }

  const deadlineMs = Date.now() + input.limits.totalTimeoutMs;
  const workerCount = Math.max(1, Math.min(input.pageCount, Math.trunc(input.limits.pageConcurrency)));
  let nextPage = 1;
  let aborted = false;

  const worker = async (): Promise<void> => {
    while (!aborted) {
      const pageNumber = nextPage;
      if (pageNumber > input.pageCount) return;
      nextPage += 1;
      try {
        pagesText[pageNumber - 1] = await extractSinglePopplerPage({
          pdftotextBin: input.pdftotextBin,
          pdfPath: input.pdfPath,
          pageNumber,
          pageCount: input.pageCount,
          deadlineMs,
          totalTimeoutMs: input.limits.totalTimeoutMs,
          childEnv: input.childEnv,
        });
      } catch (error) {
        aborted = true;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return pagesText;
}

function isValidPngProofBuffer(data: Buffer, maxDimension: number): boolean {
  return (
    data.length >= PNG_MIN_LENGTH_BYTES &&
    data.subarray(0, 8).toString('hex') === PNG_MAGIC_HEX &&
    data.readUInt32BE(16) <= maxDimension &&
    data.readUInt32BE(20) <= maxDimension &&
    data.subarray(-8).toString('hex') === PNG_IEND_HEX
  );
}

export async function nativeProofDependencies() {
  const [info, text] = await Promise.all([resolvePopplerBinary('pdfinfo'), resolvePopplerBinary('pdftotext')]);
  return { pdfinfo: Boolean(info), pdftotext: Boolean(text) };
}

export async function inspectExportedPdfFile(
  pdfPath: string,
  options?: InspectExportedPdfOptions,
): Promise<PdfInspectionRawResult> {
  const usingDefaultTrustedSearchDirs = options?.searchDirs === undefined;
  const searchDirs = options?.searchDirs ?? POPPLER_SEARCH_DIRS;
  const allowDiagnosticFallback = options?.allowDiagnosticFallback ?? false;
  const limits = resolvePopplerLimits(pdfPath, options);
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
      return handlePopplerExecutionError(error, pdfPath, allowDiagnosticFallback, 'Poppler PDF inspection failed');
    }

    const pageCount = parsePopplerPageCount(infoStdout, pdfPath);
    if (pageCount > limits.maxPageCount) {
      throw new PdfProofExportError(
        'PDF_INSPECTION_FAILED',
        `pdfinfo reported ${pageCount} pages, exceeding maximum allowed page count (${limits.maxPageCount}) for "${pdfPath}".`,
      );
    }

    let pagesText: string[];
    try {
      pagesText = await extractPopplerPagesIndividually({
        pdftotextBin,
        pdfPath,
        pageCount,
        limits,
        childEnv,
      });
    } catch (error) {
      return handlePopplerExecutionError(
        error,
        pdfPath,
        allowDiagnosticFallback,
        'Poppler PDF per-page extraction failed',
      );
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

export async function renderProofPage(pdf: Buffer, page: number, total: number, scale: 960 | 1920) {
  if (!Number.isSafeInteger(page) || page < 1 || page > total || ![960, 1920].includes(scale)) {
    throw new Error('INVALID_PROOF_PAGE');
  }
  const binary = await resolvePopplerBinary('pdftoppm');
  if (!binary) throw new Error('PROOF_RENDERER_UNAVAILABLE');
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      binary,
      ['-f', String(page), '-l', String(page), '-singlefile', '-scale-to', String(scale), '-png', '-'],
      {
        encoding: 'buffer',
        env: buildScrubbedChildEnv(),
        timeout: 15000,
        maxBuffer: 20 * 1024 * 1024,
        killSignal: 'SIGKILL',
      },
      (error, data) => {
        if (error || !isValidPngProofBuffer(data, scale)) {
          return reject(new Error('PROOF_RENDER_FAILED'));
        }
        resolve(data);
      },
    );
    if (!child.stdin) {
      child.kill();
      reject(new Error('PROOF_INPUT_UNAVAILABLE'));
      return;
    }
    child.stdin.on('error', () => {
      child.kill();
      reject(new Error('PROOF_INPUT_FAILED'));
    });
    child.stdin.end(pdf);
  });
}
