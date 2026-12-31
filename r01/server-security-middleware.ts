import type express from 'express';
import type { ProjectRepository } from '../src/server/repository.ts';
import type { LocalPairing } from '../src/server/local-pairing.ts';
import {
  isProjectWriterAuthorityError,
  withProjectWriterOperation,
} from '../src/server/writer-authority.ts';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from '../src/server/request-origin.ts';
import {
  countRawHeaderOccurrences,
  generateLocalApiToken,
  isValidLocalApiToken,
  isWellFormedLocalApiToken,
  LOCAL_API_TOKEN_COOKIE,
  LOCAL_API_TOKEN_HEADER_LOWER,
} from '../src/server/local-api-token.ts';
import { getCookie, LOCAL_SERVER_HOST } from './server-context.ts';
import { isValidPortNumber } from './server-bootstrap.ts';

const BROWSER_DOWNLOAD_PATTERNS: readonly RegExp[] = [
  /^\/api\/files\/[^/]+\/download$/i,
  /^\/api\/artifacts\/[^/]+\/download$/i,
  /^\/api\/issue-plans\/[^/]+\/export$/i,
];

function isBearerNativeCallbackRoute(req: express.Request): boolean {
  const lowerPath = req.path.toLowerCase();
  if (lowerPath === '/api/native-channel/report') return req.method === 'POST';
  if (lowerPath === '/api/native-discovery/report') {
    return req.method === 'POST' || req.method === 'OPTIONS';
  }
  return false;
}

function isBrowserNavigableDownloadRoute(req: express.Request): boolean {
  if (req.method !== 'GET') return false;
  return BROWSER_DOWNLOAD_PATTERNS.some((pattern) => pattern.test(req.path));
}

function resolveConfiguredLoopbackOrigin(options: {
  port?: number;
  nativeDiscoveryEndpointOrigin?: string;
}): string | undefined {
  if (options.port !== undefined && !isValidPortNumber(options.port)) {
    throw new Error('Server port must be an integer between 1 and 65535');
  }
  if (options.nativeDiscoveryEndpointOrigin !== undefined) {
    const parsed = parseCanonicalLoopbackOrigin(options.nativeDiscoveryEndpointOrigin);
    if (!parsed) {
      throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
    }
    return parsed.origin;
  }
  return options.port !== undefined ? `http://${LOCAL_SERVER_HOST}:${options.port}` : undefined;
}

function resolveSocketLoopbackOrigin(req: express.Request): string | undefined {
  const socketPort = req.socket?.localPort;
  if (typeof socketPort !== 'number' || !isValidPortNumber(socketPort)) return undefined;
  return `http://${LOCAL_SERVER_HOST}:${socketPort}`;
}

function createExpectedOriginResolver(
  configuredLoopbackOrigin: string | undefined,
  discoveryEndpointOrigin: string,
): (req: express.Request) => string | undefined {
  return (req) => {
    if (configuredLoopbackOrigin) return configuredLoopbackOrigin;
    if (req.path.startsWith('/api/native-discovery/')) return discoveryEndpointOrigin;
    if (req.path === '/api/local-identity/status') return discoveryEndpointOrigin;
    return resolveSocketLoopbackOrigin(req);
  };
}

export function createLoopbackRequestGuards(options: {
  port?: number;
  localApiToken?: string;
  nativeDiscoveryEndpointOrigin?: string;
}) {
  const configuredLoopbackOrigin = resolveConfiguredLoopbackOrigin(options);
  const localApiToken = options.localApiToken ?? generateLocalApiToken();
  if (!isWellFormedLocalApiToken(localApiToken)) {
    throw new Error('localApiToken must be a high-entropy URL-safe capability token');
  }
  const discoveryEndpointOrigin = configuredLoopbackOrigin ?? 'http://127.0.0.1:3000';
  const resolveExpectedOrigin = createExpectedOriginResolver(configuredLoopbackOrigin, discoveryEndpointOrigin);
  const withExpectedOrigin = (req: express.Request) => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return expectedOrigin ? { expectedOrigin } : {};
  };
  return {
    localApiToken,
    discoveryEndpointOrigin,
    resolveExpectedOrigin,
    isStandardLoopbackApiRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, { policy: 'standard-api', requireHost: true, ...withExpectedOrigin(req) }),
    isSameOriginLoopbackBrowserRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, { policy: 'same-origin-browser', ...withExpectedOrigin(req) }),
    isSupportedDownloadRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, { policy: 'source-download', ...withExpectedOrigin(req) }),
    isDiscoveryRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, { policy: 'discovery-mutation', expectedOrigin: discoveryEndpointOrigin }),
    isDiscoveryStatusReadRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, { policy: 'discovery-status-read', expectedOrigin: discoveryEndpointOrigin }),
  };
}

function handleWriterRouteError(error: unknown, res: express.Response, next: express.NextFunction): void {
  if (res.headersSent || res.destroyed) return;
  if (isProjectWriterAuthorityError(error)) {
    res.status(503).json({ error: error.message });
    return;
  }
  next(error);
}

export function createWriterRouteWrapper(repository: ProjectRepository, readOnly: boolean) {
  const wrappedWriterHandlers = new WeakSet<express.RequestHandler>();
  const wrapWriterRoute = (handler: express.RequestHandler): express.RequestHandler => {
    if (readOnly || wrappedWriterHandlers.has(handler)) return handler;
    const wrapped: express.RequestHandler = (req, res, next) => {
      void withProjectWriterOperation(repository, async () => {
        await handler(req, res, next);
      }).catch((error: unknown) => handleWriterRouteError(error, res, next));
    };
    wrappedWriterHandlers.add(wrapped);
    return wrapped;
  };
  return { wrapWriterRoute, wrappedWriterHandlers };
}

function wrapAppRouteMethod(
  method: string,
  original: (...args: unknown[]) => express.Express,
  wrapWriterRoute: (handler: express.RequestHandler) => express.RequestHandler,
  wrappedWriterHandlers: WeakSet<express.RequestHandler>,
): (...args: unknown[]) => express.Express {
  return (...args: unknown[]) => {
    if (method === 'get' && args.length === 1) return original(...args);
    if (args.length < 2) return original(...args);
    const last = args[args.length - 1];
    if (typeof last !== 'function') return original(...args);
    if (wrappedWriterHandlers.has(last as express.RequestHandler)) return original(...args);
    const wrappedArgs = [...args];
    wrappedArgs[args.length - 1] = wrapWriterRoute(last as express.RequestHandler);
    return original(...wrappedArgs);
  };
}

export function installWriterRouteWrappers(
  app: express.Express,
  wrapWriterRoute: (handler: express.RequestHandler) => express.RequestHandler,
  wrappedWriterHandlers: WeakSet<express.RequestHandler>,
): void {
  const routeMethods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'all'] as const;
  for (const method of routeMethods) {
    const original = app[method].bind(app) as (...args: unknown[]) => express.Express;
    (app as unknown as Record<string, unknown>)[method] = wrapAppRouteMethod(
      method,
      original,
      wrapWriterRoute,
      wrappedWriterHandlers,
    );
  }
}

type LocalApiAuthKind = 'header' | 'download-cookie' | 'none';

function classifyLocalApiAuth(req: express.Request, localApiToken: string): LocalApiAuthKind {
  if (countRawHeaderOccurrences(req.rawHeaders, LOCAL_API_TOKEN_HEADER_LOWER) > 1) return 'none';
  if (isValidLocalApiToken(req.headers[LOCAL_API_TOKEN_HEADER_LOWER], localApiToken)) return 'header';
  if (!isBrowserNavigableDownloadRoute(req)) return 'none';
  return isValidLocalApiToken(getCookie(req, LOCAL_API_TOKEN_COOKIE), localApiToken) ? 'download-cookie' : 'none';
}

function maybeMintAutomaticLocalSession(
  req: express.Request,
  res: express.Response,
  localPairing: LocalPairing | undefined,
  bootSecret: string | undefined,
): boolean {
  if (!bootSecret || !localPairing) return true;
  if (req.headers['sec-fetch-site'] !== 'same-origin') return true;
  if (localPairing.authenticate(getCookie(req, 'folio_local_session'))) return true;
  const session = localPairing.pair(bootSecret);
  if (!session) {
    res.status(503).json({ error: 'LOCAL_SESSION_UNAVAILABLE' });
    return false;
  }
  res.locals.localSessionToken = session.sessionToken;
  res.cookie('folio_local_session', session.sessionToken, { httpOnly: true, sameSite: 'strict', path: '/api' });
  return true;
}

function createReadOnlyApiMiddleware(
  readOnlyRoutes: ReadonlyArray<[string, RegExp]>,
): express.RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    const allowed = readOnlyRoutes.some(([method, route]) => req.method === method && route.test(req.path));
    if (allowed) return next();
    return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
  };
}

function isApiRequestPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (lower === '/api') return true;
  return lower.startsWith('/api/');
}

interface ApiSecurityConfig {
  localApiToken: string;
  readOnly: boolean;
  readOnlyRoutes: ReadonlyArray<[string, RegExp]>;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
  localPairing?: LocalPairing;
  bootSecret?: string;
}

function authorizeLocalApiRequest(
  req: express.Request,
  res: express.Response,
  config: ApiSecurityConfig,
): boolean {
  if (!config.isStandardLoopbackApiRequest(req)) {
    res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    return false;
  }
  if (isBearerNativeCallbackRoute(req)) return true;
  const authKind = classifyLocalApiAuth(req, config.localApiToken);
  if (authKind === 'none') {
    res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
    return false;
  }
  // Only the local app with a current boot token can open a session.
  // Native callbacks and navigable downloads never mint identities.
  if (authKind !== 'header') return true;
  return maybeMintAutomaticLocalSession(req, res, config.localPairing, config.bootSecret);
}

export function installApiSecurityMiddleware(app: express.Express, config: ApiSecurityConfig): void {
  app.use((req, res, next) => {
    if (!isApiRequestPath(req.path)) return next();
    res.setHeader('Cache-Control', 'no-store');
    if (!authorizeLocalApiRequest(req, res, config)) return;
    return next();
  });
  if (config.readOnly) {
    app.use(createReadOnlyApiMiddleware(config.readOnlyRoutes));
  }
}

function getApiErrorStatusCode(error: unknown): 413 | 400 {
  if (typeof error !== 'object') return 400;
  if (error === null) return 400;
  if (!('status' in error)) return 400;
  return (error as { status?: unknown }).status === 413 ? 413 : 400;
}

export function installApiErrorMiddleware(app: express.Express): void {
  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path !== '/api' && !req.path.startsWith('/api/')) return next(error);
    if (res.headersSent) return;
    res.setHeader('Cache-Control', 'no-store');
    if (isProjectWriterAuthorityError(error)) {
      return res.status(503).json({ error: error.message });
    }
    const statusCode = getApiErrorStatusCode(error);
    return res.status(statusCode).json({ error: statusCode === 413 ? 'API_REQUEST_TOO_LARGE' : 'API_REQUEST_INVALID' });
  });
}
