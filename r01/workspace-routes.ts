import crypto from 'node:crypto';
import path from 'node:path';
import { chmodSync, closeSync, constants as fsConstants, createWriteStream, lstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import multer from 'multer';
import { z } from 'zod';
import { evaluateLiveNativeBridgeStatus } from '../packages/native-bridge/src/live-bridge-status.ts';
import { getAIProviderStatus } from '../packages/ai-provider/src/index.ts';
import { sanitizeFilename } from '../src/server/repository.ts';
import { registerProposalRoutes } from '../src/server/agent-proposal-routes.ts';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import {
  acceptsGzip,
  DOWNLOAD_CSP_HEADER,
  getCookie,
  type ServerRouteContext,
} from './server-context.ts';
import {
  detectArtifactFormat,
  evaluateFileDownloadPolicy,
  handleDesignDnaMutation,
  handleStoryFlowEndpoint,
  SYNTHETIC_FIXTURES,
} from './neon106/workspace-route-helpers.ts';

function createPrivateTempUploadStorage(resolveUploadDir: () => string): multer.StorageEngine {
  return {
    _handleFile(_req, file, cb) {
      const uploadDir = resolveUploadDir();
      try {
        mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
        const dirStat = lstatSync(uploadDir);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
          cb(new Error('Unsafe upload temp directory'));
          return;
        }
        if ((dirStat.mode & 0o077) !== 0) chmodSync(uploadDir, 0o700);
      } catch (err) {
        cb(err as Error);
        return;
      }
      const tempFilePath = path.join(uploadDir, `.upload-${crypto.randomUUID()}.tmp`);
      let fd: number;
      try {
        fd = openSync(
          tempFilePath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
          0o600,
        );
      } catch (err) {
        cb(err as Error);
        return;
      }
      const outStream = createWriteStream('', { fd, autoClose: true });
      let size = 0;
      let finished = false;
      const fail = (err: Error) => {
        if (finished) return;
        finished = true;
        outStream.destroy();
        unlink(tempFilePath).catch(() => undefined).finally(() => cb(err));
      };
      file.stream.on('data', (chunk: Buffer) => { size += chunk.length; });
      file.stream.on('error', fail);
      outStream.on('error', fail);
      outStream.on('finish', () => {
        if (finished) return;
        finished = true;
        cb(null, {
          path: tempFilePath,
          size,
          destination: uploadDir,
          filename: path.basename(tempFilePath),
        });
      });
      file.stream.pipe(outStream);
    },
    _removeFile(_req, file, cb) {
      if (!file.path) {
        cb(null);
        return;
      }
      unlink(file.path).then(
        () => cb(null),
        (err) => {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') cb(null);
          else cb(err);
        },
      );
    },
  };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

function sniffFilePrefix(filePath: string, expected: Buffer): boolean {
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(expected.length);
    const bytesRead = readSync(fd, header, 0, expected.length, 0);
    return bytesRead === expected.length && header.equals(expected);
  } finally {
    closeSync(fd);
  }
}

function sniffPdfHeader(filePath: string): boolean {
  return sniffFilePrefix(filePath, Buffer.from('%PDF-', 'ascii'));
}

function sniffPngHeader(filePath: string): boolean {
  return sniffFilePrefix(filePath, PNG_MAGIC);
}

function sniffJpegHeader(filePath: string): boolean {
  return sniffFilePrefix(filePath, JPEG_MAGIC);
}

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
    const executionAuthorityProvisioned = inspectAuthorityStorage(ctx.executionAuthorityRoot) === 'present';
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

    const securityNotice = automaticLocal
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
      if (!isNonBlankString(name)) return res.status(400).json({ error: 'Proje adı (name) zorunludur.' });
      if (!isNonBlankString(publicationTitle)) {
        return res.status(400).json({ error: 'Yayın/dergi adı (publicationTitle) zorunludur.' });
      }
      const created = repository.createProject({ name, publicationTitle, issnOrCode });
      return res.status(201).json({ project: created });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  // 4. GET /api/projects/:projectId
  app.get('/api/projects/:projectId', (req, res) => {
    const snap = repository.getWorkspaceSnapshot(req.params.projectId);
    if (!snap) return res.status(404).json({ error: 'Proje bulunamadı.' });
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
    return res.json({ designProfile: projection.designProfile, designDna: projection.designDna });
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
    registerProposalRoutes(
      app,
      repository,
      dataRoot,
      process.env.FOLIOWEAVE_INBOX_DIR,
      persistCommittedSourceArtifact,
      issueCompositionService,
      (req) => localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId,
    );
  }

  const upload = multer({
    storage: createPrivateTempUploadStorage(() => path.join(dataRoot, '.upload-tmp')),
    limits: {
      fileSize: 25 * 1024 * 1024, // 25 MB max upload size
      files: 5,
    },
  });

  // 5. POST /api/projects/:projectId/files (Multipart streaming upload)
  app.post('/api/projects/:projectId/files', upload.single('file'), async (req, res) => {
    const tempFilePath = req.file?.path;
    try {
      const { projectId } = req.params;
      if (!req.file || !tempFilePath) {
        return res.status(400).json({ error: 'Yüklenecek dosya (file) bulunamadı.' });
      }
      if (!repository.getWorkspaceSnapshot(projectId)) {
        throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
      }
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const sanitizedName = sanitizeFilename(originalName);
      const lower = sanitizedName.toLowerCase();
      if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
        throw new Error(
          `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
        );
      }
      if (lower.endsWith('.pdf') && !sniffPdfHeader(tempFilePath)) {
        throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
      }
      if (lower.endsWith('.png') && !sniffPngHeader(tempFilePath)) {
        throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
      }
      if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && !sniffJpegHeader(tempFilePath)) {
        throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
      }
      const result = await repository.ingestFilePath({
        projectId,
        originalName,
        sourceFilePath: tempFilePath,
        isSampleData: false,
        targetArtifactStore: artifactStore,
      });
      if (result.artifact && (result.artifact.sha256 !== result.file.sha256 || result.artifact.sizeBytes !== result.file.sizeBytes)) {
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      const artifactStorage = result.artifact
        ? {
            status: 'stored' as const,
            artifactId: result.artifact.artifactId,
            alreadyPresent: false,
          }
        : undefined;
      return res.status(201).json(artifactStorage ? { ...result, artifactStorage } : result);
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({ error: (err as Error).message });
    } finally {
      if (tempFilePath) {
        await unlink(tempFilePath).catch(() => undefined);
      }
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
      if (!repository.getWorkspaceSnapshot(projectId)) {
        throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
      }
      assertWritable();
      const artifact = await artifactStore.putSource({ projectId, bytes: buffer });
      const result = await repository.ingestPublishedSource({
        projectId,
        originalName: fixtureKey,
        artifact,
        isSampleData: true,
        source: { bytes: buffer },
      });
      if (artifact.sha256 !== result.file.sha256 || artifact.sizeBytes !== result.file.sizeBytes) {
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      return res.status(201).json({
        ...result,
        artifact,
        artifactStorage: {
          status: 'stored',
          artifactId: artifact.artifactId,
          alreadyPresent: false,
        },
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
  app.get('/api/files/:fileId/download', async (req, res) => {
    if (!isSupportedDownloadRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    const file = repository.getFile(req.params.fileId);
    if (!file) return res.status(404).json({ error: 'Dosya bulunamadı.' });
    if (file.status === 'rejected') return res.status(403).json({ error: 'Reddedilen dosyalar indirilemez.' });
    const buf = await repository.readFileBuffer(req.params.fileId);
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
