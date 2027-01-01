import crypto from 'node:crypto';
import multer from 'multer';
import { z } from 'zod';
import {
  PROJECT_NAME_MAX_LENGTH,
  PUBLICATION_TITLE_MAX_LENGTH,
} from '../packages/contracts/src/index.ts';
import { evaluateLiveNativeBridgeStatus } from '../packages/native-bridge/src/live-bridge-status.ts';
import { getAIProviderStatus } from '../packages/ai-provider/src/index.ts';
import { PaginationValidationError, sanitizeFilename } from '../src/server/repository.ts';
import { registerProposalRoutes } from '../src/server/agent-proposal-routes.ts';
import { DesignDnaActiveEraRequestSchema } from '../src/server/design-dna-routes.ts';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import {
  DOWNLOAD_CSP_HEADER,
  getCookie,
  parsePaginationQuery,
  sendJsonWithEtagAndGzip,
  type ServerRouteContext,
} from './server-context.ts';
import {
  detectArtifactFormat,
  evaluateFileDownloadPolicy,
  handleDesignDnaMutation,
  handleStoryFlowEndpoint,
  SYNTHETIC_FIXTURES,
} from './neon106/workspace-route-helpers.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max upload size
    files: 5,
  },
});

const DesignDnaExtractRequestSchema = z.object({
  eraId: z.string().trim().min(1).max(80).optional(),
  eraLabel: z.string().trim().min(1).max(120).optional(),
}).strict();

const DesignDnaReviewRequestSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  actorId: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(500),
  expectedEraId: z.string().trim().min(1).max(80).optional(),
  expectedStateVersion: z.number().int().positive(),
}).strict();

const DesignDnaOverrideRequestSchema = z.object({
  articleId: z.string().trim().min(1).max(120).optional(),
  targetDesignEraId: z.string().trim().min(1).max(80),
  selectedDesignEraId: z.string().trim().min(1).max(80),
  selectedArchetypeId: z.string().trim().min(1).max(160),
  actorId: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(500),
  overrideKind: z.enum(['re-rank-selection', 'manual-replacement', 'reject-recommendation']).optional(),
  expectedStateVersion: z.number().int().positive(),
}).strict();

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function registerWorkspaceRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    repository,
    artifactStore,
    jobStore,
    claimJournal,
    localPairing,
    storyFlowReviewService,
    issueCompositionService,
    dryRunAdapter,
    indesignAdapter,
    dataRoot,
    agentProposalsEnabled,
    assertWritable,
    wrapWriterRoute,
    persistCommittedSourceArtifact,
    isStandardLoopbackApiRequest,
    isSupportedDownloadRequest,
  } = ctx;

  // 1. GET /api/health
  app.get('/api/health', async (req, res) => {
    const aiStatus = getAIProviderStatus();
    const dryCaps = await dryRunAdapter.capabilities();
    const indesignCaps = await indesignAdapter.capabilities();
    const automaticLocal = Boolean(app.locals.automaticLocal);
    const restoreQuarantine = ctx.restoreQuarantine;
    const executionAuthorityProvisioned = restoreQuarantine
      ? false
      : inspectAuthorityStorage(ctx.executionAuthorityRoot) === 'present';
    const approvalKeyConfigured = Boolean(ctx.approvalHmacKey);
    const sessionAuthenticated = Boolean(localPairing.authenticate(getCookie(req, 'folio_local_session')));
    const probeRequested = req.query.probeNative === '1';
    const liveBridge = await evaluateLiveNativeBridgeStatus(
      app,
      {
        automaticLocal,
        localPairingEnabled: localPairing.enabled,
        sessionAuthenticated,
        executionAuthorityProvisioned,
        approvalKeyConfigured,
      },
      { probe: probeRequested },
    );

    const securityNotice = restoreQuarantine
      ? 'Geri yüklenen veri kökü salt okunur karantina modundadır. Normal yazma modunda başlatmadan önce çevrimdışı `tools/local-backup.ts reprovision-restored` komutu çalıştırılmalıdır.'
      : automaticLocal
        ? liveBridge.nativeMutationEnabled
          ? 'Yerel taslak işlemleri ve koordineli Adobe InDesign köprüsü otomatik modda etkin. Yayın kararı editöre aittir.'
          : 'Yerel taslak işlemleri otomatik uygulanır. Yayın kararı editöre aittir.'
        : liveBridge.nativeMutationEnabled
          ? 'Yerel eşleştirme ve koordineli Adobe InDesign yürütme yetkisi etkin. Yayın kararı editöre aittir.'
          : 'Yerel eşleştirme sırrı yalnızca bu iş istasyonunda açıkça yapılandırıldığında onay kaydı oluşturabilir. Yerel belge değişikliği bu sürümde devre dışıdır.';

    res.json({
      status: 'ok',
      phase: 'Phase A.5 — Reliability, Security & Real-Document Readiness',
      storageMode: 'local-durable-projects-sources-and-artifacts',
      deploymentScope: 'loopback-single-user-dev-only',
      localPairingEnabled: localPairing.enabled,
      localMode: automaticLocal ? 'auto' : 'manual',
      automaticLocal,
      restoreQuarantine,
      executionAuthorityProvisioned,
      approvalKeyConfigured,
      ...(agentProposalsEnabled ? { agentProposalsEnabled } : {}),
      nativeMutationEnabled: liveBridge.nativeMutationEnabled,
      nativeBridge: liveBridge.probe,
      jobRecoveryDiagnostics: jobStore.getRecoveryDiagnostics(),
      approvalClaimDiagnostics: claimJournal.getRecoveryDiagnostics(),
      securityNotice,
      aiProvider: aiStatus,
      renderers: [
        { id: dryRunAdapter.id, label: dryRunAdapter.label, capabilities: dryCaps, connected: true },
        {
          id: indesignAdapter.id,
          label: indesignAdapter.label,
          capabilities: liveBridge.connected ? [...liveBridge.capabilities] : indesignCaps,
          connected: liveBridge.connected,
          reason: liveBridge.reason,
        },
      ],
    });
  });

  // 2. GET /api/projects
  app.get('/api/projects', (_req, res) => {
    res.json({ projects: repository.listProjects() });
  });

  // 3. POST /api/projects
  app.post('/api/projects', (req, res) => {
    try {
      const { name, publicationTitle, issnOrCode } = req.body ?? {};
      const trimmedName = typeof name === 'string' ? name.trim() : '';
      if (!trimmedName) return res.status(400).json({ error: 'Proje adı (name) zorunludur.' });
      if (trimmedName.length > PROJECT_NAME_MAX_LENGTH) {
        return res.status(400).json({ error: `Proje adı (name) en fazla ${PROJECT_NAME_MAX_LENGTH} karakter olabilir.` });
      }
      const trimmedPublicationTitle = typeof publicationTitle === 'string' ? publicationTitle.trim() : '';
      if (!trimmedPublicationTitle) {
        return res.status(400).json({ error: 'Yayın/dergi adı (publicationTitle) zorunludur.' });
      }
      if (trimmedPublicationTitle.length > PUBLICATION_TITLE_MAX_LENGTH) {
        return res.status(400).json({ error: `Yayın/dergi adı (publicationTitle) en fazla ${PUBLICATION_TITLE_MAX_LENGTH} karakter olabilir.` });
      }
      const created = repository.createProject({
        name: trimmedName,
        publicationTitle: trimmedPublicationTitle,
        issnOrCode,
      });
      return res.status(201).json({ project: created });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  // 4. GET /api/projects/:projectId (Legacy full snapshot — backward compatible with streaming async gzip + ETag)
  app.get('/api/projects/:projectId', (req, res) => {
    const snap = repository.getWorkspaceSnapshot(req.params.projectId);
    if (!snap) return res.status(404).json({ error: 'Proje bulunamadı.' });
    const rev = repository.getProjectRevision(req.params.projectId);
    return sendJsonWithEtagAndGzip(req, res, snap, `snap-r${rev}`);
  });

  // 4a. GET /api/projects/:projectId/overview
  app.get('/api/projects/:projectId/overview', (req, res) => {
    const overview = repository.getProjectOverviewV2(req.params.projectId);
    if (!overview) return res.status(404).json({ error: 'Proje bulunamadı.' });
    return sendJsonWithEtagAndGzip(req, res, overview, `overview-r${overview.projectRevision}`);
  });

  // 4b. GET /api/projects/:projectId/files?limit=&cursor=
  app.get('/api/projects/:projectId/files', (req, res) => {
    try {
      const { limit, cursor } = parsePaginationQuery(req.query);
      const page = repository.listProjectFilesPage(req.params.projectId, { limit, cursor });
      if (!page) return res.status(404).json({ error: 'Proje bulunamadı.' });
      return sendJsonWithEtagAndGzip(req, res, page, `files-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4c. GET /api/projects/:projectId/articles?limit=&cursor=&fields=summary|full
  app.get('/api/projects/:projectId/articles', (req, res) => {
    try {
      const { limit, cursor, fields } = parsePaginationQuery(req.query, { allowFields: true });
      const page = repository.listProjectArticlesPage(req.params.projectId, { limit, cursor, fields });
      if (!page) return res.status(404).json({ error: 'Proje bulunamadı.' });
      return sendJsonWithEtagAndGzip(req, res, page, `articles-${fields ?? 'summary'}-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4d. GET /api/projects/:projectId/articles/:articleId (lazy full detail hydration)
  app.get('/api/projects/:projectId/articles/:articleId', (req, res) => {
    const { projectId, articleId } = req.params;
    if (!repository.hasProject(projectId)) return res.status(404).json({ error: 'Proje bulunamadı.' });
    const article = repository.getArticle(articleId);
    const sourceFile = article ? repository.getFile(article.sourceFileId) : undefined;
    if (!article || !sourceFile || sourceFile.projectId !== projectId) {
      return res.status(404).json({ error: 'Bu projede istenen makale bulunamadı.' });
    }
    const rev = repository.getProjectRevision(projectId);
    return sendJsonWithEtagAndGzip(req, res, { article, projectRevision: rev }, `article-${articleId}-r${rev}`);
  });

  // 4e. GET /api/projects/:projectId/idml-reports?limit=&cursor=&fields=summary|full
  app.get('/api/projects/:projectId/idml-reports', (req, res) => {
    try {
      const { limit, cursor, fields } = parsePaginationQuery(req.query, { allowFields: true });
      const page = repository.listProjectIdmlReportsPage(req.params.projectId, { limit, cursor, fields });
      if (!page) return res.status(404).json({ error: 'Proje bulunamadı.' });
      return sendJsonWithEtagAndGzip(req, res, page, `idml-${fields ?? 'summary'}-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4f. GET /api/projects/:projectId/idml-reports/:fileId (lazy full detail hydration)
  app.get('/api/projects/:projectId/idml-reports/:fileId', (req, res) => {
    const { projectId, fileId } = req.params;
    if (!repository.hasProject(projectId)) return res.status(404).json({ error: 'Proje bulunamadı.' });
    const file = repository.getFile(fileId);
    const report = file && file.projectId === projectId ? repository.getIdmlReport(fileId) : undefined;
    if (!report) {
      return res.status(404).json({ error: 'Bu projede istenen IDML yapısal denetim raporu bulunamadı.' });
    }
    const rev = repository.getProjectRevision(projectId);
    return sendJsonWithEtagAndGzip(req, res, { idmlReport: report, projectRevision: rev }, `idml-${fileId}-r${rev}`);
  });

  // 4g. GET /api/projects/:projectId/issue-plans?limit=&cursor=
  app.get('/api/projects/:projectId/issue-plans', (req, res) => {
    try {
      const { limit, cursor } = parsePaginationQuery(req.query);
      const page = repository.listProjectIssuePlansPage(req.params.projectId, { limit, cursor });
      if (!page) return res.status(404).json({ error: 'Proje bulunamadı.' });
      return sendJsonWithEtagAndGzip(req, res, page, `plans-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4h. GET /api/projects/:projectId/compositions?limit=&cursor=
  app.get('/api/projects/:projectId/compositions', (req, res) => {
    try {
      const { limit, cursor } = parsePaginationQuery(req.query);
      const page = repository.listProjectCompositionsPage(req.params.projectId, { limit, cursor });
      if (!page) return res.status(404).json({ error: 'Proje bulunamadı.' });
      return sendJsonWithEtagAndGzip(req, res, page, `compositions-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // Read-only, project-scoped Story Flow analysis. Client values are selectors and freshness preconditions only.
  app.post('/api/projects/:projectId/story-flow/analysis', (req, res) =>
    handleStoryFlowEndpoint({
      server: ctx,
      req,
      res,
      run: () => storyFlowReviewService.analyze(req.params.projectId, req.body),
      exceedsLimit: (r) => r.analysis.observedFrameIds.length > 256 || r.analysis.diagnostics.length > 256,
      fallbackError: 'STORY_FLOW_ANALYSIS_FAILED',
    }),
  );

  // Continuation evaluation is read-only and never creates an approval, job, artifact, or native operation.
  app.post('/api/projects/:projectId/story-flow/continuation', (req, res) =>
    handleStoryFlowEndpoint({
      server: ctx,
      req,
      res,
      run: () => storyFlowReviewService.continuation(req.params.projectId, req.body),
      exceedsLimit: (r) => r.result.alternatives.some((alt) => alt.observedStructure.frameIds.length > 256),
      fallbackError: 'STORY_FLOW_CONTINUATION_FAILED',
    }),
  );

  // Design DNA extraction, review lifecycle, era-drift, and editorial override trace endpoints
  app.get('/api/projects/:projectId/design-dna', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const hasEraId = Object.prototype.hasOwnProperty.call(req.query, 'eraId');
    const parsedEraId = hasEraId ? z.string().trim().min(1).max(80).safeParse(req.query.eraId) : null;
    if (parsedEraId && !parsedEraId.success) return res.status(422).json({ error: 'Dönem kimliği geçersiz.' });
    const eraId = parsedEraId?.success ? parsedEraId.data : undefined;
    const projection = repository.getDesignDnaProjection(req.params.projectId, eraId);
    if (!projection || (eraId && !projection.eraFound)) return res.status(404).json({ error: 'Proje bulunamadı.' });
    return res.json({
      designProfile: projection.designProfile,
      designDna: projection.designDna,
      projectRevision: repository.getProjectRevision(req.params.projectId),
    });
  });

  // Read-only validated constraint-bundle export (preserves #151 contract without mutating state)
  app.get('/api/projects/:projectId/design-dna/bundle', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const eraId = isNonBlankString(req.query.eraId) ? req.query.eraId.trim() : undefined;
    try {
      const bundle = repository.buildProjectDesignDnaBundle(req.params.projectId, eraId);
      if (!bundle) {
        return res.status(404).json({ error: 'Bu proje için doğrulanabilir Tasarım DNA kısıt paketi bulunamadı.' });
      }
      return res.json(bundle);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/extract', (req, res) =>
    handleDesignDnaMutation({
      server: ctx,
      req,
      res,
      schema: DesignDnaExtractRequestSchema,
      notFoundPrefixes: ['PROJE_BULUNAMADI'],
      execute: (data) => repository.extractDesignDna(req.params.projectId, data),
    }),
  );

  app.post('/api/projects/:projectId/design-dna/active-era', (req, res) =>
    handleDesignDnaMutation({
      server: ctx,
      req,
      res,
      schema: DesignDnaActiveEraRequestSchema,
      notFoundPrefixes: ['PROJE_BULUNAMADI', 'DESIGN_DNA_ERA_NOT_FOUND'],
      execute: (data) => repository.setActiveDesignEra(req.params.projectId, data.eraId, data.expectedStateVersion),
    }),
  );

  app.post('/api/projects/:projectId/design-dna/rules/:ruleId/review', (req, res) =>
    handleDesignDnaMutation({
      server: ctx,
      req,
      res,
      schema: DesignDnaReviewRequestSchema,
      notFoundPrefixes: ['PROJE_BULUNAMADI', 'DESIGN_DNA_RULE_NOT_FOUND'],
      execute: (data) => repository.reviewDesignDnaRule(req.params.projectId, req.params.ruleId, data),
    }),
  );

  app.post('/api/projects/:projectId/design-dna/archetypes/:archetypeId/review', (req, res) =>
    handleDesignDnaMutation({
      server: ctx,
      req,
      res,
      schema: DesignDnaReviewRequestSchema,
      notFoundPrefixes: ['PROJE_BULUNAMADI', 'DESIGN_DNA_ARCHETYPE_NOT_FOUND'],
      execute: (data) => repository.reviewDesignDnaArchetype(req.params.projectId, req.params.archetypeId, data),
    }),
  );

  app.post('/api/projects/:projectId/design-dna/overrides', (req, res) =>
    handleDesignDnaMutation({
      server: ctx,
      req,
      res,
      schema: DesignDnaOverrideRequestSchema,
      notFoundPrefixes: ['PROJE_BULUNAMADI', 'MAKALE_BULUNAMADI', 'DESIGN_DNA_ARCHETYPE_NOT_FOUND'],
      successStatus: 201,
      execute: (data) => repository.recordDesignDnaOverride(req.params.projectId, data),
    }),
  );

  if (agentProposalsEnabled) {
    if (!ctx.writerFenceToken) {
      throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
    }
    registerProposalRoutes(
      app,
      repository,
      dataRoot,
      process.env.FOLIOWEAVE_INBOX_DIR,
      persistCommittedSourceArtifact,
      issueCompositionService,
      (req) => localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId,
      { mode: 'fenced', token: ctx.writerFenceToken },
    );
  }

  // 5. POST /api/projects/:projectId/files (Multipart upload)
  app.post('/api/projects/:projectId/files', upload.single('file'), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!req.file) return res.status(400).json({ error: 'Yüklenecek dosya (file) bulunamadı.' });
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const result = await repository.ingestBuffer(projectId, originalName, req.file.buffer, false);
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(projectId, result.file, req.file.buffer);
      return res.status(201).json({
        ...result,
        artifact,
        artifactStorage,
        projectRevision: repository.getProjectRevision(projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  // 5b. POST /api/projects/:projectId/files/:fileId/artifact-sync
  app.post('/api/projects/:projectId/files/:fileId/artifact-sync', wrapWriterRoute(async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'ARTIFACT_SYNC_LOCAL_ORIGIN_REQUIRED' });
    res.setHeader('Cache-Control', 'no-store');
    const { projectId, fileId } = req.params;
    const file = repository.getFile(fileId);
    if (!file || file.projectId !== projectId) {
      return res.status(404).json({ error: 'DOSYA_BULUNAMADI: İstenen dosya bu projede bulunamadı.' });
    }
    if (file.status === 'rejected' || file.status === 'unsupported') {
      return res.status(422).json({
        error: 'DOSYA_KABUL_EDILMEDI: Reddedilen veya desteklenmeyen dosya için artifakt senkronizasyonu yapılamaz.',
      });
    }
    const bytes = repository.getFileBuffer(fileId);
    if (!bytes) return res.status(404).json({ error: 'KAYNAK_BAYT_BULUNAMADI: Dosyanın kalıcı baytları bulunamadı.' });
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== file.sha256 || bytes.byteLength !== file.sizeBytes) {
      return res.status(422).json({ error: 'PERSISTED_SOURCE_INTEGRITY_MISMATCH' });
    }
    assertWritable();
    const { artifact, artifactStorage } = await persistCommittedSourceArtifact(projectId, file, bytes);
    if (artifactStorage.status === 'failed' || !artifact) {
      return res.status(503).json({
        file,
        artifact: null,
        artifactStorage,
        error: artifactStorage.status === 'failed' ? artifactStorage.error : 'ARTIFACT_SYNC_FAILED',
      });
    }
    return res.status(200).json({ file, artifact, artifactStorage });
  }));

  // 6. POST /api/projects/:projectId/fixtures
  app.post('/api/projects/:projectId/fixtures', async (req, res) => {
    try {
      const { projectId } = req.params;
      const { fixtureKey } = req.body ?? {};
      const builder = typeof fixtureKey === 'string' && Object.hasOwn(SYNTHETIC_FIXTURES, fixtureKey)
        ? SYNTHETIC_FIXTURES[fixtureKey]
        : undefined;
      if (!builder) return res.status(400).json({ error: `Bilinmeyen sentetik test fikstürü: ${fixtureKey}` });

      const buffer = await builder();
      const result = await repository.ingestBuffer(projectId, fixtureKey, buffer, true);
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(projectId, result.file, buffer);
      return res.status(201).json({
        ...result,
        artifact,
        artifactStorage,
        projectRevision: repository.getProjectRevision(projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  // 7. GET /api/files/:fileId/inspection
  app.get('/api/files/:fileId/inspection', (req, res) => {
    const report = repository.getIdmlReport(req.params.fileId);
    if (!report) return res.status(404).json({ error: 'Bu dosya için IDML yapısal denetim raporu bulunamadı.' });
    return res.json(report);
  });

  // 8. GET /api/files/:fileId/articles
  app.get('/api/files/:fileId/articles', (req, res) => {
    const article = repository.getArticleByFileId(req.params.fileId);
    if (!article) return res.status(404).json({ error: 'Bu dosya için ayrıştırılmış DOCX makalesi bulunamadı.' });
    return res.json(article);
  });

  // 9. GET /api/files/:fileId/download
  app.get('/api/files/:fileId/download', (req, res) => {
    if (!isSupportedDownloadRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    const file = repository.getFile(req.params.fileId);
    if (!file) return res.status(404).json({ error: 'Dosya bulunamadı.' });
    if (file.status === 'rejected') return res.status(403).json({ error: 'Reddedilen dosyalar indirilemez.' });
    const buf = repository.getFileBuffer(req.params.fileId);
    if (!buf) return res.status(404).json({ error: 'Dosya bulunamadı.' });

    const { contentType, allowInline } = evaluateFileDownloadPolicy(file, buf, req.query.inline === '1');
    const safeFilename = sanitizeFilename(file.sanitizedName);
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
    res.setHeader('X-Source-SHA256', file.sha256);
    res.setHeader('Content-Disposition', `${allowInline ? 'inline' : 'attachment'}; filename="${safeFilename}"`);
    return res.send(buf);
  });

  app.get('/api/artifacts/:artifactId/download', async (req, res) => {
    if (!isSupportedDownloadRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    try {
      const metadata = await artifactStore.get(req.params.artifactId);
      if (!metadata) return res.status(404).json({ error: 'Üretim çıktısı bulunamadı.' });
      const bytes = await artifactStore.read(metadata.artifactId);
      const { extension, contentType } = detectArtifactFormat(bytes);
      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Artifact-SHA256', metadata.sha256);
      res.setHeader('X-Validation-Status', metadata.validationStatus);
      const fileName =
        metadata.kind === 'report'
          ? `folio-${metadata.artifactId}-qc.${extension}`
          : `folio-${metadata.artifactId}.${extension}`;
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(bytes);
    } catch {
      return res.status(409).json({ error: 'Üretim çıktısı bütünlük denetiminden geçmedi.' });
    }
  });
}
