import 'dotenv/config';
import { announceDraftWriter } from './src/server/agent-proposal-store.ts';
import path from 'node:path';
import os from 'node:os';
import { lstatSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import express from 'express';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import type { suggestArticleArchetypeWithGemini } from './packages/ai-provider/src/index.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from './src/server/native-approval-key.ts';
import { ProjectRepository, projectRepository } from './src/server/repository.ts';
import { LocalApprovalStore } from './src/server/approval-store.ts';
import { ApprovalClaimJournal } from './src/server/approval-claim-journal.ts';
import { LocalPairing } from './src/server/local-pairing.ts';
import { LocalArtifactStore } from './src/server/artifact-store.ts';
import {
  acquireProjectWriterLease,
  assertProjectRepositoryWritable,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  withProjectWriterOperation,
} from './src/server/writer-authority.ts';
import { NativeJobStore } from './src/server/native-job-store.ts';
import { NativeDerivativeMaterializer } from './src/server/native-derivative-materializer.ts';
import { NativeHostChannelService } from './src/server/native-channel-service.ts';
import { NativeDiscoverySessionStore } from './src/server/native-discovery-session.ts';
import { captureRawBodyText } from './src/server/strict-json-preflight.ts';
import { isSafeLocalLoopbackRequest } from './src/server/request-origin.ts';
import {
  buildLocalApiTokenCookieHeader,
  generateLocalApiToken,
  injectLocalApiTokenIntoHtml,
  isWellFormedLocalApiToken,
  writeLocalApiTokenFile,
} from './src/server/local-api-token.ts';
import type { PreviewIssuePlanOptimizationOptions } from './src/server/issue-plan-optimizer-preview.ts';
import { AIConsentGrants } from './src/server/ai-consent.ts';
import { StoryFlowReviewService } from './src/server/story-flow-service.ts';
import {
  LOCAL_SERVER_HOST,
  type ServerRouteContext,
} from './r01/server-context.ts';
import {
  assertServerRepositoryAccess,
  bindPersistenceStoreFences,
  createSourceArtifactHelpers,
  loadWritableServerStores,
  parseEnvServerPort,
  registerServerShutdownHandlers,
  resolveMaterializationWorkspace,
} from './r01/server-bootstrap.ts';
import { createIssueCompositionService } from './r01/server-composition-wiring.ts';
import {
  createLoopbackRequestGuards,
  createWriterRouteWrapper,
  installApiErrorMiddleware,
  installApiSecurityMiddleware,
  installWriterRouteWrappers,
} from './r01/server-security-middleware.ts';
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

export async function createAppServer(options: AppServerOptions = {}) {
  const repository = options.projectRepository ?? projectRepository;
  if (options.readOnly === true) return createAppServerWithRepository(options, repository);
  return withProjectWriterOperation(repository, () => createAppServerWithRepository(options, repository));
}

async function createAppServerWithRepository(options: AppServerOptions, repository: ProjectRepository) {
  const readOnly = options.readOnly === true;
  assertServerRepositoryAccess(readOnly, repository);
  const storyFlowReviewService = new StoryFlowReviewService(repository);
  const aiConsentGrants = new AIConsentGrants(options.now);
  const dataRoot = path.resolve(options.dataRoot ?? getDefaultDataRoot());
  const approvalHmacKey = readOnly ? undefined : await loadNativeApprovalKey({ envKey: options.approvalHmacKey, dataRoot });
  const assertWritable = () => {
    if (!readOnly) assertProjectRepositoryWritable(repository);
  };
  assertWritable();
  await repository.ensureInitialized();
  assertWritable();

  const writerFenceToken = readOnly ? undefined : getProjectWriterFenceToken(repository);
  const fenceOpts = writerFenceToken ? { fenceToken: writerFenceToken } : {};
  const nowOpts = options.now ? { now: options.now } : {};
  const jobStore = options.jobStore ?? new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'), { ...nowOpts, ...fenceOpts });
  const artifactStore = options.artifactStore ?? new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
    ...fenceOpts,
  });
  const approvalStore = options.approvalStore ?? new LocalApprovalStore(getDefaultApprovalStorePath(dataRoot), {
    now: options.now,
    ...fenceOpts,
  });
  const claimJournal = options.claimJournal ?? new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    ...nowOpts,
    approvalStorePath: approvalStore.getStoragePath(),
    ...fenceOpts,
  });
  bindPersistenceStoreFences({ jobStore, artifactStore, approvalStore, claimJournal }, writerFenceToken);

  const automaticLocal = !readOnly && options.automaticLocal === true;
  const bootSecret = automaticLocal ? generateLocalApiToken() : undefined;
  const localPairing = new LocalPairing(bootSecret ?? options.pairingSecret ?? process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET, {
    now: options.now,
  });
  const materializationWorkspace = resolveMaterializationWorkspace(dataRoot, options.materializationWorkspace);
  const materializer = new NativeDerivativeMaterializer(materializationWorkspace, artifactStore, jobStore, artifactStore, { fenceToken: writerFenceToken });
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
    fenceToken: writerFenceToken,
  });
  if (!readOnly) {
    await loadWritableServerStores(repository, { artifactStore, jobStore, approvalStore, claimJournal, nativeDiscovery });
  }
  const issueCompositionService = createIssueCompositionService(repository, artifactStore, jobStore, options.now);
  const guards = createLoopbackRequestGuards(options);

  const app = express();
  app.locals.localApiToken = guards.localApiToken;
  app.locals.resolveExpectedOrigin = guards.resolveExpectedOrigin;
  app.locals.readOnly = readOnly;
  app.locals.automaticLocal = automaticLocal;
  if (automaticLocal) app.get('/local-pairing', (_req, res) => res.redirect(303, '/'));
  const { wrapWriterRoute, wrappedWriterHandlers } = createWriterRouteWrapper(repository, readOnly);
  if (!readOnly) {
    installWriterRouteWrappers(app, wrapWriterRoute, wrappedWriterHandlers);
  }
  installApiSecurityMiddleware(app, {
    localApiToken: guards.localApiToken,
    readOnly,
    readOnlyRoutes: READ_ONLY_API_ROUTES,
    isStandardLoopbackApiRequest: guards.isStandardLoopbackApiRequest,
    localPairing,
    bootSecret,
  });
  const { persistCommittedSourceArtifact, ensureSourceArtifactForFile } = createSourceArtifactHelpers(
    repository,
    artifactStore,
    assertWritable,
  );
  const executionAuthorityRoot = path.resolve(options.executionAuthorityRoot ?? path.join(dataRoot, 'execution-authority-v1'));
  const agentProposalsEnabled = !readOnly && localPairing.enabled && (automaticLocal ? process.env.FOLIOWEAVE_AGENT_PROPOSALS !== '0' : process.env.FOLIOWEAVE_AGENT_PROPOSALS === '1');

  const routeContext: ServerRouteContext = {
    app, repository, artifactStore, jobStore, approvalStore, claimJournal, localPairing,
    materializer, nativeChannel, nativeDiscovery, storyFlowReviewService, aiConsentGrants,
    issueCompositionService, dryRunAdapter, indesignAdapter, dataRoot, executionAuthorityRoot,
    approvalHmacKey, writerFenceToken, readOnly, agentProposalsEnabled,
    discoveryEndpointOrigin: guards.discoveryEndpointOrigin, options, assertWritable, wrapWriterRoute,
    persistCommittedSourceArtifact, ensureSourceArtifactForFile,
    isStandardLoopbackApiRequest: guards.isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest: guards.isSameOriginLoopbackBrowserRequest,
    isSupportedDownloadRequest: guards.isSupportedDownloadRequest,
    isDiscoveryRequest: guards.isDiscoveryRequest,
    isDiscoveryStatusReadRequest: guards.isDiscoveryStatusReadRequest,
  };

  registerPreJsonNativeTransportRoutes(routeContext);
  app.use(express.json({ limit: '5mb', verify: captureRawBodyText }));
  registerAiDisclosureRoute(routeContext);
  registerPostJsonNativeTransportRoutes(routeContext);
  registerWorkspaceRoutes(routeContext);
  registerEditorialRoutes(routeContext);
  registerExecutionAuthorityDomainRoutes(routeContext);
  registerOperationsRoutes(routeContext);
  registerRenderAndAiRoutes(routeContext);
  installApiErrorMiddleware(app);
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
  const writerFenceToken = getLeaseWriterFenceToken(lease);
  let cleanupTokenFile: () => void = () => {};
  try {
    const approvalKey = await loadNativeApprovalKey({ dataRoot });
    if (approvalKey && process.env.FOLIOWEAVE_LEGACY_EXPORT_APPROVAL_HMAC_KEY_ENV === '1') {
      process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    }
    const port = parseEnvServerPort(process.env.PORT);
    const app = await createAppServer({
      dataRoot,
      projectRepository: repository,
      automaticLocal: process.env.FOLIOWEAVE_LOCAL_MODE !== 'manual' && !process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET,
      port,
      approvalHmacKey: approvalKey,
    });
    const localApiToken = app.locals.localApiToken as string;
    const tokenFile = await writeLocalApiTokenFile({ dataRoot, token: localApiToken, fenceToken: writerFenceToken });
    cleanupTokenFile = tokenFile.cleanupSync;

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
    registerServerShutdownHandlers({
      listener,
      spa,
      lease,
      cleanupTokenFile,
      onShutdownStart: () => {
        app.locals.stopLocalQueue?.();
      },
      beforeDrain: removeAnnouncement,
    });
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
