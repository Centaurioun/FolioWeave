import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  NativeProofPageImageSchema,
  type NativeProofPageImage,
} from '../../../contracts/src/r14/native-composition-delivery.ts';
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

function isTrustedPopplerFile(
  canonical: string,
  st: Stats,
  requireTrustedPrefix: boolean,
): boolean {
  const safeFile = st.isFile() && !st.isSymbolicLink() && (st.mode & 0o002) === 0;
  if (!safeFile) {
    return false;
  }
  return !requireTrustedPrefix || TRUSTED_POPPLER_PREFIXES.some((prefix) => canonical.startsWith(prefix));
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
      if (isTrustedPopplerFile(canonical, st, requireTrustedPrefix)) {
        return canonical;
      }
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
    return readDiagnosticNodeFallback(
      pdfPath,
      allowDiagnosticFallback,
      `Poppler binaries (pdfinfo/pdftotext) failed with ENOENT for "${pdfPath}" and allowDiagnosticFallback is false.`,
    );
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
  if (data.length < PNG_MIN_LENGTH_BYTES) return false;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  return (
    data.subarray(0, 8).toString('hex') === PNG_MAGIC_HEX &&
    width > 0 &&
    height > 0 &&
    width <= maxDimension + 2 &&
    height <= maxDimension + 2 &&
    data.subarray(-8).toString('hex') === PNG_IEND_HEX
  );
}

export async function nativeProofDependencies() {
  const [info, text] = await Promise.all([resolvePopplerBinary('pdfinfo'), resolvePopplerBinary('pdftotext')]);
  return { pdfinfo: Boolean(info), pdftotext: Boolean(text) };
}

function brandPopplerResult(result: PdfInspectionRawResult, usingDefaultTrustedSearchDirs: boolean): PdfInspectionRawResult {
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

async function readDiagnosticNodeFallback(
  pdfPath: string,
  allowDiagnosticFallback: boolean,
  unavailableMessage: string,
): Promise<PdfInspectionRawResult> {
  if (!allowDiagnosticFallback) {
    throw new PdfProofExportError('PDF_EXTRACTOR_UNAVAILABLE', unavailableMessage);
  }
  const bytes = await readFile(pdfPath);
  return inspectPdfPureNode(bytes);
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

  if (!pdfinfoBin || !pdftotextBin) {
    return readDiagnosticNodeFallback(
      pdfPath,
      allowDiagnosticFallback,
      `Poppler binaries (pdfinfo/pdftotext) were not found in [${searchDirs.join(', ')}] and allowDiagnosticFallback is false.`,
    );
  }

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

  return brandPopplerResult(
    { pageCount, pagesText, extractionMethod: 'poppler-pdfinfo-pdftotext' },
    usingDefaultTrustedSearchDirs,
  );
}

export async function renderProofPage(
  pdf: Buffer,
  page: number,
  total: number,
  scale: 960 | 1920,
  options?: { readonly searchDirs?: readonly string[] },
) {
  if (!Number.isSafeInteger(page) || page < 1 || page > total || ![960, 1920].includes(scale)) {
    throw new Error('INVALID_PROOF_PAGE');
  }
  const binary = await resolvePopplerBinary('pdftoppm', options?.searchDirs, options?.searchDirs === undefined);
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

function parseFontTableRow(line: string, expectedPostScriptName?: string) {
  const flags = /\s(yes|no)\s+(yes|no)\s+(yes|no)\s+\d+\s+\d+\s*$/.exec(line);
  if (!flags) throw new Error('UNKNOWN_FONT_ROW');
  const name = line.trimStart().split(/\s+/, 1)[0] ?? '';
  const isEmbedded = flags[1] === 'yes';
  const isSubset = flags[2] === 'yes';
  const hasUni = flags[3] === 'yes';
  const ps = isSubset ? name.replace(/^[A-Z]{6}\+/, '') : name;
  return {
    isEmbedded,
    isSubset,
    hasUni,
    matchesExpected: Boolean(expectedPostScriptName && ps === expectedPostScriptName),
  };
}

// Keep the same trusted tool resolution and scrubbed environment as PDF text
// inspection. No PDF names, font names or raw tool diagnostics leave this module.
function hasFontTableHeader(lines: readonly string[]): boolean {
  const headerValid = /^name\s+type\s+encoding\s+emb\s+sub\s+uni\s+object ID\s*$/.test(lines[0] ?? '');
  const dividerValid = /^-+(?: +-+){6}\s*$/.test(lines[1] ?? '');
  return headerValid && dividerValid;
}

export function summarizePdfFonts(output: string, expectedPostScriptName?: string) {
  const lines = output.trimEnd().split(/\r?\n/);
  if (!hasFontTableHeader(lines)) {
    throw new Error('UNKNOWN_FONT_TABLE');
  }
  const rows = lines.slice(2);
  let matching = 0;
  let matchingEmbedded = 0;
  let embedded = 0;
  let subset = 0;
  let withoutUnicodeMap = 0;
  for (const line of rows) {
    const parsed = parseFontTableRow(line, expectedPostScriptName);
    matching += parsed.matchesExpected ? 1 : 0;
    matchingEmbedded += parsed.matchesExpected && parsed.isEmbedded ? 1 : 0;
    embedded += parsed.isEmbedded ? 1 : 0;
    subset += parsed.isSubset ? 1 : 0;
    withoutUnicodeMap += parsed.hasUni ? 0 : 1;
  }
  const total = rows.length;
  return {
    state: 'measured' as const,
    total,
    embedded,
    notEmbedded: total - embedded,
    subset,
    withoutUnicodeMap,
    scope: 'pdf-font-resources' as const,
    ...(expectedPostScriptName ? { matching, matchingEmbedded } : {}),
  };
}

async function runPopplerTextStdin(binary: string, args: readonly string[], pdfBytes: Buffer): Promise<{ stdout: string; stderr: string } | null> {
  const invocation = execFileAsync(binary, [...args], {
    shell: false,
    timeout: POPPLER_TIMEOUT_MS,
    maxBuffer: POPPLER_MAX_BUFFER_BYTES,
    env: buildScrubbedChildEnv(),
  });
  let stdinFailed = false;
  const stream = invocation.child.stdin;
  stream?.on('error', () => {
    stdinFailed = true;
  });
  stream?.end(pdfBytes);
  const res = await invocation;
  return stream && !stdinFailed ? { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') } : null;
}

function isPdfInspectionInput(bytes: Buffer): boolean {
  return bytes.length <= 256 * 1024 * 1024 && bytes.toString('ascii', 0, 5) === '%PDF-';
}

export async function inspectProofFonts(
  bytes: Buffer,
  expectedPostScriptName?: string,
  options?: { readonly searchDirs?: readonly string[] },
) {
  const unavailable = { state: 'unavailable' as const };
  const binary = await resolvePopplerBinary('pdffonts', options?.searchDirs, options?.searchDirs === undefined);
  if (!binary || !isPdfInspectionInput(bytes)) {
    return unavailable;
  }
  try {
    const res = await runPopplerTextStdin(binary, ['-'], bytes);
    if (!res || res.stderr.trim()) {
      return unavailable;
    }
    return summarizePdfFonts(res.stdout, expectedPostScriptName);
  } catch {
    return unavailable;
  }
}

function readPngDimensions(data: Buffer): { widthPx: number; heightPx: number } {
  return {
    widthPx: data.readUInt32BE(16),
    heightPx: data.readUInt32BE(20),
  };
}

async function writeProofPngFile(outputDir: string, pageNumber: number, png: Buffer): Promise<string> {
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const name = `page-${String(pageNumber).padStart(3, '0')}.png`;
  const filePath = path.join(outputDir, name);
  const handle = await open(
    filePath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(png);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return filePath;
}

export interface RenderAllProofPagesOptions {
  readonly scale?: 960 | 1920;
  readonly dpi?: number;
  readonly outputDir?: string;
  readonly pageLabels?: readonly (string | null)[];
  readonly maxPages?: number;
  readonly searchDirs?: readonly string[];
}

export interface RenderedProofPageArtifact {
  readonly metadata: NativeProofPageImage;
  readonly pngPath?: string;
  readonly bytes: Buffer;
}

async function renderSingleProofPageArtifact(
  pdfBytes: Buffer,
  pageNumber: number,
  totalPdfPages: number,
  scale: 960 | 1920,
  dpi: number,
  options: RenderAllProofPagesOptions,
): Promise<RenderedProofPageArtifact> {
  const png = await renderProofPage(pdfBytes, pageNumber, totalPdfPages, scale, { searchDirs: options.searchDirs });
  const { widthPx, heightPx } = readPngDimensions(png);
  const pngSha256 = createHash('sha256').update(png).digest('hex');
  const pngPath = options.outputDir ? await writeProofPngFile(options.outputDir, pageNumber, png) : undefined;
  const metadata = NativeProofPageImageSchema.parse({
    pageNumber,
    pageLabel: options.pageLabels?.[pageNumber - 1] ?? null,
    ...(pngPath ? { pngArtifactId: path.basename(pngPath, '.png') } : {}),
    pngSha256,
    widthPx,
    heightPx,
    dpi,
  });
  return { metadata, ...(pngPath ? { pngPath } : {}), bytes: png };
}

export async function renderAllProofPagesToPng(
  pdfPathOrBytes: string | Buffer,
  options: RenderAllProofPagesOptions = {},
): Promise<RenderedProofPageArtifact[]> {
  const pdfBytes = Buffer.isBuffer(pdfPathOrBytes) ? pdfPathOrBytes : await readFile(pdfPathOrBytes);
  const inspection = Buffer.isBuffer(pdfPathOrBytes)
    ? await inspectPdfBytesCount(pdfBytes, options.searchDirs)
    : await inspectExportedPdfFile(pdfPathOrBytes, options.searchDirs !== undefined ? { searchDirs: options.searchDirs } : undefined);
  const totalPages = Math.min(inspection.pageCount, options.maxPages ?? 2000);
  const scale = options.scale ?? 1920;
  const dpi = options.dpi ?? (scale === 1920 ? 150 : 72);
  const rendered: RenderedProofPageArtifact[] = [];
  for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
    rendered.push(await renderSingleProofPageArtifact(pdfBytes, pageNumber, inspection.pageCount, scale, dpi, options));
  }
  return rendered;
}

async function inspectPdfBytesCount(pdfBytes: Buffer, searchDirs?: readonly string[]): Promise<{ pageCount: number }> {
  const pdfinfoBin = await resolvePopplerBinary('pdfinfo', searchDirs, searchDirs === undefined);
  if (!pdfinfoBin) {
    throw new PdfProofExportError('PDF_EXTRACTOR_UNAVAILABLE', 'pdfinfo binary unavailable.');
  }
  const invocation = execFileAsync(pdfinfoBin, ['-'], {
    shell: false,
    timeout: POPPLER_TIMEOUT_MS,
    maxBuffer: POPPLER_MAX_BUFFER_BYTES,
    env: buildScrubbedChildEnv(),
  });
  invocation.child.stdin?.end(pdfBytes);
  const { stdout } = await invocation;
  return { pageCount: parsePopplerPageCount(String(stdout ?? ''), '<buffer>') };
}
