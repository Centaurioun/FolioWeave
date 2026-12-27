import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import type express from 'express';
import type { ProjectRepository } from './repository.ts';

export function negotiateSnapshotEncoding(headerValue: string | string[] | undefined): 'br' | 'gzip' | null {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  if (!raw) return null;
  let brQuality = -1;
  let gzipQuality = -1;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rawToken, ...params] = trimmed.split(';');
    const token = rawToken?.trim().toLowerCase();
    if (token !== 'br' && token !== 'gzip') continue;
    let q = 1;
    for (const param of params) {
      const [key, val] = param.split('=').map((s) => s.trim().toLowerCase());
      if (key === 'q' && val !== undefined) {
        const parsed = Number(val);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === 'br') brQuality = Math.max(brQuality, q);
    if (token === 'gzip') gzipQuality = Math.max(gzipQuality, q);
  }
  if (brQuality <= 0 && gzipQuality <= 0) return null;
  return brQuality >= gzipQuality ? 'br' : 'gzip';
}

function normalizeWeakEtag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(headerValue: string | string[] | undefined, currentEtag: string): boolean {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  if (!raw) return false;
  const normalizedCurrent = normalizeWeakEtag(currentEtag);
  for (const candidate of raw.split(',')) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed === '*') return true;
    if (normalizeWeakEtag(trimmed) === normalizedCurrent) return true;
  }
  return false;
}

export function sendProjectWorkspaceSnapshotResponse(
  req: express.Request,
  res: express.Response,
  repository: Pick<ProjectRepository, 'getProjectRevision' | 'getWorkspaceSnapshot'>
): express.Response {
  const projectId = String(req.params.projectId ?? '');
  const revision = repository.getProjectRevision(projectId);
  if (revision === null) {
    return res.status(404).json({ error: 'Proje bulunamadı.' });
  }
  const projectionMode = req.query.projection === 'compact' ? 'compact' : 'full';
  const etag = `W/"${projectId}:${revision}:${projectionMode}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('Cache-Control', 'no-cache');
  if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
    return res.status(304).end();
  }
  const snap = repository.getWorkspaceSnapshot(projectId);
  if (!snap) {
    return res.status(404).json({ error: 'Proje bulunamadı.' });
  }
  const payload = projectionMode === 'compact'
    ? {
        project: snap.project,
        files: snap.files,
        idmlReports: snap.idmlReports,
        articles: snap.articles,
        issuePlans: snap.issuePlans,
        issueCompositions: snap.issueCompositions,
        designProfile: snap.designProfile,
        ...(snap.designDna ? { designDna: snap.designDna } : {}),
      }
    : snap;
  const rawJson = Buffer.from(JSON.stringify(payload), 'utf8');
  const encoding = negotiateSnapshotEncoding(req.headers['accept-encoding']);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (encoding === 'br') {
    const compressed = brotliCompressSync(rawJson, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
    res.setHeader('Content-Encoding', 'br');
    res.setHeader('Content-Length', String(compressed.byteLength));
    return res.status(200).end(compressed);
  }
  if (encoding === 'gzip') {
    const compressed = gzipSync(rawJson);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(compressed.byteLength));
    return res.status(200).end(compressed);
  }
  res.setHeader('Content-Length', String(rawJson.byteLength));
  return res.status(200).end(rawJson);
}
