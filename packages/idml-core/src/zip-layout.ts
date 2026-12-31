import type { ZipSecurityLimits } from './zip-reader.ts';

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

export interface VerifiedZipLayout {
  directory: ParsedZipDirectory;
  localRecords: Array<{
    entry: ParsedCentralDirectoryEntry;
    dataOffset: number;
    recordEnd: number;
  }>;
}

interface LocalHeaderLayout {
  lfhOffset: number;
  lfhFlags: number;
  lfhMethod: number;
  lfhCrc32: number;
  lfhCompressedSize: number;
  lfhUncompressedSize: number;
  lfhFileNameLen: number;
  lfhExtraLen: number;
}

interface EocdHeaderValues {
  diskNumber: number;
  cdStartDisk: number;
  entriesOnDisk: number;
  totalEntriesDeclared: number;
  cdSize: number;
  cdOffset: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DEFLATE_OPTIONS = 0x0006;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8_FILENAME = 0x0800;

export const COMPRESSION_METHOD_STORE = 0;
export const COMPRESSION_METHOD_DEFLATE = 8;
export const MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK = 65536;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function assertChecks(checks: ReadonlyArray<readonly [boolean, string]>): void {
  for (const [failed, message] of checks) {
    if (failed) throw new Error(message);
  }
}

function hasEncryptionFlag(flags: number): boolean {
  return (flags & FLAG_ENCRYPTED) !== 0 || (flags & FLAG_STRONG_ENCRYPTION) !== 0;
}

function hasUnsafePathPrefix(entryPath: string): boolean {
  if (!entryPath || entryPath.includes('\0')) return true;
  if (entryPath.startsWith('/') || entryPath.includes('\\')) return true;
  return /^[a-zA-Z]:/.test(entryPath);
}

export function isUnsafeArchivePath(
  entryPath: string,
  options?: { allowDirectoryTrailingSlash?: boolean },
): boolean {
  if (hasUnsafePathPrefix(entryPath)) return true;
  const endsWithSlash = entryPath.endsWith('/');
  if (endsWithSlash && !options?.allowDirectoryTrailingSlash) return true;
  const normalized = endsWithSlash ? entryPath.slice(0, -1) : entryPath;
  if (!normalized) return true;
  const unsafeSegments = new Set(['', '.', '..']);
  return normalized.split('/').some((seg) => unsafeSegments.has(seg));
}

function decodeZipEntryName(
  rawFileNameBytes: Buffer,
  generalPurposeBitFlag: number,
  archiveLabel: ZipSecurityLimits['archiveLabel'],
): string {
  if ((generalPurposeBitFlag & FLAG_UTF8_FILENAME) === 0) return rawFileNameBytes.toString('utf8');
  try {
    return STRICT_UTF8_DECODER.decode(rawFileNameBytes);
  } catch {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: UTF-8 bayraklı ZIP girdi adı geçersiz bayt dizisi içeriyor.`);
  }
}

function collectAlignedEocdOffsets(buffer: Buffer): number[] {
  const minEocdOffset = Math.max(0, buffer.byteLength - 65557);
  const aligned: number[] = [];
  for (let i = buffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
    if (i + 22 + buffer.readUInt16LE(i + 20) === buffer.byteLength) aligned.push(i);
  }
  return aligned;
}

function locateStrictEocdOffset(buffer: Buffer, archiveLabel: ZipSecurityLimits['archiveLabel']): number {
  if (buffer.byteLength < 22) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: Dosya geçerli bir ZIP başlığı taşımıyor (çok kısa).`);
  }
  const aligned = collectAlignedEocdOffsets(buffer);
  assertChecks([
    [aligned.length === 0, `BOZUK_${archiveLabel}_ARSIVI: ZIP Merkezi Dizin Sonu (EOCD) imzası bulunamadı veya yorum uzunluğu dosya sonuyla hizalı değil.`],
    [aligned.length > 1, `BOZUK_${archiveLabel}_ARSIVI: ZIP arşivinde birden fazla hizalı EOCD kaydı (sahte EOCD yorumu) tespit edildi.`],
  ]);
  return aligned[0]!;
}

function isInvalidZip64OrDiskHeader(header: EocdHeaderValues): boolean {
  const max16 = [header.diskNumber, header.cdStartDisk, header.entriesOnDisk, header.totalEntriesDeclared];
  const max32 = [header.cdSize, header.cdOffset];
  return max16.some((v) => v === 0xffff) || max32.some((v) => v === 0xffffffff);
}

function assertEocdHeaderValues(
  header: EocdHeaderValues,
  eocdOffset: number,
  limits: ZipSecurityLimits,
): void {
  const label = limits.archiveLabel;
  assertChecks([
    [isInvalidZip64OrDiskHeader(header), `BOZUK_${label}_ARSIVI: ZIP64 merkezi dizin başlıkları desteklenmiyor.`],
    [header.diskNumber !== 0 || header.cdStartDisk !== 0, `BOZUK_${label}_ARSIVI: Çok diskli ZIP arşivleri desteklenmiyor (disk: ${header.diskNumber}, merkezi dizin diski: ${header.cdStartDisk}).`],
    [header.entriesOnDisk !== header.totalEntriesDeclared, `BOZUK_${label}_ARSIVI: ZIP EOCD girdi sayıları tutarsız (bu diskte: ${header.entriesOnDisk}, toplam: ${header.totalEntriesDeclared}).`],
    [header.totalEntriesDeclared === 0, `BOS_${label}_ARSIVI: ZIP arşivi hiçbir girdi içermiyor.`],
    [header.totalEntriesDeclared > limits.maxEntries, `GIRIS_SINIRI_ASILDI: Arşivdeki dosya sayısı (${header.totalEntriesDeclared}) güvenlik sınırını (${limits.maxEntries}) aşıyor.`],
    [header.cdOffset + header.cdSize > eocdOffset, `BOZUK_${label}_ARSIVI: ZIP Merkezi Dizin sınırları EOCD konumunu veya dosya boyutunu aşıyor.`],
  ]);
}

function parseAndValidateEocdHeader(
  buffer: Buffer,
  eocdOffset: number,
  limits: ZipSecurityLimits,
): { cdOffset: number; cdSize: number; totalEntriesDeclared: number } {
  const header: EocdHeaderValues = {
    diskNumber: buffer.readUInt16LE(eocdOffset + 4),
    cdStartDisk: buffer.readUInt16LE(eocdOffset + 6),
    entriesOnDisk: buffer.readUInt16LE(eocdOffset + 8),
    totalEntriesDeclared: buffer.readUInt16LE(eocdOffset + 10),
    cdSize: buffer.readUInt32LE(eocdOffset + 12),
    cdOffset: buffer.readUInt32LE(eocdOffset + 16),
  };
  assertEocdHeaderValues(header, eocdOffset, limits);
  return { cdOffset: header.cdOffset, cdSize: header.cdSize, totalEntriesDeclared: header.totalEntriesDeclared };
}

function readRawCdEntryFields(params: {
  buffer: Buffer;
  offset: number;
  cdEnd: number;
  archiveLabel: ZipSecurityLimits['archiveLabel'];
}) {
  const { buffer, offset, cdEnd, archiveLabel } = params;
  const sig = buffer.readUInt32LE(offset);
  if (sig !== CENTRAL_DIRECTORY_SIGNATURE) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: ZIP Merkezi Dizin başlık imzası geçersiz (0x${sig.toString(16)}).`);
  }
  const fileNameLen = buffer.readUInt16LE(offset + 28);
  const extraLen = buffer.readUInt16LE(offset + 30);
  const commentLen = buffer.readUInt16LE(offset + 32);
  const nextOffset = offset + 46 + fileNameLen + extraLen + commentLen;
  if (offset + 46 + fileNameLen > cdEnd || nextOffset > cdEnd) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: Bozuk ZIP dosya adı alanı.`);
  }
  return {
    generalPurposeBitFlag: buffer.readUInt16LE(offset + 8),
    compressionMethod: buffer.readUInt16LE(offset + 10),
    crc32: buffer.readUInt32LE(offset + 16),
    compressedSize: buffer.readUInt32LE(offset + 20),
    uncompressedSize: buffer.readUInt32LE(offset + 24),
    diskNumberStart: buffer.readUInt16LE(offset + 34),
    localHeaderOffset: buffer.readUInt32LE(offset + 42),
    rawFileNameBytes: buffer.subarray(offset + 46, offset + 46 + fileNameLen),
    nextOffset,
  };
}

type RawCdEntry = ReturnType<typeof readRawCdEntryFields>;

function validateCdEntryFlags(
  raw: RawCdEntry,
  rawEntryName: string,
  archiveLabel: ZipSecurityLimits['archiveLabel'],
): 0 | 8 {
  const methodSupported =
    raw.compressionMethod === COMPRESSION_METHOD_STORE ||
    raw.compressionMethod === COMPRESSION_METHOD_DEFLATE;
  const supportedFlags =
    FLAG_DATA_DESCRIPTOR |
    FLAG_UTF8_FILENAME |
    (raw.compressionMethod === COMPRESSION_METHOD_DEFLATE ? FLAG_DEFLATE_OPTIONS : 0);

  assertChecks([
    [hasEncryptionFlag(raw.generalPurposeBitFlag), `BOZUK_${archiveLabel}_ARSIVI: Şifreli ZIP girdisi desteklenmiyor: "${rawEntryName}".`],
    [!methodSupported, `BOZUK_${archiveLabel}_ARSIVI: Desteklenmeyen ZIP sıkıştırma yöntemi (${raw.compressionMethod}): "${rawEntryName}".`],
    [(raw.generalPurposeBitFlag & ~supportedFlags) !== 0, `BOZUK_${archiveLabel}_ARSIVI: Desteklenmeyen genel amaçlı ZIP bayrağı: "${rawEntryName}".`],
  ]);
  return raw.compressionMethod as 0 | 8;
}

function isZeroByteDirectoryEntry(raw: RawCdEntry, rawEntryName: string): boolean {
  if (!rawEntryName.endsWith('/') || raw.uncompressedSize !== 0) return false;
  return raw.compressionMethod === COMPRESSION_METHOD_STORE ? raw.compressedSize === 0 : true;
}

function validateCdEntryPath(params: {
  raw: RawCdEntry;
  rawEntryName: string;
  archiveLabel: ZipSecurityLimits['archiveLabel'];
  seenCaseFoldedNames: Set<string>;
}): boolean {
  const { raw, rawEntryName, archiveLabel, seenCaseFoldedNames } = params;
  const isDirectory = isZeroByteDirectoryEntry(raw, rawEntryName);
  const canonicalKey = (isDirectory ? rawEntryName.slice(0, -1) : rawEntryName).toLowerCase();

  assertChecks([
    [isUnsafeArchivePath(rawEntryName, { allowDirectoryTrailingSlash: isDirectory }), `GUVENSIZ_ARSIV_YOLU: Arşiv içinde geçersiz veya dizin aşımı (Zip-Slip) içeren yol tespit edildi: "${rawEntryName}".`],
    [seenCaseFoldedNames.has(canonicalKey), `BOZUK_${archiveLabel}_ARSIVI: Arşiv içinde yinelenen veya büyük/küçük harf çakışmalı girdi yolu tespit edildi: "${rawEntryName}".`],
  ]);
  seenCaseFoldedNames.add(canonicalKey);
  return isDirectory;
}

function hasCdEntryZip64Fields(raw: RawCdEntry): boolean {
  const max32 = [raw.compressedSize, raw.uncompressedSize, raw.localHeaderOffset];
  return max32.some((v) => v === 0xffffffff) || raw.diskNumberStart === 0xffff;
}

function assertCdEntryBounds(
  raw: RawCdEntry,
  rawEntryName: string,
  limits: ZipSecurityLimits,
): void {
  const label = limits.archiveLabel;
  const storeMismatch = raw.compressionMethod === COMPRESSION_METHOD_STORE && raw.compressedSize !== raw.uncompressedSize;
  const ratio = raw.uncompressedSize / Math.max(1, raw.compressedSize);
  const bombRatioExceeded = raw.uncompressedSize > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && ratio > limits.maxCompressionRatio;

  assertChecks([
    [hasCdEntryZip64Fields(raw), `BOZUK_${label}_ARSIVI: ZIP64 girdi başlıkları desteklenmiyor.`],
    [raw.diskNumberStart !== 0, `BOZUK_${label}_ARSIVI: Çok diskli ZIP girdi başlığı desteklenmiyor (disk: ${raw.diskNumberStart}).`],
    [storeMismatch, `BOZUK_${label}_ARSIVI: "${rawEntryName}" STORE girdisinde sıkıştırılmış (${raw.compressedSize}) ve açılmış (${raw.uncompressedSize}) boyutlar uyuşmuyor.`],
    [raw.uncompressedSize > limits.maxSingleEntryUncompressedBytes, `GIRIS_ACILMIS_BOYUT_ASILDI: "${rawEntryName}" girdisinin bildirilen açılmış boyutu (${raw.uncompressedSize} bayt) tekil girdi sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aşıyor.`],
    [bombRatioExceeded, `ZIP_BOMBASI_TESPITI: "${rawEntryName}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`],
  ]);
}

function parseCentralDirectoryEntry(params: {
  buffer: Buffer;
  offset: number;
  cdEnd: number;
  limits: ZipSecurityLimits;
  seenCaseFoldedNames: Set<string>;
}): { entry: ParsedCentralDirectoryEntry; nextOffset: number } {
  const { buffer, offset, cdEnd, limits, seenCaseFoldedNames } = params;
  const raw = readRawCdEntryFields({ buffer, offset, cdEnd, archiveLabel: limits.archiveLabel });
  const rawEntryName = decodeZipEntryName(raw.rawFileNameBytes, raw.generalPurposeBitFlag, limits.archiveLabel);
  assertCdEntryBounds(raw, rawEntryName, limits);
  const compressionMethod = validateCdEntryFlags(raw, rawEntryName, limits.archiveLabel);
  const isDirectory = validateCdEntryPath({ raw, rawEntryName, archiveLabel: limits.archiveLabel, seenCaseFoldedNames });

  return {
    entry: {
      path: rawEntryName,
      rawFileNameBytes: raw.rawFileNameBytes,
      generalPurposeBitFlag: raw.generalPurposeBitFlag,
      compressionMethod,
      crc32: raw.crc32,
      compressedSize: raw.compressedSize,
      uncompressedSize: raw.uncompressedSize,
      localHeaderOffset: raw.localHeaderOffset,
      isDirectory,
    },
    nextOffset: raw.nextOffset,
  };
}

export function parseZipCentralDirectory(buffer: Buffer, limits: ZipSecurityLimits): ParsedZipDirectory {
  const eocdOffset = locateStrictEocdOffset(buffer, limits.archiveLabel);
  const { cdOffset, cdSize, totalEntriesDeclared } = parseAndValidateEocdHeader(buffer, eocdOffset, limits);
  const cdEnd = cdOffset + cdSize;

  let offset = cdOffset;
  let declaredTotalUncompressed = 0;
  let entriesInspected = 0;
  const seenCaseFoldedNames = new Set<string>();
  const entries: ParsedCentralDirectoryEntry[] = [];

  while (offset + 46 <= cdEnd && entriesInspected < totalEntriesDeclared) {
    const { entry, nextOffset } = parseCentralDirectoryEntry({ buffer, offset, cdEnd, limits, seenCaseFoldedNames });
    declaredTotalUncompressed += entry.uncompressedSize;
    if (declaredTotalUncompressed > limits.maxUncompressedBytes) {
      throw new Error(`TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin bildirilen toplam açılmış boyutu (${declaredTotalUncompressed} bayt) güvenlik sınırını (${limits.maxUncompressedBytes} bayt) aşıyor.`);
    }
    entries.push(entry);
    offset = nextOffset;
    entriesInspected++;
  }

  if (entriesInspected !== totalEntriesDeclared || offset !== cdEnd) {
    throw new Error(`BOZUK_${limits.archiveLabel}_ARSIVI: ZIP Merkezi Dizin bütünlüğü bozuk (incelenen girdi: ${entriesInspected}/${totalEntriesDeclared}).`);
  }
  return { eocdOffset, cdOffset, cdSize, totalEntries: totalEntriesDeclared, entries };
}

function matchesFieldWithOptionalZero(actual: number, expected: number, allowZero: boolean): boolean {
  return actual === expected || (allowZero && actual === 0);
}

function assertLocalHeaderMetadataParity(params: {
  entry: ParsedCentralDirectoryEntry;
  lfh: LocalHeaderLayout;
  hasDataDescriptor: boolean;
  archiveLabel: ZipSecurityLimits['archiveLabel'];
}): void {
  const { entry, lfh, hasDataDescriptor, archiveLabel } = params;
  const parityOk =
    matchesFieldWithOptionalZero(lfh.lfhCrc32, entry.crc32, hasDataDescriptor) &&
    matchesFieldWithOptionalZero(lfh.lfhCompressedSize, entry.compressedSize, hasDataDescriptor) &&
    matchesFieldWithOptionalZero(lfh.lfhUncompressedSize, entry.uncompressedSize, hasDataDescriptor);
  if (parityOk) return;
  const suffix = hasDataDescriptor ? 'veri tanımlayıcısı değerleri' : 'boyut/CRC-32 değerleri';
  throw new Error(`BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH ${suffix} merkezi dizinle uyuşmuyor.`);
}

function matchesDescriptorAt(params: {
  buffer: Buffer;
  valuesOffset: number;
  cdOffset: number;
  entry: ParsedCentralDirectoryEntry;
}): boolean {
  const { buffer, valuesOffset, cdOffset, entry } = params;
  if (valuesOffset + 12 > cdOffset) return false;
  return (
    buffer.readUInt32LE(valuesOffset) === entry.crc32 &&
    buffer.readUInt32LE(valuesOffset + 4) === entry.compressedSize &&
    buffer.readUInt32LE(valuesOffset + 8) === entry.uncompressedSize
  );
}

function resolveDataDescriptorRecordEnd(params: {
  buffer: Buffer;
  compressedDataEnd: number;
  cdOffset: number;
  entry: ParsedCentralDirectoryEntry;
  archiveLabel: ZipSecurityLimits['archiveLabel'];
}): number {
  const { buffer, compressedDataEnd, cdOffset, entry, archiveLabel } = params;
  const hasSignedHeader =
    compressedDataEnd + 4 <= cdOffset &&
    buffer.readUInt32LE(compressedDataEnd) === DATA_DESCRIPTOR_SIGNATURE;
  if (hasSignedHeader && matchesDescriptorAt({ buffer, valuesOffset: compressedDataEnd + 4, cdOffset, entry })) {
    return compressedDataEnd + 16;
  }
  if (matchesDescriptorAt({ buffer, valuesOffset: compressedDataEnd, cdOffset, entry })) {
    return compressedDataEnd + 12;
  }
  throw new Error(`BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin veri tanımlayıcısı merkezi dizinle uyuşmuyor.`);
}

function readLocalHeaderLayout(params: {
  buffer: Buffer;
  entry: ParsedCentralDirectoryEntry;
  cdOffset: number;
  archiveLabel: ZipSecurityLimits['archiveLabel'];
}): LocalHeaderLayout {
  const { buffer, entry, cdOffset, archiveLabel } = params;
  const lfhOffset = entry.localHeaderOffset;
  if (lfhOffset + 30 > cdOffset) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) merkezi dizin sınırlarını aşıyor.`);
  }
  const lfhSig = buffer.readUInt32LE(lfhOffset);
  if (lfhSig !== LOCAL_FILE_HEADER_SIGNATURE) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) imzası geçersiz (0x${lfhSig.toString(16)}).`);
  }
  return {
    lfhOffset,
    lfhFlags: buffer.readUInt16LE(lfhOffset + 6),
    lfhMethod: buffer.readUInt16LE(lfhOffset + 8),
    lfhCrc32: buffer.readUInt32LE(lfhOffset + 14),
    lfhCompressedSize: buffer.readUInt32LE(lfhOffset + 18),
    lfhUncompressedSize: buffer.readUInt32LE(lfhOffset + 22),
    lfhFileNameLen: buffer.readUInt16LE(lfhOffset + 26),
    lfhExtraLen: buffer.readUInt16LE(lfhOffset + 28),
  };
}

function assertLocalHeaderIdentity(params: {
  buffer: Buffer;
  entry: ParsedCentralDirectoryEntry;
  lfh: LocalHeaderLayout;
  cdOffset: number;
  label: ZipSecurityLimits['archiveLabel'];
}): number {
  const { buffer, entry, lfh, cdOffset, label } = params;
  const lfhFileNameStart = lfh.lfhOffset + 30;
  const lfhFileNameEnd = lfhFileNameStart + lfh.lfhFileNameLen;
  const dataOffset = lfhFileNameEnd + lfh.lfhExtraLen;
  const rangeOutOfBounds = lfhFileNameEnd > cdOffset || dataOffset > cdOffset || dataOffset + entry.compressedSize > cdOffset;
  const lfhFileNameBytes = rangeOutOfBounds ? Buffer.alloc(0) : buffer.subarray(lfhFileNameStart, lfhFileNameEnd);
  const nameMismatch = lfh.lfhFileNameLen !== entry.rawFileNameBytes.byteLength || !lfhFileNameBytes.equals(entry.rawFileNameBytes);

  assertChecks([
    [hasEncryptionFlag(lfh.lfhFlags), `BOZUK_${label}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) şifreleme bayrağı taşıyor.`],
    [lfh.lfhFlags !== entry.generalPurposeBitFlag, `BOZUK_${label}_ARSIVI: "${entry.path}" girdisinde LFH genel amaçlı bayrakları merkezi dizinle uyuşmuyor.`],
    [lfh.lfhMethod !== entry.compressionMethod, `BOZUK_${label}_ARSIVI: "${entry.path}" girdisinde LFH sıkıştırma yöntemi (${lfh.lfhMethod}) merkezi dizinle (${entry.compressionMethod}) uyuşmuyor.`],
    [rangeOutOfBounds, `BOZUK_${label}_ARSIVI: "${entry.path}" girdisinin sıkıştırılmış veri aralığı merkezi dizinle çakışıyor.`],
    [nameMismatch, `BOZUK_${label}_ARSIVI: "${entry.path}" girdisinde LFH dosya adı merkezi dizinle uyuşmuyor.`],
  ]);
  return dataOffset;
}

function verifyLocalFileHeaderAndResolveDataOffset(params: {
  buffer: Buffer;
  entry: ParsedCentralDirectoryEntry;
  cdOffset: number;
  archiveLabel: ZipSecurityLimits['archiveLabel'];
}): { dataOffset: number; recordEnd: number } {
  const { buffer, entry, cdOffset, archiveLabel } = params;
  const lfh = readLocalHeaderLayout({ buffer, entry, cdOffset, archiveLabel });
  const dataOffset = assertLocalHeaderIdentity({ buffer, entry, lfh, cdOffset, label: archiveLabel });
  const hasDataDescriptor = (entry.generalPurposeBitFlag & FLAG_DATA_DESCRIPTOR) !== 0;
  assertLocalHeaderMetadataParity({ entry, lfh, hasDataDescriptor, archiveLabel });
  const compressedDataEnd = dataOffset + entry.compressedSize;
  const recordEnd = hasDataDescriptor
    ? resolveDataDescriptorRecordEnd({ buffer, compressedDataEnd, cdOffset, entry, archiveLabel })
    : compressedDataEnd;
  return { dataOffset, recordEnd };
}

function assertNonOverlappingLocalRanges(
  localRecords: Array<{ entry: ParsedCentralDirectoryEntry; recordEnd: number }>,
  archiveLabel: ZipSecurityLimits['archiveLabel'],
): void {
  const localRanges = localRecords
    .map(({ entry, recordEnd }) => ({ start: entry.localHeaderOffset, end: recordEnd, path: entry.path }))
    .sort((a, b) => a.start - b.start);
  for (let index = 1; index < localRanges.length; index += 1) {
    const previous = localRanges[index - 1]!;
    const current = localRanges[index]!;
    if (current.start < previous.end) {
      throw new Error(`BOZUK_${archiveLabel}_ARSIVI: ZIP yerel kayıt aralıkları çakışıyor ("${previous.path}" ve "${current.path}").`);
    }
  }
}

export function verifyZipLayout(buffer: Buffer, limits: ZipSecurityLimits): VerifiedZipLayout {
  if (buffer.byteLength > limits.maxCompressedBytes) {
    throw new Error(`BOYUT_SINIRI_ASILDI: ${limits.archiveLabel} arşiv boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${limits.maxCompressedBytes} bayt) aşıyor.`);
  }
  const directory = parseZipCentralDirectory(buffer, limits);
  const localRecords = directory.entries.map((entry) => ({
    entry,
    ...verifyLocalFileHeaderAndResolveDataOffset({ buffer, entry, cdOffset: directory.cdOffset, archiveLabel: limits.archiveLabel }),
  }));
  assertNonOverlappingLocalRanges(localRecords, limits.archiveLabel);
  return { directory, localRecords };
}
