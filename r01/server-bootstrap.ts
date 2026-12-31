import path from 'node:path';
import type express from 'express';
import type { ProjectRepository } from '../src/server/repository.ts';
import type { LocalArtifactStore } from '../src/server/artifact-store.ts';
import {
  assertArtifactStoreWriterFenceBinding,
  bindArtifactStoreWriterFence,
} from '../src/server/artifact-store.ts';
import type { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  assertNativeJobStoreWriterFenceBinding,
  bindNativeJobStoreWriterFence,
} from '../src/server/native-job-store.ts';
import type { LocalApprovalStore } from '../src/server/approval-store.ts';
import {
  assertApprovalStoreWriterFenceBinding,
  bindApprovalStoreWriterFence,
} from '../src/server/approval-store.ts';
import type { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import {
  assertApprovalClaimJournalWriterFenceBinding,
  bindApprovalClaimJournalWriterFence,
} from '../src/server/approval-claim-journal.ts';
import type { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import type { LocalPairing } from '../src/server/local-pairing.ts';
import { requireCurrentProfile } from '../src/server/production/profile-identity.ts';
import {
  assertProjectRepositoryWritable,
  isProjectRepositoryBound,
  isProjectWriterAuthorityError,
  withProjectWriterOperation,
  type ProjectWriterLease,
  type WriterFenceToken,
} from '../src/server/writer-authority.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from '../src/server/graceful-shutdown.ts';
import { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import { composeOverflowSafeV1 } from '../src/server/overflow-composition-profile.ts';
import { validateAndResolveCompiledArticle } from '../src/server/compiled-manuscript-composition.ts';
import { composeIdmlStoriesWithSessions } from '../packages/idml-core/src/composer/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { reconcileEditorialContent } from '../src/server/editorial-reconciliation.ts';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from '../src/server/request-origin.ts';
import {
  countRawHeaderOccurrences,
  generateLocalApiToken,
  isValidLocalApiToken,
  isWellFormedLocalApiToken,
  LOCAL_API_TOKEN_COOKIE,
  LOCAL_API_TOKEN_HEADER_LOWER,
} from '../src/server/local-api-token.ts';
import {
  getCookie,
  LOCAL_SERVER_HOST,
  type EnsureSourceArtifactForFileFn,
  type PersistCommittedSourceArtifactFn,
} from './server-context.ts';

const BROWSER_DOWNLOAD_PATTERNS: readonly RegExp[] = [
  /^\/api\/files\/[^/]+\/download$/i,
  /^\/api\/artifacts\/[^/]+\/download$/i,
  /^\/api\/issue-plans\/[^/]+\/export$/i,
];

export interface BoundPersistenceStores {
  jobStore: NativeJobStore;
  artifactStore: LocalArtifactStore;
  approvalStore: LocalApprovalStore;
  claimJournal: ApprovalClaimJournal;
}

export interface WritableServerStores extends BoundPersistenceStores {
  nativeDiscovery: NativeDiscoverySessionStore;
}

export function isValidPortNumber(port: number): boolean {
  if (!Number.isInteger(port)) return false;
  return port >= 1 && port <= 65_535;
}

export function parseEnvServerPort(rawPort: string | undefined): number {
  const port = rawPort ? Number(rawPort) : 3000;
  if (!isValidPortNumber(port)) {
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }
  return port;
}

export function assertServerRepositoryAccess(readOnly: boolean, repository: ProjectRepository): void {
  if (readOnly) {
    if (!repository.isReadOnly) {
      throw new Error('PROJECT_READ_ONLY_REPOSITORY_REQUIRED');
    }
    return;
  }
  if (!isProjectRepositoryBound(repository)) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
}

export function bindPersistenceStoreFences(
  stores: BoundPersistenceStores,
  writerFenceToken: WriterFenceToken | undefined,
): void {
  if (!writerFenceToken) return;
  // Validate every injected persistence dependency before mutating any instance's
  // binding. A late mismatch must not strand earlier stores on a partial setup.
  assertNativeJobStoreWriterFenceBinding(stores.jobStore, writerFenceToken);
  assertArtifactStoreWriterFenceBinding(stores.artifactStore, writerFenceToken);
  assertApprovalStoreWriterFenceBinding(stores.approvalStore, writerFenceToken);
  assertApprovalClaimJournalWriterFenceBinding(stores.claimJournal, writerFenceToken);
  bindNativeJobStoreWriterFence(stores.jobStore, writerFenceToken);
  bindArtifactStoreWriterFence(stores.artifactStore, writerFenceToken);
  bindApprovalStoreWriterFence(stores.approvalStore, writerFenceToken);
  bindApprovalClaimJournalWriterFence(stores.claimJournal, writerFenceToken);
}

export async function loadWritableServerStores(
  repository: ProjectRepository,
  stores: WritableServerStores,
): Promise<void> {
  await Promise.all([stores.artifactStore.load(), stores.jobStore.load()]);
  assertProjectRepositoryWritable(repository);
  await stores.jobStore.recover();
  assertProjectRepositoryWritable(repository);
  await stores.approvalStore.load();
  assertProjectRepositoryWritable(repository);
  await stores.claimJournal.load();
  assertProjectRepositoryWritable(repository);
  await stores.claimJournal.reconcileApprovalClaims({
    approvalStore: stores.approvalStore,
    jobStore: stores.jobStore,
  });
  assertProjectRepositoryWritable(repository);
  await stores.nativeDiscovery.load();
  assertProjectRepositoryWritable(repository);
}

function resolveCompositionArticle(
  repository: ProjectRepository,
  projectId: string,
  item: { articleId: string; docxFileId: string },
) {
  const rawSourceDocx = repository.getFile(item.docxFileId);
  const sourceDocx = rawSourceDocx?.projectId === projectId ? rawSourceDocx : undefined;
  const article = repository.getArticle(item.articleId);
  const sourceDocxBytes = repository.getFileBuffer(item.docxFileId);
  if (!sourceDocx || !article || !sourceDocxBytes) return undefined;
  return { article, sourceDocx, sourceDocxBytes };
}

function resolveCompositionRequest(
  repository: ProjectRepository,
  request: {
    projectId: string;
    idmlSourceFileId: string;
    planId: string;
    articles: ReadonlyArray<{ articleId: string; docxFileId: string }>;
  },
) {
  const project = repository.getProject(request.projectId);
  const rawSourceIdml = repository.getFile(request.idmlSourceFileId);
  const sourceIdml = rawSourceIdml?.projectId === request.projectId ? rawSourceIdml : undefined;
  const sourceIdmlBytes = repository.getFileBuffer(request.idmlSourceFileId);
  const plan = repository.getIssuePlan(request.planId);
  if (!project || !sourceIdml || !sourceIdmlBytes || !plan) return undefined;
  requireCurrentProfile(repository, plan);
  const articles = request.articles.map((item) => resolveCompositionArticle(repository, request.projectId, item));
  const resolvedArticles = articles.filter((item): item is NonNullable<typeof item> => item !== undefined);
  if (resolvedArticles.length !== articles.length) return undefined;
  return { project, sourceIdml, sourceIdmlBytes, articles: resolvedArticles, plan };
}

type IssueComposeParams = Parameters<ConstructorParameters<typeof IssueCompositionService>[0]['compose']>[0];
type IssueComposeResult = Awaited<ReturnType<ConstructorParameters<typeof IssueCompositionService>[0]['compose']>>;

async function composeOverflowSafeResult(params: IssueComposeParams): Promise<IssueComposeResult> {
  if (params.articles.length !== 1) throw new Error('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
  const first = params.articles[0]!;
  const result = await composeOverflowSafeV1({
    request: params.request,
    sourceIdmlBytes: params.sourceIdmlBytes,
    article: first.article,
    sourceDocxBytes: first.sourceDocxBytes,
  });
  return {
    bytes: result.buffer,
    warnings: result.warnings,
    overset: 'not-measured',
    nativeLayoutVerified: false,
    classification: 'structurally-composed',
    structuralValidationReport: result.structuralValidationReport,
    editorialReconciliation: result.editorialReconciliation,
    producerBinding: result.producerBinding,
    overflowLayoutJson: result.overflowLayoutJson,
  };
}

async function composeStandardIssueResult(params: IssueComposeParams): Promise<IssueComposeResult> {
  const resolvedCompiled = params.compiledArticles ?? await Promise.all(
    params.articles.map(({ article, sourceDocxBytes }, index) =>
      validateAndResolveCompiledArticle({
        article,
        sourceDocxBytes,
        requested: params.request.articles[index]!,
        capabilities: params.request.capabilities,
      }),
    ),
  );
  const replacements = resolvedCompiled.map((item) => ({
    storyId: item.targetStoryId,
    paragraphs: item.paragraphs,
  }));
  const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({
    source: params.sourceIdmlBytes,
    replacements,
  });
  const qc = await validateIssueCompositionOutput(params.sourceIdmlBytes, result.buffer, replacements, {
    sourceSession,
    outputSession,
  });
  return {
    bytes: result.buffer,
    warnings: result.warnings,
    overset: result.overset,
    nativeLayoutVerified: result.nativeLayoutVerified,
    classification: qc.status === 'passed' ? 'structurally-composed' : 'composition-incomplete',
    structuralValidationReport: qc,
    editorialReconciliation: reconcileEditorialContent(resolvedCompiled, outputSession),
  };
}

export function createIssueCompositionService(
  repository: ProjectRepository,
  artifactStore: LocalArtifactStore,
  jobStore: NativeJobStore,
  now?: () => number,
): IssueCompositionService {
  return new IssueCompositionService({
    repository: {
      resolve: (request) => resolveCompositionRequest(repository, request),
      findCompositionByRequestDigest: (projectId, requestDigest) =>
        repository.findCompositionByRequestDigest(projectId, requestDigest),
      findCompositionByJobId: (jobId) => repository.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => repository.saveIssueComposition(record),
    },
    artifacts: artifactStore,
    jobs: jobStore,
    compose: async (params) =>
      params.request.producer === 'overflow-safe-v1'
        ? composeOverflowSafeResult(params)
        : composeStandardIssueResult(params),
    now: now ? () => new Date(now()) : undefined,
  });
}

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
  const resolveExpectedOrigin = (req: express.Request): string | undefined => {
    if (configuredLoopbackOrigin) return configuredLoopbackOrigin;
    if (req.path.startsWith('/api/native-discovery/') || req.path === '/api/local-identity/status') {
      return discoveryEndpointOrigin;
    }
    return resolveSocketLoopbackOrigin(req);
  };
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

export function createWriterRouteWrapper(repository: ProjectRepository, readOnly: boolean) {
  const wrappedWriterHandlers = new WeakSet<express.RequestHandler>();
  const wrapWriterRoute = (handler: express.RequestHandler): express.RequestHandler => {
    if (readOnly || wrappedWriterHandlers.has(handler)) return handler;
    const wrapped: express.RequestHandler = (req, res, next) => {
      void withProjectWriterOperation(repository, async () => {
        await handler(req, res, next);
      }).catch((error: unknown) => {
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
  return { wrapWriterRoute, wrappedWriterHandlers };
}

export function installWriterRouteWrappers(
  app: express.Express,
  wrapWriterRoute: (handler: express.RequestHandler) => express.RequestHandler,
  wrappedWriterHandlers: WeakSet<express.RequestHandler>,
): void {
  const routeMethods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'all'] as const;
  for (const method of routeMethods) {
    const original = app[method].bind(app) as (...args: unknown[]) => express.Express;
    (app as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      if (method === 'get' && args.length === 1) return original(...args);
      const last = args.length >= 2 ? args[args.length - 1] : undefined;
      if (typeof last === 'function' && !wrappedWriterHandlers.has(last as express.RequestHandler)) {
        const wrappedArgs = [...args];
        wrappedArgs[args.length - 1] = wrapWriterRoute(last as express.RequestHandler);
        return original(...wrappedArgs);
      }
      return original(...args);
    };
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

export function installApiSecurityMiddleware(
  app: express.Express,
  config: {
    localApiToken: string;
    readOnly: boolean;
    readOnlyRoutes: ReadonlyArray<[string, RegExp]>;
    isStandardLoopbackApiRequest: (req: express.Request) => boolean;
    localPairing?: LocalPairing;
    bootSecret?: string;
  },
): void {
  app.use((req, res, next) => {
    const normalizedPath = req.path.toLowerCase();
    if (normalizedPath !== '/api' && !normalizedPath.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-store');
    if (!config.isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    if (!isBearerNativeCallbackRoute(req)) {
      const authKind = classifyLocalApiAuth(req, config.localApiToken);
      if (authKind === 'none') {
        return res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
      }
      // Only the local app with a current boot token can open a session.
      // Native callbacks and navigable downloads never mint identities.
      if (authKind === 'header' && !maybeMintAutomaticLocalSession(req, res, config.localPairing, config.bootSecret)) {
        return;
      }
    }
    return next();
  });
  if (config.readOnly) {
    app.use(createReadOnlyApiMiddleware(config.readOnlyRoutes));
  }
}

function getApiErrorStatusCode(error: unknown): 413 | 400 {
  if (typeof error !== 'object' || error === null || !('status' in error)) return 400;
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

function createPersistCommittedSourceArtifact(
  artifactStore: LocalArtifactStore,
  assertWritable: () => void,
): PersistCommittedSourceArtifactFn {
  return async (projectId, file, bytes) => {
    try {
      const existing = (await artifactStore.list()).find(
        (item) => item.kind === 'source' && item.projectId === projectId && item.sha256 === file.sha256 && item.sizeBytes === file.sizeBytes,
      );
      if (existing) {
        return { artifact: existing, artifactStorage: { status: 'stored', artifactId: existing.artifactId, alreadyPresent: true } };
      }
      assertWritable();
      const artifact = await artifactStore.putSource({ projectId, bytes });
      if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      return { artifact, artifactStorage: { status: 'stored', artifactId: artifact.artifactId, alreadyPresent: false } };
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      return { artifact: null, artifactStorage: { status: 'failed', retryable: !/poisoned/i.test(message), error: message } };
    }
  };
}

function createEnsureSourceArtifactForFile(
  repository: ProjectRepository,
  artifactStore: LocalArtifactStore,
  assertWritable: () => void,
): EnsureSourceArtifactForFileFn {
  return async (file) => {
    const existing = (await artifactStore.list()).find(
      (item) => item.kind === 'source' && item.projectId === file.projectId && item.sha256 === file.sha256,
    );
    if (existing) return existing;
    const bytes = repository.getFileBuffer(file.fileId);
    if (!bytes) throw new Error('SOURCE_ARTIFACT_NOT_FOUND');
    assertWritable();
    const created = await artifactStore.putSource({ projectId: file.projectId, bytes });
    if (created.sha256 !== file.sha256) throw new Error('SOURCE_ARTIFACT_IDENTITY_MISMATCH');
    return created;
  };
}

export function createSourceArtifactHelpers(
  repository: ProjectRepository,
  artifactStore: LocalArtifactStore,
  assertWritable: () => void,
): {
  persistCommittedSourceArtifact: PersistCommittedSourceArtifactFn;
  ensureSourceArtifactForFile: EnsureSourceArtifactForFileFn;
} {
  return {
    persistCommittedSourceArtifact: createPersistCommittedSourceArtifact(artifactStore, assertWritable),
    ensureSourceArtifactForFile: createEnsureSourceArtifactForFile(repository, artifactStore, assertWritable),
  };
}

export function registerServerShutdownHandlers(params: {
  listener: { listening: boolean; close(callback: (error?: Error) => void): unknown; once(event: 'close', cb: () => void): unknown };
  spa: { close: () => Promise<void> };
  lease: ProjectWriterLease;
  cleanupTokenFile: () => void;
  onShutdownStart?: () => void;
  beforeDrain?: () => void | Promise<void>;
}): void {
  const { listener, spa, lease, cleanupTokenFile, onShutdownStart, beforeDrain } = params;
  const cleanup = () => {
    cleanupTokenFile();
    lease.releaseSync();
  };
  let shutdownStarted = false;
  let shutdownKeepAlive: NodeJS.Timeout | undefined;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    onShutdownStart?.();
    shutdownKeepAlive = setInterval(() => {
      console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
    }, 30_000);
    void Promise.resolve(beforeDrain?.())
      .catch(() => undefined)
      .then(() => closeServerAndDrainWriter(listener, spa, lease, { beforeLeaseRelease: cleanupTokenFile }))
      .then(({ spaError }) => {
        if (shutdownKeepAlive) clearInterval(shutdownKeepAlive);
        if (spaError !== undefined) console.error('FolioWeave SPA shutdown reported an error after the writer lease drained.', spaError);
        process.removeListener('SIGTERM', handleSignal);
        process.removeListener('SIGINT', handleInterrupt);
        process.kill(process.pid, signal);
      }, (error) => {
        const phase = error instanceof ServerShutdownPhaseError ? error.phase : 'shutdown';
        console.error(`FolioWeave shutdown failed during ${phase}; process termination was withheld and writer authority was not confirmed released.`, error);
      });
  };
  const handleSignal = () => shutdown('SIGTERM');
  const handleInterrupt = () => shutdown('SIGINT');
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleInterrupt);
  listener.once('close', cleanupTokenFile);
  process.once('exit', cleanup);
}

export function resolveMaterializationWorkspace(dataRoot: string, configured?: string): string {
  return path.resolve(configured ?? path.join(dataRoot, 'native-materializations'));
}
