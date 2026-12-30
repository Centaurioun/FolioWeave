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

function splitPopplerPages(textStdout: string, pageCount: number, pdfPath: string): string[] {
  const rawPages = textStdout.split('\f');
  if (rawPages.length > pageCount && rawPages[rawPages.length - 1] === '') {
    rawPages.pop();
  }
  if (rawPages.length > pageCount) {
    throw new PdfProofExportError(
      'PDF_INSPECTION_FAILED',
      `pdftotext page segmentation mismatch for "${pdfPath}": extracted ${rawPages.length} form-feed segments for ${pageCount} reported PDF page(s).`,
    );
  }
  const pagesText = [...rawPages];
  while (pagesText.length < pageCount) {
    pagesText.push('');
  }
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
  const pdfinfoBin = await resolvePopplerBinary('pdfinfo', searchDirs, usingDefaultTrustedSearchDirs);
  const pdftotextBin = await resolvePopplerBinary('pdftotext', searchDirs, usingDefaultTrustedSearchDirs);

  if (pdfinfoBin && pdftotextBin) {
    let infoStdout = '';
    let textStdout = '';
    try {
      const infoRes = await execFileAsync(pdfinfoBin, [pdfPath], {
        shell: false,
        timeout: POPPLER_TIMEOUT_MS,
        maxBuffer: POPPLER_MAX_BUFFER_BYTES,
        env: buildScrubbedChildEnv(),
      });
      infoStdout = String(infoRes.stdout ?? '');

      const textRes = await execFileAsync(pdftotextBin, ['-enc', 'UTF-8', pdfPath, '-'], {
        shell: false,
        timeout: POPPLER_TIMEOUT_MS,
        maxBuffer: POPPLER_MAX_BUFFER_BYTES,
        env: buildScrubbedChildEnv(),
      });
      textStdout = String(textRes.stdout ?? '');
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

    const pageCount = parsePopplerPageCount(infoStdout, pdfPath);
    const pagesText = splitPopplerPages(textStdout, pageCount, pdfPath);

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
