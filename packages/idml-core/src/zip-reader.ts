import zlib from 'node:zlib';
import {
  COMPRESSION_METHOD_STORE,
  MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK,
  parseZipCentralDirectory,
  verifyZipLayout,
  type ParsedCentralDirectoryEntry,
  type ParsedZipDirectory,
} from './zip-layout.ts';

export type { ParsedCentralDirectoryEntry, ParsedZipDirectory };
export { isUnsafeArchivePath, parseZipCentralDirectory } from './zip-layout.ts';

export interface ZipSecurityLimits {
  archiveLabel: 'IDML' | 'DOCX' | 'DELIVERY';
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxSingleEntryUncompressedBytes: number;
  maxEntries: number;
  maxCompressionRatio: number;
}

export interface ValidatedZipEntry {
  path: string;
  compressedBytes: number;
  uncompressedBytes: number;
  compressionRatio: number;
  buffer: Buffer;
}

export interface ZipReadOptions {
  entryFilter?: (entry: ParsedCentralDirectoryEntry) => boolean;
  copyStoreEntries?: boolean;
}

export interface ValidatedZipArchive {
  listEntries(): readonly string[];
  has(entryPath: string): boolean;
  readEntry(entryPath: string): Promise<ValidatedZipEntry | undefined>;
  readText(entryPath: string): Promise<string | undefined>;
  isClosed(): boolean;
  close(): void;
}

export type ZipEntrySelector = ReadonlySet<string> | ((entryPath: string) => boolean);

export interface SelectedZipEntriesResult {
  entries: Map<string, ValidatedZipEntry>;
  directoryEntries: ParsedCentralDirectoryEntry[];
  totalUncompressedBytes: number;
}

const INFLATE_CHUNK_SIZE = 16 * 1024;
const SYNC_INFLATE_MAX_UNCOMPRESSED_BYTES = 1024 * 1024;

export function inspectRawZipCentralDirectory(buffer: Buffer, limits: ZipSecurityLimits): void {
  parseZipCentralDirectory(buffer, limits);
}

function createCrc32MismatchError(
  entry: ParsedCentralDirectoryEntry,
  actualCrc: number,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): Error {
  return new Error(
    `BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x${(actualCrc >>> 0).toString(16)}).`
  );
}

function resolveInflateByteCap(
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): number {
  const remainingTotalCap = Math.max(0, limits.maxUncompressedBytes - currentTotalUncompressed);
  const ratioCap = Math.floor(Math.max(1, entry.compressedSize) * limits.maxCompressionRatio);
  const effectiveRatioCap = Math.max(MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK, ratioCap);
  return Math.min(limits.maxSingleEntryUncompressedBytes, remainingTotalCap, effectiveRatioCap);
}

function classifyInflatedSizeViolation(
  actualLen: number,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Error {
  if (actualLen > limits.maxSingleEntryUncompressedBytes) {
    return new Error(
      `GIRIS_ACILMIS_BOYUT_ASILDI: "${entry.path}" açılırken tekil girdi boyutu sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aştı.`
    );
  }
  const liveRatio = actualLen / Math.max(1, entry.compressedSize);
  if (actualLen > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && liveRatio > limits.maxCompressionRatio) {
    return new Error(
      `ZIP_BOMBASI_TESPITI: "${entry.path}" açılırken aşırı sıkıştırma oranı tespit edildi (${liveRatio.toFixed(1)}:1).`
    );
  }
  return new Error(
    `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${currentTotalUncompressed + actualLen} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
  );
}

function assertFinalInflatedEntry(
  out: Buffer,
  actualCrc: number,
  entry: ParsedCentralDirectoryEntry,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): void {
  if (out.byteLength !== entry.uncompressedSize) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin açılmış boyutu (${out.byteLength}) merkezi dizin başlığıyla (${entry.uncompressedSize}) uyuşmuyor.`
    );
  }
  if ((actualCrc >>> 0) !== (entry.crc32 >>> 0)) {
    throw createCrc32MismatchError(entry, actualCrc, archiveLabel);
  }
}

function inflateRawSyncBounded(
  compressedSlice: Buffer,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Buffer {
  const effectiveCap = resolveInflateByteCap(entry, limits, currentTotalUncompressed);
  let out: Buffer;
  try {
    out = zlib.inflateRawSync(compressedSlice, {
      chunkSize: INFLATE_CHUNK_SIZE,
      maxOutputLength: Math.max(1, effectiveCap),
    });
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger than/i.test(nodeErr.message)) {
      throw classifyInflatedSizeViolation(effectiveCap + 1, entry, limits, currentTotalUncompressed);
    }
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisi açılırken hata oluştu (${nodeErr.message}).`
    );
  }
  if (out.byteLength > effectiveCap) {
    throw classifyInflatedSizeViolation(out.byteLength, entry, limits, currentTotalUncompressed);
  }
  assertFinalInflatedEntry(out, zlib.crc32(out), entry, limits.archiveLabel);
  return out;
}

async function inflateRawBounded(
  compressedSlice: Buffer,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const inflater = zlib.createInflateRaw({ chunkSize: INFLATE_CHUNK_SIZE });
    const chunks: Buffer[] = [];
    let entryUncompressed = 0;
    let runningCrc = 0;
    let settled = false;
    const effectiveCap = resolveInflateByteCap(entry, limits, currentTotalUncompressed);

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(error);
    };

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      entryUncompressed += chunk.byteLength;
      if (entryUncompressed > effectiveCap) {
        fail(classifyInflatedSizeViolation(entryUncompressed, entry, limits, currentTotalUncompressed));
        return;
      }
      runningCrc = zlib.crc32(chunk, runningCrc);
      chunks.push(chunk);
    });

    inflater.on('error', (err: Error) => {
      fail(new Error(`BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisi açılırken hata oluştu (${err.message}).`));
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const buf = Buffer.concat(chunks, entryUncompressed);
        assertFinalInflatedEntry(buf, runningCrc, entry, limits.archiveLabel);
        resolve(buf);
      } catch (err) {
        reject(err);
      }
    });

    inflater.end(compressedSlice);
  });
}

function readStoreBounded(params: {
  buffer: Buffer;
  dataOffset: number;
  entry: ParsedCentralDirectoryEntry;
  limits: ZipSecurityLimits;
  currentTotalUncompressed: number;
  copyStoreEntries: boolean;
}): Buffer {
  const { buffer, dataOffset, entry, limits, currentTotalUncompressed, copyStoreEntries } = params;
  if (entry.uncompressedSize > limits.maxSingleEntryUncompressedBytes) {
    throw new Error(
      `GIRIS_ACILMIS_BOYUT_ASILDI: "${entry.path}" girdisinin boyutu (${entry.uncompressedSize} bayt) tekil sınırı (${limits.maxSingleEntryUncompressedBytes} bayt) aşıyor.`
    );
  }
  const runningTotal = currentTotalUncompressed + entry.uncompressedSize;
  if (runningTotal > limits.maxUncompressedBytes) {
    throw new Error(
      `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${runningTotal} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
    );
  }
  const slice = buffer.subarray(dataOffset, dataOffset + entry.compressedSize);
  const actualCrc = zlib.crc32(slice);
  if ((actualCrc >>> 0) !== (entry.crc32 >>> 0)) {
    throw createCrc32MismatchError(entry, actualCrc, limits.archiveLabel);
  }
  return copyStoreEntries ? Buffer.from(slice) : slice;
}

async function extractEntryBuffer(input: {
  sourceBuffer: Buffer;
  cdEntry: ParsedCentralDirectoryEntry;
  dataOffset: number;
  limits: ZipSecurityLimits;
  totalUncompressedBytes: number;
  copyStoreEntries: boolean;
}): Promise<Buffer> {
  const { sourceBuffer, cdEntry, dataOffset, limits, totalUncompressedBytes, copyStoreEntries } = input;
  if (cdEntry.compressionMethod === COMPRESSION_METHOD_STORE) {
    return readStoreBounded({
      buffer: sourceBuffer,
      dataOffset,
      entry: cdEntry,
      limits,
      currentTotalUncompressed: totalUncompressedBytes,
      copyStoreEntries,
    });
  }
  const compressedSlice = sourceBuffer.subarray(dataOffset, dataOffset + cdEntry.compressedSize);
  return cdEntry.uncompressedSize <= SYNC_INFLATE_MAX_UNCOMPRESSED_BYTES
    ? inflateRawSyncBounded(compressedSlice, cdEntry, limits, totalUncompressedBytes)
    : inflateRawBounded(compressedSlice, cdEntry, limits, totalUncompressedBytes);
}

function finalizeExtractedEntry(
  cdEntry: ParsedCentralDirectoryEntry,
  rawEntryBuffer: Buffer,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): ValidatedZipEntry | null {
  if (cdEntry.isDirectory) {
    if (rawEntryBuffer.byteLength !== 0) {
      throw new Error(`GUVENSIZ_ARSIV_YOLU: Dizin girdisi sıfır olmayan veri içeriyor: "${cdEntry.path}".`);
    }
    return null;
  }
  const uncompressedBytes = rawEntryBuffer.byteLength;
  const compressedBytes = cdEntry.compressedSize;
  const ratio = uncompressedBytes / Math.max(1, compressedBytes);
  if (uncompressedBytes > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && ratio > limits.maxCompressionRatio) {
    throw new Error(`ZIP_BOMBASI_TESPITI: "${cdEntry.path}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`);
  }
  const nextTotal = currentTotalUncompressed + uncompressedBytes;
  if (nextTotal > limits.maxUncompressedBytes) {
    throw new Error(
      `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${nextTotal} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
    );
  }
  return {
    path: cdEntry.path,
    compressedBytes,
    uncompressedBytes,
    compressionRatio: Number(ratio.toFixed(2)),
    buffer: rawEntryBuffer,
  };
}

function openValidatedZipArchiveImpl(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  options?: Pick<ZipReadOptions, 'copyStoreEntries'>
): ValidatedZipArchive {
  const { localRecords } = verifyZipLayout(buffer, limits);
  const copyStoreEntries = options?.copyStoreEntries ?? true;
  let sourceBuffer: Buffer | null = buffer;
  let closed = false;
  let totalUncompressedBytes = 0;

  const recordsByPath = new Map(localRecords.map((record) => [record.entry.path, record]));
  let entryPaths = localRecords.map((record) => record.entry.path);
  const memoizedEntries = new Map<string, ValidatedZipEntry | null>();
  const inFlightReads = new Map<string, Promise<ValidatedZipEntry | undefined>>();

  const readUncachedEntry = async (entryPath: string): Promise<ValidatedZipEntry | undefined> => {
    const record = recordsByPath.get(entryPath);
    if (!record || !sourceBuffer) return undefined;
    const rawEntryBuffer = await extractEntryBuffer({
      sourceBuffer,
      cdEntry: record.entry,
      dataOffset: record.dataOffset,
      limits,
      totalUncompressedBytes,
      copyStoreEntries,
    });
    if (closed) {
      throw new Error(`ARSIV_KAPALI: Doğrulanmış ${limits.archiveLabel} ZIP arşivi kapatıldı; "${entryPath}" okunamaz.`);
    }
    const validatedEntry = finalizeExtractedEntry(record.entry, rawEntryBuffer, limits, totalUncompressedBytes);
    if (validatedEntry) totalUncompressedBytes += validatedEntry.uncompressedBytes;
    memoizedEntries.set(entryPath, validatedEntry);
    return validatedEntry ?? undefined;
  };

  const extractAndMemoize = async (entryPath: string): Promise<ValidatedZipEntry | undefined> => {
    if (closed || !sourceBuffer) {
      throw new Error(`ARSIV_KAPALI: Doğrulanmış ${limits.archiveLabel} ZIP arşivi kapatıldı; "${entryPath}" okunamaz.`);
    }
    if (memoizedEntries.has(entryPath)) return memoizedEntries.get(entryPath) ?? undefined;
    const existingFlight = inFlightReads.get(entryPath);
    if (existingFlight) return existingFlight;
    const promise = readUncachedEntry(entryPath);
    inFlightReads.set(entryPath, promise);
    try {
      return await promise;
    } finally {
      inFlightReads.delete(entryPath);
    }
  };

  return {
    listEntries: () => entryPaths.slice(),
    has: (entryPath) => recordsByPath.has(entryPath),
    async readEntry(entryPath) {
      const entry = await extractAndMemoize(entryPath);
      if (!entry) return undefined;
      return copyStoreEntries ? { ...entry, buffer: Buffer.from(entry.buffer) } : entry;
    },
    async readText(entryPath) {
      const entry = await extractAndMemoize(entryPath);
      return entry ? entry.buffer.toString('utf8') : undefined;
    },
    isClosed: () => closed,
    close() {
      if (closed) return;
      closed = true;
      sourceBuffer = null;
      recordsByPath.clear();
      memoizedEntries.clear();
      inFlightReads.clear();
      entryPaths = [];
    },
  };
}

export function openValidatedZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  options?: Pick<ZipReadOptions, 'copyStoreEntries'>
): ValidatedZipArchive {
  return zipArchiveReaderHooks.openZipArchive(buffer, limits, options);
}

export async function readValidatedZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  options?: ZipReadOptions
): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  directoryEntries: readonly ParsedCentralDirectoryEntry[];
  totalUncompressedBytes: number;
}> {
  const { directory, localRecords } = verifyZipLayout(buffer, limits);
  const entryFilter = options?.entryFilter;
  const copyStoreEntries = options?.copyStoreEntries ?? true;
  const entries = new Map<string, ValidatedZipEntry>();
  let totalUncompressedBytes = 0;

  for (const { entry: cdEntry, dataOffset } of localRecords) {
    if (entryFilter && !entryFilter(cdEntry)) continue;
    const rawEntryBuffer = await extractEntryBuffer({
      sourceBuffer: buffer,
      cdEntry,
      dataOffset,
      limits,
      totalUncompressedBytes,
      copyStoreEntries,
    });
    const validatedEntry = finalizeExtractedEntry(cdEntry, rawEntryBuffer, limits, totalUncompressedBytes);
    if (!validatedEntry) continue;
    totalUncompressedBytes += validatedEntry.uncompressedBytes;
    entries.set(cdEntry.path, validatedEntry);
  }

  return { entries, directoryEntries: directory.entries, totalUncompressedBytes };
}

async function readValidatedSelectedZipEntries(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  selector: ZipEntrySelector
): Promise<SelectedZipEntriesResult> {
  const matchesSelector =
    typeof selector === 'function'
      ? selector
      : (entryPath: string) => selector.has(entryPath);
  const result = await readValidatedZipArchive(buffer, limits, {
    entryFilter: (entry) => !entry.isDirectory && matchesSelector(entry.path),
    copyStoreEntries: true,
  });
  return {
    entries: result.entries,
    directoryEntries: [...result.directoryEntries],
    totalUncompressedBytes: result.totalUncompressedBytes,
  };
}

export const zipArchiveReaderHooks = {
  readZipArchive: readValidatedZipArchive,
  openZipArchive: openValidatedZipArchiveImpl,
  readSelectedZipEntries: readValidatedSelectedZipEntries,
};

export async function loadAndValidateZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  options?: ZipReadOptions
): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  directoryEntries: readonly ParsedCentralDirectoryEntry[];
  totalUncompressedBytes: number;
}> {
  return zipArchiveReaderHooks.readZipArchive(buffer, limits, options);
}

/**
 * Validates all EOCD, Central Directory, and Local File Headers across the archive,
 * then extracts only entries matching `selector` while returning all validated directory entries.
 */
export async function readSelectedZipEntries(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  selector: ZipEntrySelector
): Promise<SelectedZipEntriesResult> {
  return zipArchiveReaderHooks.readSelectedZipEntries(buffer, limits, selector);
}
