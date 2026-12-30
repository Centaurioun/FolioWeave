import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import multer from 'multer';
import { z } from 'zod';
import { getAIProviderStatus } from '../packages/ai-provider/src/index.ts';
import {
  buildNonIdmlZipBuffer,
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { sanitizeFilename } from '../src/server/repository.ts';
import { registerProposalRoutes } from '../src/server/agent-proposal-routes.ts';
import { registerDesignDnaActiveEraRoute } from '../src/server/design-dna-routes.ts';
import { StoryFlowServiceError } from '../src/server/story-flow-service.ts';
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import {
  acceptsGzip,
  DOWNLOAD_CSP_HEADER,
  expectedSourceMimeType,
  getCookie,
  type ServerRouteContext,
} from './server-context.ts';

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
  app.get('/api/health', async (_req, res) => {
    const aiStatus = getAIProviderStatus();
    const dryCaps = await dryRunAdapter.capabilities();
    const indesignCaps = await indesignAdapter.capabilities();
    res.json({
      status: 'ok',
      phase: 'Phase A.5 — Reliability, Security & Real-Document Readiness',
      storageMode: 'local-durable-projects-sources-and-artifacts',
      deploymentScope: 'loopback-single-user-dev-only',
      localPairingEnabled: localPairing.enabled,
      ...(agentProposalsEnabled ? { agentProposalsEnabled } : {}),
      nativeMutationEnabled: false,
      jobRecoveryDiagnostics: jobStore.getRecoveryDiagnostics(),
      approvalClaimDiagnostics: claimJournal.getRecoveryDiagnostics(),
      securityNotice:
        'Yerel eşleştirme sırrı yalnızca bu iş istasyonunda açıkça yapılandırıldığında onay kaydı oluşturabilir. Yerel belge değişikliği bu sürümde devre dışıdır.',
      aiProvider: aiStatus,
      renderers: [
        {
          id: dryRunAdapter.id,
          label: dryRunAdapter.label,
          capabilities: dryCaps,
          connected: true,
        },
        {
          id: indesignAdapter.id,
          label: indesignAdapter.label,
          capabilities: indesignCaps,
          connected: false,
          reason: 'Yerel Adobe InDesign UXP köprüsü henüz bağlı değil (Faz D).',
        },
      ],
    });
  });

  // 2. GET /api/projects
  app.get('/api/projects', (_req, res) => {
    res.json({
      projects: repository.listProjects(),
    });
  });

  // 3. POST /api/projects
  app.post('/api/projects', (req, res) => {
    try {
      const { name, publicationTitle, issnOrCode } = req.body ?? {};
      if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Proje adı (name) zorunludur.' });
      }
      if (!publicationTitle || typeof publicationTitle !== 'string' || !publicationTitle.trim()) {
        return res.status(400).json({ error: 'Yayın/dergi adı (publicationTitle) zorunludur.' });
      }
      const created = repository.createProject({
        name,
        publicationTitle,
        issnOrCode,
      });
      return res.status(201).json({ project: created });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  // 4. GET /api/projects/:projectId
  app.get('/api/projects/:projectId', (req, res) => {
    const snap = repository.getWorkspaceSnapshot(req.params.projectId);
    if (!snap) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    res.setHeader('Vary', 'Accept-Encoding');
    if (acceptsGzip(req.header('accept-encoding'))) {
      const compressed = gzipSync(Buffer.from(JSON.stringify(snap), 'utf8'));
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', String(compressed.byteLength));
      return res.status(200).end(compressed);
    }
    return res.json(snap);
  });

  // Read-only, project-scoped Story Flow analysis. Client values are selectors and freshness preconditions only.
  app.post('/api/projects/:projectId/story-flow/analysis', async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'STORY_FLOW_LOCAL_ORIGIN_REQUIRED' });
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await storyFlowReviewService.analyze(req.params.projectId, req.body);
      if (result.analysis.observedFrameIds.length > 256 || result.analysis.diagnostics.length > 256) {
        return res.status(413).json({ error: 'STORY_FLOW_RESPONSE_LIMIT_EXCEEDED' });
      }
      return res.json(result);
    } catch (error) {
      if (error instanceof StoryFlowServiceError) return res.status(error.status).json({ error: error.code });
      return res.status(422).json({ error: 'STORY_FLOW_ANALYSIS_FAILED' });
    }
  });

  // Continuation evaluation is read-only and never creates an approval, job, artifact, or native operation.
  app.post('/api/projects/:projectId/story-flow/continuation', async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'STORY_FLOW_LOCAL_ORIGIN_REQUIRED' });
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await storyFlowReviewService.continuation(req.params.projectId, req.body);
      if (result.result.alternatives.some((alternative) => alternative.observedStructure.frameIds.length > 256)) {
        return res.status(413).json({ error: 'STORY_FLOW_RESPONSE_LIMIT_EXCEEDED' });
      }
      return res.json(result);
    } catch (error) {
      if (error instanceof StoryFlowServiceError) return res.status(error.status).json({ error: error.code });
      return res.status(422).json({ error: 'STORY_FLOW_CONTINUATION_FAILED' });
    }
  });

  // Design DNA extraction, review lifecycle, era-drift, and editorial override trace endpoints
  app.get('/api/projects/:projectId/design-dna', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const hasEraId = Object.prototype.hasOwnProperty.call(req.query, 'eraId');
    const parsedEraId = hasEraId
      ? z.string().trim().min(1).max(80).safeParse(req.query.eraId)
      : null;
    if (parsedEraId && !parsedEraId.success) {
      return res.status(422).json({ error: 'Dönem kimliği geçersiz.' });
    }
    const eraId = parsedEraId?.success ? parsedEraId.data : undefined;
    const projection = repository.getDesignDnaProjection(req.params.projectId, eraId);
    if (!projection || (eraId && !projection.eraFound)) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    return res.json({
      designProfile: projection.designProfile,
      designDna: projection.designDna,
    });
  });

  // Read-only validated constraint-bundle export (preserves #151 contract without mutating state)
  app.get('/api/projects/:projectId/design-dna/bundle', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const eraId = typeof req.query.eraId === 'string' && req.query.eraId.trim().length > 0
      ? req.query.eraId.trim()
      : undefined;
    try {
      const bundle = repository.buildProjectDesignDnaBundle(req.params.projectId, eraId);
      if (!bundle) {
        return res.status(404).json({
          error: 'Bu proje için doğrulanabilir Tasarım DNA kısıt paketi bulunamadı.',
        });
      }
      return res.json(bundle);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/extract', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaExtractRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.extractDesignDna(req.params.projectId, parsed.data);
      return res.json(result);
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      const status = message.startsWith('PROJE_BULUNAMADI') ? 404 : 422;
      return res.status(status).json({ error: message });
    }
  });

  registerDesignDnaActiveEraRoute(app, {
    repository,
    assertWritable,
    isStandardLoopbackApiRequest,
    isProjectWriterAuthorityError,
  });

  app.post('/api/projects/:projectId/design-dna/rules/:ruleId/review', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaReviewRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.reviewDesignDnaRule(req.params.projectId, req.params.ruleId, parsed.data);
      return res.json(result);
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      if (message.startsWith('DESIGN_DNA_VERSION_CONFLICT')) {
        return res.status(409).json({
          error: message,
          currentStateVersion: repository.getDesignDnaSummary(req.params.projectId)?.stateVersion ?? null,
        });
      }
      const status =
        message.startsWith('PROJE_BULUNAMADI') || message.startsWith('DESIGN_DNA_RULE_NOT_FOUND')
          ? 404
          : 422;
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/archetypes/:archetypeId/review', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaReviewRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.reviewDesignDnaArchetype(
        req.params.projectId,
        req.params.archetypeId,
        parsed.data
      );
      return res.json(result);
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      if (message.startsWith('DESIGN_DNA_VERSION_CONFLICT')) {
        return res.status(409).json({
          error: message,
          currentStateVersion: repository.getDesignDnaSummary(req.params.projectId)?.stateVersion ?? null,
        });
      }
      const status =
        message.startsWith('PROJE_BULUNAMADI') || message.startsWith('DESIGN_DNA_ARCHETYPE_NOT_FOUND')
          ? 404
          : 422;
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/overrides', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaOverrideRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.recordDesignDnaOverride(req.params.projectId, parsed.data);
      return res.status(201).json(result);
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      if (message.startsWith('DESIGN_DNA_VERSION_CONFLICT')) {
        return res.status(409).json({
          error: message,
          currentStateVersion: repository.getDesignDnaSummary(req.params.projectId)?.stateVersion ?? null,
        });
      }
      const status =
        message.startsWith('PROJE_BULUNAMADI') ||
        message.startsWith('MAKALE_BULUNAMADI') ||
        message.startsWith('DESIGN_DNA_ARCHETYPE_NOT_FOUND')
          ? 404
          : 422;
      return res.status(status).json({ error: message });
    }
  });

  if (agentProposalsEnabled) {
    registerProposalRoutes(app, repository, dataRoot, process.env.FOLIOWEAVE_INBOX_DIR,
      persistCommittedSourceArtifact, issueCompositionService, req => localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId);
  }

  // 5. POST /api/projects/:projectId/files (Multipart upload)
  app.post('/api/projects/:projectId/files', upload.single('file'), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!req.file) {
        return res.status(400).json({ error: 'Yüklenecek dosya (file) bulunamadı.' });
      }
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const result = await repository.ingestBuffer(
        projectId,
        originalName,
        req.file.buffer,
        false
      );
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(
        projectId,
        result.file,
        req.file.buffer
      );
      return res.status(201).json({ ...result, artifact, artifactStorage });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

  // 5b. POST /api/projects/:projectId/files/:fileId/artifact-sync (Idempotent recovery for post-commit artifact-store failures)
  app.post('/api/projects/:projectId/files/:fileId/artifact-sync', wrapWriterRoute(async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'ARTIFACT_SYNC_LOCAL_ORIGIN_REQUIRED' });
    }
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
    if (!bytes) {
      return res.status(404).json({ error: 'KAYNAK_BAYT_BULUNAMADI: Dosyanın kalıcı baytları bulunamadı.' });
    }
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

  // 6. POST /api/projects/:projectId/fixtures (Generate & ingest a synthetic redistributable fixture)
  app.post('/api/projects/:projectId/fixtures', async (req, res) => {
    try {
      const { projectId } = req.params;
      const { fixtureKey } = req.body ?? {};
      let buffer: Buffer;
      let fileName: string;

      switch (fixtureKey) {
        case 'minimal-valid.idml':
          buffer = await buildSyntheticIdmlBuffer('minimal-valid');
          fileName = 'minimal-valid.idml';
          break;
        case 'two-stories.idml':
          buffer = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
          fileName = 'two-stories.idml';
          break;
        case 'threaded-story.idml':
          buffer = await buildSyntheticIdmlBuffer('threaded-story');
          fileName = 'threaded-story.idml';
          break;
        case 'broken-ref.idml':
          buffer = await buildSyntheticIdmlBuffer('broken-ref');
          fileName = 'broken-ref.idml';
          break;
        case 'xxe-attack.idml':
          buffer = await buildSyntheticIdmlBuffer('xxe-attack');
          fileName = 'xxe-attack.idml';
          break;
        case 'nested-groups-and-master.idml':
          buffer = await buildSyntheticIdmlBuffer('nested-groups-and-master');
          fileName = 'nested-groups-and-master.idml';
          break;
        case 'thread-anomalies.idml':
          buffer = await buildSyntheticIdmlBuffer('thread-anomalies');
          fileName = 'thread-anomalies.idml';
          break;
        case 'non-idml.zip':
          buffer = await buildNonIdmlZipBuffer();
          fileName = 'non-idml.zip';
          break;
        case 'simple-article.docx':
          buffer = await buildSyntheticDocxBuffer('simple-article');
          fileName = 'simple-article.docx';
          break;
        case 'plain-article.docx':
          buffer = await buildSyntheticDocxBuffer('plain-article');
          fileName = 'plain-article.docx';
          break;
        case 'complex-article.docx':
          buffer = await buildSyntheticDocxBuffer('complex-article');
          fileName = 'complex-article.docx';
          break;
        case 'revisions-and-formatting.docx':
          buffer = await buildSyntheticDocxBuffer('revisions-and-formatting');
          fileName = 'revisions-and-formatting.docx';
          break;
        case 'sample-source-proof.pdf':
          buffer = buildSampleSourceProofPdfBuffer();
          fileName = 'sample-source-proof.pdf';
          break;
        default:
          return res.status(400).json({ error: `Bilinmeyen sentetik test fikstürü: ${fixtureKey}` });
      }

      const result = await repository.ingestBuffer(
        projectId,
        fileName,
        buffer,
        true // marked as synthetic sample/test fixture
      );
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(
        projectId,
        result.file,
        buffer
      );
      return res.status(201).json({ ...result, artifact, artifactStorage });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

  // 7. GET /api/files/:fileId/inspection
  app.get('/api/files/:fileId/inspection', (req, res) => {
    const report = repository.getIdmlReport(req.params.fileId);
    if (!report) {
      return res.status(404).json({ error: 'Bu dosya için IDML yapısal denetim raporu bulunamadı.' });
    }
    return res.json(report);
  });

  // 8. GET /api/files/:fileId/articles
  app.get('/api/files/:fileId/articles', (req, res) => {
    const article = repository.getArticleByFileId(req.params.fileId);
    if (!article) {
      return res.status(404).json({ error: 'Bu dosya için ayrıştırılmış DOCX makalesi bulunamadı.' });
    }
    return res.json(article);
  });

  // 9. GET /api/files/:fileId/download
  app.get('/api/files/:fileId/download', (req, res) => {
    if (!isSupportedDownloadRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    const file = repository.getFile(req.params.fileId);
    if (!file) {
      return res.status(404).json({ error: 'Dosya bulunamadı.' });
    }
    if (file.status === 'rejected') {
      return res.status(403).json({ error: 'Reddedilen dosyalar indirilemez.' });
    }
    const buf = repository.getFileBuffer(req.params.fileId);
    if (!buf) {
      return res.status(404).json({ error: 'Dosya bulunamadı.' });
    }
    const pdfSignature = Buffer.from('%PDF-', 'ascii');
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageMimeMatches = file.kind === 'image' && (file.mimeType === 'image/png' || file.mimeType === 'image/jpeg');
    const fileMimeMatchesKind = file.kind === 'image'
      ? imageMimeMatches
      : expectedSourceMimeType(file.kind) === file.mimeType;
    const contentSignatureMatches = file.kind === 'pdf'
      ? buf.subarray(0, pdfSignature.length).equals(pdfSignature)
      : file.kind === 'image' && (
          (file.mimeType === 'image/png' && buf.subarray(0, pngSignature.length).equals(pngSignature)) ||
          (file.mimeType === 'image/jpeg' && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9)
        );
    const supportedStatus = file.status === 'parsed' || file.status === 'partially-parsed';
    const trustedAttachmentMetadata = supportedStatus && fileMimeMatchesKind &&
      (file.kind !== 'pdf' && file.kind !== 'image' || contentSignatureMatches);
    const allowInline =
      req.query.inline === '1' &&
      file.status === 'parsed' &&
      (file.kind === 'pdf' || file.kind === 'image') &&
      fileMimeMatchesKind && contentSignatureMatches;
    const safeFilename = sanitizeFilename(file.sanitizedName);
    res.setHeader('Content-Type', trustedAttachmentMetadata ? file.mimeType : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
    res.setHeader('X-Source-SHA256', file.sha256);
    res.setHeader(
      'Content-Disposition',
      `${allowInline ? 'inline' : 'attachment'}; filename="${safeFilename}"`
    );
    return res.send(buf);
  });

  app.get('/api/artifacts/:artifactId/download', async (req, res) => {
    try {
      const metadata = await artifactStore.get(req.params.artifactId);
      if (!metadata) return res.status(404).json({ error: 'Üretim çıktısı bulunamadı.' });
      const bytes = await artifactStore.read(metadata.artifactId);
      const isZip = bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
      const firstNameLength = isZip && bytes.length >= 30 ? bytes.readUInt16LE(26) : 0;
      const firstExtraLength = isZip && bytes.length >= 30 ? bytes.readUInt16LE(28) : 0;
      const firstEntryName = firstNameLength ? bytes.toString('utf8', 30, 30 + firstNameLength) : '';
      const firstEntryStart = 30 + firstNameLength + firstExtraLength;
      const firstEntrySize = isZip && bytes.length >= 22 ? bytes.readUInt32LE(18) : 0;
      const isIdml = isZip && firstEntryName === 'mimetype' && bytes.readUInt16LE(8) === 0 &&
        bytes.subarray(firstEntryStart, firstEntryStart + firstEntrySize).toString('utf8') === 'application/vnd.adobe.indesign-idml-package';
      const isJson = !isZip && /^[\s\uFEFF]*[\[{]/.test(bytes.subarray(0, 128).toString('utf8'));
      const extension = isIdml ? 'idml' : isZip ? 'zip' : isJson ? 'json' : 'bin';
      res.setHeader('Content-Type', isIdml ? 'application/vnd.adobe.indesign-idml-package' : isZip ? 'application/zip' : isJson ? 'application/json; charset=utf-8' : 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Artifact-SHA256', metadata.sha256);
      res.setHeader('X-Validation-Status', metadata.validationStatus);
      const fileName = metadata.kind === 'report' ? `folio-${metadata.artifactId}-qc.${extension}` : `folio-${metadata.artifactId}.${extension}`;
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(bytes);
    } catch {
      return res.status(409).json({ error: 'Üretim çıktısı bütünlük denetiminden geçmedi.' });
    }
  });
}
