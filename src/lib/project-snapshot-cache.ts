import type { LayoutArchetype } from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from './api.ts';
import { apiFetch } from './local-api-token.ts';

type CompactWorkspaceSnapshot = Omit<WorkspaceSnapshot, 'archetypes'> & {
  archetypes?: LayoutArchetype[];
};

interface CachedSnapshotEntry {
  etag: string;
  snapshot: WorkspaceSnapshot;
}

const snapshotEtagCache = new Map<string, CachedSnapshotEntry>();

export function clearProjectSnapshotCache(projectId?: string): void {
  if (projectId !== undefined) {
    snapshotEtagCache.delete(projectId);
    return;
  }
  snapshotEtagCache.clear();
}

function buildConditionalHeaders(cached: CachedSnapshotEntry | undefined): Record<string, string> {
  if (!cached || !cached.etag) {
    return {};
  }
  return { 'If-None-Match': cached.etag };
}

function storeCachedSnapshot(
  projectId: string,
  etag: string | null,
  snapshot: WorkspaceSnapshot,
  signal?: AbortSignal
): void {
  if (!etag || signal?.aborted) {
    return;
  }
  snapshotEtagCache.set(projectId, { etag, snapshot });
}

function resolveArchetypes(payload: CompactWorkspaceSnapshot): LayoutArchetype[] {
  if (payload.archetypes) {
    return payload.archetypes;
  }
  return payload.designProfile?.archetypes ?? [];
}

function resolveNotModifiedSnapshot(
  projectId: string,
  response: Response,
  cached: CachedSnapshotEntry,
  signal?: AbortSignal
): WorkspaceSnapshot {
  const nextEtag = response.headers.get('etag');
  if (nextEtag && nextEtag !== cached.etag) {
    storeCachedSnapshot(projectId, nextEtag, cached.snapshot, signal);
  }
  return cached.snapshot;
}

export async function fetchProjectSnapshot(
  projectId: string,
  parseJson: <T>(res: Response) => Promise<T>,
  signal?: AbortSignal
): Promise<WorkspaceSnapshot> {
  const cached = snapshotEtagCache.get(projectId);
  const response = await apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}?projection=compact`,
    {
      headers: buildConditionalHeaders(cached),
      signal,
    }
  );
  if (response.status === 304 && cached) {
    return resolveNotModifiedSnapshot(projectId, response, cached, signal);
  }
  const payload = await parseJson<CompactWorkspaceSnapshot>(response);
  const snapshot: WorkspaceSnapshot = {
    ...payload,
    archetypes: resolveArchetypes(payload),
  };
  storeCachedSnapshot(projectId, response.headers.get('etag'), snapshot, signal);
  return snapshot;
}
