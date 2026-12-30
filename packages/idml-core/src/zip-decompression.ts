import zlib from 'node:zlib';
import type { ParsedCentralDirectoryEntry, ZipSecurityLimits } from './zip-reader.ts';

export const COMPRESSION_METHOD_STORE = 0;
export const COMPRESSION_METHOD_DEFLATE = 8;

const INFLATE_CHUNK_SIZE = 16 * 1024;
export const SYNC_INFLATE_MAX_UNCOMPRESSED_BYTES = 1024 * 1024; // 1 MiB
export const MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK = 65536;

export function createCrc32MismatchError(
  entry: ParsedCentralDirectoryEntry,
  actualCrc: number,
  limits: ZipSecurityLimits
): Error {
  return new Error(
    `BOZUK_${limits.archiveLabel}_ARSIVI: "${entry.path}" girdisinin CRC-32 sağlama toplamı uyuşmuyor (beklenen: 0x${entry.crc32.toString(16)}, gerçek: 0x${(actualCrc >>> 0).toString(16)}).`
  );
}

/**
 * Streams a raw DEFLATE entry with strict per-chunk single-entry byte, total byte,
 * and live compression-ratio caps, verifying incremental CRC-32 and exact uncompressed size.
 */
export async function inflateRawBounded(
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

export function readStoreBoundedSync(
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
    throw createCrc32MismatchError(entry, actualCrc, limits);
  }
  return out;
}

/**
 * Synchronous bounded raw DEFLATE for entries with declared uncompressed size <= 1 MiB.
 * Returns null if the stream exceeds the 1 MiB sync cap while all security caps are higher,
 * signaling the caller to fall back to streaming `inflateRawBounded`.
 */
export function inflateRawBoundedSync(
  compressedSlice: Buffer,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits,
  currentTotalUncompressed: number
): Buffer | null {
  const singleEntryCap = limits.maxSingleEntryUncompressedBytes;
  const ratioCap = Math.max(
    MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK,
    Math.floor(limits.maxCompressionRatio * Math.max(1, entry.compressedSize))
  );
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
  if (entryUncompressed > MIN_UNCOMPRESSED_BYTES_FOR_RATIO_CHECK && liveRatio > limits.maxCompressionRatio) {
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
    throw createCrc32MismatchError(entry, actualCrc, limits);
  }
  return out;
}

export function validateDirectoryEntrySync(
  buffer: Buffer,
  dataOffset: number,
  entry: ParsedCentralDirectoryEntry,
  limits: ZipSecurityLimits
): void {
  if (entry.compressionMethod === COMPRESSION_METHOD_STORE) {
    if ((entry.crc32 >>> 0) !== 0) {
      throw createCrc32MismatchError(entry, 0, limits);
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
    throw createCrc32MismatchError(entry, actualCrc, limits);
  }
}
