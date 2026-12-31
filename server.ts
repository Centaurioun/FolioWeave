import 'dotenv/config';
import { announceDraftWriter } from './src/server/agent-proposal-store.ts';
import { requireCurrentProfile } from './src/server/production/profile-identity.ts';
import path from 'node:path';
import os from 'node:os';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import express from 'express';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import type { suggestArticleArchetypeWithGemini } from './packages/ai-provider/src/index.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from './src/server/native-approval-key.ts';
import { ProjectRepository, projectRepository } from './src/server/repository.ts';
import { composeOverflowSafeV1 } from './src/server/overflow-composition-profile.ts';
import { LocalApprovalStore, assertApprovalStoreWriterFenceBinding, bindApprovalStoreWriterFence } from './src/server/approval-store.ts';
import {
  ApprovalClaimJournal,
  bindApprovalClaimJournalWriterFence,
  assertApprovalClaimJournalWriterFenceBinding,
} from './src/server/approval-claim-journal.ts';
import { LocalPairing } from './src/server/local-pairing.ts';
import { LocalArtifactStore, assertArtifactStoreWriterFenceBinding, bindArtifactStoreWriterFence } from './src/server/artifact-store.ts';
import { acquireProjectWriterLease, assertProjectRepositoryWritable, bindProjectRepository, getProjectWriterFenceToken, isProjectRepositoryBound, isProjectWriterAuthorityError, withProjectWriterOperation } from './src/server/writer-authority.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from './src/server/graceful-shutdown.ts';
import { NativeJobStore, assertNativeJobStoreWriterFenceBinding, bindNativeJobStoreWriterFence } from './src/server/native-job-store.ts';
import { NativeDerivativeMaterializer } from './src/server/native-derivative-materializer.ts';
import { NativeHostChannelService } from './src/server/native-channel-service.ts';
import { NativeDiscoverySessionStore } from './src/server/native-discovery-session.ts';
import { captureRawBodyText } from './src/server/strict-json-preflight.ts';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from './src/server/request-origin.ts';
import {
  buildLocalApiTokenCookieHeader,
  countRawHeaderOccurrences,
  generateLocalApiToken,
  injectLocalApiTokenIntoHtml,
  isValidLocalApiToken,
  isWellFormedLocalApiToken,
  LOCAL_API_TOKEN_COOKIE,
  LOCAL_API_TOKEN_HEADER_LOWER,
} from './src/server/local-api-token.ts';
import { IssueCompositionService } from './src/server/issue-composition-service.ts';
import { validateAndResolveCompiledArticle } from './src/server/compiled-manuscript-composition.ts';
import type { PreviewIssuePlanOptimizationOptions } from './src/server/issue-plan-optimizer-preview.ts';
import { composeIdmlStoriesWithSessions } from './packages/idml-core/src/composer/index.ts';
import { validateIssueCompositionOutput } from './src/server/issue-composition-qc.ts';
import { reconcileEditorialContent } from './src/server/editorial-reconciliation.ts';
import { AIConsentGrants } from './src/server/ai-consent.ts';
import { StoryFlowReviewService } from './src/server/story-flow-service.ts';
import { HostProposalLeaseManager, issueHostProposalLeaseIfEnabled } from './src/server/mcp/proposal-lease.ts';
import {
  getCookie,
  LOCAL_SERVER_HOST,
  type EnsureSourceArtifactForFileFn,
  type PersistCommittedSourceArtifactFn,
  type ServerRouteContext,
} from './r01/server-context.ts';
import {
  registerPostJsonNativeTransportRoutes,
  registerPreJsonNativeTransportRoutes,
} from './r01/native-transport-routes.ts';
import { registerWorkspaceRoutes } from './r01/workspace-routes.ts';
import { registerEditorialRoutes } from './r01/editorial-routes.ts';
import { registerExecutionAuthorityDomainRoutes } from './r01/execution-authority-domain-routes.ts';
import { registerOperationsRoutes } from './r01/operations-routes.ts';
import {
  registerAiDisclosureRoute,
  registerRenderAndAiRoutes,
} from './r01/render-and-ai-routes.ts';

const dryRunAdapter = new DryRunStructuralRendererAdapter();
const indesignAdapter = new AdobeInDesignUxpRendererAdapter();

export interface AppServerOptions {
  approvalStore?: LocalApprovalStore;
  claimJournal?: ApprovalClaimJournal;
  artifactStore?: LocalArtifactStore;
  jobStore?: NativeJobStore;
  pairingSecret?: string;
  automaticLocal?: boolean;
  approvalHmacKey?: string;
  materializationWorkspace?: string;
  dataRoot?: string;
  /** Existing, explicitly provisioned private authority directory. Never initialized by HTTP. */
  executionAuthorityRoot?: string;
  readinessSnapshotLookup?: typeof projectRepository.getWorkspaceSnapshot;
  projectRepository?: ProjectRepository;
  /** Explicitly construct only the documented read API; auxiliary stores stay unloaded. */
  readOnly?: boolean;
  now?: () => number;
  nativeDiscoveryEnabled?: boolean;
  /** Bound loopback port for host and discovery origin validation (defaults to 3000 in startServer). */
  port?: number;
  /** Optional explicit per-boot capability token (defaults to a random 256-bit token). */
  localApiToken?: string;
  /** Canonical loopback origin (`http://127.0.0.1:<port>`) matching the active listening port; defaults to `http://127.0.0.1:<port|3000>` when omitted. */
  nativeDiscoveryEndpointOrigin?: string;
  /** Test seam; never configured by production callers. */
  aiSuggestionProvider?: typeof suggestArticleArchetypeWithGemini;
  /** Test seam; never configured by production callers. */
  inspectIdmlForPreview?: PreviewIssuePlanOptimizationOptions['inspectIdml'];
}

function getDefaultDataRoot(): string {
  return path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
}

export function listenLocalOnly(app: express.Express, port: number, callback?: () => void) {
  return app.listen(port, LOCAL_SERVER_HOST, callback);
}

const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';

export function resolveApprovalStorePath(dataRoot: string, configuredPath?: string): string {
  const root = path.resolve(dataRoot);
  const restoreMarker = path.join(root, APPLICATION_RESTORE_STATE);
  try {
    const metadata = lstatSync(restoreMarker);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) throw new Error('Restored application authorization marker is unsafe');
    let marker: unknown;
    try { marker = JSON.parse(readFileSync(restoreMarker, 'utf8')); }
    catch { throw new Error('Restored application authorization marker is corrupt'); }
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw new Error('Restored application authorization marker is invalid');
    const value = marker as Record<string, unknown>;
    const keys = Object.keys(value).sort();
    if (keys.join('|') !== 'approvalStoreId|authorizationResetRequired|format|schemaVersion' || value.schemaVersion !== 1 ||
        value.format !== 'folioweave-restore-state-v1' || value.authorizationResetRequired !== true ||
        typeof value.approvalStoreId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.approvalStoreId)) {
      throw new Error('Restored application authorization marker is invalid');
    }
    // This persistent marker intentionally overrides external paths until an operator
    // explicitly clears it after choosing a fresh, reviewed approval store.
    return path.join(root, `approval-records-restored-${value.approvalStoreId}.json`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return path.resolve(configuredPath || path.join(root, 'approval-records-v1.json'));
}

function getDefaultApprovalStorePath(dataRoot = getDefaultDataRoot()): string {
  return resolveApprovalStorePath(dataRoot, process.env.FOLIOWEAVE_APPROVAL_STORE_PATH);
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

const BROWSER_NAVIGABLE_DOWNLOAD_PATTERNS: readonly RegExp[] = [
  /^\/api\/files\/[^/]+\/download$/i,
  /^\/api\/artifacts\/[^/]+\/download$/i,
  /^\/api\/issue-plans\/[^/]+\/export$/i,
];

function isBearerNativeCallbackRoute(req: express.Request): boolean {
  const pathLower = req.path.toLowerCase();
  if (pathLower === '/api/native-channel/report') return req.method === 'POST';
  if (pathLower === '/api/native-discovery/report') {
    return req.method === 'POST' || req.method === 'OPTIONS';
  }
  return false;
}

function isBrowserNavigableDownloadRoute(req: express.Request): boolean {
  if (req.method !== 'GET') return false;
  return BROWSER_NAVIGABLE_DOWNLOAD_PATTERNS.some((pattern) => pattern.test(req.path));
}

function validateRepositoryAccess(readOnly: boolean, repository: ProjectRepository): void {
  if (readOnly) {
    if (!repository.isReadOnly) throw new Error('PROJECT_READ_ONLY_REPOSITORY_REQUIRED');
    return;
  }
  if (!isProjectRepositoryBound(repository)) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
}

function assertValidServerPort(port: number | undefined): void {
  if (port === undefined) return;
  const inRange = port >= 1 && port <= 65_535;
  if (!Number.isInteger(port) || !inRange) {
    throw new Error('Server port must be an integer between 1 and 65535');
  }
}

function resolveValidatedLocalApiToken(providedToken: string | undefined): string {
  const localApiToken = providedToken ?? generateLocalApiToken();
  if (!isWellFormedLocalApiToken(localApiToken)) {
    throw new Error('localApiToken must be a high-entropy URL-safe capability token');
  }
  return localApiToken;
}

function resolveConfiguredLoopbackOrigin(options: AppServerOptions): string | undefined {
  if (options.nativeDiscoveryEndpointOrigin === undefined) {
    return options.port === undefined ? undefined : `http://${LOCAL_SERVER_HOST}:${options.port}`;
  }
  const parsedOrigin = parseCanonicalLoopbackOrigin(options.nativeDiscoveryEndpointOrigin);
  if (!parsedOrigin) {
    throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
  }
  return parsedOrigin.origin;
}

function resolveServerLoopbackConfig(options: AppServerOptions): {
  localApiToken: string;
  configuredLoopbackOrigin: string | undefined;
  discoveryEndpointOrigin: string;
} {
  assertValidServerPort(options.port);
  const localApiToken = resolveValidatedLocalApiToken(options.localApiToken);
  const configuredLoopbackOrigin = resolveConfiguredLoopbackOrigin(options);
  const discoveryEndpointOrigin = configuredLoopbackOrigin ?? 'http://127.0.0.1:3000';
  return { localApiToken, configuredLoopbackOrigin, discoveryEndpointOrigin };
}

function resolveAgentProposalsEnabled(config: {
  readOnly: boolean;
  pairingEnabled: boolean;
  automaticLocal: boolean;
}): boolean {
  if (config.readOnly || !config.pairingEnabled) return false;
  if (config.automaticLocal) return process.env.FOLIOWEAVE_AGENT_PROPOSALS !== '0';
  return process.env.FOLIOWEAVE_AGENT_PROPOSALS === '1';
}

export async function createAppServer(options: AppServerOptions = {}) {
  const repository = options.projectRepository ?? projectRepository;
  if (options.readOnly === true) return createAppServerWithRepository(options, repository);
  return withProjectWriterOperation(repository, () => createAppServerWithRepository(options, repository));
}

async function createAppServerWithRepository(options: AppServerOptions, repository: ProjectRepository) {
  const readOnly = options.readOnly === true;
  // Several auxiliary-store load/recovery paths can create or repair files. Fail
  // before any startup I/O unless this is the explicit project read-only mode or
  // this exact repository was bound by a live server lease.
  validateRepositoryAccess(readOnly, repository);
  const storyFlowReviewService = new StoryFlowReviewService(repository);
  const aiConsentGrants = new AIConsentGrants(options.now);
  const dataRoot = path.resolve(options.dataRoot ?? getDefaultDataRoot());
  const approvalHmacKey = readOnly ? undefined : await loadNativeApprovalKey({ envKey: options.approvalHmacKey, dataRoot });
  if (!readOnly) assertProjectRepositoryWritable(repository);
  await repository.ensureInitialized();
  if (!readOnly) assertProjectRepositoryWritable(repository);
  const writerFenceToken = readOnly ? undefined : getProjectWriterFenceToken(repository);
  const jobStore = options.jobStore ?? new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'), {
    ...(options.now ? { now: options.now } : {}),
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  const artifactStore = options.artifactStore ?? new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  const approvalStore = options.approvalStore ?? new LocalApprovalStore(getDefaultApprovalStorePath(dataRoot), {
    now: options.now,
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  const claimJournal = options.claimJournal ?? new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    ...(options.now ? { now: options.now } : {}),
    approvalStorePath: approvalStore.getStoragePath(),
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  // Validate every injected persistence dependency before mutating any instance's
  // binding. A late mismatch must not strand earlier stores on a partial setup.
  if (writerFenceToken) {
    assertNativeJobStoreWriterFenceBinding(jobStore, writerFenceToken);
    assertArtifactStoreWriterFenceBinding(artifactStore, writerFenceToken);
    assertApprovalStoreWriterFenceBinding(approvalStore, writerFenceToken);
    assertApprovalClaimJournalWriterFenceBinding(claimJournal, writerFenceToken);
    bindNativeJobStoreWriterFence(jobStore, writerFenceToken);
    bindArtifactStoreWriterFence(artifactStore, writerFenceToken);
    bindApprovalStoreWriterFence(approvalStore, writerFenceToken);
    bindApprovalClaimJournalWriterFence(claimJournal, writerFenceToken);
  }
  if (!readOnly) {
    await Promise.all([artifactStore.load(), jobStore.load()]);
    assertProjectRepositoryWritable(repository);
    await jobStore.recover();
    assertProjectRepositoryWritable(repository);
  }
  if (!readOnly) {
    await approvalStore.load();
    assertProjectRepositoryWritable(repository);
    await claimJournal.load();
    assertProjectRepositoryWritable(repository);
    await claimJournal.reconcileApprovalClaims({ approvalStore, jobStore });
    assertProjectRepositoryWritable(repository);
  }
  const automaticLocal = !readOnly && options.automaticLocal === true;
  const bootSecret = automaticLocal ? generateLocalApiToken() : undefined;
  const localPairing = new LocalPairing(bootSecret ?? options.pairingSecret ?? process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET, {
    now: options.now,
  });
  const materializationWorkspace = path.resolve(options.materializationWorkspace ?? path.join(dataRoot, 'native-materializations'));
  const materializer = new NativeDerivativeMaterializer(materializationWorkspace, artifactStore, jobStore, artifactStore);
  const nativeChannel = new NativeHostChannelService({
    artifacts: artifactStore,
    jobs: jobStore,
    lookupCurrent: async (projectId) => {
      const snapshot = (options.readinessSnapshotLookup ?? repository.getWorkspaceSnapshot.bind(repository))(projectId);
      return snapshot ? { project: snapshot.project, files: snapshot.files, plans: snapshot.issuePlans } : null;
    },
    materializationWorkspace,
    now: options.now,
  });
  const nativeDiscovery = new NativeDiscoverySessionStore(path.join(dataRoot, 'native-discovery-v1', 'journal.json'), {
    now: options.now,
    enabled: options.nativeDiscoveryEnabled ?? process.env.FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY === '1',
  });
  if (!readOnly) {
    await nativeDiscovery.load();
    assertProjectRepositoryWritable(repository);
  }
  const issueCompositionService = new IssueCompositionService({
    repository: {
      resolve: (request) => {
        const project = repository.getProject(request.projectId);
        const rawSourceIdml = repository.getFile(request.idmlSourceFileId);
        const sourceIdml = rawSourceIdml?.projectId === request.projectId ? rawSourceIdml : undefined;
        const sourceIdmlBytes = repository.getFileBuffer(request.idmlSourceFileId);
        const plan = repository.getIssuePlan(request.planId);
        if (!project || !sourceIdml || !sourceIdmlBytes || !plan) return undefined;
        requireCurrentProfile(repository, plan);
        const articles = request.articles.map((item) => {
          const rawSourceDocx = repository.getFile(item.docxFileId);
          const sourceDocx = rawSourceDocx?.projectId === request.projectId ? rawSourceDocx : undefined;
          const article = repository.getArticle(item.articleId);
          const sourceDocxBytes = repository.getFileBuffer(item.docxFileId);
          return sourceDocx && article && sourceDocxBytes ? { article, sourceDocx, sourceDocxBytes } : undefined;
        });
        const resolvedArticles = articles.filter((item): item is NonNullable<typeof item> => item !== undefined);
        if (resolvedArticles.length !== articles.length) return undefined;
        return { project, sourceIdml, sourceIdmlBytes, articles: resolvedArticles, plan };
      },
      findCompositionByRequestDigest: (projectId, requestDigest) => repository.findCompositionByRequestDigest(projectId, requestDigest),
      findCompositionByJobId: (jobId) => repository.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => repository.saveIssueComposition(record),
    },
    artifacts: artifactStore,
    jobs: jobStore,
    compose: async ({ request, sourceIdmlBytes, articles, compiledArticles }) => {
      if (request.producer === 'overflow-safe-v1') {
        if (articles.length !== 1) throw new Error('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
        const result = await composeOverflowSafeV1({ request, sourceIdmlBytes,
          article: articles[0]!.article, sourceDocxBytes: articles[0]!.sourceDocxBytes });
        return {
          bytes: result.buffer, warnings: result.warnings, overset: 'not-measured',
          nativeLayoutVerified: false, classification: 'structurally-composed',
          structuralValidationReport: result.structuralValidationReport,
          editorialReconciliation: result.editorialReconciliation,
          producerBinding: result.producerBinding, overflowLayoutJson: result.overflowLayoutJson,
        };
      }
      const resolvedCompiled = compiledArticles ?? await Promise.all(
        articles.map(({ article, sourceDocxBytes }, index) =>
          validateAndResolveCompiledArticle({
            article,
            sourceDocxBytes,
            requested: request.articles[index]!,
            capabilities: request.capabilities,
          }),
        ),
      );
      const replacements = resolvedCompiled.map((item) => ({
        storyId: item.targetStoryId,
        paragraphs: item.paragraphs,
      }));
      const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({ source: sourceIdmlBytes, replacements });
      const qc = await validateIssueCompositionOutput(sourceIdmlBytes, result.buffer, replacements, { sourceSession, outputSession });
      return {
        bytes: result.buffer, warnings: result.warnings, overset: result.overset,
        nativeLayoutVerified: result.nativeLayoutVerified, classification: qc.status === 'passed' ? 'structurally-composed' : 'composition-incomplete',
        structuralValidationReport: qc,
        editorialReconciliation: reconcileEditorialContent(resolvedCompiled, outputSession),
      };
    },
    now: options.now ? () => new Date(options.now!()) : undefined,
  });

  const { localApiToken, configuredLoopbackOrigin, discoveryEndpointOrigin } = resolveServerLoopbackConfig(options);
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

  const app = express();
  app.locals.localApiToken = localApiToken;
  app.locals.resolveExpectedOrigin = resolveExpectedOrigin;
  app.locals.readOnly = readOnly;
  app.locals.automaticLocal = automaticLocal;
  if (automaticLocal) app.get('/local-pairing', (_req,res) => res.redirect(303,'/'));
  const assertWritable = () => {
    if (!readOnly) assertProjectRepositoryWritable(repository);
  };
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
  if (!readOnly) {
    const routeMethods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'all'] as const;
    for (const method of routeMethods) {
      const original = app[method].bind(app) as (...args: unknown[]) => express.Express;
      (app as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        if (method === 'get' && args.length === 1) {
          return original(...args);
        }
        if (args.length >= 2) {
          const lastIndex = args.length - 1;
          const last = args[lastIndex];
          if (typeof last === 'function' && !wrappedWriterHandlers.has(last as express.RequestHandler)) {
            const wrappedArgs = [...args];
            wrappedArgs[lastIndex] = wrapWriterRoute(last as express.RequestHandler);
            return original(...wrappedArgs);
          }
        }
        return original(...args);
      };
    }
  }
  app.use((req, res, next) => {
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
      // Only the local app with a current boot token can open a session.
      // Native callbacks and navigable downloads never mint identities.
      if (bootSecret && validHeaderToken && req.headers['sec-fetch-site'] === 'same-origin' &&
          !localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
        const session = localPairing.pair(bootSecret);
        if (!session) return res.status(503).json({error:'LOCAL_SESSION_UNAVAILABLE'});
        res.locals.localSessionToken = session.sessionToken;
        res.cookie('folio_local_session',session.sessionToken,{httpOnly:true,sameSite:'strict',path:'/api'});
      }
    }
    return next();
  });
  if (readOnly) {
    app.use((req, res, next) => {
      if (!req.path.startsWith('/api/')) return next();
      if (READ_ONLY_API_ROUTES.some(([method, route]) => req.method === method && route.test(req.path))) return next();
      return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
    });
  }

  const persistCommittedSourceArtifact: PersistCommittedSourceArtifactFn = async (
    projectId,
    file,
    bytes,
  ) => {
    try {
      const existing = (await artifactStore.list()).find(
        (item) =>
          item.kind === 'source' &&
          item.projectId === projectId &&
          item.sha256 === file.sha256 &&
          item.sizeBytes === file.sizeBytes
      );
      if (existing) {
        return {
          artifact: existing,
          artifactStorage: {
            status: 'stored',
            artifactId: existing.artifactId,
            alreadyPresent: true,
          },
        };
      }
      assertWritable();
      const artifact = await artifactStore.putSource({ projectId, bytes });
      if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      return {
        artifact,
        artifactStorage: {
          status: 'stored',
          artifactId: artifact.artifactId,
          alreadyPresent: false,
        },
      };
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      return {
        artifact: null,
        artifactStorage: {
          status: 'failed',
          retryable: !/poisoned/i.test(message),
          error: message,
        },
      };
    }
  };

  const ensureSourceArtifactForFile: EnsureSourceArtifactForFileFn = async (file) => {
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

  const executionAuthorityRoot = path.resolve(options.executionAuthorityRoot ?? path.join(dataRoot, 'execution-authority-v1'));
  const agentProposalsEnabled = resolveAgentProposalsEnabled({
    readOnly,
    pairingEnabled: localPairing.enabled,
    automaticLocal,
  });
  app.locals.proposalLeaseManager = await issueHostProposalLeaseIfEnabled({ enabled: agentProposalsEnabled, dataRoot, now: options.now });

  const routeContext: ServerRouteContext = {
    app,
    repository,
    artifactStore,
    jobStore,
    approvalStore,
    claimJournal,
    localPairing,
    materializer,
    nativeChannel,
    nativeDiscovery,
    storyFlowReviewService,
    aiConsentGrants,
    issueCompositionService,
    dryRunAdapter,
    indesignAdapter,
    dataRoot,
    executionAuthorityRoot,
    approvalHmacKey,
    writerFenceToken,
    readOnly,
    agentProposalsEnabled,
    discoveryEndpointOrigin,
    options,
    assertWritable,
    wrapWriterRoute,
    persistCommittedSourceArtifact,
    ensureSourceArtifactForFile,
    isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest,
    isSupportedDownloadRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  };

  registerPreJsonNativeTransportRoutes(routeContext);
  app.use(express.json({
    limit: '5mb',
    verify: captureRawBodyText,
  }));
  registerAiDisclosureRoute(routeContext);
  registerPostJsonNativeTransportRoutes(routeContext);
  registerWorkspaceRoutes(routeContext);
  registerEditorialRoutes(routeContext);
  registerExecutionAuthorityDomainRoutes(routeContext);
  registerOperationsRoutes(routeContext);
  registerRenderAndAiRoutes(routeContext);

  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path !== '/api' && !req.path.startsWith('/api/')) return next(error);
    if (res.headersSent) return;
    res.setHeader('Cache-Control', 'no-store');
    if (isProjectWriterAuthorityError(error)) {
      return res.status(503).json({ error: error.message });
    }
    const statusCode = typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 413 ? 413 : 400;
    return res.status(statusCode).json({ error: statusCode === 413 ? 'API_REQUEST_TOO_LARGE' : 'API_REQUEST_INVALID' });
  });
  return app;
}

export async function attachSpaFrontend(
  app: express.Express,
  options: {
    mode: 'vite' | 'static';
    distPath?: string;
    indexHtmlPath?: string;
    hmr?: boolean;
    createViteServer?: typeof import('vite').createServer;
  },
): Promise<{ close: () => Promise<void> }> {
  const localApiToken = app.locals.localApiToken as string | undefined;
  if (!isWellFormedLocalApiToken(localApiToken)) {
    throw new Error('App server is missing a valid per-boot local API capability token');
  }
  const resolveExpectedOrigin = app.locals.resolveExpectedOrigin as ((req: express.Request) => string | undefined) | undefined;
  const sendInjectedHtml = (req: express.Request, res: express.Response, html: string) => {
    res.setHeader('Cache-Control', 'no-store');
    const expectedOrigin = resolveExpectedOrigin?.(req);
    if (!isSafeLocalLoopbackRequest(req, {
      policy: 'standard-api',
      requireHost: true,
      ...(expectedOrigin ? { expectedOrigin } : {}),
    })) {
      return res.status(403).type('text/plain').send('SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');
    }
    res.setHeader('Set-Cookie', buildLocalApiTokenCookieHeader(localApiToken));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(injectLocalApiTokenIntoHtml(html, localApiToken));
  };

  if (options.mode === 'vite') {
    const createViteServer = options.createViteServer ?? (await import('vite')).createServer;
    const vite = await createViteServer({
      server: { middlewareMode: true, ...(options.hmr === false ? { hmr: false } : {}) },
      appType: 'custom',
    });
    app.use(vite.middlewares);
    const indexPath = path.resolve(options.indexHtmlPath ?? path.join(process.cwd(), 'index.html'));
    app.get('*', async (req, res, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) return next();
      try {
        const rawHtml = await readFile(indexPath, 'utf8');
        const transformed = await vite.transformIndexHtml(req.originalUrl, rawHtml);
        return sendInjectedHtml(req, res, transformed);
      } catch (error) {
        return next(error);
      }
    });
    return { close: () => vite.close() };
  }

  const distPath = path.resolve(options.distPath ?? path.join(process.cwd(), 'dist'));
  const indexPath = path.join(distPath, 'index.html');
  app.use(express.static(distPath, { index: false }));
  app.get('*', async (req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) return next();
    try {
      const rawHtml = await readFile(indexPath, 'utf8');
      return sendInjectedHtml(req, res, rawHtml);
    } catch (error) {
      return next(error);
    }
  });
  return { close: async () => {} };
}

async function startServer() {
  const dataRoot = getDefaultDataRoot();
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
  bindProjectRepository(lease, repository);
  let approvalKey: string | undefined;
  const tokenFilePath = path.join(dataRoot, 'local-api-token');
  let proposalLeaseManager: HostProposalLeaseManager | undefined;
  const cleanupTokenFile = () => {
    proposalLeaseManager?.revoke();
    try { unlinkSync(tokenFilePath); } catch { /* ignore if already removed */ }
  };
  try {
    approvalKey = await loadNativeApprovalKey({ dataRoot });
    if (approvalKey && process.env.FOLIOWEAVE_LEGACY_EXPORT_APPROVAL_HMAC_KEY_ENV === '1') {
      process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    }
    const port = process.env.PORT ? Number(process.env.PORT) : 3000;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid PORT value: ${process.env.PORT}`);
    }
    const app = await createAppServer({
      dataRoot,
      projectRepository: repository,
      automaticLocal: process.env.FOLIOWEAVE_LOCAL_MODE !== 'manual' && !process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET,
      port,
      ...(approvalKey ? { approvalHmacKey: approvalKey } : {}),
    });
    proposalLeaseManager = app.locals.proposalLeaseManager as HostProposalLeaseManager | undefined;
    const localApiToken = app.locals.localApiToken as string;
    await writeFile(tokenFilePath, `${localApiToken}\n`, { mode: 0o600 });

    let spa: { close: () => Promise<void> };
    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      spa = await attachSpaFrontend(app, {
        mode: 'vite',
        createViteServer,
      });
    } else {
      spa = await attachSpaFrontend(app, {
        mode: 'static',
        distPath: path.resolve(process.cwd(), 'dist'),
      });
    }

    const removeAnnouncement = app.locals.startLocalQueue ? await announceDraftWriter(dataRoot) : undefined;
    const listener = listenLocalOnly(app, port, () => {
      app.locals.startLocalQueue?.();
      console.log(`FolioWeave Studio server running on http://127.0.0.1:${port}`);
    });
    const cleanup = () => {
      cleanupTokenFile();
      lease.releaseSync();
    };
    let shutdownStarted = false;
    let shutdownKeepAlive: NodeJS.Timeout | undefined;
    const shutdown = (signal: NodeJS.Signals) => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      app.locals.stopLocalQueue?.();
      shutdownKeepAlive = setInterval(() => {
        console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
      }, 30_000);
      void Promise.resolve(removeAnnouncement?.()).catch(()=>undefined).then(()=>closeServerAndDrainWriter(listener, spa, lease)).then(({ spaError }) => {
        if (shutdownKeepAlive) clearInterval(shutdownKeepAlive);
        cleanupTokenFile();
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
  } catch (error) {
    cleanupTokenFile();
    lease.releaseSync();
    throw error;
  }
}

export { initializeNativeApprovalKey };

// Only start HTTP listener when executed as entry point
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));
if (isMain) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
