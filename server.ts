import 'dotenv/config';
import path from 'node:path';
import { unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import express from 'express';
import multer from 'multer';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import { composeIdmlStoriesWithSessions } from './packages/idml-core/src/index.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from './src/server/native-approval-key.ts';
import { ProjectRepository, projectRepository } from './src/server/repository.ts';
import { composeOverflowSafeV1 } from './src/server/overflow-composition-profile.ts';
import {
  LocalApprovalStore,
  assertApprovalStoreWriterFenceBinding,
  bindApprovalStoreWriterFence,
} from './src/server/approval-store.ts';
import {
  ApprovalClaimJournal,
  assertApprovalClaimJournalWriterFenceBinding,
  bindApprovalClaimJournalWriterFence,
} from './src/server/approval-claim-journal.ts';
import { LocalPairing } from './src/server/local-pairing.ts';
import {
  LocalArtifactStore,
  assertArtifactStoreWriterFenceBinding,
  bindArtifactStoreWriterFence,
} from './src/server/artifact-store.ts';
import {
  acquireProjectWriterLease,
  assertProjectRepositoryWritable,
  bindProjectRepository,
  getProjectWriterFenceToken,
  isProjectRepositoryBound,
  isProjectWriterAuthorityError,
  withProjectWriterOperation,
} from './src/server/writer-authority.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from './src/server/graceful-shutdown.ts';
import {
  NativeJobStore,
  assertNativeJobStoreWriterFenceBinding,
  bindNativeJobStoreWriterFence,
} from './src/server/native-job-store.ts';
import { NativeDerivativeMaterializer } from './src/server/native-derivative-materializer.ts';
import { NativeHostChannelService } from './src/server/native-channel-service.ts';
import { NativeDiscoverySessionStore } from './src/server/native-discovery-session.ts';
import { captureRawBodyText } from './src/server/strict-json-preflight.ts';
import { IssueCompositionService } from './src/server/issue-composition-service.ts';
import { validateAndResolveCompiledArticle } from './src/server/compiled-manuscript-composition.ts';
import { validateIssueCompositionOutput } from './src/server/issue-composition-qc.ts';
import { AIConsentGrants } from './src/server/ai-consent.ts';
import { StoryFlowReviewService } from './src/server/story-flow-service.ts';
import {
  getDefaultApprovalStorePath,
  getDefaultDataRoot,
  resolveApprovalStorePath,
  type AppServerOptions,
  type ServerRuntimeContext,
} from './src/server/services/server-context.ts';
import { createLoopbackSecurityGuards, LOCAL_SERVER_HOST } from './src/server/services/loopback-security.ts';
import { attachSpaFrontend } from './src/server/services/spa-frontend.ts';
import { NativeReadinessService } from './src/server/services/native-readiness-service.ts';
import { OperationAdmissionService } from './src/server/services/operation-admission-service.ts';
import { ExecutionAuthorityFacade } from './src/server/services/execution-authority-facade.ts';
import { RenderJobService } from './src/server/services/render-job-service.ts';
import { registerPostJsonNativeRoutes, registerPreJsonNativeRoutes } from './src/server/routes/native-routes.ts';
import { registerProjectRoutes } from './src/server/routes/project-routes.ts';
import { registerDesignDnaRoutes } from './src/server/routes/design-dna-routes.ts';
import { registerFileArtifactRoutes } from './src/server/routes/file-artifact-routes.ts';
import { registerIssuePlanRoutes } from './src/server/routes/issue-plan-routes.ts';
import { registerLocalIdentityRoutes } from './src/server/routes/local-identity-routes.ts';
import { registerOperationRoutes } from './src/server/routes/operation-routes.ts';
import { registerRenderJobRoutes } from './src/server/routes/render-job-routes.ts';
import { registerAiRoutes } from './src/server/routes/ai-routes.ts';

export type { AppServerOptions };
export { resolveApprovalStorePath, initializeNativeApprovalKey, attachSpaFrontend };

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max upload size
    files: 5,
  },
});

const dryRunAdapter = new DryRunStructuralRendererAdapter();
const indesignAdapter = new AdobeInDesignUxpRendererAdapter();

export function listenLocalOnly(app: express.Express, port: number, callback?: () => void) {
  return app.listen(port, LOCAL_SERVER_HOST, callback);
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
  if (readOnly ? !repository.isReadOnly : !isProjectRepositoryBound(repository)) {
    throw new Error(readOnly
      ? 'PROJECT_READ_ONLY_REPOSITORY_REQUIRED'
      : 'PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
  if (!readOnly && !isProjectRepositoryBound(repository)) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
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
  const localPairing = new LocalPairing(options.pairingSecret ?? process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET, {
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
        const result = await composeOverflowSafeV1({
          request,
          sourceIdmlBytes,
          article: articles[0]!.article,
          sourceDocxBytes: articles[0]!.sourceDocxBytes,
        });
        return {
          bytes: result.buffer,
          warnings: result.warnings,
          overset: 'not-measured',
          nativeLayoutVerified: false,
          classification: 'structurally-composed',
          structuralValidationReport: result.structuralValidationReport,
          producerBinding: result.producerBinding,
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
        bytes: result.buffer,
        warnings: result.warnings,
        overset: result.overset,
        nativeLayoutVerified: result.nativeLayoutVerified,
        classification: qc.status === 'passed' ? 'structurally-composed' : 'composition-incomplete',
        structuralValidationReport: qc,
      };
    },
    now: options.now ? () => new Date(options.now!()) : undefined,
  });

  const security = createLoopbackSecurityGuards({
    port: options.port,
    localApiToken: options.localApiToken,
    nativeDiscoveryEndpointOrigin: options.nativeDiscoveryEndpointOrigin,
  });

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

  const ctx: ServerRuntimeContext = {
    options,
    readOnly,
    assertWritable,
    wrapWriterRoute,
    repository,
    writerFenceToken,
    storyFlowReviewService,
    aiConsentGrants,
    dataRoot,
    approvalHmacKey,
    jobStore,
    artifactStore,
    approvalStore,
    claimJournal,
    localPairing,
    materializationWorkspace,
    materializer,
    nativeChannel,
    nativeDiscovery,
    issueCompositionService,
    dryRunAdapter,
    indesignAdapter,
    upload,
    discoveryEndpointOrigin: security.discoveryEndpointOrigin,
    isStandardLoopbackApiRequest: security.isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest: security.isSameOriginLoopbackBrowserRequest,
    isSupportedDownloadRequest: security.isSupportedDownloadRequest,
    isDiscoveryRequest: security.isDiscoveryRequest,
    isDiscoveryStatusReadRequest: security.isDiscoveryStatusReadRequest,
  };
  const nativeReadiness = new NativeReadinessService(ctx);
  const operationAdmission = new OperationAdmissionService(ctx);
  const executionAuthority = new ExecutionAuthorityFacade(ctx, operationAdmission);
  const renderJobs = new RenderJobService(ctx);

  const app = express();
  app.locals.localApiToken = security.localApiToken;
  app.locals.resolveExpectedOrigin = security.resolveExpectedOrigin;
  app.locals.readOnly = readOnly;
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
  app.use(security.apiSecurityMiddleware);
  if (readOnly) {
    const readOnlyApiRoutes: ReadonlyArray<[string, RegExp]> = [
      ['GET', /^\/api\/health$/], ['GET', /^\/api\/projects$/], ['GET', /^\/api\/projects\/[^/]+$/],
      ['GET', /^\/api\/files\/[^/]+\/inspection$/], ['GET', /^\/api\/files\/[^/]+\/articles$/],
      ['GET', /^\/api\/files\/[^/]+\/download$/], ['GET', /^\/api\/artifacts\/[^/]+\/download$/],
      ['GET', /^\/api\/compositions\/[^/]+$/], ['GET', /^\/api\/issue-plans\/[^/]+$/],
      ['GET', /^\/api\/issue-plans\/[^/]+\/export$/], ['GET', /^\/api\/render-jobs$/],
      ['GET', /^\/api\/local-identity\/status$/], ['GET', /^\/api\/native-discovery\/operator-status$/],
      ['GET', /^\/api\/native-discovery\/sessions$/], ['GET', /^\/api\/native-discovery\/sessions\/[^/]+$/],
      ['GET', /^\/api\/native-channel\/sessions\/[^/]+$/], ['GET', /^\/api\/ai\/disclosure$/],
    ];
    app.use((req, res, next) => {
      if (!req.path.startsWith('/api/')) return next();
      if (readOnlyApiRoutes.some(([method, route]) => req.method === method && route.test(req.path))) return next();
      return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
    });
  }

  registerPreJsonNativeRoutes(app, ctx);
  app.use(express.json({
    limit: '5mb',
    verify: captureRawBodyText,
  }));

  registerAiRoutes(app, ctx);
  registerPostJsonNativeRoutes(app, ctx, nativeReadiness);
  registerProjectRoutes(app, ctx);
  registerDesignDnaRoutes(app, ctx);
  registerFileArtifactRoutes(app, ctx);
  registerIssuePlanRoutes(app, ctx);
  registerLocalIdentityRoutes(app, ctx);
  executionAuthority.registerRoutes(app);
  registerOperationRoutes(app, ctx, operationAdmission);
  registerRenderJobRoutes(app, renderJobs);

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

async function startServer() {
  const dataRoot = getDefaultDataRoot();
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
  bindProjectRepository(lease, repository);
  let approvalKey: string | undefined;
  const tokenFilePath = path.join(dataRoot, 'local-api-token');
  const cleanupTokenFile = () => {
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
      port,
      ...(approvalKey ? { approvalHmacKey: approvalKey } : {}),
    });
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

    const listener = listenLocalOnly(app, port, () => {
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
      shutdownKeepAlive = setInterval(() => {
        console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
      }, 30_000);
      void closeServerAndDrainWriter(listener, spa, lease).then(({ spaError }) => {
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
