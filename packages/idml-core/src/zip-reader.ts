import zlib from 'node:zlib';

export interface ZipSecurityLimits {
  archiveLabel: 'IDML' | 'DOCX';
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

export interface ValidatedZipArchive {
  listEntries(): readonly string[];
  has(path: string): boolean;
  readEntry(path: string): Promise<ValidatedZipEntry | undefined>;
  readText(path: string): Promise<string | undefined>;
  isClosed(): boolean;
  close(): void;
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
const SYNC_INFLATE_MAX_UNCOMPRESSED_BYTES = 1024 * 1024; // 1 MiB
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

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

/**
 * Parses and strictly validates the ZIP End of Central Directory (EOCD) and all
 * Central Directory file headers directly from the input Buffer.
 */
export function parseZipCentralDirectory(
  buffer: Buffer,
  limits: ZipSecurityLimits
): ParsedZipDirectory {
  const eocdOffset = locateStrictEocdOffset(buffer, limits);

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

  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdOffset) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin sınırları EOCD konumunu veya dosya boyutunu aşıyor.`
    );
  }

  let offset = cdOffset;
  let declaredTotalUncompressed = 0;
  let entriesInspected = 0;
  const seenCaseFoldedNames = new Set<string>();
  const entries: ParsedCentralDirectoryEntry[] = [];

  while (offset + 46 <= cdEnd && entriesInspected < totalEntriesDeclared) {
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

    if (
      (generalPurposeBitFlag & FLAG_ENCRYPTED) !== 0 ||
      (generalPurposeBitFlag & FLAG_STRONG_ENCRYPTION) !== 0
    ) {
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
    if (uncompressedSize > 65536 && ratio > limits.maxCompressionRatio) {
      throw new Error(
        `ZIP_BOMBASI_TESPITI: "${rawEntryName}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`
      );
    }

    declaredTotalUncompressed += uncompressedSize;
    if (declaredTotalUncompressed > limits.maxUncompressedBytes) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin bildirilen toplam açılmış boyutu (${declaredTotalUncompressed} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }

    entries.push({
      path: rawEntryName,
      rawFileNameBytes,
      generalPurposeBitFlag,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory,
    });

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

  if ((lfhFlags & FLAG_ENCRYPTED) !== 0 || (lfhFlags & FLAG_STRONG_ENCRYPTION) !== 0) {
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
  } else if (
    (lfhCrc32 !== 0 && lfhCrc32 !== entry.crc32) ||
    (lfhCompressedSize !== 0 && lfhCompressedSize !== entry.compressedSize) ||
    (lfhUncompressedSize !== 0 && lfhUncompressedSize !== entry.uncompressedSize)
  ) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH veri tanımlayıcısı değerleri merkezi dizinle uyuşmuyor.`
    );
  }

  const compressedDataEnd = dataOffset + entry.compressedSize;
  let recordEnd = compressedDataEnd;
  if (hasDataDescriptor) {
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
      recordEnd = compressedDataEnd + 16;
    } else if (descriptorMatches(compressedDataEnd, false)) {
      recordEnd = compressedDataEnd + 12;
    } else {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin veri tanımlayıcısı merkezi dizinle uyuşmuyor.`
      );
    }
  }

  return { dataOffset, recordEnd };
}

/**
 * Streams a raw DEFLATE entry with strict per-chunk single-entry byte, total byte,
 * and live compression-ratio caps, verifying incremental CRC-32 and exact uncompressed size.
 */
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
      if (entryUncompressed > 65536 && liveRatio > limits.maxCompressionRatio) {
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
        reject(
          new Error(
            `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x${(runningCrc >>> 0).toString(16)}).`
          )
        );
        return;
      }

      resolve(Buffer.concat(chunks, entryUncompressed));
    });

    inflater.end(compressedSlice);
  });
}

function readStoreBoundedSync(
  buffer: Buffer,
  dataOffset: number,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Buffer {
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
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x${(actualCrc >>> 0).toString(16)}).`
    );
  }
  return out;
}

/**
 * Synchronous bounded raw DEFLATE for entries with declared uncompressed size <= 1 MiB.
 * Returns null if the stream exceeds the 1 MiB sync cap while all security caps are higher,
 * signaling the caller to fall back to streaming `inflateRawBounded`.
 */
function inflateRawBoundedSync(
  compressedSlice: Buffer,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Buffer | null {
  const singleEntryCap = limits.maxSingleEntryUncompressedBytes;
  const ratioCap = Math.max(65536, Math.floor(limits.maxCompressionRatio * Math.max(1, entry.compressedSize)));
  const remainingTotalBytes = Math.max(0, limits.maxUncompressedBytes - currentTotalUncompressed);
  const securityCap = Math.min(singleEntryCap, ratioCap, remainingTotalBytes);
  const effectiveCap = Math.min(securityCap, SYNC_INFLATE_MAX_UNCOMPRESSED_BYTES);

  let out: Buffer;
  try {
    out = zlib.inflateRawSync(compressedSlice, {
      maxOutputLength: Math.max(1, effectiveCap),
    });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      if (effectiveCap < securityCap) {
        return null;
      }
      if (singleEntryCap <= ratioCap && singleEntryCap <= remainingTotalBytes) {
        throw new Error(
          `GIRIS_ACILMIS_BOYUT_ASILDI: "${entry.path}" açılırken tekil girdi boyutu sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aştı.`
        );
      }
      if (ratioCap <= remainingTotalBytes) {
        throw new Error(
          `ZIP_BOMBASI_TESPITI: "${entry.path}" açılırken aşırı sıkıştırma oranı tespit edildi (>${limits.maxCompressionRatio}:1).`
        );
      }
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisi açılırken hata oluştu (${message}).`
    );
  }

  const entryUncompressed = out.byteLength;
  if (entryUncompressed > limits.maxSingleEntryUncompressedBytes) {
    throw new Error(
      `GIRIS_ACILMIS_BOYUT_ASILDI: "${entry.path}" açılırken tekil girdi boyutu sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aştı.`
    );
  }
  const liveRatio = entryUncompressed / Math.max(1, entry.compressedSize);
  if (entryUncompressed > 65536 && liveRatio > limits.maxCompressionRatio) {
    throw new Error(
      `ZIP_BOMBASI_TESPITI: "${entry.path}" açılırken aşırı sıkıştırma oranı tespit edildi (${liveRatio.toFixed(1)}:1).`
    );
  }
  const runningTotal = currentTotalUncompressed + entryUncompressed;
  if (runningTotal > limits.maxUncompressedBytes) {
    throw new Error(
      `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${runningTotal} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
    );
  }
  if (entryUncompressed !== entry.uncompressedSize) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin açılmış boyutu (${entryUncompressed}) merkezi dizin başlığıyla (${entry.uncompressedSize}) uyuşmuyor.`
    );
  }
  const actualCrc = zlib.crc32(out);
  if ((actualCrc >>> 0) !== (entry.crc32 >>> 0)) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x${(actualCrc >>> 0).toString(16)}).`
    );
  }
  return out;
}

function validateDirectoryEntrySync(
  buffer: Buffer,
  dataOffset: number,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits
): void {
  if (entry.compressionMethod === COMPRESSION_METHOD_STORE) {
    if ((entry.crc32 >>> 0) !== 0) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x0).`
      );
    }
    return;
  }
  const compressedSlice = buffer.subarray(dataOffset, dataOffset + entry.compressedSize);
  let out: Buffer;
  try {
    out = zlib.inflateRawSync(compressedSlice, { maxOutputLength: 1 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(
        `GUVENSIZ_ARSIV_YOLU: Dizin girdisi sıfır olmayan veri içeriyor: "${entry.path}".`
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisi açılırken hata oluştu (${message}).`
    );
  }
  if (out.byteLength !== 0) {
    throw new Error(
      `GUVENSIZ_ARSIV_YOLU: Dizin girdisi sıfır olmayan veri içeriyor: "${entry.path}".`
    );
  }
  const actualCrc = zlib.crc32(out);
  if ((actualCrc >>> 0) !== (entry.crc32 >>> 0)) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x${(actualCrc >>> 0).toString(16)}).`
    );
  }
}

interface IndexedLocalRecord {
  entry: ParsedCentralDirectoryEntry;
  dataOffset: number;
}

function openValidatedZipArchiveImpl(
  buffer: Buffer,
  limits: ZipSecurityLimits
): ValidatedZipArchive {
  if (buffer.byteLength > limits.maxCompressedBytes) {
    throw new Error(
      `BOYUT_SINIRI_ASILDI: ${limits.archiveLabel} arşiv boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${limits.maxCompressedBytes} bayt) aşıyor.`
    );
  }

  const directory = parseZipCentralDirectory(buffer, limits);

  const localRecords = directory.entries.map((entry) => ({
    entry,
    ...verifyLocalFileHeaderAndResolveDataOffset(buffer, entry, directory.cdOffset, limits),
  }));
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

  let sourceBuffer: Buffer | null = buffer;
  const recordsByPath = new Map<string, IndexedLocalRecord>();
  let entryPaths: string[] = [];

  for (const { entry, dataOffset } of localRecords) {
    if (entry.isDirectory) {
      validateDirectoryEntrySync(buffer, dataOffset, entry, limits);
      continue;
    }
    recordsByPath.set(entry.path, { entry, dataOffset });
    entryPaths.push(entry.path);
  }

  const memoizedEntries = new Map<string, ValidatedZipEntry>();
  const inFlightReads = new Map<string, Promise<ValidatedZipEntry>>();
  let totalUncompressedBytes = 0;
  let closed = false;

  const assertOpen = (path: string): Buffer => {
    if (closed || sourceBuffer === null) {
      throw new Error(
        `ARSIV_KAPALI: Doğrulanmış ${limits.archiveLabel} ZIP arşivi kapatıldı; "${path}" okunamaz.`
      );
    }
    return sourceBuffer;
  };

  const extractAndMemoize = async (path: string): Promise<ValidatedZipEntry | undefined> => {
    const currentBuffer = assertOpen(path);

    const memoized = memoizedEntries.get(path);
    if (memoized) return memoized;

    const record = recordsByPath.get(path);
    if (!record) return undefined;

    const inFlight = inFlightReads.get(path);
    if (inFlight) {
      const resolved = await inFlight;
      assertOpen(path);
      return resolved;
    }

    const { entry: cdEntry, dataOffset } = record;
    const extractionPromise = (async (): Promise<ValidatedZipEntry> => {
      let rawEntryBuffer: Buffer;
      if (cdEntry.compressionMethod === COMPRESSION_METHOD_STORE) {
        rawEntryBuffer = readStoreBoundedSync(
          currentBuffer,
          dataOffset,
          cdEntry,
          limits,
          totalUncompressedBytes
        );
      } else {
        const compressedSlice = currentBuffer.subarray(
          dataOffset,
          dataOffset + cdEntry.compressedSize
        );
        const syncResult =
          cdEntry.uncompressedSize <= SYNC_INFLATE_MAX_UNCOMPRESSED_BYTES
            ? inflateRawBoundedSync(compressedSlice, cdEntry, limits, totalUncompressedBytes)
            : null;
        rawEntryBuffer =
          syncResult !== null
            ? syncResult
            : await inflateRawBounded(compressedSlice, cdEntry, limits, totalUncompressedBytes);
      }

      if (closed) {
        throw new Error(
          `ARSIV_KAPALI: Doğrulanmış ${limits.archiveLabel} ZIP arşivi kapatıldı; "${path}" okunamaz.`
        );
      }

      const uncompressedBytes = rawEntryBuffer.byteLength;
      const compressedBytes = cdEntry.compressedSize;
      const ratio = uncompressedBytes / Math.max(1, compressedBytes);

      if (uncompressedBytes > 65536 && ratio > limits.maxCompressionRatio) {
        throw new Error(
          `ZIP_BOMBASI_TESPITI: "${cdEntry.path}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`
        );
      }

      const nextTotal = totalUncompressedBytes + uncompressedBytes;
      if (nextTotal > limits.maxUncompressedBytes) {
        throw new Error(
          `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${nextTotal} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
        );
      }
      totalUncompressedBytes = nextTotal;

      const validatedEntry: ValidatedZipEntry = {
        path: cdEntry.path,
        compressedBytes,
        uncompressedBytes,
        compressionRatio: Number(ratio.toFixed(2)),
        buffer: rawEntryBuffer,
      };
      memoizedEntries.set(path, validatedEntry);
      return validatedEntry;
    })();

    inFlightReads.set(path, extractionPromise);
    try {
      return await extractionPromise;
    } finally {
      inFlightReads.delete(path);
    }
  };

  return {
    listEntries(): readonly string[] {
      return entryPaths.slice();
    },
    has(path: string): boolean {
      return recordsByPath.has(path);
    },
    async readEntry(path: string): Promise<ValidatedZipEntry | undefined> {
      const entry = await extractAndMemoize(path);
      if (!entry) return undefined;
      return {
        ...entry,
        buffer: Buffer.from(entry.buffer),
      };
    },
    async readText(path: string): Promise<string | undefined> {
      const entry = await extractAndMemoize(path);
      if (!entry) return undefined;
      return entry.buffer.toString('utf8');
    },
    isClosed(): boolean {
      return closed;
    },
    close(): void {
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

/**
 * Opens a Central-Directory-authoritative ZIP archive handle that validates all
 * structural and security headers synchronously and memoizes bounded on-demand reads
 * until `close()` is called.
 */
export function openValidatedZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits
): ValidatedZipArchive {
  return zipArchiveReaderHooks.openZipArchive(buffer, limits);
}

/**
 * Single Central-Directory-authoritative ZIP reader built on node:zlib.
 * Thin compatibility wrapper over `openValidatedZipArchive` that reads all
 * non-directory entries and closes the handle deterministically in `finally`.
 */
export async function readValidatedZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits
): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  totalUncompressedBytes: number;
}> {
  const archive = openValidatedZipArchive(buffer, limits);
  try {
    const entries = new Map<string, ValidatedZipEntry>();
    let totalUncompressedBytes = 0;
    for (const entryPath of archive.listEntries()) {
      const entry = await archive.readEntry(entryPath);
      if (!entry) continue;
      entries.set(entryPath, entry);
      totalUncompressedBytes += entry.uncompressedBytes;
    }
    return { entries, totalUncompressedBytes };
  } finally {
    archive.close();
  }
}

/**
 * Observable dispatch hooks for deterministic session-reuse regression tests.
 */
export const zipArchiveReaderHooks = {
  readZipArchive: readValidatedZipArchive,
  openZipArchive: openValidatedZipArchiveImpl,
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
