import crypto from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { Application } from 'express';
import type { ProjectRepository } from './repository.ts';

const gzipAsync = promisify(gzip);
const MAX_ENTRIES = 32;
const MAX_BYTES = 32 * 1024 * 1024;

interface SnapshotEntry {
  jsonBuffer: Buffer;
  gzipBuffer: Buffer | null;
  gzipPromise: Promise<Buffer> | null;
  byteLength: number;
}

class SnapshotResponseCache {
  private readonly entries = new Map<string, SnapshotEntry>();
  private totalBytes = 0;

  constructor(private readonly maxEntries = MAX_ENTRIES, private readonly maxBytes = MAX_BYTES) {}

  getOrCreate(projectId: string, revision: number, build: () => Buffer | null): { key: string; entry: SnapshotEntry } | null {
    const key = `${projectId}\u0000${revision}`;
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return { key, entry: existing };
    }
    const jsonBuffer = build();
    if (!jsonBuffer) return null;
    const entry: SnapshotEntry = { jsonBuffer, gzipBuffer: null, gzipPromise: null, byteLength: jsonBuffer.byteLength };
    if (entry.byteLength <= this.maxBytes) {
      this.entries.set(key, entry);
      this.totalBytes += entry.byteLength;
      this.evictIfNeeded(key);
    }
    return { key, entry };
  }

  getGzip(key: string, entry: SnapshotEntry): Promise<Buffer> {
    if (entry.gzipBuffer) return Promise.resolve(entry.gzipBuffer);
    if (!entry.gzipPromise) {
      entry.gzipPromise = gzipAsync(entry.jsonBuffer).then((compressed) => {
        entry.gzipBuffer = compressed;
        if (this.entries.get(key) === entry) {
          this.totalBytes += compressed.byteLength;
          entry.byteLength += compressed.byteLength;
          if (entry.byteLength > this.maxBytes) {
            this.entries.delete(key);
            this.totalBytes -= entry.byteLength;
          } else {
            this.evictIfNeeded(key);
          }
        }
        return compressed;
      }).catch((error) => {
        entry.gzipPromise = null;
        throw error;
      });
    }
    return entry.gzipPromise;
  }

  private evictIfNeeded(protectedKey: string): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxBytes) break;
      if (key === protectedKey) continue;
      this.entries.delete(key);
      this.totalBytes -= entry.byteLength;
    }
  }
}

function buildEtag(projectId: string, revision: number, generation: string): string {
  return `W/"snapshot-${generation}-${encodeURIComponent(projectId)}-r${revision}"`;
}

function parseIfNoneMatch(header: string): { wildcard: boolean; tags: string[] } | null {
  const tags: string[] = [];
  let index = 0;
  const skipWhitespace = () => {
    while (header[index] === ' ' || header[index] === '\t') index += 1;
  };
  skipWhitespace();
  if (header[index] === '*') {
    index += 1;
    skipWhitespace();
    return index === header.length ? { wildcard: true, tags: [] } : null;
  }
  while (index < header.length) {
    skipWhitespace();
    if (header.startsWith('W/', index)) index += 2;
    if (header[index] !== '"') return null;
    const start = index;
    index += 1;
    while (index < header.length && header[index] !== '"') {
      const code = header.charCodeAt(index);
      if (code < 0x21 || code === 0x7f) return null;
      index += 1;
    }
    if (index >= header.length) return null;
    tags.push(header.slice(start, index + 1));
    index += 1;
    skipWhitespace();
    if (index === header.length) break;
    if (header[index] !== ',') return null;
    index += 1;
    skipWhitespace();
    if (index === header.length) return null;
  }
  return tags.length > 0 ? { wildcard: false, tags } : null;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const parsed = parseIfNoneMatch(header);
  if (!parsed) return false;
  return parsed.wildcard || parsed.tags.includes(etag.slice(2));
}

function encodingQuality(value: string): number | null {
  if (!/^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i.test(value)) return null;
  return Number(value.slice(2));
}

function negotiateSnapshotEncoding(header: string | undefined): 'gzip' | 'identity' | 'not-acceptable' {
  if (header === undefined || header.trim() === '') return 'identity';
  const qualities = new Map<string, number>();
  for (const rawPart of header.split(',')) {
    const [rawEncoding, ...params] = rawPart.split(';');
    const encoding = rawEncoding?.trim().toLowerCase();
    if (!encoding || !/^(?:[!#$%&'*+.^_`|~0-9a-z-]+|\*)$/.test(encoding)) continue;
    let quality = 1;
    if (params.length > 0) {
      const qParams = params.map((param) => param.trim()).filter((param) => /^q=/i.test(param));
      quality = qParams.length === 1 ? (encodingQuality(qParams[0]!) ?? 0) : 0;
    }
    qualities.set(encoding, Math.max(qualities.get(encoding) ?? 0, quality));
  }
  const wildcard = qualities.get('*');
  const gzipQuality = qualities.get('gzip') ?? wildcard ?? 0;
  const identityQuality = qualities.get('identity') ?? (wildcard === 0 ? 0 : 1);
  if (gzipQuality <= 0 && identityQuality <= 0) return 'not-acceptable';
  return gzipQuality >= identityQuality ? 'gzip' : 'identity';
}

export function registerWorkspaceSnapshotRoute(app: Application, repository: ProjectRepository): void {
  const cache = new SnapshotResponseCache();
  const generation = crypto.randomUUID();
  app.get('/api/projects/:projectId', async (req, res, next) => {
    try {
      const projectId = req.params.projectId;
      const revision = repository.getProjectRevision(projectId);
      if (revision === undefined) return res.status(404).json({ error: 'Proje bulunamadı.' });
      const etag = buildEtag(projectId, revision, generation);
      res.setHeader('ETag', etag);
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', 'no-cache');
      const encoding = negotiateSnapshotEncoding(req.header('accept-encoding'));
      if (encoding === 'not-acceptable') return res.status(406).end();
      if (matchesIfNoneMatch(req.header('if-none-match'), etag)) return res.status(304).end();

      const cached = cache.getOrCreate(projectId, revision, () => {
        const snapshot = repository.getWorkspaceSnapshot(projectId);
        return snapshot ? Buffer.from(JSON.stringify(snapshot), 'utf8') : null;
      });
      if (!cached) return res.status(404).json({ error: 'Proje bulunamadı.' });
      if (encoding === 'gzip') {
        const compressed = await cache.getGzip(cached.key, cached.entry);
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', String(compressed.byteLength));
        return res.status(200).end(compressed);
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', String(cached.entry.jsonBuffer.byteLength));
      return res.status(200).end(cached.entry.jsonBuffer);
    } catch (error) {
      return next(error);
    }
  });
}
