import 'dotenv/config';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import express from 'express';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import type { suggestArticleArchetypeWithGemini } from './packages/ai-provider/src/index.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from './src/server/native-approval-key.ts';
import { announceDraftWriter } from './src/server/agent-proposal-store.ts';
import { ProjectRepository, projectRepository } from './src/server/repository.ts';
import type { LocalApprovalStore } from './src/server/approval-store.ts';
import type { ApprovalClaimJournal } from './src/server/approval-claim-journal.ts';
import { LocalPairing, resolveLocalExecutionMode, type LocalExecutionMode } from './src/server/local-pairing.ts';
import type { LocalArtifactStore } from './src/server/artifact-store.ts';
import {
  acquireProjectWriterLease,
  assertProjectRepositoryWritable,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  getProjectWriterLockIdentity,
  isProjectRepositoryBound,
  withProjectWriterOperation,
  type ProjectWriterLease,
} from './src/server/writer-authority.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from './src/server/graceful-shutdown.ts';
import type { NativeJobStore } from './src/server/native-job-store.ts';
import { NativeDerivativeMaterializer } from './src/server/native-derivative-materializer.ts';
import { NativeHostChannelService } from './src/server/native-channel-service.ts';
import { NativeDiscoverySessionStore } from './src/server/native-discovery-session.ts';
import { captureRawBodyText } from './src/server/strict-json-preflight.ts';
import { isSafeLocalLoopbackRequest } from './src/server/request-origin.ts';
import { isApiPath } from './src/server/api-request-path.ts';
import {
  buildLocalApiTokenCookieHeader,
  cleanupOwnedLocalApiTokenFileSync,
  generateLocalApiToken,
  injectLocalApiTokenIntoHtml,
  isWellFormedLocalApiToken,
  publishLocalApiTokenFile,
  type LocalApiTokenFileIdentity,
} from './src/server/local-api-token.ts';
import type { PreviewIssuePlanOptimizationOptions } from './src/server/issue-plan-optimizer-preview.ts';
import { AIConsentGrants } from './src/server/ai-consent.ts';
import { StoryFlowReviewService } from './src/server/story-flow-service.ts';
import { LOCAL_SERVER_HOST, type ServerRouteContext } from './r01/server-context.ts';
import {
  registerPostJsonNativeTransportRoutes,
  registerPreJsonNativeTransportRoutes,
} from './r01/native-transport-routes.ts';
import { registerWorkspaceRoutes } from './r01/workspace-routes.ts';
import { registerEditorialRoutes } from './r01/editorial-routes.ts';
import { registerExecutionAuthorityDomainRoutes } from './r01/execution-authority-domain-routes.ts';
import { registerOperationsRoutes } from './r01/operations-routes.ts';
import { registerAiDisclosureRoute, registerRenderAndAiRoutes } from './r01/render-and-ai-routes.ts';
import {
  createArtifactPersistenceHelpers,
  createServerCompositionService,
  getDefaultDataRoot,
  initializeAutoModeAuthority,
  initializeBoundServerStores,
  resolveApprovalStorePath,
  resolveDefaultExecutionAuthorityRoot,
} from './r01/server-startup-helpers.ts';
import {
  createApiAuthMiddleware,
  createApiErrorHandler,
  createLoopbackOriginGuards,
  createReadOnlyApiGate,
  installWriterRouteWrapper,
} from './r01/server-security-middleware.ts';

const dryRunAdapter = new DryRunStructuralRendererAdapter();
const indesignAdapter = new AdobeInDesignUxpRendererAdapter();

export interface AppServerOptions {
  approvalStore?: LocalApprovalStore;
  claimJournal?: ApprovalClaimJournal;
  artifactStore?: LocalArtifactStore;
  jobStore?: NativeJobStore;
  pairingSecret?: string;
  localMode?: LocalExecutionMode;
  automaticLocal?: boolean;
  approvalHmacKey?: string;
  materializationWorkspace?: string;
  dataRoot?: string;
  /** Existing, explicitly provisioned private authority directory in manual mode. */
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

export function listenLocalOnly(app: express.Express, port: number, callback?: () => void) {
  return app.listen(port, LOCAL_SERVER_HOST, callback);
}

export { initializeNativeApprovalKey, resolveApprovalStorePath };

export async function createAppServer(options: AppServerOptions = {}) {
  const repository = options.projectRepository ?? projectRepository;
  if (options.readOnly === true) return createAppServerWithRepository(options, repository);
  return withProjectWriterOperation(repository, () => createAppServerWithRepository(options, repository));
}

function assertRepositoryAccessMode(readOnly: boolean, repository: ProjectRepository): void {
  if (readOnly ? !repository.isReadOnly : !isProjectRepositoryBound(repository)) {
    throw new Error(readOnly
      ? 'PROJECT_READ_ONLY_REPOSITORY_REQUIRED'
      : 'PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
}

function resolveValidatedLocalApiToken(explicitToken?: string): string {
  const token = explicitToken ?? generateLocalApiToken();
  if (!isWellFormedLocalApiToken(token)) {
    throw new Error('localApiToken must be a high-entropy URL-safe capability token');
  }
  return token;
}

function resolveServerStartupConfig(options: AppServerOptions, readOnly: boolean) {
  const dataRoot = path.resolve(options.dataRoot ?? getDefaultDataRoot());
  const executionAuthorityRoot = path.resolve(
    options.executionAuthorityRoot ?? resolveDefaultExecutionAuthorityRoot(dataRoot),
  );
  const modeResolution = resolveLocalExecutionMode({
    mode: options.localMode,
    automaticLocal: options.automaticLocal,
    pairingSecret: options.pairingSecret,
    readOnly,
  });
  const automaticLocal = modeResolution.automaticLocal;
  const bootSecret = automaticLocal ? generateLocalApiToken() : undefined;
  const localApiToken = resolveValidatedLocalApiToken(options.localApiToken);
  const originGuards = createLoopbackOriginGuards({
    port: options.port,
    nativeDiscoveryEndpointOrigin: options.nativeDiscoveryEndpointOrigin,
  });
  const materializationWorkspace = path.resolve(
    options.materializationWorkspace ?? path.join(dataRoot, 'native-materializations'),
  );
  return {
    dataRoot,
    executionAuthorityRoot,
    modeResolution,
    automaticLocal,
    bootSecret,
    localApiToken,
    originGuards,
    materializationWorkspace,
  };
}

type ServerStartupConfig = ReturnType<typeof resolveServerStartupConfig>;

function createNativeHostChannelService(params: {
  options: AppServerOptions;
  repository: ProjectRepository;
  artifactStore: LocalArtifactStore;
  jobStore: NativeJobStore;
  materializationWorkspace: string;
}): NativeHostChannelService {
  const { options, repository, artifactStore, jobStore, materializationWorkspace } = params;
  const lookupSnapshot = options.readinessSnapshotLookup ?? repository.getWorkspaceSnapshot.bind(repository);
  return new NativeHostChannelService({
    artifacts: artifactStore,
    jobs: jobStore,
    lookupCurrent: async (projectId) => {
      const snapshot = lookupSnapshot(projectId);
      return snapshot ? { project: snapshot.project, files: snapshot.files, plans: snapshot.issuePlans } : null;
    },
    materializationWorkspace,
    now: options.now,
  });
}

async function initializeNativeDiscoveryStore(params: {
  options: AppServerOptions;
  repository: ProjectRepository;
  dataRoot: string;
  readOnly: boolean;
}): Promise<NativeDiscoverySessionStore> {
  const { options, repository, dataRoot, readOnly } = params;
  const enabled = options.nativeDiscoveryEnabled ?? process.env.FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY === '1';
  const nativeDiscovery = new NativeDiscoverySessionStore(
    path.join(dataRoot, 'native-discovery-v1', 'journal.json'),
    { now: options.now, enabled, readOnly },
  );
  if (!readOnly) {
    await nativeDiscovery.load();
    assertProjectRepositoryWritable(repository);
  }
  return nativeDiscovery;
}

function resolveAgentProposalsEnabled(
  readOnly: boolean,
  localPairing: LocalPairing,
  automaticLocal: boolean,
): boolean {
  if (readOnly || !localPairing.enabled) return false;
  return automaticLocal
    ? process.env.FOLIOWEAVE_AGENT_PROPOSALS !== '0'
    : process.env.FOLIOWEAVE_AGENT_PROPOSALS === '1';
}

function createConfiguredExpressApp(params: {
  repository: ProjectRepository;
  readOnly: boolean;
  config: ServerStartupConfig;
  localPairing: LocalPairing;
}) {
  const { repository, readOnly, config, localPairing } = params;
  const app = express();
  app.locals.localApiToken = config.localApiToken;
  app.locals.resolveExpectedOrigin = config.originGuards.resolveExpectedOrigin;
  app.locals.readOnly = readOnly;
  app.locals.automaticLocal = config.automaticLocal;
  app.locals.localMode = config.modeResolution.mode;
  if (config.automaticLocal) app.get('/local-pairing', (_req, res) => res.redirect(303, '/'));

  const assertWritable = () => {
    if (!readOnly) assertProjectRepositoryWritable(repository);
  };
  const wrapWriterRoute = installWriterRouteWrapper(app, repository, readOnly);

  app.use(createApiAuthMiddleware({
    localApiToken: config.localApiToken,
    bootSecret: config.bootSecret,
    localPairing,
    isStandardLoopbackApiRequest: config.originGuards.isStandardLoopbackApiRequest,
  }));
  if (readOnly) app.use(createReadOnlyApiGate());

  return { app, assertWritable, wrapWriterRoute };
}

function registerAppRoutes(routeContext: ServerRouteContext): void {
  registerPreJsonNativeTransportRoutes(routeContext);
  routeContext.app.use(express.json({ limit: '5mb', verify: captureRawBodyText }));
  registerAiDisclosureRoute(routeContext);
  registerPostJsonNativeTransportRoutes(routeContext);
  registerWorkspaceRoutes(routeContext);
  registerEditorialRoutes(routeContext);
  registerExecutionAuthorityDomainRoutes(routeContext);
  registerOperationsRoutes(routeContext);
  registerRenderAndAiRoutes(routeContext);
  routeContext.app.use(createApiErrorHandler());
}

async function initializeNativeRuntimeServices(params: {
  options: AppServerOptions;
  repository: ProjectRepository;
  config: ServerStartupConfig;
  readOnly: boolean;
  artifactStore: LocalArtifactStore;
  jobStore: NativeJobStore;
}) {
  const { options, repository, config, readOnly, artifactStore, jobStore } = params;
  const pairingSecret = config.bootSecret ?? options.pairingSecret ?? process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET;
  const localPairing = new LocalPairing(pairingSecret, { now: options.now });
  const materializer = new NativeDerivativeMaterializer(
    config.materializationWorkspace,
    artifactStore,
    jobStore,
    artifactStore,
  );
  const nativeChannel = createNativeHostChannelService({
    options,
    repository,
    artifactStore,
    jobStore,
    materializationWorkspace: config.materializationWorkspace,
  });
  const nativeDiscovery = await initializeNativeDiscoveryStore({
    options,
    repository,
    dataRoot: config.dataRoot,
    readOnly,
  });
  const issueCompositionService = createServerCompositionService({
    repository,
    artifactStore,
    jobStore,
    now: options.now,
  });
  return { localPairing, materializer, nativeChannel, nativeDiscovery, issueCompositionService };
}

async function createAppServerWithRepository(options: AppServerOptions, repository: ProjectRepository) {
  const readOnly = options.readOnly === true;
  assertRepositoryAccessMode(readOnly, repository);
  const config = resolveServerStartupConfig(options, readOnly);

  if (!readOnly) assertProjectRepositoryWritable(repository);
  await repository.ensureInitialized();
  if (!readOnly) assertProjectRepositoryWritable(repository);

  const writerFenceToken = readOnly ? undefined : getProjectWriterFenceToken(repository);
  const approvalHmacKey = await initializeAutoModeAuthority({
    dataRoot: config.dataRoot,
    executionAuthorityRoot: config.executionAuthorityRoot,
    explicitAuthorityRoot: options.executionAuthorityRoot !== undefined,
    envApprovalHmacKey: options.approvalHmacKey,
    automaticLocal: config.automaticLocal,
    readOnly,
    repository,
    writerFenceToken,
  });

  const { jobStore, artifactStore, approvalStore, claimJournal } = await initializeBoundServerStores({
    dataRoot: config.dataRoot,
    readOnly,
    writerFenceToken,
    repository,
    now: options.now,
    jobStore: options.jobStore,
    artifactStore: options.artifactStore,
    approvalStore: options.approvalStore,
    claimJournal: options.claimJournal,
  });

  const { localPairing, materializer, nativeChannel, nativeDiscovery, issueCompositionService } =
    await initializeNativeRuntimeServices({
      options,
      repository,
      config,
      readOnly,
      artifactStore,
      jobStore,
    });

  const { app, assertWritable, wrapWriterRoute } = createConfiguredExpressApp({
    repository,
    readOnly,
    config,
    localPairing,
  });
  const { persistCommittedSourceArtifact, ensureSourceArtifactForFile } = createArtifactPersistenceHelpers({
    repository,
    artifactStore,
    assertWritable,
  });

  registerAppRoutes({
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
    storyFlowReviewService: new StoryFlowReviewService(repository),
    aiConsentGrants: new AIConsentGrants(options.now),
    issueCompositionService,
    dryRunAdapter,
    indesignAdapter,
    dataRoot: config.dataRoot,
    executionAuthorityRoot: config.executionAuthorityRoot,
    approvalHmacKey,
    writerFenceToken,
    readOnly,
    agentProposalsEnabled: resolveAgentProposalsEnabled(readOnly, localPairing, config.automaticLocal),
    discoveryEndpointOrigin: config.originGuards.discoveryEndpointOrigin,
    options,
    assertWritable,
    wrapWriterRoute,
    persistCommittedSourceArtifact,
    ensureSourceArtifactForFile,
    isStandardLoopbackApiRequest: config.originGuards.isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest: config.originGuards.isSameOriginLoopbackBrowserRequest,
    isSupportedDownloadRequest: config.originGuards.isSupportedDownloadRequest,
    isDiscoveryRequest: config.originGuards.isDiscoveryRequest,
    isDiscoveryStatusReadRequest: config.originGuards.isDiscoveryStatusReadRequest,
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
      if (isApiPath(req.path)) return next();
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
    if (isApiPath(req.path)) return next();
    try {
      const rawHtml = await readFile(indexPath, 'utf8');
      return sendInjectedHtml(req, res, rawHtml);
    } catch (error) {
      return next(error);
    }
  });
  return { close: async () => {} };
}

function resolveListenPort(rawPort: string | undefined): number {
  const port = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }
  return port;
}

async function createConfiguredSpaFrontend(app: express.Express) {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    return attachSpaFrontend(app, { mode: 'vite', createViteServer });
  } else {
    return attachSpaFrontend(app, { mode: 'static', distPath: path.resolve(process.cwd(), 'dist') });
  }
}

function registerServerShutdown(params: {
  app: express.Express;
  listener: ReturnType<typeof listenLocalOnly>;
  spa: { close: () => Promise<void> };
  lease: ProjectWriterLease;
  cleanupTokenFile: () => void;
  removeAnnouncement?: () => Promise<void>;
}): void {
  const { app, listener, spa, lease, cleanupTokenFile, removeAnnouncement } = params;
  let shutdownStarted = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    app.locals.stopLocalQueue?.();
    const keepAlive = setInterval(() => {
      console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
    }, 30_000);
    void Promise.resolve(removeAnnouncement?.())
      .catch(() => undefined)
      .then(() => closeServerAndDrainWriter(listener, spa, lease))
      .then(({ spaError }) => {
        clearInterval(keepAlive);
        cleanupTokenFile();
        if (spaError !== undefined) {
          console.error('FolioWeave SPA shutdown reported an error after the writer lease drained.', spaError);
        }
        process.removeListener('SIGTERM', handleSignal);
        process.removeListener('SIGINT', handleInterrupt);
        process.kill(process.pid, signal);
      }, (error) => {
        clearInterval(keepAlive);
        const phase = error instanceof ServerShutdownPhaseError ? error.phase : 'shutdown';
        console.error(
          `FolioWeave shutdown failed during ${phase}; process termination was withheld and writer authority was not confirmed released.`,
          error,
        );
      });
  };
  const handleSignal = () => shutdown('SIGTERM');
  const handleInterrupt = () => shutdown('SIGINT');
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleInterrupt);
  listener.once('close', cleanupTokenFile);
  process.once('exit', () => {
    cleanupTokenFile();
    lease.releaseSync();
  });
}

async function startServer() {
  const dataRoot = getDefaultDataRoot();
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
  bindProjectRepository(lease, repository);
  const tokenFilePath = path.join(dataRoot, 'local-api-token');
  let tokenFileIdentity: LocalApiTokenFileIdentity | undefined;
  const cleanupTokenFile = () => {
    if (cleanupOwnedLocalApiTokenFileSync(tokenFilePath, tokenFileIdentity)) {
      tokenFileIdentity = undefined;
    }
  };
  try {
    const port = resolveListenPort(process.env.PORT);
    const existingApprovalKey = await loadNativeApprovalKey({ dataRoot });
    const app = await createAppServer({
      dataRoot,
      projectRepository: repository,
      port,
      ...(existingApprovalKey ? { approvalHmacKey: existingApprovalKey } : {}),
    });
    const effectiveApprovalKey = existingApprovalKey ?? await loadNativeApprovalKey({ dataRoot });
    if (effectiveApprovalKey && process.env.FOLIOWEAVE_LEGACY_EXPORT_APPROVAL_HMAC_KEY_ENV === '1') {
      process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = effectiveApprovalKey;
    }
    tokenFileIdentity = await publishLocalApiTokenFile(
      tokenFilePath,
      app.locals.localApiToken as string,
      getLeaseWriterFenceToken(lease),
    );
    const spa = await createConfiguredSpaFrontend(app);
    const lockIdentity = getProjectWriterLockIdentity(lease);
    const removeAnnouncement = app.locals.startLocalQueue
      ? await announceDraftWriter(dataRoot, {
          lockPath: lockIdentity.lockPath,
          lockDev: lockIdentity.lockDev,
          lockIno: lockIdentity.lockIno,
          port,
        })
      : undefined;
    const listener = listenLocalOnly(app, port, () => {
      app.locals.startLocalQueue?.();
      console.log(`FolioWeave Studio server running on http://127.0.0.1:${port}`);
    });
    registerServerShutdown({ app, listener, spa, lease, cleanupTokenFile, removeAnnouncement });
  } catch (error) {
    cleanupTokenFile();
    lease.releaseSync();
    throw error;
  }
}

const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));
if (isMain) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
