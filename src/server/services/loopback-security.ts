import type express from 'express';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from '../request-origin.ts';
import {
  countRawHeaderOccurrences,
  generateLocalApiToken,
  isValidLocalApiToken,
  isWellFormedLocalApiToken,
  LOCAL_API_TOKEN_COOKIE,
  LOCAL_API_TOKEN_HEADER_LOWER,
} from '../local-api-token.ts';
import { getCookie } from './server-context.ts';

export const LOCAL_SERVER_HOST = '127.0.0.1' as const;

export interface LoopbackSecurityGuards {
  localApiToken: string;
  discoveryEndpointOrigin: string;
  resolveExpectedOrigin: (req: express.Request) => string | undefined;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
  isSameOriginLoopbackBrowserRequest: (req: express.Request) => boolean;
  isSupportedDownloadRequest: (req: express.Request) => boolean;
  isDiscoveryRequest: (req: express.Request) => boolean;
  isDiscoveryStatusReadRequest: (req: express.Request) => boolean;
  apiSecurityMiddleware: express.RequestHandler;
}

export function createLoopbackSecurityGuards(options: {
  port?: number;
  localApiToken?: string;
  nativeDiscoveryEndpointOrigin?: string;
}): LoopbackSecurityGuards {
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535)) {
    throw new Error('Server port must be an integer between 1 and 65535');
  }
  const localApiToken = options.localApiToken ?? generateLocalApiToken();
  if (!isWellFormedLocalApiToken(localApiToken)) {
    throw new Error('localApiToken must be a high-entropy URL-safe capability token');
  }
  const parsedConfiguredLoopbackOrigin = options.nativeDiscoveryEndpointOrigin !== undefined
    ? parseCanonicalLoopbackOrigin(options.nativeDiscoveryEndpointOrigin)
    : null;
  if (options.nativeDiscoveryEndpointOrigin !== undefined && !parsedConfiguredLoopbackOrigin) {
    throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
  }
  const explicitPortOrigin = options.port !== undefined ? `http://${LOCAL_SERVER_HOST}:${options.port}` : undefined;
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

  const isBearerNativeCallbackRoute = (req: express.Request): boolean =>
    (req.path.toLowerCase() === '/api/native-channel/report' && req.method === 'POST') ||
    (req.path.toLowerCase() === '/api/native-discovery/report' && (req.method === 'POST' || req.method === 'OPTIONS'));

  const isBrowserNavigableDownloadRoute = (req: express.Request): boolean =>
    req.method === 'GET' && (
      /^\/api\/files\/[^/]+\/download$/i.test(req.path) ||
      /^\/api\/artifacts\/[^/]+\/download$/i.test(req.path) ||
      /^\/api\/issue-plans\/[^/]+\/export$/i.test(req.path)
    );

  const isStandardLoopbackApiRequest = (req: express.Request): boolean => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return isSafeLocalLoopbackRequest(req, {
      policy: 'standard-api',
      requireHost: true,
      ...(expectedOrigin ? { expectedOrigin } : {}),
    });
  };

  const isSameOriginLoopbackBrowserRequest = (req: express.Request): boolean => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return isSafeLocalLoopbackRequest(req, {
      policy: 'same-origin-browser',
      ...(expectedOrigin ? { expectedOrigin } : {}),
    });
  };

  const isSupportedDownloadRequest = (req: express.Request): boolean => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return isSafeLocalLoopbackRequest(req, {
      policy: 'source-download',
      ...(expectedOrigin ? { expectedOrigin } : {}),
    });
  };

  const isDiscoveryRequest = (req: express.Request): boolean =>
    isSafeLocalLoopbackRequest(req, {
      policy: 'discovery-mutation',
      expectedOrigin: discoveryEndpointOrigin,
    });

  const isDiscoveryStatusReadRequest = (req: express.Request): boolean =>
    isSafeLocalLoopbackRequest(req, {
      policy: 'discovery-status-read',
      expectedOrigin: discoveryEndpointOrigin,
    });

  const apiSecurityMiddleware: express.RequestHandler = (req, res, next) => {
    const normalizedPath = req.path.toLowerCase();
    if (normalizedPath !== '/api' && !normalizedPath.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-store');
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    if (!isBearerNativeCallbackRoute(req)) {
      if (countRawHeaderOccurrences(req.rawHeaders, LOCAL_API_TOKEN_HEADER_LOWER) > 1) {
        return res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
      }
      const headerToken = req.headers[LOCAL_API_TOKEN_HEADER_LOWER];
      const validHeaderToken = isValidLocalApiToken(headerToken, localApiToken);
      const validDownloadCookieToken = !validHeaderToken && isBrowserNavigableDownloadRoute(req) &&
        isValidLocalApiToken(getCookie(req, LOCAL_API_TOKEN_COOKIE), localApiToken);
      if (!validHeaderToken && !validDownloadCookieToken) {
        return res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
      }
    }
    return next();
  };

  return {
    localApiToken,
    discoveryEndpointOrigin,
    resolveExpectedOrigin,
    isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest,
    isSupportedDownloadRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
    apiSecurityMiddleware,
  };
}
