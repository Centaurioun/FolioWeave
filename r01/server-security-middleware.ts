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
import {
  getCookie,
  LOCAL_SERVER_HOST,
  type ApiRouteMethod,
  type RegisterApiRouteFn,
  type RegisteredApiRoute,
} from './server-context.ts';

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
    const normalizedPath = req.path.toLowerCase();
    if (normalizedPath.startsWith('/api/native-discovery/') || normalizedPath === '/api/local-identity/status') {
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

export function createApiRouteRegistrar(
  app: express.Express,
  serverReadOnly: boolean,
): {
  registerRoute: RegisterApiRouteFn;
  registeredRoutes: RegisteredApiRoute[];
} {
  const registeredRoutes: RegisteredApiRoute[] = [];
  const registerRoute: RegisterApiRouteFn = (
    method: ApiRouteMethod,
    routePath: string,
    options: { readOnly: boolean },
    ...handlers: express.RequestHandler[]
  ) => {
    registeredRoutes.push({
      method: method.toUpperCase() as Uppercase<ApiRouteMethod>,
      path: routePath,
      readOnly: options.readOnly,
    });
    if (serverReadOnly && !options.readOnly) {
      app[method](routePath, (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
      });
      return;
    }
    app[method](routePath, ...handlers);
  };
  return { registerRoute, registeredRoutes };
}

export function createReadOnlyUnmatchedApiFallback(): express.RequestHandler {
  return (req, res, next) => {
    if (!isApiRequestPath(req)) return next();
    res.setHeader('Cache-Control', 'no-store');
    return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
  };
}

function hasPayloadTooLargeStatus(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 413;
}

export function createApiErrorHandler(): express.ErrorRequestHandler {
  return (error, req, res, next) => {
    if (!isApiRequestPath(req)) return next(error);
    if (res.headersSent) return;
    res.setHeader('Cache-Control', 'no-store');
    if (isProjectWriterAuthorityError(error)) {
      return res.status(503).json({ error: error.message });
    }
    const statusCode = hasPayloadTooLargeStatus(error) ? 413 : 400;
    const code = statusCode === 413 ? 'API_REQUEST_TOO_LARGE' : 'API_REQUEST_INVALID';
    return res.status(statusCode).json({ error: code });
  };
}
