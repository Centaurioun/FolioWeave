import crypto from 'node:crypto';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  IdmlImageFrameRecord,
  IdmlInspectionReport,
  IdmlInspectionReportSchema,
  IdmlSpreadRecord,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  IdmlValidationFinding,
  SCHEMA_VERSION,
  ZipManifestEntry,
} from '../../contracts/src/index.ts';
import {
  boundsToPolygon,
  composeTransformResolutions,
  parseAffineTransform,
  resolvePolygonPage,
  transformBounds,
  transformPolygon,
  type Point2D,
  type TransformResolution,
} from './geometry.ts';
import { analyzeStoryXml } from './composer/index.ts';
export * from './geometry.ts';
export * from './geometry/comparison.ts';

export interface IdmlParseOptions {
  fileId: string;
  fileName: string;
  isSampleData?: boolean;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxSingleEntryUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
}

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

export interface RawZipCentralDirectoryEntry {
  path: string;
  crc32: number;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  generalPurposeBitFlag: number;
  isDirectory: boolean;
}

export interface ValidatedArchiveSession {
  readonly sha256: string;
  readonly totalUncompressedBytes: number;
  readonly entries: ReadonlyMap<string, ValidatedZipEntry>;
  readonly report: IdmlInspectionReport;
  readonly storiesById: ReadonlyMap<string, readonly IdmlStoryRecord[]>;
  readonly storyIdByPath: ReadonlyMap<string, string>;
  readonly paragraphStyleIds: ReadonlySet<string>;
  readonly characterStyleIds: ReadonlySet<string>;
  readonly objectStyleIds: ReadonlySet<string>;
  readonly tableStyleIds: ReadonlySet<string>;
  readonly spreadsById: ReadonlyMap<string, IdmlSpreadRecord>;
  readonly textFramesById: ReadonlyMap<string, IdmlTextFrameRecord>;
  readonly pagesById: ReadonlyMap<
    string,
    { readonly page: IdmlSpreadRecord['pages'][number]; readonly spreadId: string }
  >;
  readonly spreadPageTransforms: ReadonlyMap<string, string>;
  readonly duplicateSpreadPageIds: ReadonlySet<string>;
}

export { buildIdmlSpreadPreview } from './structural-preview.ts';
export type { IdmlStructuralPreviewItem, IdmlStructuralSpreadPreview } from './structural-preview.ts';
export { STORY_METADATA_LOCAL_TAGS } from './composer/index.ts';

const DEFAULT_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 80 * 1024 * 1024; // 80 MB
const DEFAULT_MAX_SINGLE_ENTRY_BYTES = 25 * 1024 * 1024; // 25 MB per single entry
const DEFAULT_MAX_ENTRIES = 1500;
const DEFAULT_MAX_COMPRESSION_RATIO = 120;

function toArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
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
  if (normalized.endsWith('/')) {
    if (!options?.allowDirectoryTrailingSlash) return true;
    normalized = normalized.slice(0, -1);
    if (!normalized) return true;
  }

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '..' || seg === '.') return true;
  }
  return false;
}

/**
 * Scans the entire XML text (not just the first 8KB) for DTD, DOCTYPE, or ENTITY declarations.
 */
export function assertXmlSafeNoEntities(xmlText: string, entryPath: string): void {
  if (/<!\s*(DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i.test(xmlText)) {
    throw new Error(
      `GUVENLIK_IHLALI_XXE: "${entryPath}" içinde yasaklanmış XML DOCTYPE veya ENTITY bildirimi tespit edildi.`
    );
  }
}

const EOCD_SIGNATURE_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

/**
 * Inspects the raw ZIP Central Directory and Local File Headers BEFORE JSZip decompresses or normalizes anything.
 * This catches Zip-Slip paths (that JSZip might normalize), decoy EOCD comments, LFH mismatches,
 * case-colliding duplicates, and declared oversize entries/ratios pre-allocation.
 */
export function inspectRawZipCentralDirectory(
  buffer: Buffer,
  limits: ZipSecurityLimits
): RawZipCentralDirectoryEntry[] {
  if (buffer.byteLength < 22) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Dosya geçerli bir ZIP başlığı taşımıyor (çok kısa).`
    );
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 with exact comment-length alignment
  const minEocdOffset = Math.max(0, buffer.byteLength - 65557);
  const alignedEocdOffsets: number[] = [];
  for (let i = buffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.byteLength) {
        alignedEocdOffsets.push(i);
      }
    }
  }

  if (alignedEocdOffsets.length === 0) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin Sonu (EOCD) imzası bulunamadı veya yorum uzunluğu dosya sonuyla hizalı değil.`
    );
  }

  if (alignedEocdOffsets.length > 1) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP arşivinde birden fazla hizalı EOCD imzası tespit edildi.`
    );
  }

  const eocdOffset = alignedEocdOffsets[0]!;
  const eocdCommentLen = buffer.readUInt16LE(eocdOffset + 20);
  if (eocdOffset + 22 + eocdCommentLen !== buffer.byteLength) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP EOCD yorum uzunluğu dosya sonuyla hizalı değil.`
    );
  }
  if (
    eocdCommentLen > 0 &&
    buffer.subarray(eocdOffset + 22).includes(EOCD_SIGNATURE_BYTES)
  ) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP arşiv yorumu içinde sahte EOCD imzası tespit edildi.`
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
  if (cdOffset > eocdOffset || cdEnd > eocdOffset) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin sınırları EOCD konumunu aşıyor veya çakışıyor.`
    );
  }

  let offset = cdOffset;
  let declaredTotalUncompressed = 0;
  let entriesInspected = 0;
  const seenEntryNames = new Set<string>();
  const manifest: RawZipCentralDirectoryEntry[] = [];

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
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const nextOffset = offset + 46 + fileNameLen + extraLen + commentLen;
    if (offset + 46 + fileNameLen > cdEnd || nextOffset > cdEnd) {
      throw new Error(`BOZUK_${limits.archiveLabel}_ARSIVI: Bozuk ZIP dosya adı alanı.`);
    }

    const rawEntryName = buffer.toString('utf8', offset + 46, offset + 46 + fileNameLen);
    const isDirectory =
      rawEntryName.endsWith('/') &&
      uncompressedSize === 0 &&
      crc32 === 0 &&
      (compressionMethod === 0 ? compressedSize === 0 : compressedSize <= 2);

    if (isUnsafeArchivePath(rawEntryName, { allowDirectoryTrailingSlash: isDirectory })) {
      throw new Error(
        `GUVENSIZ_ARSIV_YOLU: Arşiv içinde geçersiz veya dizin aşımı (Zip-Slip) içeren yol tespit edildi: "${rawEntryName}".`
      );
    }

    const canonicalEntryKey = (isDirectory ? rawEntryName.slice(0, -1) : rawEntryName).toLowerCase();
    if (seenEntryNames.has(canonicalEntryKey)) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: Arşiv içinde yinelenen veya büyük/küçük harf çakışmalı girdi yolu tespit edildi: "${rawEntryName}".`
      );
    }
    seenEntryNames.add(canonicalEntryKey);

    // Validate Local File Header (LFH) parity against Central Directory metadata
    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" girdisinin Yerel Dosya Başlığı (LFH) konumu Merkezi Dizin sınırlarını aşıyor.`
      );
    }
    const lfhSig = buffer.readUInt32LE(localHeaderOffset);
    if (lfhSig !== 0x04034b50) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" girdisinin Yerel Dosya Başlığı (LFH) imzası geçersiz (0x${lfhSig.toString(16)}).`
      );
    }
    const lfhFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const lfhCompressionMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const lfhCrc32 = buffer.readUInt32LE(localHeaderOffset + 14);
    const lfhCompressedSize = buffer.readUInt32LE(localHeaderOffset + 18);
    const lfhUncompressedSize = buffer.readUInt32LE(localHeaderOffset + 22);
    const lfhFileNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const lfhNameEnd = localHeaderOffset + 30 + lfhFileNameLen;
    const lfhDataOffset = lfhNameEnd + lfhExtraLen;

    if (lfhNameEnd > cdOffset || lfhDataOffset > cdOffset || lfhDataOffset + compressedSize > cdOffset) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" girdisinin Yerel Dosya Başlığı (LFH) veri sınırları geçersiz.`
      );
    }
    const lfhFileName = buffer.toString('utf8', localHeaderOffset + 30, lfhNameEnd);
    if (lfhFileName !== rawEntryName) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" girdisinin Yerel Dosya Başlığı (LFH) dosya adı Merkezi Dizin ile uyuşmuyor ("${lfhFileName}").`
      );
    }
    if (lfhCompressionMethod !== compressionMethod) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" girdisinin Yerel Dosya Başlığı (LFH) sıkıştırma yöntemi Merkezi Dizin ile uyuşmuyor.`
      );
    }
    const cdHasDataDescriptor = (generalPurposeBitFlag & 0x0008) !== 0;
    const lfhHasDataDescriptor = (lfhFlags & 0x0008) !== 0;
    if (cdHasDataDescriptor !== lfhHasDataDescriptor) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" girdisinin veri tanımlayıcı (bit 3) bayrağı LFH ve Merkezi Dizin arasında uyuşmuyor.`
      );
    }
    if (!cdHasDataDescriptor) {
      if (
        lfhCrc32 !== crc32 ||
        lfhCompressedSize !== compressedSize ||
        lfhUncompressedSize !== uncompressedSize
      ) {
        throw new Error(
          `BOZUK_${limits.archiveLabel}_ARSIVI: "${rawEntryName}" girdisinin Yerel Dosya Başlığı (LFH) CRC-32 veya boyut bilgisi Merkezi Dizin ile uyuşmuyor.`
        );
      }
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

    manifest.push({
      path: rawEntryName,
      crc32,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      generalPurposeBitFlag,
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

  return manifest;
}

/**
 * Streams a single JSZip entry with strict per-chunk byte, compression-ratio,
 * and incremental CRC-32 checks so a spoofed header / zip-bomb cannot allocate unbounded memory
 * and corrupted payload bytes fail closed.
 */
async function readZipEntryBounded(
  zipObj: JSZip.JSZipObject,
  entryName: string,
  compressedBytes: number,
  expectedUncompressedSize: number,
  expectedCrc32: number,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let entryUncompressed = 0;
    let runningCrc32 = 0;
    let settled = false;

    const stream = (zipObj as unknown as {
      internalStream: (type: 'nodebuffer') => {
        on(event: 'data', cb: (chunk: Buffer) => void): void;
        on(event: 'error', cb: (err: Error) => void): void;
        on(event: 'end', cb: () => void): void;
        pause(): void;
        resume(): void;
      };
    }).internalStream('nodebuffer');
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      entryUncompressed += chunk.byteLength;
      const runningTotal = currentTotalUncompressed + entryUncompressed;

      if (entryUncompressed > limits.maxSingleEntryUncompressedBytes) {
        settled = true;
        stream.pause();
        reject(
          new Error(
            `GIRIS_ACILMIS_BOYUT_ASILDI: "${entryName}" açılırken tekil girdi boyutu sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aştı.`
          )
        );
        return;
      }

      const liveRatio = entryUncompressed / Math.max(1, compressedBytes);
      if (entryUncompressed > 65536 && liveRatio > limits.maxCompressionRatio) {
        settled = true;
        stream.pause();
        reject(
          new Error(
            `ZIP_BOMBASI_TESPITI: "${entryName}" açılırken aşırı sıkıştırma oranı tespit edildi (${liveRatio.toFixed(1)}:1).`
          )
        );
        return;
      }

      if (runningTotal > limits.maxUncompressedBytes) {
        settled = true;
        stream.pause();
        reject(
          new Error(
            `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${runningTotal} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
          )
        );
        return;
      }

      runningCrc32 = zlib.crc32(chunk, runningCrc32);
      chunks.push(chunk);
    });

    stream.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      reject(
        new Error(
          `BOZUK_${limits.archiveLabel}_ARSIVI: "${entryName}" girdisi açılırken hata oluştu (${err.message}).`
        )
      );
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      if (entryUncompressed !== expectedUncompressedSize) {
        reject(
          new Error(
            `BOZUK_${limits.archiveLabel}_ARSIVI: "${entryName}" girdisinin açılmış boyutu (${entryUncompressed} bayt) Merkezi Dizin bildirimiyle (${expectedUncompressedSize} bayt) uyuşmuyor.`
          )
        );
        return;
      }
      if ((runningCrc32 >>> 0) !== (expectedCrc32 >>> 0)) {
        reject(
          new Error(
            `BOZUK_${limits.archiveLabel}_ARSIVI: "${entryName}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${(expectedCrc32 >>> 0).toString(16)}, hesaplanan: 0x${(runningCrc32 >>> 0).toString(16)}).`
          )
        );
        return;
      }
      resolve(Buffer.concat(chunks, entryUncompressed));
    });

    stream.resume();
  });
}

/**
 * Shared hardened ZIP loader used by both IDML and DOCX parsers.
 * Note: checkCRC32 is explicitly set to FALSE during loadAsync because JSZip's checkCRC32:true
 * eagerly decompresses all entries before returning from loadAsync!
 * Streaming CRC-32 verification is performed incrementally in readZipEntryBounded instead.
 */
export async function loadAndValidateZipArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits
): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  totalUncompressedBytes: number;
}> {
  if (buffer.byteLength > limits.maxCompressedBytes) {
    throw new Error(
      `BOYUT_SINIRI_ASILDI: ${limits.archiveLabel} arşiv boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${limits.maxCompressedBytes} bayt) aşıyor.`
    );
  }

  // Step 1: Pre-decompression raw Central Directory & Local File Header inspection
  const cdManifest = inspectRawZipCentralDirectory(buffer, limits);
  const cdByPath = new Map<string, RawZipCentralDirectoryEntry>();
  for (const entry of cdManifest) {
    cdByPath.set(entry.path, entry);
  }

  // Step 2: Load directory metadata with checkCRC32: false so JSZip does not decompress upfront
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: false, createFolders: false });
  } catch (err) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: Dosya geçerli bir ZIP/${limits.archiveLabel} paketi olarak açılamadı (${(err as Error).message}).`
    );
  }

  const entryNames = Object.keys(zip.files);
  if (entryNames.length === 0) {
    throw new Error(`BOS_${limits.archiveLabel}_ARSIVI: ZIP arşivi hiçbir dosya içermiyor.`);
  }
  if (entryNames.length > limits.maxEntries) {
    throw new Error(
      `GIRIS_SINIRI_ASILDI: Arşivdeki dosya sayısı (${entryNames.length}) güvenlik sınırını (${limits.maxEntries}) aşıyor.`
    );
  }

  // Step 3: Cross-check JSZip entry set against Central Directory manifest and validate paths
  if (entryNames.length !== cdByPath.size) {
    throw new Error(
      `BOZUK_${limits.archiveLabel}_ARSIVI: JSZip girdi sayısı (${entryNames.length}) Merkezi Dizin manifestosuyla (${cdByPath.size}) uyuşmuyor.`
    );
  }

  for (const name of entryNames) {
    const zipObj = zip.files[name];
    const cdEntry = cdByPath.get(name);
    if (!cdEntry) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: JSZip içinde Merkezi Dizinde bulunmayan beklenmeyen girdi tespit edildi: "${name}".`
      );
    }
    if (zipObj.dir !== cdEntry.isDirectory) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: "${name}" girdisinin dizin/dosya türü Merkezi Dizin ile uyuşmuyor.`
      );
    }
    const unsafeOrig = (zipObj as any)?.unsafeOriginalName;
    if (
      isUnsafeArchivePath(name, { allowDirectoryTrailingSlash: cdEntry.isDirectory }) ||
      (typeof unsafeOrig === 'string' &&
        isUnsafeArchivePath(unsafeOrig, { allowDirectoryTrailingSlash: cdEntry.isDirectory }))
    ) {
      throw new Error(
        `GUVENSIZ_ARSIV_YOLU: Arşiv içinde geçersiz veya dizin aşımı (Zip-Slip) içeren yol tespit edildi: "${unsafeOrig || name}".`
      );
    }
  }

  for (const cdPath of cdByPath.keys()) {
    if (!Object.prototype.hasOwnProperty.call(zip.files, cdPath)) {
      throw new Error(
        `BOZUK_${limits.archiveLabel}_ARSIVI: Merkezi Dizindeki "${cdPath}" girdisi JSZip tarafından eksik yüklendi.`
      );
    }
  }

  // Step 4: Bounded streaming decompression with incremental CRC-32 per file entry
  const entries = new Map<string, ValidatedZipEntry>();
  let totalUncompressedBytes = 0;

  for (const name of entryNames) {
    const zipObj = zip.files[name];
    if (zipObj.dir) continue;

    const cdEntry = cdByPath.get(name)!;
    const declaredCompressed = cdEntry.compressedSize > 0 ? cdEntry.compressedSize : 1;
    const declaredUncompressed = cdEntry.uncompressedSize;

    if (declaredUncompressed > limits.maxSingleEntryUncompressedBytes) {
      throw new Error(
        `GIRIS_ACILMIS_BOYUT_ASILDI: "${name}" girdisinin boyutu (${declaredUncompressed} bayt) tekil sınırı (${limits.maxSingleEntryUncompressedBytes} bayt) aşıyor.`
      );
    }

    const preRatio = declaredUncompressed / Math.max(1, declaredCompressed);
    if (declaredUncompressed > 65536 && preRatio > limits.maxCompressionRatio) {
      throw new Error(
        `ZIP_BOMBASI_TESPITI: "${name}" girdisi aşırı sıkıştırma oranına sahip (${preRatio.toFixed(1)}:1).`
      );
    }

    const rawEntryBuffer = await readZipEntryBounded(
      zipObj,
      name,
      declaredCompressed,
      declaredUncompressed,
      cdEntry.crc32,
      limits,
      totalUncompressedBytes
    );

    const uncompressedBytes = rawEntryBuffer.byteLength;
    const compressedBytes =
      cdEntry.compressedSize > 0
        ? cdEntry.compressedSize
        : Math.max(1, Math.min(uncompressedBytes, buffer.byteLength));
    const ratio = uncompressedBytes / Math.max(1, compressedBytes);

    if (uncompressedBytes > 65536 && ratio > limits.maxCompressionRatio) {
      throw new Error(
        `ZIP_BOMBASI_TESPITI: "${name}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`
      );
    }

    totalUncompressedBytes += uncompressedBytes;
    if (totalUncompressedBytes > limits.maxUncompressedBytes) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${totalUncompressedBytes} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`
      );
    }

    entries.set(name, {
      path: name,
      compressedBytes,
      uncompressedBytes,
      compressionRatio: Number(ratio.toFixed(2)),
      buffer: rawEntryBuffer,
    });
  }

  return { entries, totalUncompressedBytes };
}

function classifyZipEntry(path: string): ZipManifestEntry['category'] {
  if (path === 'designmap.xml') return 'designmap';
  if (path.startsWith('Stories/')) return 'story';
  if (path.startsWith('Spreads/')) return 'spread';
  if (path.startsWith('MasterSpreads/')) return 'master-spread';
  if (path === 'Resources/Styles.xml') return 'styles';
  if (path === 'Resources/Graphic.xml') return 'graphic';
  if (path === 'Resources/Fonts.xml') return 'fonts';
  if (path === 'Resources/Preferences.xml') return 'preferences';
  if (path.startsWith('META-INF/') || path === 'mimetype') return 'metadata';
  return 'other';
}

function parseBoundsAttribute(rawBounds: unknown): {
  top: number;
  left: number;
  bottom: number;
  right: number;
} | null {
  if (typeof rawBounds !== 'string') return null;
  const parts = rawBounds
    .trim()
    .split(/\s+/)
    .map((n) => Number(n));
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
    return { top: parts[0], left: parts[1], bottom: parts[2], right: parts[3] };
  }
  return null;
}

function extractBoundsFromGeometry(node: Record<string, any>): {
  top: number;
  left: number;
  bottom: number;
  right: number;
} | null {
  const rawPathGeometry = node.Properties?.PathGeometry;
  if (rawPathGeometry !== undefined) {
    const geomTypes = toArray(rawPathGeometry?.GeometryPathType);
    const xs: number[] = [];
    const ys: number[] = [];
    for (const gt of geomTypes) {
      const points = toArray(gt?.PathPointArray?.PathPointType);
      for (const pt of points) {
        const anchor = pt?.['@_Anchor'];
        if (typeof anchor !== 'string') return null;
        const parts = anchor.trim().split(/\s+/);
        if (parts.length !== 2) return null;
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        xs.push(x);
        ys.push(y);
      }
    }
    if (geomTypes.length === 0 || xs.length < 2 || ys.length < 2) return null;
    return {
      top: Math.min(...ys),
      left: Math.min(...xs),
      bottom: Math.max(...ys),
      right: Math.max(...xs),
    };
  }
  return parseBoundsAttribute(node['@_GeometricBounds']);
}

function resolveNodeBoundsInSpread(
  node: Record<string, any>,
  parentTransformChain: TransformResolution[]
): { rawBounds: { top: number; left: number; bottom: number; right: number }; worldBounds: { top: number; left: number; bottom: number; right: number } | null; polygon: Point2D[] } | null {
  const localBounds = extractBoundsFromGeometry(node);
  if (!localBounds) return null;
  const resolution = composeTransformResolutions([
    parseAffineTransform(node['@_ItemTransform']),
    ...parentTransformChain.slice().reverse(),
  ]);
  if (resolution.status !== 'resolved') return { rawBounds: localBounds, worldBounds: null, polygon: [] };
  try {
    const polygon = transformPolygon(resolution.transform, boundsToPolygon(localBounds));
    return { rawBounds: localBounds, worldBounds: transformBounds(resolution.transform, localBounds), polygon };
  } catch {
    return null;
  }
}

interface DiscoveredFrameItem {
  kind: 'textFrame' | 'graphicFrame';
  node: Record<string, any>;
  parentGroupId: string | null;
  nestingDepth: number;
  visible: boolean;
  transformChain: TransformResolution[];
}

function isVisibleAttribute(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return false;
}

/**
 * Recursively collects TextFrames and Graphic/Image frames (Rectangle, Oval, Polygon)
 * across Spread, Page, and arbitrarily nested Group containers.
 */
function collectFramesRecursively(
  container: Record<string, any>,
  parentGroupId: string | null = null,
  nestingDepth = 0,
  acc: DiscoveredFrameItem[] = [],
  ancestorsVisible = true,
  parentTransformChain: TransformResolution[] = []
): DiscoveredFrameItem[] {
  if (!container || typeof container !== 'object') return acc;

  for (const tf of toArray(container.TextFrame)) {
    if (tf && typeof tf === 'object') {
      acc.push({
        kind: 'textFrame',
        node: tf,
        parentGroupId,
        nestingDepth,
        visible: ancestorsVisible && isVisibleAttribute(tf['@_Visible']),
        transformChain: [...parentTransformChain, parseAffineTransform(tf['@_ItemTransform'])],
      });
    }
  }

  for (const shapeTag of ['Rectangle', 'Oval', 'Polygon'] as const) {
    for (const shapeNode of toArray(container[shapeTag])) {
      if (shapeNode && typeof shapeNode === 'object') {
        acc.push({
          kind: 'graphicFrame',
          node: shapeNode,
          parentGroupId,
          nestingDepth,
          visible: ancestorsVisible && isVisibleAttribute(shapeNode['@_Visible']),
          transformChain: [...parentTransformChain, parseAffineTransform(shapeNode['@_ItemTransform'])],
        });
      }
    }
  }

  // Recurse into nested <Group> elements
  for (const grp of toArray(container.Group)) {
    if (grp && typeof grp === 'object') {
      const groupId = grp['@_Self'] ? String(grp['@_Self']) : parentGroupId ?? 'group';
      collectFramesRecursively(
        grp,
        groupId,
        nestingDepth + 1,
        acc,
        ancestorsVisible && isVisibleAttribute(grp['@_Visible']),
        [...parentTransformChain, parseAffineTransform(grp['@_ItemTransform'])]
      );
    }
  }

  return acc;
}

export async function inspectIdmlArchiveSession(
  buffer: Buffer,
  options: IdmlParseOptions
): Promise<ValidatedArchiveSession> {
  const limits: ZipSecurityLimits = {
    archiveLabel: 'IDML',
    maxCompressedBytes: options.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES,
    maxUncompressedBytes: options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES,
    maxSingleEntryUncompressedBytes:
      options.maxSingleEntryUncompressedBytes ??
      Math.min(options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES, DEFAULT_MAX_SINGLE_ENTRY_BYTES),
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxCompressionRatio: options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
  };

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const { entries, totalUncompressedBytes } = await loadAndValidateZipArchive(buffer, limits);

  const zipManifest: ZipManifestEntry[] = [];
  const rawFiles = new Map<string, string>();

  for (const [name, entry] of entries.entries()) {
    zipManifest.push({
      path: name,
      compressedBytes: entry.compressedBytes,
      uncompressedBytes: entry.uncompressedBytes,
      compressionRatio: entry.compressionRatio,
      category: classifyZipEntry(name),
    });

    const lowerName = name.toLowerCase();
    const isXmlOrRels = lowerName.endsWith('.xml') || lowerName.endsWith('.rels');
    if (isXmlOrRels || name === 'mimetype') {
      const text = entry.buffer.toString('utf8');
      if (isXmlOrRels) {
        assertXmlSafeNoEntities(text, name);
      }
      if (name.endsWith('.xml') || name === 'mimetype') {
        rawFiles.set(name, text);
      }
    }
  }

  // Verify required IDML structure
  if (!rawFiles.has('designmap.xml')) {
    throw new Error(
      'GECERSIZ_IDML_ARSIVI: Arşivde "designmap.xml" bulunamadı. Standart bir ZIP veya DOCX dosyası IDML olarak kabul edilemez.'
    );
  }

  const xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    processEntities: false,
    parseTagValue: false,
    trimValues: false,
  });

  const findings: IdmlValidationFinding[] = [];
  let findingCounter = 1;
  const addFinding = (
    severity: IdmlValidationFinding['severity'],
    code: IdmlValidationFinding['code'],
    message: string,
    targetId?: string,
    filePath?: string
  ) => {
    findings.push({
      findingId: `finding-${findingCounter++}`,
      severity,
      code,
      message,
      targetId,
      filePath,
    });
  };

  let designMapDoc: any;
  try {
    designMapDoc = xmlParser.parse(rawFiles.get('designmap.xml')!);
  } catch (err) {
    throw new Error(`XML_AYRISTIRMA_HATASI: designmap.xml ayrıştırılamadı (${(err as Error).message}).`);
  }

  const docNode = designMapDoc?.Document;
  if (!docNode) {
    throw new Error('GECERSIZ_IDML_DESIGNMAP: designmap.xml kök <Document> öğesi içermiyor.');
  }

  const idmlVersion = typeof docNode['@_DOMVersion'] === 'string' ? docNode['@_DOMVersion'] : null;

  const declaredStoryRefs = toArray(docNode['idPkg:Story']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredSpreadRefs = toArray(docNode['idPkg:Spread']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredMasterRefs = toArray(docNode['idPkg:MasterSpread']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredLayerRefs = toArray(docNode['idPkg:Layer']).map((n: any) => n?.['@_src']).filter(Boolean);
  const layerVisibility = new Map<string, boolean>();
  for (const layer of toArray(docNode.Layer)) {
    const layerId = typeof layer?.['@_Self'] === 'string' ? layer['@_Self'] : undefined;
    if (layerId) layerVisibility.set(layerId, isVisibleAttribute(layer['@_Visible']));
  }

  for (const ref of [...declaredStoryRefs, ...declaredSpreadRefs, ...declaredMasterRefs, ...declaredLayerRefs]) {
    if (!rawFiles.has(ref)) {
      addFinding(
        'error',
        'MISSING_DESIGNMAP_TARGET',
        `designmap.xml içinde referans verilen "${ref}" paketi arşiv içinde bulunamadı.`,
        ref,
        'designmap.xml'
      );
    }
  }

  for (const ref of declaredLayerRefs) {
    const xmlText = rawFiles.get(ref);
    if (!xmlText) continue;
    let parsedLayer: any;
    try {
      parsedLayer = xmlParser.parse(xmlText);
    } catch (err) {
      throw new Error(`XML_AYRISTIRMA_HATASI: "${ref}" ayrıştırılamadı (${(err as Error).message}).`);
    }
    const layerRoot = parsedLayer?.['idPkg:Layer'] ?? parsedLayer;
    for (const layer of toArray(layerRoot?.Layer)) {
      const layerId = typeof layer?.['@_Self'] === 'string' ? layer['@_Self'] : undefined;
      if (layerId) layerVisibility.set(layerId, isVisibleAttribute(layer['@_Visible']));
    }
  }

  // Parse Spreads & MasterSpreads, separating document-spread bindings from master-spread bindings
  const spreads: IdmlSpreadRecord[] = [];
  const textFrames: IdmlTextFrameRecord[] = [];
  const imageFrames: IdmlImageFrameRecord[] = [];
  const spreadPageTransforms = new Map<string, string>();
  const duplicateSpreadPageIds = new Set<string>();

  const docStoryToFramesMap = new Map<string, Set<string>>();
  const docStoryToSpreadsMap = new Map<string, Set<string>>();
  const visibleDocStoryToFramesMap = new Map<string, Set<string>>();
  const masterStoryToFramesMap = new Map<string, Set<string>>();
  const masterStoryToSpreadsMap = new Map<string, Set<string>>();
  let nestedGroupFramesCount = 0;

  const spreadEntries = zipManifest.filter(
    (e) => e.category === 'spread' || e.category === 'master-spread'
  );

  for (const entry of spreadEntries) {
    const xmlText = rawFiles.get(entry.path);
    if (!xmlText) continue;

    let parsed: any;
    try {
      parsed = xmlParser.parse(xmlText);
    } catch (err) {
      throw new Error(`XML_AYRISTIRMA_HATASI: "${entry.path}" ayrıştırılamadı (${(err as Error).message}).`);
    }

    const pkgNode = parsed['idPkg:Spread'] || parsed['idPkg:MasterSpread'] || parsed;
    const spreadNode = pkgNode?.Spread || pkgNode?.MasterSpread;
    if (!spreadNode) continue;

    const spreadType: 'document-spread' | 'master-spread' =
      entry.category === 'master-spread' ? 'master-spread' : 'document-spread';
    const spreadId = String(spreadNode['@_Self'] || entry.path);

    const pageNodes = toArray(spreadNode.Page);
    if (
      spreadType === 'document-spread' &&
      entry.path.endsWith('.xml') &&
      parsed['idPkg:Spread']?.Spread
    ) {
      for (const p of pageNodes) {
        const pageId = p?.['@_Self'];
        const pageTransform = p?.['@_ItemTransform'];
        if (typeof pageId === 'string' && typeof pageTransform === 'string') {
          if (spreadPageTransforms.has(pageId)) {
            duplicateSpreadPageIds.add(pageId);
          } else {
            spreadPageTransforms.set(pageId, pageTransform);
          }
        }
      }
    }
    const pageGeometries = pageNodes.map((p: any) => {
      const localBounds = parseBoundsAttribute(p['@_GeometricBounds']);
      const transform = parseAffineTransform(p['@_ItemTransform']);
      if (!localBounds || transform.status !== 'resolved') return { rawBounds: localBounds, worldBounds: null, polygon: null };
      try {
        const polygon = transformPolygon(transform.transform, boundsToPolygon(localBounds));
        return { rawBounds: localBounds, worldBounds: transformBounds(transform.transform, localBounds), polygon };
      } catch {
        return { rawBounds: localBounds, worldBounds: null, polygon: null };
      }
    });
    const pages = pageNodes.map((p: any, idx: number) => ({
      pageId: String(p['@_Self'] || `${spreadId}_page_${idx + 1}`),
      name: String(p['@_Name'] || `${idx + 1}`),
      appliedMaster:
        p['@_AppliedMaster'] && p['@_AppliedMaster'] !== 'n' ? String(p['@_AppliedMaster']) : null,
      // Preserve the established raw IDML attribute semantics. World coordinates
      // are exposed separately for the structural preview and geometry consumers.
      geometricBounds: pageGeometries[idx]!.rawBounds,
      rawBounds: pageGeometries[idx]!.rawBounds,
      worldBounds: pageGeometries[idx]!.worldBounds,
      coordinateFrame: 'raw-object' as const,
      polygon: pageGeometries[idx]!.polygon,
    }));

    // Collect frames at spread level, inside nested groups, and inside page nodes if any
    const discoveredFrames = collectFramesRecursively(spreadNode, null, 0, []);
    for (const pNode of pageNodes) {
      collectFramesRecursively(pNode, null, 0, discoveredFrames);
    }

    const spreadTfIds: string[] = [];
    const spreadImgIds: string[] = [];
    const seenFrameIdsInSpread = new Set<string>();

    for (const item of discoveredFrames) {
      if (item.kind === 'textFrame') {
        const tf = item.node;
        const frameId = String(tf['@_Self'] || '');
        if (!frameId || seenFrameIdsInSpread.has(frameId)) continue;
        seenFrameIdsInSpread.add(frameId);
        spreadTfIds.push(frameId);

        if (item.nestingDepth > 0) {
          nestedGroupFramesCount++;
          addFinding(
            'info',
            'NESTED_GROUP_FRAME',
            `TextFrame (${frameId}) bir Group (${item.parentGroupId}) içinde ${item.nestingDepth}. derinlik seviyesinde yer alıyor; koordinat çözümlemesi yaklaşık grup geometrisine dayanır.`,
            frameId,
            entry.path
          );
        }

        const rawParentStory = tf['@_ParentStory'];
        const parentStoryId =
          rawParentStory && rawParentStory !== 'n' && String(rawParentStory).trim() !== ''
            ? String(rawParentStory)
            : null;

        const rawPrev = tf['@_PreviousTextFrame'];
        const previousFrameId =
          rawPrev && rawPrev !== 'n' && String(rawPrev).trim() !== '' ? String(rawPrev) : null;

        const rawNext = tf['@_NextTextFrame'];
        const nextFrameId =
          rawNext && rawNext !== 'n' && String(rawNext).trim() !== '' ? String(rawNext) : null;

        const colCountRaw = tf.TextFramePreference?.['@_TextColumnCount'];
        const columnCount = colCountRaw ? Number(colCountRaw) : undefined;
        const resolvedGeometry = resolveNodeBoundsInSpread(tf, item.transformChain.slice(0, -1));
        const bounds = resolvedGeometry?.rawBounds ?? null;
        const worldBounds = resolvedGeometry?.worldBounds ?? null;
        const pageAssignment = resolvedGeometry
          ? resolvePolygonPage(resolvedGeometry.polygon, pages.map((page) => ({ pageId: page.pageId, polygon: page.polygon })))
          : { status: 'ambiguous' as const, reason: 'missing-polygon' as const, candidatePageIds: [] };
        const attributedPage = pageAssignment.status === 'resolved' ? pages.find((page) => page.pageId === pageAssignment.pageId) : undefined;
        const layerId = tf['@_ItemLayer'] ? String(tf['@_ItemLayer']) : undefined;
        const layerVisible = layerId ? layerVisibility.get(layerId) === true : true;
        const isVisible = item.visible && layerVisible;

        let resolutionConfidence: IdmlTextFrameRecord['resolutionConfidence'] = 'exact';
        if (!worldBounds) {
          resolutionConfidence = 'ambiguous';
          addFinding(
            'warning',
            'AMBIGUOUS_RESOLUTION',
            `TextFrame (${frameId}) için kesin geometrik sınırlar (GeometricBounds / PathGeometry) çözümlenemedi.`,
            frameId,
            entry.path
          );
        } else if (item.nestingDepth > 0) {
          resolutionConfidence = 'nested-group-approximate';
        }
        if (!attributedPage) {
          resolutionConfidence = 'ambiguous';
          addFinding('warning', 'AMBIGUOUS_RESOLUTION', `TextFrame (${frameId}) tek bir sayfaya güvenle atanamadı (${pageAssignment.status === 'ambiguous' ? pageAssignment.reason : 'unknown'}).`, frameId, entry.path);
        }

        if (parentStoryId) {
          if (spreadType === 'document-spread') {
            if (!docStoryToFramesMap.has(parentStoryId)) {
              docStoryToFramesMap.set(parentStoryId, new Set());
            }
            docStoryToFramesMap.get(parentStoryId)!.add(frameId);

            if (!docStoryToSpreadsMap.has(parentStoryId)) {
              docStoryToSpreadsMap.set(parentStoryId, new Set());
            }
            docStoryToSpreadsMap.get(parentStoryId)!.add(spreadId);
            if (isVisible) {
              if (!visibleDocStoryToFramesMap.has(parentStoryId)) visibleDocStoryToFramesMap.set(parentStoryId, new Set());
              visibleDocStoryToFramesMap.get(parentStoryId)!.add(frameId);
            }
          } else {
            if (!masterStoryToFramesMap.has(parentStoryId)) {
              masterStoryToFramesMap.set(parentStoryId, new Set());
            }
            masterStoryToFramesMap.get(parentStoryId)!.add(frameId);

            if (!masterStoryToSpreadsMap.has(parentStoryId)) {
              masterStoryToSpreadsMap.set(parentStoryId, new Set());
            }
            masterStoryToSpreadsMap.get(parentStoryId)!.add(spreadId);
          }
        }

        textFrames.push({
          frameId,
          spreadId,
          spreadType,
          isVisible,
          pageId: attributedPage?.pageId,
          pageName: attributedPage?.name,
          parentStoryId,
          parentStoryResolved: false,
          previousFrameId,
          nextFrameId,
          parentGroupId: item.parentGroupId,
          nestingDepth: item.nestingDepth,
          resolutionConfidence,
          objectStyle: tf['@_AppliedObjectStyle'] ? String(tf['@_AppliedObjectStyle']) : undefined,
          bounds,
          rawBounds: bounds,
          worldBounds,
          geometry: {
            version: '1.0.0',
            coordinateFrame: 'raw-object',
            geometryResolution: worldBounds ? 'resolved' : 'ambiguous',
            pageAssignment: { status: pageAssignment.status, candidatePageIds: pageAssignment.candidatePageIds,
              ...(pageAssignment.status === 'ambiguous' ? { reason: pageAssignment.reason } : {}) },
            polygon: resolvedGeometry?.polygon ?? undefined,
          },
          columnCount:
            Number.isFinite(columnCount) && (columnCount as number) > 0 ? columnCount : undefined,
          layerId,
        });
      } else {
        const rect = item.node;
        const imgNode = rect.Image || rect.PDF || rect.EPS;
        const contentType = rect['@_ContentType'] ? String(rect['@_ContentType']) : undefined;
        if (!imgNode && contentType !== 'GraphicType') continue;

        const frameId = String(rect['@_Self'] || '');
        if (!frameId || seenFrameIdsInSpread.has(frameId)) continue;
        seenFrameIdsInSpread.add(frameId);
        spreadImgIds.push(frameId);

        if (item.nestingDepth > 0) {
          nestedGroupFramesCount++;
          addFinding(
            'info',
            'NESTED_GROUP_FRAME',
            `Görsel çerçevesi (${frameId}) bir Group (${item.parentGroupId}) içinde ${item.nestingDepth}. derinlik seviyesinde yer alıyor.`,
            frameId,
            entry.path
          );
        }

        const linkUri = imgNode?.Link?.['@_LinkResourceURI']
          ? String(imgNode.Link['@_LinkResourceURI'])
          : null;

        if (!linkUri) {
          addFinding(
            'warning',
            'UNLINKED_IMAGE_ASSET',
            `Görsel çerçevesi (${frameId}) içinde bağlı bir kaynak URI (LinkResourceURI) bulunamadı.`,
            frameId,
            entry.path
          );
        }

        const resolvedGeometry = resolveNodeBoundsInSpread(rect, item.transformChain.slice(0, -1));
        const bounds = resolvedGeometry?.rawBounds ?? null;
        const worldBounds = resolvedGeometry?.worldBounds ?? null;
        const pageAssignment = resolvedGeometry
          ? resolvePolygonPage(resolvedGeometry.polygon, pages.map((page) => ({ pageId: page.pageId, polygon: page.polygon })))
          : { status: 'ambiguous' as const, reason: 'missing-polygon' as const, candidatePageIds: [] };
        const attributedPage = pageAssignment.status === 'resolved' ? pages.find((page) => page.pageId === pageAssignment.pageId) : undefined;
        const resolutionConfidence: IdmlImageFrameRecord['resolutionConfidence'] = !worldBounds || !attributedPage
          ? 'ambiguous'
          : item.nestingDepth > 0
          ? 'nested-group-approximate'
          : 'exact';
        const imageLayerId = rect['@_ItemLayer'] ? String(rect['@_ItemLayer']) : undefined;
        const imageLayerVisible = imageLayerId ? layerVisibility.get(imageLayerId) === true : true;

        imageFrames.push({
          frameId,
          spreadId,
          spreadType,
          isVisible: item.visible && imageLayerVisible,
          pageId: attributedPage?.pageId,
          pageName: attributedPage?.name,
          parentGroupId: item.parentGroupId,
          nestingDepth: item.nestingDepth,
          resolutionConfidence,
          linkedResourceUri: linkUri,
          contentType,
          bounds,
          rawBounds: bounds,
          worldBounds,
          geometry: {
            version: '1.0.0',
            coordinateFrame: 'raw-object',
            geometryResolution: worldBounds ? 'resolved' : 'ambiguous',
            pageAssignment: { status: pageAssignment.status, candidatePageIds: pageAssignment.candidatePageIds,
              ...(pageAssignment.status === 'ambiguous' ? { reason: pageAssignment.reason } : {}) },
            polygon: resolvedGeometry?.polygon ?? undefined,
          },
        });
      }
    }

    spreads.push({
      spreadId,
      filePath: entry.path,
      spreadType,
      pageCount: pages.length,
      pages,
      textFrameIds: spreadTfIds,
      imageFrameIds: spreadImgIds,
    });
  }

  // Parse Stories/*.xml
  const stories: IdmlStoryRecord[] = [];
  const storyMap = new Map<string, IdmlStoryRecord>();
  const storyEntries = zipManifest.filter((e) => e.category === 'story');

  for (const entry of storyEntries) {
    const xmlText = rawFiles.get(entry.path);
    if (!xmlText) continue;

    let analysis: ReturnType<typeof analyzeStoryXml>;
    try {
      analysis = analyzeStoryXml(xmlText, entry.path);
    } catch (err) {
      const message = (err as Error).message;
      if (message.includes('GUVENLIK_IHLALI_XXE')) {
        throw err;
      }
      throw new Error(`XML_AYRISTIRMA_HATASI: "${entry.path}" ayrıştırılamadı (${message}).`);
    }

    if (!analysis) continue;

    const {
      storyId,
      storyTitle,
      fullText,
      paragraphRangeCount,
      paragraphMarkCount,
      appliedParagraphStyles,
      appliedCharacterStyles,
      unsupportedConstructs,
    } = analysis;

    const words = fullText ? fullText.split(/\s+/).filter(Boolean) : [];
    const referencedByFrameIds = Array.from(docStoryToFramesMap.get(storyId) ?? []);
    const referencedOnSpreadIds = Array.from(docStoryToSpreadsMap.get(storyId) ?? []);
    const referencedByMasterFrameIds = Array.from(masterStoryToFramesMap.get(storyId) ?? []);
    const referencedOnMasterSpreadIds = Array.from(masterStoryToSpreadsMap.get(storyId) ?? []);

    // A Story is active for document editorial operations ONLY if referenced on a document-spread
    const isActive = (visibleDocStoryToFramesMap.get(storyId)?.size ?? 0) > 0;
    const isHiddenOnly = !isActive && referencedByFrameIds.length > 0;
    const isMasterOnly = !isActive && !isHiddenOnly && referencedByMasterFrameIds.length > 0;
    const storyContext: IdmlStoryRecord['storyContext'] = isActive
      ? 'document-active'
      : isMasterOnly
      ? 'master-spread-only'
      : isHiddenOnly
      ? 'hidden-only'
      : 'orphan';

    if (storyContext === 'master-spread-only') {
      addFinding(
        'warning',
        'MASTER_SPREAD_ONLY_STORY',
        `Öykü (Self="${storyId}") yalnızca MasterSpread (${referencedOnMasterSpreadIds.join(', ')}) kalıp çerçeveleri tarafından referans alınıyor; belge sayfası makale hedefi olarak kullanılamaz.`,
        storyId,
        entry.path
      );
    } else if (storyContext === 'hidden-only') {
      addFinding(
        'warning',
        'HIDDEN_STORY_REFERENCE',
        `Öykü (${storyId}) yalnızca gizli belge çerçevelerinde referans alınıyor; düzenleme hedefi olarak kullanılamaz.`,
        storyId,
        entry.path
      );
    } else if (storyContext === 'orphan') {
      addFinding(
        'warning',
        'ORPHAN_STORY',
        `Öykü (Self="${storyId}") arşivde mevcut ancak belge yayılımındaki hiçbir TextFrame tarafından referans alınmıyor (yetim öykü). Düzenleme işlemlerinde hedef alınmamalıdır.`,
        storyId,
        entry.path
      );
    }

    for (const construct of unsupportedConstructs) {
      addFinding(
        'warning',
        'UNSUPPORTED_CONSTRUCT',
        `Öykü (${storyId}) içinde karmaşık/desteklenmeyen InDesign yapısı tespit edildi: ${construct}. Otomatik öykü değiştirme için salt-okunur (unsupported-read-only) olarak işaretlendi.`,
        storyId,
        entry.path
      );
    }

    const editSafety: IdmlStoryRecord['editSafety'] =
      !isActive || unsupportedConstructs.length > 0
        ? 'unsupported-read-only'
        : 'safe-editable';

    const record: IdmlStoryRecord = {
      storyId,
      filePath: entry.path,
      storyTitle,
      characterCount: fullText.length,
      wordCount: words.length,
      paragraphCount: paragraphRangeCount === 0 ? 0 : paragraphMarkCount + 1,
      sampleExcerpt: fullText.slice(0, 260),
      appliedParagraphStyles,
      appliedCharacterStyles,
      referencedByFrameIds,
      referencedOnSpreadIds,
      referencedByMasterFrameIds,
      referencedOnMasterSpreadIds,
      isActive,
      storyContext,
      editSafety,
      unsupportedConstructs,
    };

    stories.push(record);
    storyMap.set(storyId, record);
  }

  // Resolve ParentStory references & validate threading graph
  const frameById = new Map<string, IdmlTextFrameRecord>();
  for (const tf of textFrames) {
    frameById.set(tf.frameId, tf);
  }

  const storiesWithThreadErrors = new Set<string>();
  const storiesWithNestedOrAmbiguousFrames = new Set<string>();
  const nextTargetToSources = new Map<string, string[]>();
  const prevTargetToSources = new Map<string, string[]>();

  for (const tf of textFrames) {
    if (tf.parentStoryId) {
      if (storyMap.has(tf.parentStoryId)) {
        tf.parentStoryResolved = true;
      } else {
        tf.parentStoryResolved = false;
        addFinding(
          'error',
          'DANGLING_PARENT_STORY',
          `TextFrame (${tf.frameId}) mevcut olmayan bir ParentStory ("${tf.parentStoryId}") kimliğine referans veriyor.`,
          tf.frameId,
          tf.spreadId
        );
      }

      if (tf.resolutionConfidence !== 'exact') {
        storiesWithNestedOrAmbiguousFrames.add(tf.parentStoryId);
      }
    }

    if (tf.nextFrameId) {
      const nextFrame = frameById.get(tf.nextFrameId);
      if (!nextFrame) {
        if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
        addFinding(
          'error',
          'BROKEN_THREAD_LINK',
          `TextFrame (${tf.frameId}) mevcut olmayan bir NextTextFrame ("${tf.nextFrameId}") çerçevesine işaret ediyor.`,
          tf.frameId,
          tf.spreadId
        );
      } else {
        // Track duplicate next targets
        const list = nextTargetToSources.get(tf.nextFrameId) ?? [];
        list.push(tf.frameId);
        nextTargetToSources.set(tf.nextFrameId, list);

        // Reciprocal check: nextFrame.previousFrameId must be tf.frameId
        if (nextFrame.previousFrameId !== tf.frameId) {
          if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
          if (nextFrame.parentStoryId) storiesWithThreadErrors.add(nextFrame.parentStoryId);
          addFinding(
            'error',
            'NON_RECIPROCAL_THREAD',
            `TextFrame (${tf.frameId}) NextTextFrame olarak "${tf.nextFrameId}" gösteriyor, ancak "${tf.nextFrameId}" PreviousTextFrame olarak "${nextFrame.previousFrameId ?? 'n'}" gösteriyor.`,
            tf.frameId,
            tf.spreadId
          );
        }

        // Story consistency check across thread
        if (tf.parentStoryId !== nextFrame.parentStoryId) {
          if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
          if (nextFrame.parentStoryId) storiesWithThreadErrors.add(nextFrame.parentStoryId);
          addFinding(
            'error',
            'NON_RECIPROCAL_THREAD',
            `Zincirli TextFrame çifti (${tf.frameId} -> ${nextFrame.frameId}) farklı ParentStory kimliklerine sahip ("${tf.parentStoryId}" vs "${nextFrame.parentStoryId}").`,
            tf.frameId,
            tf.spreadId
          );
        }
      }
    }

    if (tf.previousFrameId) {
      const prevFrame = frameById.get(tf.previousFrameId);
      if (!prevFrame) {
        if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
        addFinding(
          'error',
          'BROKEN_THREAD_LINK',
          `TextFrame (${tf.frameId}) mevcut olmayan bir PreviousTextFrame ("${tf.previousFrameId}") çerçevesine işaret ediyor.`,
          tf.frameId,
          tf.spreadId
        );
      } else {
        const list = prevTargetToSources.get(tf.previousFrameId) ?? [];
        list.push(tf.frameId);
        prevTargetToSources.set(tf.previousFrameId, list);

        if (prevFrame.nextFrameId !== tf.frameId) {
          if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
          if (prevFrame.parentStoryId) storiesWithThreadErrors.add(prevFrame.parentStoryId);
          addFinding(
            'error',
            'NON_RECIPROCAL_THREAD',
            `TextFrame (${tf.frameId}) PreviousTextFrame olarak "${tf.previousFrameId}" gösteriyor, ancak "${tf.previousFrameId}" NextTextFrame olarak "${prevFrame.nextFrameId ?? 'n'}" gösteriyor.`,
            tf.frameId,
            tf.spreadId
          );
        }
      }
    }
  }

  // Check duplicate thread targets (multiple frames claiming same nextFrameId or previousFrameId)
  for (const [targetFrameId, sources] of nextTargetToSources.entries()) {
    if (sources.length > 1) {
      const targetFrame = frameById.get(targetFrameId);
      if (targetFrame?.parentStoryId) storiesWithThreadErrors.add(targetFrame.parentStoryId);
      addFinding(
        'error',
        'DUPLICATE_THREAD_TARGET',
        `Birden fazla TextFrame (${sources.join(', ')}) aynı NextTextFrame ("${targetFrameId}") hedefine işaret ediyor.`,
        targetFrameId,
        targetFrame?.spreadId
      );
    }
  }

  for (const [targetFrameId, sources] of prevTargetToSources.entries()) {
    if (sources.length > 1) {
      const targetFrame = frameById.get(targetFrameId);
      if (targetFrame?.parentStoryId) storiesWithThreadErrors.add(targetFrame.parentStoryId);
      addFinding(
        'error',
        'DUPLICATE_THREAD_TARGET',
        `Birden fazla TextFrame (${sources.join(', ')}) aynı PreviousTextFrame ("${targetFrameId}") hedefine işaret ediyor.`,
        targetFrameId,
        targetFrame?.spreadId
      );
    }
  }

  // Detect thread cycles along NextTextFrame and PreviousTextFrame chains
  const globallyVisitedNext = new Set<string>();
  for (const tf of textFrames) {
    if (globallyVisitedNext.has(tf.frameId)) continue;
    const pathVisited = new Set<string>();
    let curr: IdmlTextFrameRecord | undefined = tf;
    while (curr && curr.nextFrameId) {
      if (pathVisited.has(curr.frameId)) {
        if (curr.parentStoryId) storiesWithThreadErrors.add(curr.parentStoryId);
        addFinding(
          'error',
          'THREAD_CYCLE_DETECTED',
          `Metin zincirinde (NextTextFrame thread) döngü tespit edildi: ${curr.frameId}.`,
          curr.frameId,
          curr.spreadId
        );
        break;
      }
      pathVisited.add(curr.frameId);
      globallyVisitedNext.add(curr.frameId);
      curr = frameById.get(curr.nextFrameId);
    }
  }

  const globallyVisitedPrev = new Set<string>();
  for (const tf of textFrames) {
    if (globallyVisitedPrev.has(tf.frameId)) continue;
    const pathVisited = new Set<string>();
    let curr: IdmlTextFrameRecord | undefined = tf;
    while (curr && curr.previousFrameId) {
      if (pathVisited.has(curr.frameId)) {
        if (curr.parentStoryId) storiesWithThreadErrors.add(curr.parentStoryId);
        if (!findings.some((f) => f.code === 'THREAD_CYCLE_DETECTED' && f.targetId === curr!.frameId)) {
          addFinding(
            'error',
            'THREAD_CYCLE_DETECTED',
            `Metin zincirinde (PreviousTextFrame thread) döngü tespit edildi: ${curr.frameId}.`,
            curr.frameId,
            curr.spreadId
          );
        }
        break;
      }
      pathVisited.add(curr.frameId);
      globallyVisitedPrev.add(curr.frameId);
      curr = frameById.get(curr.previousFrameId);
    }
  }

  // Finalize Story editSafety after thread & frame resolution checks
  for (const story of stories) {
    if (
      !story.isActive ||
      story.unsupportedConstructs.length > 0 ||
      storiesWithThreadErrors.has(story.storyId)
    ) {
      story.editSafety = 'unsupported-read-only';
    } else if (storiesWithNestedOrAmbiguousFrames.has(story.storyId)) {
      story.editSafety = 'review-required';
    } else {
      story.editSafety = 'safe-editable';
    }
  }

  // Parse Resources/Styles.xml (including nested style groups)
  const styles: IdmlStyleRecord[] = [];
  if (rawFiles.has('Resources/Styles.xml')) {
    try {
      const stylesDoc = xmlParser.parse(rawFiles.get('Resources/Styles.xml')!);
      const root = stylesDoc['idPkg:Styles'] || stylesDoc;

      const collectStyles = (
        groupNode: any,
        tagName: string,
        subGroupTag: string,
        kind: IdmlStyleRecord['kind']
      ) => {
        if (!groupNode) return;
        const direct = toArray(groupNode[tagName]);
        for (const s of direct) {
          const styleId = String(s['@_Self'] || '');
          if (!styleId) continue;
          const fontProp = s.Properties?.AppliedFont;
          const fontFamily =
            typeof fontProp === 'string'
              ? fontProp
              : fontProp?.['#text']
              ? String(fontProp['#text'])
              : null;
          const pointSize = s['@_PointSize'] ? Number(s['@_PointSize']) : null;
          const leadingProp = s.Properties?.Leading;
          const leading =
            typeof leadingProp === 'string' || typeof leadingProp === 'number'
              ? String(leadingProp)
              : leadingProp?.['#text']
              ? String(leadingProp['#text'])
              : null;
          const basedOnProp = s.Properties?.BasedOn;
          const basedOn =
            typeof basedOnProp === 'string'
              ? basedOnProp
              : basedOnProp?.['#text']
              ? String(basedOnProp['#text'])
              : null;

          styles.push({
            styleId,
            name: String(s['@_Name'] || styleId),
            kind,
            basedOn,
            fontFamily,
            pointSize: Number.isFinite(pointSize) ? pointSize : null,
            leading,
          });
        }
        for (const sub of toArray(groupNode[subGroupTag])) {
          collectStyles(sub, tagName, subGroupTag, kind);
        }
      };

      collectStyles(root.RootParagraphStyleGroup, 'ParagraphStyle', 'ParagraphStyleGroup', 'paragraph');
      collectStyles(root.RootCharacterStyleGroup, 'CharacterStyle', 'CharacterStyleGroup', 'character');
      collectStyles(root.RootObjectStyleGroup, 'ObjectStyle', 'ObjectStyleGroup', 'object');
      collectStyles(root.RootTableStyleGroup, 'TableStyle', 'TableStyleGroup', 'table');
    } catch {
      // Non-fatal style parse warning
    }
  }

  // Parse Resources/Graphic.xml for swatches
  const swatches: string[] = [];
  if (rawFiles.has('Resources/Graphic.xml')) {
    try {
      const graphicDoc = xmlParser.parse(rawFiles.get('Resources/Graphic.xml')!);
      const root = graphicDoc['idPkg:Graphic'] || graphicDoc;
      for (const c of toArray(root.Color)) {
        if (c['@_Self'] || c['@_Name']) {
          swatches.push(String(c['@_Name'] || c['@_Self']));
        }
      }
    } catch {
      // Ignore optional graphic parse errors
    }
  }

  // Parse Resources/Fonts.xml for font families
  const fonts: string[] = [];
  if (rawFiles.has('Resources/Fonts.xml')) {
    try {
      const fontsDoc = xmlParser.parse(rawFiles.get('Resources/Fonts.xml')!);
      const root = fontsDoc['idPkg:Fonts'] || fontsDoc;
      for (const ff of toArray(root.FontFamily)) {
        if (ff['@_Name']) {
          fonts.push(String(ff['@_Name']));
        }
      }
    } catch {
      // Ignore optional font parse errors
    }
  }

  const activeStoriesCount = stories.filter((s) => s.isActive).length;
  const masterOnlyStoriesCount = stories.filter((s) => s.storyContext === 'master-spread-only').length;
  const orphanStoriesCount = stories.filter((s) => s.storyContext === 'orphan').length;
  const hasErrors = findings.some((f) => f.severity === 'error');
  const docSpreadsCount = spreads.filter((s) => s.spreadType === 'document-spread').length;
  const masterSpreadsCount = spreads.filter((s) => s.spreadType === 'master-spread').length;
  const totalPages = spreads
    .filter((s) => s.spreadType === 'document-spread')
    .reduce((acc, s) => acc + s.pageCount, 0);

  const fingerprintPayload = JSON.stringify({
    sha256,
    activeStoryIds: stories
      .filter((s) => s.isActive)
      .map((s) => s.storyId)
      .sort(),
    frameBindings: textFrames
      .map((tf) => `${tf.frameId}->${tf.parentStoryId ?? 'none'}`)
      .sort(),
  });
  const documentFingerprint = `idml-fp-${crypto
    .createHash('sha256')
    .update(fingerprintPayload)
    .digest('hex')
    .slice(0, 16)}`;

  const report: IdmlInspectionReport = {
    schemaVersion: SCHEMA_VERSION,
    fileId: options.fileId,
    fileName: options.fileName,
    sha256,
    documentFingerprint,
    inspectedAt: new Date().toISOString(),
    idmlVersion,
    status: hasErrors ? 'partially-parsed' : 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: zipManifest.length,
      totalUncompressedBytes,
      spreads: docSpreadsCount,
      masterSpreads: masterSpreadsCount,
      pages: totalPages,
      storiesTotal: stories.length,
      storiesActive: activeStoriesCount,
      storiesOrphan: orphanStoriesCount,
      storiesMasterOnly: masterOnlyStoriesCount,
      textFrames: textFrames.length,
      imageFrames: imageFrames.length,
      nestedGroupFrames: nestedGroupFramesCount,
      paragraphStyles: styles.filter((s) => s.kind === 'paragraph').length,
      characterStyles: styles.filter((s) => s.kind === 'character').length,
      objectStyles: styles.filter((s) => s.kind === 'object').length,
      swatches: swatches.length,
    },
    zipManifest,
    spreads,
    stories,
    textFrames,
    imageFrames,
    styles,
    swatches,
    fonts,
    findings,
    isSampleData: Boolean(options.isSampleData),
  };

  const validatedReport = IdmlInspectionReportSchema.parse(report);

  const storiesById = new Map<string, IdmlStoryRecord[]>();
  const storyIdByPath = new Map<string, string>();
  for (const story of validatedReport.stories) {
    const bucket = storiesById.get(story.storyId);
    if (bucket) {
      bucket.push(story);
    } else {
      storiesById.set(story.storyId, [story]);
    }
    storyIdByPath.set(story.filePath, story.storyId);
  }

  const paragraphStyleIds = new Set<string>();
  const characterStyleIds = new Set<string>();
  const objectStyleIds = new Set<string>();
  const tableStyleIds = new Set<string>();
  for (const style of validatedReport.styles) {
    if (style.kind === 'paragraph') paragraphStyleIds.add(style.styleId);
    else if (style.kind === 'character') characterStyleIds.add(style.styleId);
    else if (style.kind === 'object') objectStyleIds.add(style.styleId);
    else if (style.kind === 'table') tableStyleIds.add(style.styleId);
  }

  const spreadsById = new Map<string, IdmlSpreadRecord>();
  const pagesById = new Map<
    string,
    { readonly page: IdmlSpreadRecord['pages'][number]; readonly spreadId: string }
  >();
  for (const spread of validatedReport.spreads) {
    spreadsById.set(spread.spreadId, spread);
    for (const page of spread.pages) {
      pagesById.set(page.pageId, Object.freeze({ page, spreadId: spread.spreadId }));
    }
  }

  const textFramesById = new Map<string, IdmlTextFrameRecord>();
  for (const frame of validatedReport.textFrames) {
    textFramesById.set(frame.frameId, frame);
  }

  return Object.freeze({
    sha256,
    totalUncompressedBytes,
    entries,
    report: validatedReport,
    storiesById,
    storyIdByPath,
    paragraphStyleIds,
    characterStyleIds,
    objectStyleIds,
    tableStyleIds,
    spreadsById,
    textFramesById,
    pagesById,
    spreadPageTransforms,
    duplicateSpreadPageIds,
  });
}

export async function inspectIdmlBuffer(
  buffer: Buffer,
  options: IdmlParseOptions
): Promise<IdmlInspectionReport> {
  const session = await inspectIdmlArchiveSession(buffer, options);
  return session.report;
}
