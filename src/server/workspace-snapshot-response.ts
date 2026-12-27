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

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const target = stripWeakPrefix(etag);
  return trimmed.split(',').some((candidate) => stripWeakPrefix(candidate) === target);
}

function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  for (const part of header.split(',')) {
    const [encoding, ...params] = part.trim().toLowerCase().split(';');
    if (encoding?.trim() !== 'gzip') continue;
    const qParam = params.find((param) => param.trim().startsWith('q='));
    if (qParam) {
      const quality = Number.parseFloat(qParam.trim().slice(2));
      if (Number.isNaN(quality) || quality <= 0) return false;
    }
    return true;
  }
  return false;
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
      if (matchesIfNoneMatch(req.header('if-none-match'), etag)) return res.status(304).end();

      const cached = cache.getOrCreate(projectId, revision, () => {
        const snapshot = repository.getWorkspaceSnapshot(projectId);
        return snapshot ? Buffer.from(JSON.stringify(snapshot), 'utf8') : null;
      });
      if (!cached) return res.status(404).json({ error: 'Proje bulunamadı.' });
      if (acceptsGzip(req.header('accept-encoding'))) {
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
