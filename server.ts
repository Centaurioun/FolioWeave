import 'dotenv/config';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import { buildDocxFidelityLedger } from './packages/docx-core/src/index.ts';
import { composeIdmlStories } from './packages/idml-core/src/index.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from './src/server/native-approval-key.ts';
import { projectRepository } from './src/server/repository.ts';
import { composeOverflowSafeV1 } from './src/server/overflow-composition-profile.ts';
import { LocalApprovalStore } from './src/server/approval-store.ts';
import { ApprovalClaimJournal } from './src/server/approval-claim-journal.ts';
import { LocalPairing } from './src/server/local-pairing.ts';
import { LocalArtifactStore } from './src/server/artifact-store.ts';
import { acquireLocalDataLease } from './src/server/local-backup.ts';
import { NativeJobStore } from './src/server/native-job-store.ts';
import { NativeDerivativeMaterializer } from './src/server/native-derivative-materializer.ts';
import { NativeHostChannelService } from './src/server/native-channel-service.ts';
import { NativeDiscoverySessionStore } from './src/server/native-discovery-session.ts';
import { captureRawBodyText } from './src/server/strict-json-preflight.ts';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from './src/server/request-origin.ts';
import { IssueCompositionService } from './src/server/issue-composition-service.ts';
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
import { NativeReadinessService } from './src/server/services/native-readiness-service.ts';
import { OperationAdmissionService } from './src/server/services/operation-admission-service.ts';
import { ExecutionAuthorityFacade } from './src/server/services/execution-authority-facade.ts';
import { RenderJobService } from './src/server/services/render-job-service.ts';
import { registerPostJsonNativeRoutes, registerPreJsonNativeRoutes } from './src/server/routes/native-routes.ts';
import { registerProjectRoutes } from './src/server/routes/project-routes.ts';
import { registerFileArtifactRoutes } from './src/server/routes/file-artifact-routes.ts';
import { registerIssuePlanRoutes } from './src/server/routes/issue-plan-routes.ts';
import { registerLocalIdentityRoutes } from './src/server/routes/local-identity-routes.ts';
import { registerOperationRoutes } from './src/server/routes/operation-routes.ts';
import { registerRenderJobRoutes } from './src/server/routes/render-job-routes.ts';
import { registerAiRoutes } from './src/server/routes/ai-routes.ts';

export type { AppServerOptions };
export { resolveApprovalStorePath, initializeNativeApprovalKey };

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max upload size
    files: 5,
  },
});

const dryRunAdapter = new DryRunStructuralRendererAdapter();
const indesignAdapter = new AdobeInDesignUxpRendererAdapter();

const LOCAL_SERVER_HOST = '127.0.0.1' as const;

export function listenLocalOnly(app: express.Express, port: number, callback?: () => void) {
  return app.listen(port, LOCAL_SERVER_HOST, callback);
}

export async function createAppServer(options: AppServerOptions = {}) {
  const repository = options.projectRepository ?? projectRepository;
  const storyFlowReviewService = new StoryFlowReviewService(repository);
  const aiConsentGrants = new AIConsentGrants(options.now);
  const dataRoot = path.resolve(options.dataRoot ?? getDefaultDataRoot());
  const approvalHmacKey = await loadNativeApprovalKey({ envKey: options.approvalHmacKey, dataRoot });
  await repository.ensureInitialized();
  const jobStore = options.jobStore ?? new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'), {
    ...(options.now ? { now: options.now } : {}),
  });
  const artifactStore = options.artifactStore ?? new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
  });
  await Promise.all([artifactStore.load(), jobStore.load()]);
  await jobStore.recover();
  const approvalStore = options.approvalStore ?? new LocalApprovalStore(getDefaultApprovalStorePath(dataRoot), {
    now: options.now,
  });
  await approvalStore.load();
  const claimJournal = options.claimJournal ?? new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    ...(options.now ? { now: options.now } : {}),
    approvalStorePath: approvalStore.getStoragePath(),
  });
  await claimJournal.load();
  await claimJournal.reconcileApprovalClaims({ approvalStore, jobStore });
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
  await nativeDiscovery.load();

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
    compose: async ({ request, sourceIdmlBytes, articles }) => {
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
      const replacements = articles.map(({ article }, index) => {
        const requested = request.articles[index];
        const ledger = buildDocxFidelityLedger(article);
        if (ledger.entries.length !== requested.blocks.length || ledger.entries.some((entry, entryIndex) =>
          entry.classification !== 'preserved-text' || entry.sourceBlockId !== requested.blocks[entryIndex]?.sourceBlockId ||
          entry.orderIndex !== requested.blocks[entryIndex]?.orderIndex || entry.role !== requested.blocks[entryIndex]?.role)) {
          throw new Error(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${requested.articleId}`);
        }
        const paragraphs = ledger.entries.map((entry) => {
          const mapping = requested.roleStyleMappings.find((item) => item.role === entry.role);
          if (!mapping?.paragraphStyleId) throw new Error(`COMPOSITION_STYLE_MAPPING_MISSING:${entry.role}`);
          return { text: entry.text, paragraphStyleId: mapping.paragraphStyleId, characterStyleId: mapping.characterStyleId };
        });
        return { storyId: requested.targetStoryId, paragraphs };
      });
      const result = await composeIdmlStories({ source: sourceIdmlBytes, replacements });
      const qc = await validateIssueCompositionOutput(sourceIdmlBytes, result.buffer, replacements);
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

  const parsedConfiguredLoopbackOrigin = options.nativeDiscoveryEndpointOrigin !== undefined
    ? parseCanonicalLoopbackOrigin(options.nativeDiscoveryEndpointOrigin)
    : null;
  if (options.nativeDiscoveryEndpointOrigin !== undefined && !parsedConfiguredLoopbackOrigin) {
    throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
  }
  const configuredLoopbackOrigin = parsedConfiguredLoopbackOrigin?.origin;
  const discoveryEndpointOrigin = configuredLoopbackOrigin ?? 'http://127.0.0.1:3000';
  const isStandardLoopbackApiRequest = (req: express.Request): boolean =>
    isSafeLocalLoopbackRequest(req, {
      policy: 'standard-api',
      requireHost: true,
      ...(configuredLoopbackOrigin ? { expectedOrigin: configuredLoopbackOrigin } : {}),
    });
  const isSameOriginLoopbackBrowserRequest = (req: express.Request): boolean =>
    isSafeLocalLoopbackRequest(req, {
      policy: 'same-origin-browser',
      ...(configuredLoopbackOrigin ? { expectedOrigin: configuredLoopbackOrigin } : {}),
    });
  const isSupportedDownloadRequest = (req: express.Request): boolean =>
    isSafeLocalLoopbackRequest(req, {
      policy: 'source-download',
      ...(configuredLoopbackOrigin ? { expectedOrigin: configuredLoopbackOrigin } : {}),
    });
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

  const ctx: ServerRuntimeContext = {
    options,
    repository,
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
    discoveryEndpointOrigin,
    isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest,
    isSupportedDownloadRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  };

  const nativeReadiness = new NativeReadinessService(ctx);
  const operationAdmission = new OperationAdmissionService(ctx);
  const executionAuthority = new ExecutionAuthorityFacade(ctx, operationAdmission);
  const renderJobs = new RenderJobService(ctx);

  const app = express();
  app.use((req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    if ((req.path === '/api' || req.path.startsWith('/api/')) && !isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    next();
  });

  registerPreJsonNativeRoutes(app, ctx);

  app.use(express.json({
    limit: '5mb',
    verify: captureRawBodyText,
  }));

  registerAiRoutes(app, ctx);
  registerPostJsonNativeRoutes(app, ctx, nativeReadiness);
  registerProjectRoutes(app, ctx);
  registerFileArtifactRoutes(app, ctx);
  registerIssuePlanRoutes(app, ctx);
  registerLocalIdentityRoutes(app, ctx);
  executionAuthority.registerRoutes(app);
  registerOperationRoutes(app, ctx, operationAdmission);
  registerRenderJobRoutes(app, renderJobs);

  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path !== '/api' && !req.path.startsWith('/api/')) return next(error);
    res.setHeader('Cache-Control', 'no-store');
    const statusCode = typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 413 ? 413 : 400;
    return res.status(statusCode).json({ error: statusCode === 413 ? 'API_REQUEST_TOO_LARGE' : 'API_REQUEST_INVALID' });
  });

  return app;
}

async function startServer() {
  const dataRoot = getDefaultDataRoot();
  const approvalKey = await loadNativeApprovalKey({ dataRoot });
  if (approvalKey && process.env.FOLIOWEAVE_LEGACY_EXPORT_APPROVAL_HMAC_KEY_ENV === '1') {
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  }
  const lease = await acquireLocalDataLease(dataRoot, { createRoot: true });
  try {
    const parsedPort = Number(process.env.PORT);
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : 3000;
    const app = await createAppServer({
      dataRoot,
      nativeDiscoveryEndpointOrigin: `http://${LOCAL_SERVER_HOST}:${port}`,
      ...(approvalKey ? { approvalHmacKey: approvalKey } : {}),
    });

    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }

    const listener = listenLocalOnly(app, port, () => {
      console.log(`FolioWeave Studio server running on http://127.0.0.1:${port}`);
    });
    const shutdown = (signal: NodeJS.Signals) => {
      listener.close(() => {
        lease.releaseSync();
        process.removeListener(signal, handleSignal);
        process.kill(process.pid, signal);
      });
    };
    const handleSignal = () => shutdown('SIGTERM');
    const handleInterrupt = () => shutdown('SIGINT');
    process.once('SIGTERM', handleSignal);
    process.once('SIGINT', handleInterrupt);
    listener.once('close', lease.releaseSync);
    process.once('exit', lease.releaseSync);
  } catch (error) {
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
