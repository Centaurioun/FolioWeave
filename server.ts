import 'dotenv/config';
import path from 'node:path';
import os from 'node:os';
import { lstatSync, readFileSync } from 'node:fs';
import express from 'express';
import multer from 'multer';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import type { suggestArticleArchetypeWithGemini } from './packages/ai-provider/src/index.ts';
import { buildDocxFidelityLedger } from './packages/docx-core/src/index.ts';
import { composeIdmlStories } from './packages/idml-core/src/index.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from './src/server/native-approval-key.ts';
import { ProjectRepository, projectRepository } from './src/server/repository.ts';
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
import { isSafeLocalMutationRequest } from './src/server/request-origin.ts';
import { IssueCompositionService } from './src/server/issue-composition-service.ts';
import { validateIssueCompositionOutput } from './src/server/issue-composition-qc.ts';
import { AIConsentGrants } from './src/server/ai-consent.ts';
import { StoryFlowReviewService } from './src/server/story-flow-service.ts';
import {
  registerNativeChannelAndDiscoveryJsonRoutes,
  registerNativeChannelAndDiscoveryRawRoutes,
} from './src/server/routes/native-channel-routes.ts';
import { registerNativeReadinessRoutes } from './src/server/routes/native-readiness-routes.ts';
import { registerProjectRoutes } from './src/server/routes/projects-routes.ts';
import { registerIssuePlanRoutes } from './src/server/routes/issue-plans-routes.ts';
import { registerLocalIdentityAndAiRoutes } from './src/server/routes/local-identity-ai-routes.ts';
import { registerExecutionAuthorityWiring } from './src/server/routes/execution-authority-wiring.ts';
import { registerOperationRoutes } from './src/server/routes/operations-routes.ts';
import { registerRenderJobRoutes } from './src/server/routes/render-jobs-routes.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max upload size
    files: 5,
  },
});

const dryRunAdapter = new DryRunStructuralRendererAdapter();
const indesignAdapter = new AdobeInDesignUxpRendererAdapter();

export interface AppServerOptions {
  approvalStore?: LocalApprovalStore;
  claimJournal?: ApprovalClaimJournal;
  artifactStore?: LocalArtifactStore;
  jobStore?: NativeJobStore;
  pairingSecret?: string;
  approvalHmacKey?: string;
  materializationWorkspace?: string;
  dataRoot?: string;
  /** Existing, explicitly provisioned private authority directory. Never initialized by HTTP. */
  executionAuthorityRoot?: string;
  readinessSnapshotLookup?: typeof projectRepository.getWorkspaceSnapshot;
  projectRepository?: ProjectRepository;
  now?: () => number;
  nativeDiscoveryEnabled?: boolean;
  /** Test-only origin override; production discovery remains fixed to 127.0.0.1:3000. */
  nativeDiscoveryEndpointOrigin?: string;
  /** Test seam; never configured by production callers. */
  aiSuggestionProvider?: typeof suggestArticleArchetypeWithGemini;
}

function getDefaultDataRoot(): string {
  return path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
}

const LOCAL_SERVER_HOST = '127.0.0.1' as const;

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
        const result = await composeOverflowSafeV1({ request, sourceIdmlBytes,
          article: articles[0]!.article, sourceDocxBytes: articles[0]!.sourceDocxBytes });
        return {
          bytes: result.buffer, warnings: result.warnings, overset: 'not-measured',
          nativeLayoutVerified: false, classification: 'structurally-composed',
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
        bytes: result.buffer, warnings: result.warnings, overset: result.overset,
        nativeLayoutVerified: result.nativeLayoutVerified, classification: qc.status === 'passed' ? 'structurally-composed' : 'composition-incomplete',
        structuralValidationReport: qc,
      };
    },
    now: options.now ? () => new Date(options.now!()) : undefined,
  });

  const discoveryEndpointOrigin = options.nativeDiscoveryEndpointOrigin ?? 'http://127.0.0.1:3000';
  const discoveryEndpoint = new URL(discoveryEndpointOrigin);
  if (discoveryEndpoint.protocol !== 'http:' || discoveryEndpoint.hostname !== '127.0.0.1' ||
      discoveryEndpoint.username || discoveryEndpoint.password || discoveryEndpoint.pathname !== '/' ||
      discoveryEndpoint.search || discoveryEndpoint.hash || !discoveryEndpoint.port) {
    throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
  }
  const discoveryHost = discoveryEndpoint.host;
  const executionAuthorityRoot = path.resolve(options.executionAuthorityRoot ?? path.join(dataRoot, 'execution-authority-v1'));

  const app = express();
  app.use((req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    if ((req.path === '/api' || req.path.startsWith('/api/')) && !isSafeLocalMutationRequest({
      method: req.method,
      host: req.get('host'),
      origin: req.get('origin'),
      fetchSite: req.get('sec-fetch-site'),
    })) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    next();
  });

  const nativeChannelDeps = {
    nativeChannel,
    nativeDiscovery,
    localPairing,
    discoveryEndpointOrigin,
    discoveryHost,
    nativeDiscoveryEnabled: options.nativeDiscoveryEnabled,
    now: options.now,
  };
  registerNativeChannelAndDiscoveryRawRoutes(app, nativeChannelDeps);

  app.use(express.json({
    limit: '5mb',
    verify: (req, _res, buf, encoding) => {
      const normalizedEncoding = (encoding || 'utf-8').toLowerCase();
      if (normalizedEncoding !== 'utf-8' && normalizedEncoding !== 'utf8') {
        throw new Error('INVALID_UTF8_ENCODING');
      }
      (req as express.Request & { rawBodyText?: string }).rawBodyText = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(buf);
    },
  }));

  registerNativeChannelAndDiscoveryJsonRoutes(app, nativeChannelDeps);
  registerNativeReadinessRoutes(app, {
    repository,
    artifactStore,
    jobStore,
    localPairing,
    materializer,
    dataRoot,
    readinessSnapshotLookup: options.readinessSnapshotLookup,
    now: options.now,
  });
  registerProjectRoutes(app, {
    repository,
    artifactStore,
    jobStore,
    claimJournal,
    localPairing,
    storyFlowReviewService,
    dryRunAdapter,
    indesignAdapter,
    upload,
  });
  registerIssuePlanRoutes(app, {
    repository,
    artifactStore,
    jobStore,
    issueCompositionService,
  });
  registerLocalIdentityAndAiRoutes(app, {
    repository,
    localPairing,
    aiConsentGrants,
    discoveryEndpointOrigin,
    discoveryHost,
    aiSuggestionProvider: options.aiSuggestionProvider,
    now: options.now,
  });
  const resolvers = registerExecutionAuthorityWiring(app, {
    repository,
    artifactStore,
    issueCompositionService,
    localPairing,
    approvalHmacKey,
    executionAuthorityRoot,
    now: options.now,
  });
  registerOperationRoutes(app, {
    repository,
    artifactStore,
    approvalStore,
    claimJournal,
    jobStore,
    localPairing,
    approvalHmacKey,
    resolvers,
    now: options.now,
  });
  registerRenderJobRoutes(app, {
    repository,
    artifactStore,
    jobStore,
    dryRunAdapter,
    indesignAdapter,
  });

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
    const app = await createAppServer({
      dataRoot,
      ...(approvalKey ? { approvalHmacKey: approvalKey } : {}),
    });
    const port = Number(process.env.PORT) || 3000;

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
