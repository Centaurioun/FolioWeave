import crypto from 'node:crypto';
import type {
  IdmlInspectionReport,
  IdmlSpreadRecord,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
} from '../../contracts/src/index.ts';
import type { ZipSecurityLimits } from './index.ts';

export interface BoundedLruCacheOptions {
  maxBytes: number;
  maxEntries: number;
}

export interface BoundedLruCacheStats {
  size: number;
  totalBytes: number;
  maxBytes: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
}

interface CacheRecord<T> {
  value: T;
  bytes: number;
}

/**
 * Bounded LRU cache enforcing both a strict total byte cap and entry count cap.
 * Items larger than `maxBytes` are never inserted so memory usage never exceeds the cap.
 */
export class BoundedLruByteCache<T> {
  private readonly store = new Map<string, CacheRecord<T>>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  readonly maxBytes: number;
  readonly maxEntries: number;

  constructor(options: BoundedLruCacheOptions) {
    if (!Number.isFinite(options.maxBytes) || options.maxBytes < 0) {
      throw new Error(`Invalid BoundedLruByteCache maxBytes: ${options.maxBytes}`);
    }
    if (!Number.isInteger(options.maxEntries) || options.maxEntries < 0) {
      throw new Error(`Invalid BoundedLruByteCache maxEntries: ${options.maxEntries}`);
    }
    this.maxBytes = Math.floor(options.maxBytes);
    this.maxEntries = options.maxEntries;
  }

  get(key: string): T | undefined {
    const record = this.store.get(key);
    if (!record) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    // Promote to most-recently-used
    this.store.delete(key);
    this.store.set(key, record);
    return record.value;
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  set(key: string, value: T, estimatedBytes: number): boolean {
    const bytes = Math.max(1, Math.ceil(estimatedBytes));
    if (this.maxEntries === 0 || bytes > this.maxBytes) {
      return false;
    }

    const existing = this.store.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.store.delete(key);
    }

    while (
      this.store.size > 0 &&
      (this.totalBytes + bytes > this.maxBytes || this.store.size >= this.maxEntries)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.store.get(oldestKey)!;
      this.store.delete(oldestKey);
      this.totalBytes -= oldest.bytes;
      this.evictions++;
    }

    if (this.totalBytes + bytes > this.maxBytes || this.store.size >= this.maxEntries) {
      return false;
    }

    this.store.set(key, { value, bytes });
    this.totalBytes += bytes;
    return true;
  }

  delete(key: string): boolean {
    const existing = this.store.get(key);
    if (!existing) return false;
    this.store.delete(key);
    this.totalBytes -= existing.bytes;
    return true;
  }

  clear(): void {
    this.store.clear();
    this.totalBytes = 0;
  }

  getStats(): BoundedLruCacheStats {
    return {
      size: this.store.size,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

export function computeSha256Hex(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function buildSecurityLimitKey(limits: ZipSecurityLimits): string {
  return [
    limits.archiveLabel,
    limits.maxCompressedBytes,
    limits.maxUncompressedBytes,
    limits.maxSingleEntryUncompressedBytes,
    limits.maxEntries,
    limits.maxCompressionRatio,
  ].join(':');
}

export function buildArchiveCacheKey(
  sha256Hex: string,
  limits: ZipSecurityLimits,
  qualifier?: string
): string {
  const base = `${sha256Hex}|${buildSecurityLimitKey(limits)}`;
  return qualifier ? `${base}|${qualifier}` : base;
}

/**
 * Recursively freezes plain objects, arrays, Maps, and Sets while skipping
 * typed arrays / Buffers (which Node.js does not allow Object.freeze on).
 */
export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): Readonly<T> {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);

  if (value instanceof Map) {
    for (const [k, v] of value.entries()) {
      deepFreeze(k, seen);
      deepFreeze(v, seen);
    }
    return Object.freeze(value);
  }
  if (value instanceof Set) {
    for (const v of value.values()) {
      deepFreeze(v, seen);
    }
    return Object.freeze(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item, seen);
    }
    return Object.freeze(value);
  }

  for (const prop of Object.values(value as Record<string, unknown>)) {
    deepFreeze(prop, seen);
  }
  return Object.freeze(value);
}

export interface CachedRawZipEntryMeta {
  readonly path: string;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly dataOffset: number;
  readonly uncompressedSha256: string;
}

export interface CachedIdmlSnapshot {
  readonly sha256: string;
  readonly limitsKey: string;
  readonly report: Readonly<IdmlInspectionReport>;
  readonly storiesById: ReadonlyMap<string, Readonly<IdmlStoryRecord>>;
  readonly storyCountsById: ReadonlyMap<string, number>;
  readonly storyByPath: ReadonlyMap<string, Readonly<IdmlStoryRecord>>;
  readonly paragraphStyleIds: ReadonlySet<string>;
  readonly characterStyleIds: ReadonlySet<string>;
  readonly stylesById: ReadonlyMap<string, Readonly<IdmlStyleRecord>>;
  readonly spreadsById: ReadonlyMap<string, Readonly<IdmlSpreadRecord>>;
  readonly framesById: ReadonlyMap<string, Readonly<IdmlTextFrameRecord>>;
  readonly pageTransformsById: ReadonlyMap<string, string>;
  readonly duplicatePageIds: ReadonlySet<string>;
  readonly rawEntryMeta: ReadonlyMap<string, Readonly<CachedRawZipEntryMeta>>;
  readonly allXmlAndRelsSafe: true;
  readonly estimatedBytes: number;
}

export const DEFAULT_IDML_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MB
export const DEFAULT_IDML_CACHE_MAX_ENTRIES = 64;

export const sharedIdmlSnapshotCache = new BoundedLruByteCache<CachedIdmlSnapshot>({
  maxBytes: DEFAULT_IDML_CACHE_MAX_BYTES,
  maxEntries: DEFAULT_IDML_CACHE_MAX_ENTRIES,
});

export function clearSharedIdmlSnapshotCache(): void {
  sharedIdmlSnapshotCache.clear();
}

export function getSharedIdmlSnapshotCacheStats(): BoundedLruCacheStats {
  return sharedIdmlSnapshotCache.getStats();
}
