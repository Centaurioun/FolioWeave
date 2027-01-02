import type express from 'express';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from '../src/server/request-origin.ts';
import {
  countRawHeaderOccurrences,
  isValidLocalApiToken,
  LOCAL_API_TOKEN_COOKIE,
  LOCAL_API_TOKEN_HEADER_LOWER,
} from '../src/server/local-api-token.ts';
import type { LocalPairing } from '../src/server/local-pairing.ts';
import { isProjectWriterAuthorityError, withProjectWriterOperation } from '../src/server/writer-authority.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import { getCookie, LOCAL_SERVER_HOST } from './server-context.ts';

export const READ_ONLY_API_ROUTES: ReadonlyArray<[string, RegExp]> = [
  ['GET', /^\/api\/health$/],
  ['GET', /^\/api\/composition-profiles$/],
  ['GET', /^\/api\/projects$/],
  ['GET', /^\/api\/projects\/[^/]+$/],
  ['GET', /^\/api\/files\/[^/]+\/inspection$/],
  ['GET', /^\/api\/files\/[^/]+\/articles$/],
  ['GET', /^\/api\/files\/[^/]+\/download$/],
  ['GET', /^\/api\/artifacts\/[^/]+\/download$/],
  ['GET', /^\/api\/compositions\/[^/]+$/],
  ['GET', /^\/api\/issue-plans\/[^/]+$/],
  ['GET', /^\/api\/issue-plans\/[^/]+\/export$/],
  ['GET', /^\/api\/render-jobs$/],
  ['GET', /^\/api\/local-identity\/status$/],
  ['GET', /^\/api\/native-discovery\/operator-status$/],
  ['GET', /^\/api\/native-discovery\/sessions$/],
  ['GET', /^\/api\/native-discovery\/sessions\/[^/]+$/],
  ['GET', /^\/api\/native-channel\/sessions\/[^/]+$/],
  ['GET', /^\/api\/ai\/disclosure$/],
];

function assertValidServerPort(port: number | undefined): void {
  if (port === undefined) return;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Server port must be an integer between 1 and 65535');
  }
}

function resolveConfiguredDiscoveryOrigin(nativeDiscoveryEndpointOrigin: string | undefined): string | undefined {
  if (nativeDiscoveryEndpointOrigin === undefined) return undefined;
  const parsed = parseCanonicalLoopbackOrigin(nativeDiscoveryEndpointOrigin);
  if (!parsed) throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
  return parsed.origin;
}

function resolveDiscoveryOriginConfig(options: {
  port?: number;
  nativeDiscoveryEndpointOrigin?: string;
}): { configuredLoopbackOrigin: string | undefined; discoveryEndpointOrigin: string } {
  assertValidServerPort(options.port);
  const discoveryOrigin = resolveConfiguredDiscoveryOrigin(options.nativeDiscoveryEndpointOrigin);
  const explicitPortOrigin = options.port !== undefined ? `http://${LOCAL_SERVER_HOST}:${options.port}` : undefined;
  const configuredLoopbackOrigin = discoveryOrigin ?? explicitPortOrigin;
  return {
    configuredLoopbackOrigin,
    discoveryEndpointOrigin: configuredLoopbackOrigin ?? 'http://127.0.0.1:3000',
  };
}

function resolveSocketOrigin(req: express.Request): string | undefined {
  const socketPort = req.socket?.localPort;
  if (typeof socketPort !== 'number' || !Number.isInteger(socketPort)) return undefined;
  if (socketPort < 1 || socketPort > 65_535) return undefined;
  return `http://${LOCAL_SERVER_HOST}:${socketPort}`;
}

export function createLoopbackOriginGuards(options: {
  port?: number;
  nativeDiscoveryEndpointOrigin?: string;
}) {
  const { configuredLoopbackOrigin, discoveryEndpointOrigin } = resolveDiscoveryOriginConfig(options);

  const resolveExpectedOrigin = (req: express.Request): string | undefined => {
    if (configuredLoopbackOrigin) return configuredLoopbackOrigin;
    if (req.path.startsWith('/api/native-discovery/') || req.path === '/api/local-identity/status') {
      return discoveryEndpointOrigin;
    }
    return resolveSocketOrigin(req);
  };

  const guardWith = (
    policy: 'standard-api' | 'same-origin-browser' | 'source-download',
    requireHost?: boolean,
  ) => (req: express.Request): boolean => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return isSafeLocalLoopbackRequest(req, {
      policy,
      ...(requireHost ? { requireHost: true } : {}),
      ...(expectedOrigin ? { expectedOrigin } : {}),
    });
  };

  return {
    discoveryEndpointOrigin,
    resolveExpectedOrigin,
    isStandardLoopbackApiRequest: guardWith('standard-api', true),
    isSameOriginLoopbackBrowserRequest: guardWith('same-origin-browser'),
    isSupportedDownloadRequest: guardWith('source-download'),
    isDiscoveryRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, { policy: 'discovery-mutation', expectedOrigin: discoveryEndpointOrigin }),
    isDiscoveryStatusReadRequest: (req: express.Request): boolean =>
      isSafeLocalLoopbackRequest(req, { policy: 'discovery-status-read', expectedOrigin: discoveryEndpointOrigin }),
  };
}

function isBearerNativeCallbackRoute(req: express.Request): boolean {
  const normalized = req.path.toLowerCase();
  return (
    (normalized === '/api/native-channel/report' && req.method === 'POST') ||
    (normalized === '/api/native-discovery/report' && (req.method === 'POST' || req.method === 'OPTIONS'))
  );
}

function isHealthCheckReadRoute(req: express.Request): boolean {
  if (req.method !== 'GET') return false;
  const normalized = req.path.toLowerCase();
  return normalized === '/api/health' || normalized === '/api/health/';
}

function isBrowserNavigableDownloadRoute(req: express.Request): boolean {
  if (req.method !== 'GET') return false;
  return (
    /^\/api\/files\/[^/]+\/download$/i.test(req.path) ||
    /^\/api\/artifacts\/[^/]+\/download$/i.test(req.path) ||
    /^\/api\/issue-plans\/[^/]+\/export$/i.test(req.path)
  );
}

function canAutoPairBootSession(req: express.Request, bootSecret: string | undefined): boolean {
  if (!bootSecret) return false;
  const fetchSite = req.headers['sec-fetch-site'];
  return fetchSite === undefined || fetchSite === 'same-origin';
}

function hasAuthorizedCapability(
  req: express.Request,
  localApiToken: string,
): { authorized: boolean; validHeaderToken: boolean } {
  const headerToken = req.headers[LOCAL_API_TOKEN_HEADER_LOWER];
  const validHeaderToken = isValidLocalApiToken(headerToken, localApiToken);
  if (validHeaderToken) return { authorized: true, validHeaderToken: true };
  if (isHealthCheckReadRoute(req) && headerToken === undefined) {
    return { authorized: true, validHeaderToken: false };
  }
  const validCookie =
    isBrowserNavigableDownloadRoute(req) &&
    isValidLocalApiToken(getCookie(req, LOCAL_API_TOKEN_COOKIE), localApiToken);
  return { authorized: validCookie, validHeaderToken: false };
}

function attachAutoPairedSession(
  req: express.Request,
  res: express.Response,
  bootSecret: string | undefined,
  localPairing: LocalPairing,
): boolean {
  if (!canAutoPairBootSession(req, bootSecret)) return true;
  if (localPairing.authenticate(getCookie(req, 'folio_local_session'))) return true;
  const session = localPairing.pair(bootSecret!);
  if (!session) return false;
  res.locals.localSessionToken = session.sessionToken;
  res.cookie('folio_local_session', session.sessionToken, {
    httpOnly: true,
    sameSite: 'strict',
    path: '/api',
  });
  return true;
}

export function isApiRequestPath(req: express.Request): boolean {
  const normalizedPath = req.path.toLowerCase();
  return normalizedPath === '/api' || normalizedPath.startsWith('/api/');
}

function authorizeApiTokenOrHealth(
  req: express.Request,
  res: express.Response,
  deps: { localApiToken: string; bootSecret: string | undefined; localPairing: LocalPairing },
): boolean {
  if (countRawHeaderOccurrences(req.rawHeaders, LOCAL_API_TOKEN_HEADER_LOWER) > 1) {
    res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
    return false;
  }
  const { authorized, validHeaderToken } = hasAuthorizedCapability(req, deps.localApiToken);
  if (!authorized) {
    res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
    return false;
  }
  if (validHeaderToken && !attachAutoPairedSession(req, res, deps.bootSecret, deps.localPairing)) {
    res.status(503).json({ error: 'LOCAL_SESSION_UNAVAILABLE' });
    return false;
  }
  return true;
}

export function createApiAuthMiddleware(params: {
  localApiToken: string;
  bootSecret: string | undefined;
  localPairing: LocalPairing;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
}): express.RequestHandler {
  const { isStandardLoopbackApiRequest, ...tokenDeps } = params;
  return (req, res, next) => {
    if (!isApiRequestPath(req)) return next();
    res.setHeader('Cache-Control', 'no-store');
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    if (isBearerNativeCallbackRoute(req)) return next();
    if (!authorizeApiTokenOrHealth(req, res, tokenDeps)) return;
    return next();
  };
}

function isWrappableRouteArgs(
  method: string,
  args: unknown[],
  wrappedWriterHandlers: WeakSet<express.RequestHandler>,
): boolean {
  if (method === 'get' && args.length === 1) return false;
  if (args.length < 2) return false;
  const candidate = args[args.length - 1];
  return typeof candidate === 'function' && !wrappedWriterHandlers.has(candidate as express.RequestHandler);
}

function wrapRouteRegistrationMethod(
  app: express.Express,
  method: 'get' | 'post' | 'put' | 'patch' | 'delete' | 'options' | 'all',
  wrappedWriterHandlers: WeakSet<express.RequestHandler>,
  wrapWriterRoute: (handler: express.RequestHandler) => express.RequestHandler,
): void {
  const original = app[method].bind(app) as (...args: unknown[]) => express.Express;
  (app as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
    if (!isWrappableRouteArgs(method, args, wrappedWriterHandlers)) {
      return original(...args);
    }
    const lastIndex = args.length - 1;
    const wrappedArgs = [...args];
    wrappedArgs[lastIndex] = wrapWriterRoute(args[lastIndex] as express.RequestHandler);
    return original(...wrappedArgs);
  };
}

function createSingleWriterWrapper(
  repository: ProjectRepository,
  readOnly: boolean,
  wrappedWriterHandlers: WeakSet<express.RequestHandler>,
): (handler: express.RequestHandler) => express.RequestHandler {
  return (handler: express.RequestHandler): express.RequestHandler => {
    if (readOnly || wrappedWriterHandlers.has(handler)) return handler;
    const wrapped: express.RequestHandler = (req, res, next) => {
      void withProjectWriterOperation(repository, () => Promise.resolve(handler(req, res, next)))
        .catch((error: unknown) => {
          if (res.headersSent || res.destroyed) return;
          if (isProjectWriterAuthorityError(error)) {
            res.status(503).json({ error: error.message });
            return;
          }
          next(error);
        });
    };
    wrappedWriterHandlers.add(wrapped);
    return wrapped;
  };
}

export function installWriterRouteWrapper(
  app: express.Express,
  repository: ProjectRepository,
  readOnly: boolean,
): (handler: express.RequestHandler) => express.RequestHandler {
  const wrappedWriterHandlers = new WeakSet<express.RequestHandler>();
  const wrapWriterRoute = createSingleWriterWrapper(repository, readOnly, wrappedWriterHandlers);
  if (!readOnly) {
    const routeMethods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'all'] as const;
    for (const method of routeMethods) {
      wrapRouteRegistrationMethod(app, method, wrappedWriterHandlers, wrapWriterRoute);
    }
  }
  return wrapWriterRoute;
}

export function createReadOnlyApiGate(): express.RequestHandler {
  return (req, res, next) => {
    if (!isApiRequestPath(req)) return next();
    if (READ_ONLY_API_ROUTES.some(([method, route]) => req.method === method && route.test(req.path))) {
      return next();
    }
    return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
  };
}

const REQUEST_PARSE_ERROR_TYPES = new Set([
  'entity.parse.failed',
  'entity.verify.failed',
  'charset.unsupported',
  'encoding.unsupported',
  'request.aborted',
  'request.size.invalid',
  'stream.encoding.set',
]);

const SYSTEM_ERROR_PREFIX_PATTERN = /^(?:E[A-Z]{2,}|SQLITE_|ERR_)(?::|\s|$)/;
const DOMAIN_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,}(?:\s*\([A-Z][A-Z0-9_]{2,}\))?(?::|$)/;

export function isNodeErrnoException(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { errno?: unknown; syscall?: unknown; path?: unknown; code?: unknown };
  if (typeof record.errno === 'number' || typeof record.syscall === 'string' || typeof record.path === 'string') {
    return true;
  }
  return typeof record.code === 'string' && /^(?:E[A-Z]{2,}|SQLITE_|ERR_)/.test(record.code);
}

export function isKnownDomainValidationError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError ||
    error instanceof EvalError ||
    error instanceof URIError
  ) {
    return false;
  }
  if (isNodeErrnoException(error)) return false;
  if (SYSTEM_ERROR_PREFIX_PATTERN.test(error.message)) return false;
  return DOMAIN_ERROR_CODE_PATTERN.test(error.message);
}

function hasPayloadTooLargeStatus(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { status?: unknown; statusCode?: unknown; name?: unknown; code?: unknown };
  return (
    record.status === 413 ||
    record.statusCode === 413 ||
    (record.name === 'MulterError' && record.code === 'LIMIT_FILE_SIZE')
  );
}

function isMalformedRequestParseError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { type?: unknown; status?: unknown; statusCode?: unknown; name?: unknown };
  if (typeof record.type === 'string' && REQUEST_PARSE_ERROR_TYPES.has(record.type)) return true;
  if (record.name === 'MulterError') return true;
  if (error instanceof URIError) return true;
  const status =
    typeof record.status === 'number'
      ? record.status
      : typeof record.statusCode === 'number'
        ? record.statusCode
        : undefined;
  return status === 400 && error instanceof SyntaxError;
}

export function createApiErrorHandler(): express.ErrorRequestHandler {
  return (error, req, res, next) => {
    if (!isApiRequestPath(req)) return next(error);
    if (res.headersSent) return;
    res.setHeader('Cache-Control', 'no-store');
    if (isProjectWriterAuthorityError(error)) {
      return res.status(503).json({ error: error.message });
    }
    if (hasPayloadTooLargeStatus(error)) {
      return res.status(413).json({ error: 'API_REQUEST_TOO_LARGE' });
    }
    if (isMalformedRequestParseError(error)) {
      return res.status(400).json({ error: 'API_REQUEST_INVALID' });
    }
    return res.status(500).json({ error: 'API_INTERNAL_ERROR' });
  };
}
export function createCanonicalApiPathMiddleware(): express.RequestHandler {
  return (req, res, next) => {
    if (!isApiRequestPath(req)) return next();
    if (req.path !== '/api' && !req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({ error: 'API_PATH_CASE_INVALID' });
    }
    return next();
  };
}
