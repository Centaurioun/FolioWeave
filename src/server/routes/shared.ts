import crypto from 'node:crypto';
import type express from 'express';
import type { EditOperation } from '../../../packages/contracts/src/index.ts';
import type { ProjectRepository } from '../repository.ts';

export const mutatingOperationCapabilities: Partial<Record<EditOperation['operation'], string>> = {
  replace_story_content: 'replace-story-content',
  assign_article_to_layout: 'assign-article-to-layout',
  replace_linked_asset: 'replace-linked-asset',
};

export function isMutatingOperation(operation: EditOperation['operation']): boolean {
  return operation !== 'inspect_story_frames';
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function getOperationContext(
  report: NonNullable<ReturnType<ProjectRepository['getIdmlReport']>>,
  sourceSha256: string,
  knownArchetypeIds: ReadonlySet<string>,
  approvedOperationIds: ReadonlySet<string>
) {
  const resolvedFieldSnapshot = new Map<string, string | number | boolean | null>([
    ['document.fingerprint', report.documentFingerprint],
    ['document.sha256', sourceSha256],
  ]);
  for (const story of report.stories) {
    resolvedFieldSnapshot.set(`story:${story.storyId}.active`, story.isActive);
    resolvedFieldSnapshot.set(`story:${story.storyId}.storyContext`, story.storyContext);
    resolvedFieldSnapshot.set(`story:${story.storyId}.editSafety`, story.editSafety);
  }
  for (const frame of report.textFrames) {
    resolvedFieldSnapshot.set(`frame:${frame.frameId}.parentStoryId`, frame.parentStoryId);
    if (frame.bounds) {
      const boundsHash = crypto.createHash('sha256').update(canonicalJson(frame.bounds)).digest('hex');
      resolvedFieldSnapshot.set(`frame:${frame.frameId}.boundsHash`, boundsHash);
    }
  }
  return {
    fingerprint: report.documentFingerprint,
    sourceSha256,
    activeStoryIds: new Set(report.stories.filter((story) => story.isActive).map((story) => story.storyId)),
    orphanStoryIds: new Set(report.stories.filter((story) => story.storyContext === 'orphan').map((story) => story.storyId)),
    masterOnlyStoryIds: new Set(report.stories.filter((story) => story.storyContext === 'master-spread-only').map((story) => story.storyId)),
    hiddenStoryIds: new Set(report.stories.filter((story) => story.storyContext === 'hidden-only').map((story) => story.storyId)),
    unsupportedStoryIds: new Set(report.stories.filter((story) => story.editSafety === 'unsupported-read-only').map((story) => story.storyId)),
    knownFrameIds: new Set([
      ...report.textFrames.filter((frame) => frame.spreadType === 'document-spread' && frame.isVisible).map((frame) => frame.frameId),
      ...report.imageFrames.filter((frame) => frame.spreadType === 'document-spread' && frame.isVisible).map((frame) => frame.frameId),
    ]),
    knownArchetypeIds,
    approvedOperationIds,
    resolvedFieldSnapshot,
  };
}

export function getCookie(req: express.Request, name: string): string | undefined {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) {
      try {
        return decodeURIComponent(value.join('='));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function hasSameOriginLoopbackRequest(req: express.Request): boolean {
  const origin = req.get('origin');
  const host = req.get('host');
  if (!origin || !host) return false;
  try {
    const url = new URL(origin);
    const isLoopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    return url.protocol === 'http:' && isLoopback && url.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function hasSupportedDownloadRequestContext(req: express.Request): boolean {
  const origin = req.get('origin');
  const fetchSite = req.get('sec-fetch-site');
  const host = req.get('host');
  const referer = req.get('referer');

  // Explicit contradictory or invalid evidence always rejects. Fetch Metadata
  // is not allowed to override a present Origin header.
  if (fetchSite !== undefined && fetchSite !== 'same-origin') return false;
  if (origin !== undefined) {
    if (!hasSameOriginLoopbackRequest(req)) return false;
    if (referer === undefined) return true;
    try {
      const url = new URL(referer);
      return url.protocol === 'http:' && url.username === '' && url.password === '' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.host.toLowerCase() === host?.toLowerCase();
    } catch {
      return false;
    }
  }

  // Supported no-Origin browser requests must still identify a loopback Host
  // and explicitly claim same-origin. Address-bar/legacy requests with
  // Sec-Fetch-Site: none or no Fetch Metadata are intentionally unsupported.
  if (fetchSite !== 'same-origin' || !host) return false;
  if (referer !== undefined) {
    try {
      const url = new URL(referer);
      if (url.protocol !== 'http:' || url.username !== '' || url.password !== '' ||
          !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.host.toLowerCase() !== host.toLowerCase()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  try {
    const url = new URL(`http://${host}`);
    return url.username === '' && url.password === '' && url.pathname === '/' && !url.search && !url.hash &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.port !== '';
  } catch {
    return false;
  }
}
