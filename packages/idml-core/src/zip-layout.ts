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

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DEFLATE_OPTIONS = 0x0006;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8_FILENAME = 0x0800;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;

export const COMPRESSION_METHOD_STORE = 0;
export const COMPRESSION_METHOD_DEFLATE = 8;
export const MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK = 65536;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function hasEncryptionFlag(flags: number): boolean {
  return (flags & FLAG_ENCRYPTED) !== 0 || (flags & FLAG_STRONG_ENCRYPTION) !== 0;
}

export function isUnsafeArchivePath(
  entryPath: string,
  options?: { allowDirectoryTrailingSlash?: boolean }
): boolean {
  if (!entryPath || entryPath.includes('\0')) return true;
  if (entryPath.startsWith('/') || entryPath.startsWith('\\') || entryPath.includes('\\')) return true;
  if (/^[a-zA-Z]:/.test(entryPath)) return true;

  let normalized = entryPath;
  if (entryPath.endsWith('/')) {
    if (!options?.allowDirectoryTrailingSlash) return true;
    normalized = entryPath.slice(0, -1);
    if (!normalized) return true;
  }

  return normalized.split('/').some((seg) => seg === '' || seg === '..' || seg === '.');
}

function decodeZipEntryName(
  rawFileNameBytes: Buffer,
  generalPurposeBitFlag: number,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): string {
  if ((generalPurposeBitFlag & FLAG_UTF8_FILENAME) === 0) {
    return rawFileNameBytes.toString('utf8');
  }
  try {
    return STRICT_UTF8_DECODER.decode(rawFileNameBytes);
  } catch {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: UTF-8 bayraklı ZIP girdi adı geçersiz bayt dizisi içeriyor.`
    );
  }
}

function locateStrictEocdOffset(buffer: Buffer, archiveLabel: ZipSecurityLimits['archiveLabel']): number {
  if (buffer.byteLength < 22) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: Dosya geçerli bir ZIP başlığı taşımıyor (çok kısa).`);
  }

  const minEocdOffset = Math.max(0, buffer.byteLength - 65557);
  const alignedOffsets: number[] = [];

  for (let i = buffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
    const commentLen = buffer.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buffer.byteLength) alignedOffsets.push(i);
  }

  if (alignedOffsets.length === 0) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: ZIP Merkezi Dizin Sonu (EOCD) imzası bulunamadı veya yorum uzunluğu dosya sonuyla hizalı değil.`
    );
  }
  if (alignedOffsets.length > 1) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: ZIP arşivinde birden fazla hizalı EOCD kaydı (sahte EOCD yorumu) tespit edildi.`
    );
  }
  return alignedOffsets[0]!;
}

function isInvalidZip64OrDiskHeader(header: {
  diskNumber: number;
  cdStartDisk: number;
  entriesOnDisk: number;
  totalEntriesDeclared: number;
  cdSize: number;
  cdOffset: number;
}): boolean {
  return (
    header.diskNumber === 0xffff ||
    header.cdStartDisk === 0xffff ||
    header.entriesOnDisk === 0xffff ||
    header.totalEntriesDeclared === 0xffff ||
    header.cdSize === 0xffffffff ||
    header.cdOffset === 0xffffffff
  );
}

function assertEocdHeaderValues(
  header: {
    diskNumber: number;
    cdStartDisk: number;
    entriesOnDisk: number;
    totalEntriesDeclared: number;
    cdSize: number;
    cdOffset: number;
  },
  eocdOffset: number,
  limits: ZipSecurityLimits
): void {
  const label = limits.archiveLabel;
  if (isInvalidZip64OrDiskHeader(header)) {
    throw new Error(`BOZUK_${label}_ARSIVI: ZIP64 merkezi dizin başlıkları desteklenmiyor.`);
  }
  if (header.diskNumber !== 0 || header.cdStartDisk !== 0) {
    throw new Error(
      `BOZUK_${label}_ARSIVI: Çok diskli ZIP arşivleri desteklenmiyor (disk: ${header.diskNumber}, merkezi dizin diski: ${header.cdStartDisk}).`
    );
  }
  if (header.entriesOnDisk !== header.totalEntriesDeclared) {
    throw new Error(
      `BOZUK_${label}_ARSIVI: ZIP EOCD girdi sayıları tutarsız (bu diskte: ${header.entriesOnDisk}, toplam: ${header.totalEntriesDeclared}).`
    );
  }
  if (header.totalEntriesDeclared === 0) {
    throw new Error(`BOS_${label}_ARSIVI: ZIP arşivi hiçbir girdi içermiyor.`);
  }
  if (header.totalEntriesDeclared > limits.maxEntries) {
    throw new Error(
      `GIRIS_SINIRI_ASILDI: Arşivdeki dosya sayısı (${header.totalEntriesDeclared}) güvenlik sınırını (${limits.maxEntries}) aşıyor.`
    );
  }
  if (header.cdOffset + header.cdSize > eocdOffset) {
    throw new Error(
      `BOZUK_${label}_ARSIVI: ZIP Merkezi Dizin sınırları EOCD konumunu veya dosya boyutunu aşıyor.`
    );
  }
}

function parseAndValidateEocdHeader(
  buffer: Buffer,
  eocdOffset: number,
  limits: ZipSecurityLimits
): { cdOffset: number; cdSize: number; totalEntriesDeclared: number } {
  const header = {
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

function readRawCdEntryFields(
  buffer: Buffer,
  offset: number,
  cdEnd: number,
  archiveLabel: ZipSecurityLimits['archiveLabel']
) {
  const sig = buffer.readUInt32LE(offset);
  if (sig !== CENTRAL_DIRECTORY_SIGNATURE) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: ZIP Merkezi Dizin başlık imzası geçersiz (0x${sig.toString(16)}).`
    );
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

function validateCdEntryFlags(
  raw: ReturnType<typeof readRawCdEntryFields>,
  rawEntryName: string,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): 0 | 8 {
  if (hasEncryptionFlag(raw.generalPurposeBitFlag)) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: Şifreli ZIP girdisi desteklenmiyor: "${rawEntryName}".`);
  }
  if (raw.compressionMethod !== COMPRESSION_METHOD_STORE && raw.compressionMethod !== COMPRESSION_METHOD_DEFLATE) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: Desteklenmeyen ZIP sıkıştırma yöntemi (${raw.compressionMethod}): "${rawEntryName}".`
    );
  }
  const supportedFlags =
    FLAG_DATA_DESCRIPTOR |
    FLAG_UTF8_FILENAME |
    (raw.compressionMethod === COMPRESSION_METHOD_DEFLATE ? FLAG_DEFLATE_OPTIONS : 0);
  if ((raw.generalPurposeBitFlag & ~supportedFlags) !== 0) {
    throw new Error(`BOZUK_${archiveLabel}_ARSIVI: Desteklenmeyen genel amaçlı ZIP bayrağı: "${rawEntryName}".`);
  }
  return raw.compressionMethod;
}

function validateCdEntryPath(
  raw: ReturnType<typeof readRawCdEntryFields>,
  rawEntryName: string,
  archiveLabel: ZipSecurityLimits['archiveLabel'],
  seenCaseFoldedNames: Set<string>
): boolean {
  const isDirectory =
    rawEntryName.endsWith('/') &&
    raw.uncompressedSize === 0 &&
    (raw.compressionMethod === COMPRESSION_METHOD_STORE ? raw.compressedSize === 0 : true);

  if (isUnsafeArchivePath(rawEntryName, { allowDirectoryTrailingSlash: isDirectory })) {
    throw new Error(
      `GUVENSIZ_ARSIV_YOLU: Arşiv içinde geçersiz veya dizin aşımı (Zip-Slip) içeren yol tespit edildi: "${rawEntryName}".`
    );
  }
  const canonicalKey = (isDirectory ? rawEntryName.slice(0, -1) : rawEntryName).toLowerCase();
  if (seenCaseFoldedNames.has(canonicalKey)) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: Arşiv içinde yinelenen veya büyük/küçük harf çakışmalı girdi yolu tespit edildi: "${rawEntryName}".`
    );
  }
  seenCaseFoldedNames.add(canonicalKey);
  return isDirectory;
}

function assertCdEntryZip64AndDisk(
  raw: ReturnType<typeof readRawCdEntryFields>,
  label: ZipSecurityLimits['archiveLabel']
): void {
  const hasZip64Field =
    raw.compressedSize === 0xffffffff ||
    raw.uncompressedSize === 0xffffffff ||
    raw.localHeaderOffset === 0xffffffff ||
    raw.diskNumberStart === 0xffff;
  if (hasZip64Field) throw new Error(`BOZUK_${label}_ARSIVI: ZIP64 girdi başlıkları desteklenmiyor.`);
  if (raw.diskNumberStart !== 0) {
    throw new Error(`BOZUK_${label}_ARSIVI: Çok diskli ZIP girdi başlığı desteklenmiyor (disk: ${raw.diskNumberStart}).`);
  }
}

function assertCdEntryBounds(
  raw: ReturnType<typeof readRawCdEntryFields>,
  rawEntryName: string,
  limits: ZipSecurityLimits
): void {
  const label = limits.archiveLabel;
  assertCdEntryZip64AndDisk(raw, label);
  if (raw.compressionMethod === COMPRESSION_METHOD_STORE && raw.compressedSize !== raw.uncompressedSize) {
    throw new Error(
      `BOZUK_${label}_ARSIVI: "${rawEntryName}" STORE girdisinde sıkıştırılmış (${raw.compressedSize}) ve açılmış (${raw.uncompressedSize}) boyutlar uyuşmuyor.`
    );
  }
  if (raw.uncompressedSize > limits.maxSingleEntryUncompressedBytes) {
    throw new Error(
      `GIRIS_ACILMIS_BOYUT_ASILDI: "${rawEntryName}" girdisinin bildirilen açılmış boyutu (${raw.uncompressedSize} bayt) tekil girdi sınırını (${limits.maxSingleEntryUncompressedBytes} bayt) aşıyor.`
    );
  }
  const ratio = raw.uncompressedSize / Math.max(1, raw.compressedSize);
  if (raw.uncompressedSize > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && ratio > limits.maxCompressionRatio) {
    throw new Error(`ZIP_BOMBASI_TESPITI: "${rawEntryName}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`);
  }
}

function parseCentralDirectoryEntry(params: {
  buffer: Buffer;
  offset: number;
  cdEnd: number;
  limits: ZipSecurityLimits;
  seenCaseFoldedNames: Set<string>;
}): { entry: ParsedCentralDirectoryEntry; nextOffset: number } {
  const { buffer, offset, cdEnd, limits, seenCaseFoldedNames } = params;
  const raw = readRawCdEntryFields(buffer, offset, cdEnd, limits.archiveLabel);
  const rawEntryName = decodeZipEntryName(raw.rawFileNameBytes, raw.generalPurposeBitFlag, limits.archiveLabel);
  assertCdEntryBounds(raw, rawEntryName, limits);
  const compressionMethod = validateCdEntryFlags(raw, rawEntryName, limits.archiveLabel);
  const isDirectory = validateCdEntryPath(raw, rawEntryName, limits.archiveLabel, seenCaseFoldedNames);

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
    const { entry, nextOffset } = parseCentralDirectoryEntry({
      buffer,
      offset,
      cdEnd,
      limits,
      seenCaseFoldedNames,
    });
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
  return { eocdOffset, cdOffset, cdSize, totalEntries: totalEntriesDeclared, entries };
}

function assertLocalHeaderMetadataParity(
  entry: ParsedCentralDirectoryEntry,
  lfh: LocalHeaderLayout,
  hasDataDescriptor: boolean,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): void {
  const exactMatch =
    lfh.lfhCrc32 === entry.crc32 &&
    lfh.lfhCompressedSize === entry.compressedSize &&
    lfh.lfhUncompressedSize === entry.uncompressedSize;
  if (!hasDataDescriptor) {
    if (!exactMatch) {
      throw new Error(
        `BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH boyut/CRC-32 değerleri merkezi dizinle uyuşmuyor.`
      );
    }
    return;
  }
  const descriptorOk =
    (lfh.lfhCrc32 === 0 || lfh.lfhCrc32 === entry.crc32) &&
    (lfh.lfhCompressedSize === 0 || lfh.lfhCompressedSize === entry.compressedSize) &&
    (lfh.lfhUncompressedSize === 0 || lfh.lfhUncompressedSize === entry.uncompressedSize);
  if (!descriptorOk) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinde LFH veri tanımlayıcısı değerleri merkezi dizinle uyuşmuyor.`
    );
  }
}

function resolveDataDescriptorRecordEnd(params: {
  buffer: Buffer;
  compressedDataEnd: number;
  cdOffset: number;
  entry: ParsedCentralDirectoryEntry;
  archiveLabel: ZipSecurityLimits['archiveLabel'];
}): number {
  const { buffer, compressedDataEnd, cdOffset, entry, archiveLabel } = params;
  const descriptorMatches = (descriptorOffset: number, hasSignature: boolean): boolean => {
    const valuesOffset = descriptorOffset + (hasSignature ? 4 : 0);
    return (
      valuesOffset + 12 <= cdOffset &&
      buffer.readUInt32LE(valuesOffset) === entry.crc32 &&
      buffer.readUInt32LE(valuesOffset + 4) === entry.compressedSize &&
      buffer.readUInt32LE(valuesOffset + 8) === entry.uncompressedSize
    );
  };

  if (
    compressedDataEnd + 4 <= cdOffset &&
    buffer.readUInt32LE(compressedDataEnd) === DATA_DESCRIPTOR_SIGNATURE &&
    descriptorMatches(compressedDataEnd, true)
  ) {
    return compressedDataEnd + 16;
  }
  if (descriptorMatches(compressedDataEnd, false)) return compressedDataEnd + 12;
  throw new Error(`BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin veri tanımlayıcısı merkezi dizinle uyuşmuyor.`);
}

function readLocalHeaderLayout(
  buffer: Buffer,
  entry: ParsedCentralDirectoryEntry,
  cdOffset: number,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): LocalHeaderLayout {
  const lfhOffset = entry.localHeaderOffset;
  if (lfhOffset + 30 > cdOffset) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) merkezi dizin sınırlarını aşıyor.`
    );
  }
  const lfhSig = buffer.readUInt32LE(lfhOffset);
  if (lfhSig !== LOCAL_FILE_HEADER_SIGNATURE) {
    throw new Error(
      `BOZUK_${archiveLabel}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) imzası geçersiz (0x${lfhSig.toString(16)}).`
    );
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

function assertLfhHeaderFlagsAndMethod(
  entry: ParsedCentralDirectoryEntry,
  lfh: LocalHeaderLayout,
  label: ZipSecurityLimits['archiveLabel']
): void {
  if (hasEncryptionFlag(lfh.lfhFlags)) {
    throw new Error(`BOZUK_${label}_ARSIVI: "${entry.path}" girdisinin Yerel Dosya Başlığı (LFH) şifreleme bayrağı taşıyor.`);
  }
  if (lfh.lfhFlags !== entry.generalPurposeBitFlag) {
    throw new Error(`BOZUK_${label}_ARSIVI: "${entry.path}" girdisinde LFH genel amaçlı bayrakları merkezi dizinle uyuşmuyor.`);
  }
  if (lfh.lfhMethod !== entry.compressionMethod) {
    throw new Error(
      `BOZUK_${label}_ARSIVI: "${entry.path}" girdisinde LFH sıkıştırma yöntemi (${lfh.lfhMethod}) merkezi dizinle (${entry.compressionMethod}) uyuşmuyor.`
    );
  }
}

function assertLocalHeaderIdentity(
  buffer: Buffer,
  entry: ParsedCentralDirectoryEntry,
  lfh: LocalHeaderLayout,
  cdOffset: number,
  label: ZipSecurityLimits['archiveLabel']
): number {
  assertLfhHeaderFlagsAndMethod(entry, lfh, label);
  const lfhFileNameStart = lfh.lfhOffset + 30;
  const lfhFileNameEnd = lfhFileNameStart + lfh.lfhFileNameLen;
  const dataOffset = lfhFileNameEnd + lfh.lfhExtraLen;
  if (lfhFileNameEnd > cdOffset || dataOffset > cdOffset || dataOffset + entry.compressedSize > cdOffset) {
    throw new Error(`BOZUK_${label}_ARSIVI: "${entry.path}" girdisinin sıkıştırılmış veri aralığı merkezi dizinle çakışıyor.`);
  }
  const lfhFileNameBytes = buffer.subarray(lfhFileNameStart, lfhFileNameEnd);
  if (lfh.lfhFileNameLen !== entry.rawFileNameBytes.byteLength || !lfhFileNameBytes.equals(entry.rawFileNameBytes)) {
    throw new Error(`BOZUK_${label}_ARSIVI: "${entry.path}" girdisinde LFH dosya adı merkezi dizinle uyuşmuyor.`);
  }
  return dataOffset;
}

function verifyLocalFileHeaderAndResolveDataOffset(
  buffer: Buffer,
  entry: ParsedCentralDirectoryEntry,
  cdOffset: number,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): { dataOffset: number; recordEnd: number } {
  const lfh = readLocalHeaderLayout(buffer, entry, cdOffset, archiveLabel);
  const dataOffset = assertLocalHeaderIdentity(buffer, entry, lfh, cdOffset, archiveLabel);
  const hasDataDescriptor = (entry.generalPurposeBitFlag & FLAG_DATA_DESCRIPTOR) !== 0;
  assertLocalHeaderMetadataParity(entry, lfh, hasDataDescriptor, archiveLabel);
  const compressedDataEnd = dataOffset + entry.compressedSize;
  const recordEnd = hasDataDescriptor
    ? resolveDataDescriptorRecordEnd({ buffer, compressedDataEnd, cdOffset, entry, archiveLabel })
    : compressedDataEnd;
  return { dataOffset, recordEnd };
}

function assertNonOverlappingLocalRanges(
  localRecords: Array<{ entry: ParsedCentralDirectoryEntry; recordEnd: number }>,
  archiveLabel: ZipSecurityLimits['archiveLabel']
): void {
  const localRanges = localRecords
    .map(({ entry, recordEnd }) => ({ start: entry.localHeaderOffset, end: recordEnd, path: entry.path }))
    .sort((a, b) => a.start - b.start);
  for (let index = 1; index < localRanges.length; index += 1) {
    const previous = localRanges[index - 1]!;
    const current = localRanges[index]!;
    if (current.start < previous.end) {
      throw new Error(
        `BOZUK_${archiveLabel}_ARSIVI: ZIP yerel kayıt aralıkları çakışıyor ("${previous.path}" ve "${current.path}").`
      );
    }
  }
}

export function verifyZipLayout(buffer: Buffer, limits: ZipSecurityLimits): VerifiedZipLayout {
  if (buffer.byteLength > limits.maxCompressedBytes) {
    throw new Error(
      `BOYUT_SINIRI_ASILDI: ${limits.archiveLabel} arşiv boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${limits.maxCompressedBytes} bayt) aşıyor.`
    );
  }
  const directory = parseZipCentralDirectory(buffer, limits);
  const localRecords = directory.entries.map((entry) => ({
    entry,
    ...verifyLocalFileHeaderAndResolveDataOffset(buffer, entry, directory.cdOffset, limits.archiveLabel),
  }));
  assertNonOverlappingLocalRanges(localRecords, limits.archiveLabel);
  return { directory, localRecords };
}
