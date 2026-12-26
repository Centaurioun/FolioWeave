import zlib from 'node:zlib';
import type { ZipSecurityLimits } from './index.ts';

export const DETERMINISTIC_ZIP_DOS_TIME = 0x0000; // 00:00:00
export const DETERMINISTIC_ZIP_DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1; // 2000-01-01 = 0x2821

/**
 * Explicit ZIP-format compatibility limits and production-scope boundaries for this
 * standalone streaming ZIP utility module.
 *
 * Production usage in this candidate is strictly limited to best-effort optional
 * raw-entry metadata extraction via `parseRawZipArchive` after `inspectIdmlArchiveSession`
 * succeeds (errors are caught and metadata is omitted). `readRawZipEntryDecompressed` and
 * `writeDeterministicZip` have NO production callers in this candidate (not used by
 * production IDML composition, backup, or archive writing) and require separate
 * implementation qualification before any production wiring.
 *
 * Synthetic FolioWeave fixtures do NOT establish compatibility with Adobe InDesign-produced
 * IDML archives or broad third-party DOCX archives.
 */
export const STREAMING_ZIP_COMPATIBILITY_LIMITS = Object.freeze({
  supportedCompressionMethods: Object.freeze([0, 8] as const), // STORE (0) and DEFLATE (8) only
  singleDiskOnly: true,
  zip64Supported: false,
  encryptedEntriesSupported: false,
  utf8EntryPathsAssumed: true,
  legacyCp437FilenameDecodingSupported: false,
  dataDescriptorWithoutCentralDirectorySupported: false,
  indesignProducedIdmlVerified: false,
  broadDocxArchivesVerified: false,
  validationScope: 'synthetic-folioweave-fixtures-only' as const,
  productionUsage: 'optional-idml-raw-entry-metadata-only' as const,
  standaloneUncalledExports: Object.freeze([
    'readRawZipEntryDecompressed',
    'writeDeterministicZip',
  ] as const),
  productionWriterPathEnabled: false,
  productionBackupPathEnabled: false,
  requiresSeparateQualificationBeforeProductionWiring: true,
});

export interface RawZipEntry {
  path: string;
  compressionMethod: number;
  generalPurposeBitFlag: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dataOffset: number;
  /** Isolated copy of the raw compressed payload so caller input mutation cannot corrupt this entry. */
  compressedData: Buffer;
}

export interface ParsedRawZipArchive {
  entries: Map<string, RawZipEntry>;
  entryOrder: string[];
  declaredTotalUncompressedBytes: number;
}

export type ZipWriteEntry =
  | {
      kind: 'raw-passthrough';
      path: string;
      compressionMethod: 0 | 8;
      crc32: number;
      uncompressedSize: number;
      compressedData: Buffer;
    }
  | {
      kind: 'uncompressed';
      path: string;
      data: Buffer;
      compression: 'STORE' | 'DEFLATE';
      compressionLevel?: number;
    };

function isUnsafeZipPath(entryPath: string): boolean {
  if (!entryPath || entryPath.includes('\0')) return true;
  if (entryPath.startsWith('/') || entryPath.startsWith('\\')) return true;
  if (entryPath.includes('\\')) return true;
  if (/^[a-zA-Z]:/.test(entryPath)) return true;
  const segments = entryPath.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') return true;
  }
  return false;
}

/**
 * Computes unsigned 32-bit CRC32 using Node's native zlib.crc32.
 */
export function computeCrc32(data: Buffer): number {
  return zlib.crc32(data) >>> 0;
}

/**
 * Parses and validates a ZIP archive's Central Directory and Local File Headers
 * up front without decompressing any entries. Enforces all FolioWeave ZIP security
 * bounds (size, entry count, Zip-Slip path traversal, duplicate paths, single-entry
 * limit, zip-bomb compression ratio, and total uncompressed size) and rejects
 * malformed structures, ZIP64, multi-disk, encrypted, or unsupported-method archives
 * fail-closed without uncaught buffer-read RangeErrors.
 *
 * Production scope: used only for best-effort optional raw-entry metadata extraction
 * in `getOrInspectIdmlSnapshot` after `inspectIdmlArchiveSession` succeeds.
 */
export function parseRawZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits
): ParsedRawZipArchive {
  if (buffer.byteLength > limits.maxCompressedBytes) {
    throw new Error(
      `BOYUT_SINIRI_ASILDI: ${limits.archiveLabel} arşiv boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${limits.maxCompressedBytes} bayt) aşıyor.`
    );
  }

  if (buffer.byteLength < 22) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Dosya geçerli bir ZIP başlığı taşımıyor (çok kısa).`
    );
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backwards
  const minEocdOffset = Math.max(0, buffer.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = buffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buffer.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin Sonu (EOCD) imzası bulunamadı.`
    );
  }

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
  if (cdOffset > eocdOffset || cdEnd > eocdOffset || cdEnd > buffer.byteLength) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin sınırları dosya boyutunu veya EOCD konumunu aşıyor.`
    );
  }

  const entries = new Map<string, RawZipEntry>();
  const entryOrder: string[] = [];
  const seenEntryNames = new Set<string>();
  let offset = cdOffset;
  let declaredTotalUncompressedBytes = 0;
  let entriesInspected = 0;

  while (offset + 46 <= cdEnd && entriesInspected < totalEntriesDeclared) {
    const sig = buffer.readUInt32LE(offset);
    if (sig !== 0x02014b50) {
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
    const entryDiskStart = buffer.readUInt16LE(offset + 34);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const nextOffset = offset + 46 + fileNameLen + extraLen + commentLen;
    if (offset + 46 + fileNameLen > cdEnd || nextOffset > cdEnd) {
      throw new Error(`BOZUK_${limits.archiveLabel}_ARSIVI: Bozuk ZIP dosya adı alanı.`);
    }

    const rawEntryName = buffer.toString('utf8', offset + 46, offset + 46 + fileNameLen);
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      entryDiskStart === 0xffff
    ) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" için ZIP64 girdi başlıkları desteklenmiyor.`
      );
    }
    if (entryDiskStart !== 0) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" çok diskli ZIP girdisi desteklenmiyor (disk: ${entryDiskStart}).`
      );
    }
    if (isUnsafeZipPath(rawEntryName)) {
      throw new Error(
        `GUVENSIZ_ARSIV_YOLU: Arşiv içinde geçersiz veya dizin aşımı (Zip-Slip) içeren yol tespit edildi: "${rawEntryName}".`
      );
    }
    if (seenEntryNames.has(rawEntryName)) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: Arşiv içinde yinelenen girdi yolu tespit edildi: "${rawEntryName}".`
      );
    }
    seenEntryNames.add(rawEntryName);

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

    declaredTotalUncompressedBytes += uncompressedSize;
    if (declaredTotalUncompressedBytes > limits.maxUncompressedBytes) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin bildirilen toplam açılmış boyutu (${declaredTotalUncompressedBytes} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }

    offset = nextOffset;
    entriesInspected++;

    // Skip explicit directory entries (consistent with loadAndValidateZipArchive)
    if (rawEntryName.endsWith('/')) continue;

    if ((generalPurposeBitFlag & 0x0001) !== 0) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" şifreli ZIP girdileri desteklenmiyor.`
      );
    }

    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" desteklenmeyen sıkıştırma yöntemi kullanıyor (${compressionMethod}).`
      );
    }

    // Validate Local File Header and compute compressed payload slice
    if (localHeaderOffset + 30 > cdOffset || localHeaderOffset + 30 > buffer.byteLength) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" yerel dosya başlığı arşiv sınırlarını aşıyor.`
      );
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" yerel dosya başlığı imzası geçersiz.`
      );
    }

    const localFileNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localFileNameLen + localExtraLen;

    if (
      dataOffset > cdOffset ||
      dataOffset + compressedSize > cdOffset ||
      dataOffset + compressedSize > buffer.byteLength
    ) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" sıkıştırılmış veri aralığı arşiv sınırlarını aşıyor.`
      );
    }

    // Copy the compressed slice so mutating the caller's input Buffer cannot corrupt this entry.
    const compressedData = Buffer.from(buffer.subarray(dataOffset, dataOffset + compressedSize));
    entryOrder.push(rawEntryName);
    entries.set(rawEntryName, {
      path: rawEntryName,
      compressionMethod,
      generalPurposeBitFlag,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataOffset,
      compressedData,
    });
  }

  if (entriesInspected !== totalEntriesDeclared || offset !== cdEnd) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin bütünlüğü bozuk (incelenen girdi: ${entriesInspected}/${totalEntriesDeclared}).`
    );
  }

  if (entries.size === 0) {
    throw new Error(`BOS_${limits.archiveLabel}_ARSIVI: ZIP arşivi hiçbir dosya içermiyor.`);
  }

  return {
    entries,
    entryOrder,
    declaredTotalUncompressedBytes,
  };
}

/**
 * Standalone single-entry streaming decompressor with strict per-chunk byte,
 * compression-ratio, total-uncompressed-size, and CRC32 verification.
 *
 * STANDALONE / UNCALLED IN PRODUCTION: This export has NO production callers in this
 * candidate (not wired into production IDML/DOCX parsing, backup, or archive pipelines)
 * and requires separate implementation qualification before any production wiring.
 */
export async function readRawZipEntryDecompressed(
  entry: RawZipEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed = 0
): Promise<Buffer> {
  if (entry.compressionMethod === 0) {
    const uncompressedBytes = entry.compressedData.byteLength;
    if (uncompressedBytes > limits.maxSingleEntryUncompressedBytes) {
      throw new Error(
        `GIRIS_ACILMIS_BOYUT_ASILDI: "${entry.path}" girdisi tekil girdi boyutu sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aşıyor.`
      );
    }
    if (currentTotalUncompressed + uncompressedBytes > limits.maxUncompressedBytes) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${currentTotalUncompressed + uncompressedBytes} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }
    const copy = Buffer.from(entry.compressedData);
    const actualCrc = computeCrc32(copy);
    if (actualCrc !== entry.crc32) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC32 doğrulaması başarısız.`
      );
    }
    return copy;
  }

  return new Promise<Buffer>((resolve, reject) => {
    const inflate = zlib.createInflateRaw();
    const chunks: Buffer[] = [];
    let entryUncompressed = 0;
    let settled = false;
    const effectiveCompressed = Math.max(1, entry.compressedSize);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      inflate.destroy();
      reject(err);
    };

    inflate.on('data', (chunk: Buffer) => {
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

      const liveRatio = entryUncompressed / effectiveCompressed;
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

      chunks.push(chunk);
    });

    inflate.on('error', (err: Error) => {
      fail(
        new Error(
          `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisi açılırken hata oluştu (${err.message}).`
        )
      );
    });

    inflate.on('end', () => {
      if (settled) return;
      settled = true;
      const output = Buffer.concat(chunks, entryUncompressed);
      const actualCrc = computeCrc32(output);
      if (actualCrc !== entry.crc32) {
        reject(
          new Error(
            `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC32 doğrulaması başarısız.`
          )
        );
        return;
      }
      resolve(output);
    });

    inflate.end(entry.compressedData);
  });
}

/**
 * Standalone deterministic ZIP writer with pinned DOS timestamps (2000-01-01T00:00:00Z),
 * UNIX attributes, no synthesized directory entries, and zero-recompression passthrough
 * support for untouched compressed entries.
 *
 * STANDALONE / UNCALLED IN PRODUCTION: This export has NO production callers in this
 * candidate (not wired into production IDML composition, backup, or archive writing)
 * and requires separate implementation qualification before any production wiring.
 */
export function writeDeterministicZip(entries: readonly ZipWriteEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.path, 'utf8');
    // Set UTF-8 bit (0x0800) only when path has non-ASCII bytes for clean compatibility
    const isNonAscii = nameBuf.byteLength !== item.path.length;
    const generalPurposeBitFlag = isNonAscii ? 0x0800 : 0x0000;

    let compressionMethod: 0 | 8;
    let crc32: number;
    let uncompressedSize: number;
    let payload: Buffer;

    if (item.kind === 'raw-passthrough') {
      compressionMethod = item.compressionMethod;
      crc32 = item.crc32 >>> 0;
      uncompressedSize = item.uncompressedSize >>> 0;
      payload = item.compressedData;
    } else {
      uncompressedSize = item.data.byteLength >>> 0;
      crc32 = computeCrc32(item.data);
      if (item.compression === 'STORE') {
        compressionMethod = 0;
        payload = item.data;
      } else {
        compressionMethod = 8;
        payload = zlib.deflateRawSync(item.data, { level: item.compressionLevel ?? 6 });
      }
    }

    const compressedSize = payload.byteLength >>> 0;

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.allocUnsafe(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4); // version needed to extract (2.0)
    lfh.writeUInt16LE(generalPurposeBitFlag, 6);
    lfh.writeUInt16LE(compressionMethod, 8);
    lfh.writeUInt16LE(DETERMINISTIC_ZIP_DOS_TIME, 10);
    lfh.writeUInt16LE(DETERMINISTIC_ZIP_DOS_DATE, 12);
    lfh.writeUInt32LE(crc32, 14);
    lfh.writeUInt32LE(compressedSize, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.byteLength, 26);
    lfh.writeUInt16LE(0, 28); // extra field length

    localParts.push(lfh, nameBuf, payload);

    // Central Directory File Header (46 bytes + filename)
    const cdfh = Buffer.allocUnsafe(46);
    cdfh.writeUInt32LE(0x02014b50, 0); // signature
    cdfh.writeUInt16LE((3 << 8) | 20, 4); // version made by: UNIX (3), ZIP 2.0
    cdfh.writeUInt16LE(20, 6); // version needed to extract
    cdfh.writeUInt16LE(generalPurposeBitFlag, 8);
    cdfh.writeUInt16LE(compressionMethod, 10);
    cdfh.writeUInt16LE(DETERMINISTIC_ZIP_DOS_TIME, 12);
    cdfh.writeUInt16LE(DETERMINISTIC_ZIP_DOS_DATE, 14);
    cdfh.writeUInt32LE(crc32, 16);
    cdfh.writeUInt32LE(compressedSize, 20);
    cdfh.writeUInt32LE(uncompressedSize, 24);
    cdfh.writeUInt16LE(nameBuf.byteLength, 28);
    cdfh.writeUInt16LE(0, 30); // extra field length
    cdfh.writeUInt16LE(0, 32); // file comment length
    cdfh.writeUInt16LE(0, 34); // disk number start
    cdfh.writeUInt16LE(0, 36); // internal file attributes
    cdfh.writeUInt32LE(0, 38); // external file attributes
    cdfh.writeUInt32LE(localOffset >>> 0, 42); // relative offset of local header

    centralParts.push(cdfh, nameBuf);

    localOffset += 30 + nameBuf.byteLength + compressedSize;
  }

  const centralDirectorySize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // total entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralDirectorySize >>> 0, 12);
  eocd.writeUInt32LE(localOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd], localOffset + centralDirectorySize + 22);
}
