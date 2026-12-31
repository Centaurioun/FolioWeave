import zlib from 'node:zlib';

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

export interface ParsedCentralDirectoryEntry {
  path: string;
  rawFileNameBytes: Buffer;
  generalPurposeBitFlag: number;
  compressionMethod: 0 | 8;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
}

export interface ParsedZipDirectory {
  eocdOffset: number;
  cdOffset: number;
  cdSize: number;
  totalEntries: number;
  entries: ParsedCentralDirectoryEntry[];
}

export type ZipEntrySelector = ReadonlySet<string> | ((entryPath: string) => boolean);

export interface SelectedZipEntriesResult {
  entries: Map<string, ValidatedZipEntry>;
  directoryEntries: ParsedCentralDirectoryEntry[];
  totalUncompressedBytes: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DEFLATE_OPTIONS = 0x0006;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8_FILENAME = 0x0800;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;

const COMPRESSION_METHOD_STORE = 0;
const COMPRESSION_METHOD_DEFLATE = 8;

const INFLATE_CHUNK_SIZE = 16 * 1024;
const SYNC_INFLATE_MAX_DECLARED_BYTES = 1024 * 1024;
const MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK = 65536;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function hasEncryptionFlag(flags: number): boolean {
  return (flags & FLAG_ENCRYPTED) !== 0 || (flags & FLAG_STRONG_ENCRYPTION) !== 0;
}

export function isUnsafeArchivePath(
  entryPath: string,
  options?: { allowDirectoryTrailingSlash?: boolean }
): boolean {
  if (!entryPath || entryPath.includes('\0')) return true;
  if (entryPath.startsWith('/') || entryPath.startsWith('\\')) return true;
  if (entryPath.includes('\\')) return true;
  if (/^[a-zA-Z]:/.test(entryPath)) return true;

  let normalized = entryPath;
  if (entryPath.endsWith('/')) {
    if (!options?.allowDirectoryTrailingSlash) return true;
    normalized = entryPath.slice(0, -1);
    if (!normalized) return true;
  }

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '..' || seg === '.') return true;
  }
  return false;
}

function decodeZipEntryName(
  rawFileNameBytes: Buffer,
  generalPurposeBitFlag: number,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): string {
  if ((generalPurposeBitFlag & FLAG_UTF8_FILENAME) !== 0) {
    try {
      return STRICT_UTF8_DECODER.decode(rawFileNameBytes);
    } catch {
      throw new Error(
        `BOZUK_${archiveLabel}_ARSIVI: UTF-8 bayraklı ZIP girdi adı geçersiz bayt dizisi içeriyor.`
      );
    }
  }
  return rawFileNameBytes.toString('utf8');
}

function locateStrictEocdOffset(buffer: Buffer, limits: ZipSecurityLimits): number {
  if (buffer.byteLength < 22) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Dosya geçerli bir ZIP başlığı taşımıyor (çok kısa).`
    );
  }

  const minEocdOffset = Math.max(0, buffer.byteLength - 65557);
  const alignedOffsets: number[] = [];

  for (let i = buffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
    const commentLen = buffer.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buffer.byteLength) {
      alignedOffsets.push(i);
    }
  }

  if (alignedOffsets.length === 0) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin Sonu (EOCD) imzası bulunamadı veya yorum uzunluğu dosya sonuyla hizalı değil.`
    );
  }

  if (alignedOffsets.length > 1) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP arşivinde birden fazla hizalı EOCD kaydı (sahte EOCD yorumu) tespit edildi.`
    );
  }

  const eocdOffset = alignedOffsets[0]!;
  return eocdOffset;
}

function parseAndValidateEocdHeader(
  buffer: Buffer,
  eocdOffset: number,
  limits: ZipSecurityLimits
): { cdOffset: number; cdSize: number; totalEntriesDeclared: number } {
  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntriesDeclared = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntriesDeclared === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP64 merkezi dizin başlıkları desteklenmiyor.`
    );
  }

  // Supported archive policy: single-disk ZIP archives only (disk numbers 0 and matching EOCD entry counts).
  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Çok diskli ZIP arşivleri desteklenmiyor (disk: ${diskNumber}, merkezi dizin diski: ${cdStartDisk}).`
    );
  }

  if (entriesOnDisk !== totalEntriesDeclared) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP EOCD girdi sayıları tutarsız (bu diskte: ${entriesOnDisk}, toplam: ${totalEntriesDeclared}).`
    );
  }

  if (totalEntriesDeclared === 0) {
    throw new Error(`BOS_${limits.archiveLabel}_ARSIVI: ZIP arşivi hiçbir girdi içermiyor.`);
  }
  if (totalEntriesDeclared > limits.maxEntries) {
    throw new Error(
      `GIRIS_SINIRI_ASILDI: Arşivdeki dosya sayısı (${totalEntriesDeclared}) güvenlik sınırını (${limits.maxEntries}) aşıyor.`
    );
  }

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin sınırları EOCD konumunu veya dosya boyutunu aşıyor.`
    );
  }

  return { cdOffset, cdSize, totalEntriesDeclared };
}

function parseCentralDirectoryEntry(
  buffer: Buffer,
  offset: number,
  cdEnd: number,
  limits: ZipSecurityLimits,
  seenCaseFoldedNames: Set<string>
): { entry: ParsedCentralDirectoryEntry; nextOffset: number } {
  const sig = buffer.readUInt32LE(offset);
  if (sig !== CENTRAL_DIRECTORY_SIGNATURE) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin başlık imzası geçersiz (0x${sig.toString(16)}).`
    );
  }

  const generalPurposeBitFlag = buffer.readUInt16LE(offset + 8);
  const compressionMethod = buffer.readUInt16LE(offset + 10);
  const crc32 = buffer.readUInt32LE(offset + 16);
  const compressedSize = buffer.readUInt32LE(offset + 20);
  const uncompressedSize = buffer.readUInt32LE(offset + 24);
  const fileNameLen = buffer.readUInt16LE(offset + 28);
  const extraLen = buffer.readUInt16LE(offset + 30);
  const commentLen = buffer.readUInt16LE(offset + 32);
  const diskNumberStart = buffer.readUInt16LE(offset + 34);
  const localHeaderOffset = buffer.readUInt32LE(offset + 42);

  const nextOffset = offset + 46 + fileNameLen + extraLen + commentLen;
  if (offset + 46 + fileNameLen > cdEnd || nextOffset > cdEnd) {
    throw new Error(`BOZUK_${limits.archiveLabel}_ARSIVI: Bozuk ZIP dosya adı alanı.`);
  }

  if (
    compressedSize === 0xffffffff ||
    uncompressedSize === 0xffffffff ||
    localHeaderOffset === 0xffffffff ||
    diskNumberStart === 0xffff
  ) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP64 girdi başlıkları desteklenmiyor.`
    );
  }

  if (diskNumberStart !== 0) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Çok diskli ZIP girdi başlığı desteklenmiyor (disk: ${diskNumberStart}).`
    );
  }

  const rawFileNameBytes = buffer.subarray(offset + 46, offset + 46 + fileNameLen);
  const rawEntryName = decodeZipEntryName(
    rawFileNameBytes,
    generalPurposeBitFlag,
    limits.archiveLabel
  );

  if (hasEncryptionFlag(generalPurposeBitFlag)) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Şifreli ZIP girdisi desteklenmiyor: "${rawEntryName}".`
    );
  }

  if (
    compressionMethod !== COMPRESSION_METHOD_STORE &&
    compressionMethod !== COMPRESSION_METHOD_DEFLATE
  ) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Desteklenmeyen ZIP sıkıştırma yöntemi (${compressionMethod}): "${rawEntryName}".`
    );
  }

  const supportedFlags = FLAG_DATA_DESCRIPTOR | FLAG_UTF8_FILENAME |
    (compressionMethod === COMPRESSION_METHOD_DEFLATE ? FLAG_DEFLATE_OPTIONS : 0);
  if ((generalPurposeBitFlag & ~supportedFlags) !== 0) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Desteklenmeyen genel amaçlı ZIP bayrağı: "${rawEntryName}".`
    );
  }

  const isDirectory =
    rawEntryName.endsWith('/') &&
    uncompressedSize === 0 &&
    (compressionMethod === COMPRESSION_METHOD_STORE ? compressedSize === 0 : true);

  if (isUnsafeArchivePath(rawEntryName, { allowDirectoryTrailingSlash: isDirectory })) {
    throw new Error(
      `GUVENSIZ_ARSIV_YOLU: Arşiv içinde geçersiz veya dizin aşımı (Zip-Slip) içeren yol tespit edildi: "${rawEntryName}".`
    );
  }

  const canonicalCollisionKey = (
    isDirectory ? rawEntryName.slice(0, -1) : rawEntryName
  ).toLowerCase();
  if (seenCaseFoldedNames.has(canonicalCollisionKey)) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Arşiv içinde yinelenen veya büyük/küçük harf çakışmalı girdi yolu tespit edildi: "${rawEntryName}".`
    );
  }
  seenCaseFoldedNames.add(canonicalCollisionKey);

  if (compressionMethod === COMPRESSION_METHOD_STORE && compressedSize !== uncompressedSize) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" STORE girdisinde sıkıştırılmış (${compressedSize}) ve açılmış (${uncompressedSize}) boyutlar uyuşmuyor.`
    );
  }

  if (uncompressedSize > limits.maxSingleEntryUncompressedBytes) {
    throw new Error(
      `GIRIS_ACILMIS_BOYUT_ASILDI: "${rawEntryName}" girdisinin bildirilen açılmış boyutu (${uncompressedSize} bayt) tekil girdi sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aşıyor.`
    );
  }

  const ratio = uncompressedSize / Math.max(1, compressedSize);
  if (uncompressedSize > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && ratio > limits.maxCompressionRatio) {
    throw new Error(
      `ZIP_BOMBASI_TESPITI: "${rawEntryName}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`
    );
  }

  return {
    entry: {
      path: rawEntryName,
      rawFileNameBytes,
      generalPurposeBitFlag,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory,
    },
    nextOffset,
  };
}

/**
 * Parses and strictly validates the ZIP End of Central Directory (EOCD) and all
 * Central Directory file headers directly from the input Buffer.
 */
export function parseZipCentralDirectory(
  buffer: Buffer,
  limits: ZipSecurityLimits
): ParsedZipDirectory {
  const eocdOffset = locateStrictEocdOffset(buffer, limits);
  const { cdOffset, cdSize, totalEntriesDeclared } = parseAndValidateEocdHeader(
    buffer,
    eocdOffset,
    limits
  );
  const cdEnd = cdOffset + cdSize;

  let offset = cdOffset;
  let declaredTotalUncompressed = 0;
  let entriesInspected = 0;
  const seenCaseFoldedNames = new Set<string>();
  const entries: ParsedCentralDirectoryEntry[] = [];

  while (offset + 46 <= cdEnd && entriesInspected < totalEntriesDeclared) {
    const { entry, nextOffset } = parseCentralDirectoryEntry(
      buffer,
      offset,
      cdEnd,
      limits,
      seenCaseFoldedNames
    );

    declaredTotalUncompressed += entry.uncompressedSize;
    if (declaredTotalUncompressed > limits.maxUncompressedBytes) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin bildirilen toplam açılmış boyutu (${declaredTotalUncompressed} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }

    entries.push(entry);
    offset = nextOffset;
    entriesInspected++;
  }

  if (entriesInspected !== totalEntriesDeclared || offset !== cdEnd) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin bütünlüğü bozuk (incelenen girdi: ${entriesInspected}/${totalEntriesDeclared}).`
    );
  }

  return {
    eocdOffset,
    cdOffset,
    cdSize,
    totalEntries: totalEntriesDeclared,
    entries,
  };
}

/**
 * Inspects the raw ZIP Central Directory headers without decompressing entries.
 */
export function inspectRawZipCentralDirectory(
  buffer: Buffer,
  limits: ZipSecurityLimits
): void {
  parseZipCentralDirectory(buffer, limits);
}

function assertLocalHeaderMetadataParity(
  entry: ParsedCentralDirectoryEntry,
  lfhCrc32: number,
  lfhCompressedSize: number,
  lfhUncompressedSize: number,
  hasDataDescriptor: boolean,
  limits: ZipSecurityLimits
): void {
  if (!hasDataDescriptor) {
    if (
      lfhCrc32 !== entry.crc32 ||
      lfhCompressedSize !== entry.compressedSize ||
      lfhUncompressedSize !== entry.uncompressedSize
    ) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH boyut/CRC-32 değerleri merkezi dizinle uyuşmuyor.`
      );
    }
    return;
  }

  if (
    (lfhCrc32 !== 0 && lfhCrc32 !== entry.crc32) ||
    (lfhCompressedSize !== 0 && lfhCompressedSize !== entry.compressedSize) ||
    (lfhUncompressedSize !== 0 && lfhUncompressedSize !== entry.uncompressedSize)
  ) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH veri tanımlayıcısı değerleri merkezi dizinle uyuşmuyor.`
    );
  }
}

function resolveDataDescriptorRecordEnd(
  buffer: Buffer,
  compressedDataEnd: number,
  cdOffset: number,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits
): number {
  const descriptorMatches = (descriptorOffset: number, hasSignature: boolean): boolean => {
    const valuesOffset = descriptorOffset + (hasSignature ? 4 : 0);
    return valuesOffset + 12 <= cdOffset &&
      buffer.readUInt32LE(valuesOffset) === entry.crc32 &&
      buffer.readUInt32LE(valuesOffset + 4) === entry.compressedSize &&
      buffer.readUInt32LE(valuesOffset + 8) === entry.uncompressedSize;
  };

  if (compressedDataEnd + 4 <= cdOffset &&
      buffer.readUInt32LE(compressedDataEnd) === DATA_DESCRIPTOR_SIGNATURE &&
      descriptorMatches(compressedDataEnd, true)) {
    return compressedDataEnd + 16;
  }
  if (descriptorMatches(compressedDataEnd, false)) {
    return compressedDataEnd + 12;
  }
  throw new Error(
    `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin veri tanımlayıcısı merkezi dizinle uyuşmuyor.`
  );
}

/**
 * Verifies Local File Header parity against the Central Directory entry and
 * returns the byte offset where compressed payload data begins.
 */
function verifyLocalFileHeaderAndResolveDataOffset(
  buffer: Buffer,
  entry: ParsedCentralDirectoryEntry,
  cdOffset: number,
  limits: ZipSecurityLimits
): { dataOffset: number; recordEnd: number } {
  const lfhOffset = entry.localHeaderOffset;
  if (lfhOffset + 30 > cdOffset) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) merkezi dizin sınırlarını aşıyor.`
    );
  }

  const lfhSig = buffer.readUInt32LE(lfhOffset);
  if (lfhSig !== LOCAL_FILE_HEADER_SIGNATURE) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) imzası geçersiz (0x${lfhSig.toString(16)}).`
    );
  }

  const lfhFlags = buffer.readUInt16LE(lfhOffset + 6);
  const lfhMethod = buffer.readUInt16LE(lfhOffset + 8);
  const lfhCrc32 = buffer.readUInt32LE(lfhOffset + 14);
  const lfhCompressedSize = buffer.readUInt32LE(lfhOffset + 18);
  const lfhUncompressedSize = buffer.readUInt32LE(lfhOffset + 22);
  const lfhFileNameLen = buffer.readUInt16LE(lfhOffset + 26);
  const lfhExtraLen = buffer.readUInt16LE(lfhOffset + 28);

  if (hasEncryptionFlag(lfhFlags)) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) şifreleme bayrağı taşıyor.`
    );
  }

  if (lfhFlags !== entry.generalPurposeBitFlag) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH genel amaçlı bayrakları merkezi dizinle uyuşmuyor.`
    );
  }

  if (lfhMethod !== entry.compressionMethod) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH sıkıştırma yöntemi (${lfhMethod}) merkezi dizinle (${entry.compressionMethod}) uyuşmuyor.`
    );
  }

  const lfhFileNameStart = lfhOffset + 30;
  const lfhFileNameEnd = lfhFileNameStart + lfhFileNameLen;
  const dataOffset = lfhFileNameEnd + lfhExtraLen;

  if (lfhFileNameEnd > cdOffset || dataOffset > cdOffset || dataOffset + entry.compressedSize > cdOffset) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin sıkıştırılmış veri aralığı merkezi dizinle çakışıyor.`
    );
  }

  const lfhFileNameBytes = buffer.subarray(lfhFileNameStart, lfhFileNameEnd);
  if (
    lfhFileNameLen !== entry.rawFileNameBytes.byteLength ||
    !lfhFileNameBytes.equals(entry.rawFileNameBytes)
  ) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH dosya adı merkezi dizinle uyuşmuyor.`
    );
  }

  const hasDataDescriptor = (entry.generalPurposeBitFlag & FLAG_DATA_DESCRIPTOR) !== 0;
  assertLocalHeaderMetadataParity(
    entry,
    lfhCrc32,
    lfhCompressedSize,
    lfhUncompressedSize,
    hasDataDescriptor,
    limits
  );

  const compressedDataEnd = dataOffset + entry.compressedSize;
  const recordEnd = hasDataDescriptor
    ? resolveDataDescriptorRecordEnd(buffer, compressedDataEnd, cdOffset, entry, limits)
    : compressedDataEnd;

  return { dataOffset, recordEnd };
}

function createCrc32MismatchError(
  entry: ParsedCentralDirectoryEntry,
  actualCrc: number,
  limits: ZipSecurityLimits
): Error {
  return new Error(
    `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x${(actualCrc >>> 0).toString(16)}).`
  );
}

function assertNonOverlappingLocalRanges(
  localRecords: Array<{ entry: ParsedCentralDirectoryEntry; recordEnd: number }>,
  limits: ZipSecurityLimits
): void {
  const localRanges = localRecords
    .map(({ entry, recordEnd }) => ({ start: entry.localHeaderOffset, end: recordEnd, path: entry.path }))
    .sort((a, b) => a.start - b.start);
  for (let index = 1; index < localRanges.length; index += 1) {
    const previous = localRanges[index - 1]!;
    const current = localRanges[index]!;
    if (current.start < previous.end) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP yerel kayıt aralıkları çakışıyor ("${previous.path}" ve "${current.path}").`
      );
    }
  }
}

/**
 * Streams a raw DEFLATE entry with strict per-chunk single-entry byte, total byte,
 * and live compression-ratio caps, verifying incremental CRC-32 and exact uncompressed size.
 */
async function inflateRawStreamingBounded(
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

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(error);
    };

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      entryUncompressed += chunk.byteLength;
      const runningTotal = currentTotalUncompressed + entryUncompressed;

      if (entryUncompressed > limits.maxSingleEntryUncompressedBytes) {
        fail(
          new Error(
            `GIRIS_ACILMIS_BOYUT_ASILDI: "${entry.path}" açılırken tekil girdi boyutu sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aştı.`
          )
        );
        return;
      }

      const liveRatio = entryUncompressed / Math.max(1, entry.compressedSize);
      if (entryUncompressed > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && liveRatio > limits.maxCompressionRatio) {
        fail(
          new Error(
            `ZIP_BOMBASI_TESPITI: "${entry.path}" açılırken aşırı sıkıştırma oranı tespit edildi (${liveRatio.toFixed(1)}:1).`
          )
        );
        return;
      }

      if (runningTotal > limits.maxUncompressedBytes) {
        fail(
          new Error(
            `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${runningTotal} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
          )
        );
        return;
      }

      runningCrc = zlib.crc32(chunk, runningCrc);
      chunks.push(chunk);
    });

    inflater.on('error', (err: Error) => {
      fail(
        new Error(
          `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisi açılırken hata oluştu (${err.message}).`
        )
      );
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;

      if (entryUncompressed !== entry.uncompressedSize) {
        reject(
          new Error(
            `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin açılmış boyutu (${entryUncompressed}) merkezi dizin başlığıyla (${entry.uncompressedSize}) uyuşmuyor.`
          )
        );
        return;
      }

      if ((runningCrc >>> 0) !== (entry.crc32 >>> 0)) {
        reject(createCrc32MismatchError(entry, runningCrc, limits));
        return;
      }

      resolve(Buffer.concat(chunks, entryUncompressed));
    });

    inflater.end(compressedSlice);
  });
}

/**
 * Decompresses a raw DEFLATE entry using a bounded synchronous fast path for entries
 * up to 1 MiB declared uncompressed size, falling back to streaming inflation for larger entries.
 */
async function inflateRawBounded(
  compressedSlice: Buffer,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Promise<Buffer> {
  const singleEntryLimit = limits.maxSingleEntryUncompressedBytes;
  const ratioLimitBytes = Math.max(
    MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK,
    Math.floor(limits.maxCompressionRatio * Math.max(1, entry.compressedSize))
  );
  const remainingTotalBudget = limits.maxUncompressedBytes - currentTotalUncompressed;
  const maxOutputLength = Math.min(singleEntryLimit, ratioLimitBytes, remainingTotalBudget);

  if (entry.uncompressedSize > SYNC_INFLATE_MAX_DECLARED_BYTES || maxOutputLength < 1) {
    return inflateRawStreamingBounded(compressedSlice, entry, limits, currentTotalUncompressed);
  }

  let inflated: Buffer;
  try {
    inflated = zlib.inflateRawSync(compressedSlice, { maxOutputLength });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err && err.code === 'ERR_BUFFER_TOO_LARGE') {
      if (singleEntryLimit <= ratioLimitBytes && singleEntryLimit <= remainingTotalBudget) {
        throw new Error(
          `GIRIS_ACILMIS_BOYUT_ASILDI: "${entry.path}" açılırken tekil girdi boyutu sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aştı.`
        );
      }
      if (ratioLimitBytes <= remainingTotalBudget) {
        const exceededRatio = (maxOutputLength + 1) / Math.max(1, entry.compressedSize);
        throw new Error(
          `ZIP_BOMBASI_TESPITI: "${entry.path}" açılırken aşırı sıkıştırma oranı tespit edildi (${exceededRatio.toFixed(1)}:1).`
        );
      }
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${currentTotalUncompressed + maxOutputLength + 1} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisi açılırken hata oluştu (${err instanceof Error ? err.message : String(error)}).`
    );
  }

  if (inflated.byteLength !== entry.uncompressedSize) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin açılmış boyutu (${inflated.byteLength}) merkezi dizin başlığıyla (${entry.uncompressedSize}) uyuşmuyor.`
    );
  }

  const actualCrc = zlib.crc32(inflated);
  if ((actualCrc >>> 0) !== (entry.crc32 >>> 0)) {
    throw createCrc32MismatchError(entry, actualCrc, limits);
  }

  return inflated;
}

async function readStoreBounded(
  buffer: Buffer,
  dataOffset: number,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Promise<Buffer> {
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

  const out = Buffer.from(buffer.subarray(dataOffset, dataOffset + entry.compressedSize));
  const actualCrc = zlib.crc32(out);
  if ((actualCrc >>> 0) !== (entry.crc32 >>> 0)) {
    throw createCrc32MismatchError(entry, actualCrc, limits);
  }
  return out;
}

interface ValidatedLocalRecord {
  entry: ParsedCentralDirectoryEntry;
  dataOffset: number;
  recordEnd: number;
}

function validateZipArchiveStructure(
  buffer: Buffer,
  limits: ZipSecurityLimits
): { directory: ParsedZipDirectory; localRecords: ValidatedLocalRecord[] } {
  if (buffer.byteLength > limits.maxCompressedBytes) {
    throw new Error(
      `BOYUT_SINIRI_ASILDI: ${limits.archiveLabel} arşiv boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${limits.maxCompressedBytes} bayt) aşıyor.`
    );
  }

  const directory = parseZipCentralDirectory(buffer, limits);

  const localRecords: ValidatedLocalRecord[] = directory.entries.map((entry) => ({
    entry,
    ...verifyLocalFileHeaderAndResolveDataOffset(buffer, entry, directory.cdOffset, limits),
  }));
  assertNonOverlappingLocalRanges(localRecords, limits);

  return { directory, localRecords };
}

/**
 * Single Central-Directory-authoritative ZIP reader built on node:zlib.
 * Eliminates dual-parser differentials by reading EOCD, Central Directory headers,
 * Local File Headers, and compressed payloads in one strict, bounded code path.
 */
export async function readValidatedZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits
): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  totalUncompressedBytes: number;
}> {
  const { localRecords } = validateZipArchiveStructure(buffer, limits);

  const entries = new Map<string, ValidatedZipEntry>();
  let totalUncompressedBytes = 0;

  for (const { entry: cdEntry, dataOffset } of localRecords) {
    const rawEntryBuffer =
      cdEntry.compressionMethod === COMPRESSION_METHOD_STORE
        ? await readStoreBounded(buffer, dataOffset, cdEntry, limits, totalUncompressedBytes)
        : await inflateRawBounded(
            buffer.subarray(dataOffset, dataOffset + cdEntry.compressedSize),
            cdEntry,
            limits,
            totalUncompressedBytes
          );

    if (cdEntry.isDirectory) {
      if (rawEntryBuffer.byteLength !== 0) {
        throw new Error(
          `GUVENSIZ_ARSIV_YOLU: Dizin girdisi sıfır olmayan veri içeriyor: "${cdEntry.path}".`
        );
      }
      continue;
    }

    const uncompressedBytes = rawEntryBuffer.byteLength;
    const compressedBytes = cdEntry.compressedSize;
    const ratio = uncompressedBytes / Math.max(1, compressedBytes);

    if (uncompressedBytes > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && ratio > limits.maxCompressionRatio) {
      throw new Error(
        `ZIP_BOMBASI_TESPITI: "${cdEntry.path}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`
      );
    }

    totalUncompressedBytes += uncompressedBytes;
    if (totalUncompressedBytes > limits.maxUncompressedBytes) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${totalUncompressedBytes} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }

    entries.set(cdEntry.path, {
      path: cdEntry.path,
      compressedBytes,
      uncompressedBytes,
      compressionRatio: Number(ratio.toFixed(2)),
      buffer: rawEntryBuffer,
    });
  }

  return { entries, totalUncompressedBytes };
}

async function readValidatedSelectedZipEntries(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  selector: ZipEntrySelector
): Promise<SelectedZipEntriesResult> {
  const { directory, localRecords } = validateZipArchiveStructure(buffer, limits);
  const matchesSelector =
    typeof selector === 'function'
      ? selector
      : (entryPath: string) => selector.has(entryPath);

  const entries = new Map<string, ValidatedZipEntry>();
  let totalUncompressedBytes = 0;

  for (const { entry: cdEntry, dataOffset } of localRecords) {
    if (cdEntry.isDirectory || !matchesSelector(cdEntry.path)) {
      continue;
    }

    const rawEntryBuffer =
      cdEntry.compressionMethod === COMPRESSION_METHOD_STORE
        ? await readStoreBounded(buffer, dataOffset, cdEntry, limits, totalUncompressedBytes)
        : await inflateRawBounded(
            buffer.subarray(dataOffset, dataOffset + cdEntry.compressedSize),
            cdEntry,
            limits,
            totalUncompressedBytes
          );

    const uncompressedBytes = rawEntryBuffer.byteLength;
    const compressedBytes = cdEntry.compressedSize;
    const ratio = uncompressedBytes / Math.max(1, compressedBytes);

    if (uncompressedBytes > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && ratio > limits.maxCompressionRatio) {
      throw new Error(
        `ZIP_BOMBASI_TESPITI: "${cdEntry.path}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`
      );
    }

    totalUncompressedBytes += uncompressedBytes;
    if (totalUncompressedBytes > limits.maxUncompressedBytes) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${totalUncompressedBytes} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }

    entries.set(cdEntry.path, {
      path: cdEntry.path,
      compressedBytes,
      uncompressedBytes,
      compressionRatio: Number(ratio.toFixed(2)),
      buffer: rawEntryBuffer,
    });
  }

  return {
    entries,
    directoryEntries: directory.entries,
    totalUncompressedBytes,
  };
}

/**
 * Observable dispatch hook for deterministic session-reuse and selective-read regression tests.
 */
export const zipArchiveReaderHooks = {
  readZipArchive: readValidatedZipArchive,
  readSelectedZipEntries: readValidatedSelectedZipEntries,
};

/**
 * Shared hardened ZIP loader used by IDML, DOCX, native-bridge, and QC paths.
 */
export async function loadAndValidateZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits
): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  totalUncompressedBytes: number;
}> {
  return zipArchiveReaderHooks.readZipArchive(buffer, limits);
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
