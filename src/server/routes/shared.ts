import crypto from 'node:crypto';
import type express from 'express';
import type { EditOperation } from '../../../packages/contracts/src/index.ts';
import type { ProjectRepository } from '../repository.ts';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from '../request-origin.ts';

export const DOWNLOAD_CSP_HEADER = "default-src 'none'; sandbox";

const LOCAL_SERVER_HOST = '127.0.0.1' as const;

export interface LoopbackRequestGuards {
  discoveryEndpointOrigin: string;
  resolveExpectedOrigin: (req: express.Request) => string | undefined;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
  isSameOriginLoopbackBrowserRequest: (req: express.Request) => boolean;
  isSupportedDownloadRequest: (req: express.Request) => boolean;
  isDiscoveryRequest: (req: express.Request) => boolean;
  isDiscoveryStatusReadRequest: (req: express.Request) => boolean;
}

export function isBearerNativeCallbackRoute(req: express.Request): boolean {
  return (
    (req.path.toLowerCase() === '/api/native-channel/report' && req.method === 'POST') ||
    (req.path.toLowerCase() === '/api/native-discovery/report' && (req.method === 'POST' || req.method === 'OPTIONS'))
  );
}

export function isBrowserNavigableDownloadRoute(req: express.Request): boolean {
  return (
    req.method === 'GET' && (
      /^\/api\/files\/[^/]+\/download$/i.test(req.path) ||
      /^\/api\/artifacts\/[^/]+\/download$/i.test(req.path) ||
      /^\/api\/issue-plans\/[^/]+\/export$/i.test(req.path)
    )
  );
}

const READ_ONLY_API_ROUTES: ReadonlyArray<[string, RegExp]> = [
  ['GET', /^\/api\/health$/], ['GET', /^\/api\/projects$/], ['GET', /^\/api\/projects\/[^/]+$/],
  ['GET', /^\/api\/files\/[^/]+\/inspection$/], ['GET', /^\/api\/files\/[^/]+\/articles$/],
  ['GET', /^\/api\/files\/[^/]+\/download$/], ['GET', /^\/api\/artifacts\/[^/]+\/download$/],
  ['GET', /^\/api\/compositions\/[^/]+$/], ['GET', /^\/api\/issue-plans\/[^/]+$/],
  ['GET', /^\/api\/issue-plans\/[^/]+\/export$/], ['GET', /^\/api\/render-jobs$/],
  ['GET', /^\/api\/local-identity\/status$/], ['GET', /^\/api\/native-discovery\/operator-status$/],
  ['GET', /^\/api\/native-discovery\/sessions$/], ['GET', /^\/api\/native-discovery\/sessions\/[^/]+$/],
  ['GET', /^\/api\/native-channel\/sessions\/[^/]+$/], ['GET', /^\/api\/ai\/disclosure$/],
];

export function createReadOnlyApiGuardMiddleware(): express.RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    if (READ_ONLY_API_ROUTES.some(([method, route]) => req.method === method && route.test(req.path))) return next();
    return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
  };
}

export function createLoopbackRequestGuards(
  nativeDiscoveryEndpointOrigin?: string,
  port?: number,
): LoopbackRequestGuards {
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new Error('Server port must be an integer between 1 and 65535');
  }
  const parsedConfiguredLoopbackOrigin = nativeDiscoveryEndpointOrigin !== undefined
    ? parseCanonicalLoopbackOrigin(nativeDiscoveryEndpointOrigin)
    : null;
  if (nativeDiscoveryEndpointOrigin !== undefined && !parsedConfiguredLoopbackOrigin) {
    throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
  }
  const explicitPortOrigin = port !== undefined ? `http://${LOCAL_SERVER_HOST}:${port}` : undefined;
  const configuredLoopbackOrigin = parsedConfiguredLoopbackOrigin?.origin ?? explicitPortOrigin;
  const discoveryEndpointOrigin = configuredLoopbackOrigin ?? 'http://127.0.0.1:3000';
  const resolveExpectedOrigin = (req: express.Request): string | undefined => {
    if (configuredLoopbackOrigin) return configuredLoopbackOrigin;
    if (req.path.startsWith('/api/native-discovery/') || req.path === '/api/local-identity/status') {
      return discoveryEndpointOrigin;
    }
    const socketPort = req.socket?.localPort;
    return typeof socketPort === 'number' && Number.isInteger(socketPort) && socketPort >= 1 && socketPort <= 65_535
      ? `http://${LOCAL_SERVER_HOST}:${socketPort}`
      : undefined;
  };
  return {
    discoveryEndpointOrigin,
    resolveExpectedOrigin,
    isStandardLoopbackApiRequest: (req: express.Request): boolean => {
      const expectedOrigin = resolveExpectedOrigin(req);
      return isSafeLocalLoopbackRequest(req, {
        policy: 'standard-api',
        requireHost: true,
        ...(expectedOrigin ? { expectedOrigin } : {}),
      });
    },
    isSameOriginLoopbackBrowserRequest: (req: express.Request): boolean => {
      const expectedOrigin = resolveExpectedOrigin(req);
      return isSafeLocalLoopbackRequest(req, {
        policy: 'same-origin-browser',
        ...(expectedOrigin ? { expectedOrigin } : {}),
      });
    },
    isSupportedDownloadRequest: (req: express.Request): boolean => {
      const expectedOrigin = resolveExpectedOrigin(req);
      return isSafeLocalLoopbackRequest(req, {
        policy: 'source-download',
        ...(expectedOrigin ? { expectedOrigin } : {}),
      });
    },
    isDiscoveryRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, {
        policy: 'discovery-mutation',
        expectedOrigin: discoveryEndpointOrigin,
      }),
    isDiscoveryStatusReadRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, {
        policy: 'discovery-status-read',
        expectedOrigin: discoveryEndpointOrigin,
      }),
  };
}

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
