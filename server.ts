import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  EditOperationSchema,
  SCHEMA_VERSION,
  validateStoryTarget,
  VersionedIssuePlan,
} from './packages/contracts/src/index.ts';
import {
  applyIssuePlanUpdate,
  validateIssuePlanProposal,
} from './packages/issue-planner/src/index.ts';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import {
  getAIProviderStatus,
  suggestArticleArchetypeWithGemini,
} from './packages/ai-provider/src/index.ts';
import {
  buildNonIdmlZipBuffer,
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from './packages/fixtures/src/index.ts';
import { projectRepository } from './src/server/repository.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max upload size
    files: 5,
  },
});

const dryRunAdapter = new DryRunStructuralRendererAdapter();
const indesignAdapter = new AdobeInDesignUxpRendererAdapter();

export async function createAppServer() {
  await projectRepository.ensureInitialized();

  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // 1. GET /api/health
  app.get('/api/health', async (_req, res) => {
    const aiStatus = getAIProviderStatus();
    const dryCaps = await dryRunAdapter.capabilities();
    const indesignCaps = await indesignAdapter.capabilities();
    res.json({
      status: 'ok',
      phase: 'Phase A.5 — Reliability, Security & Real-Document Readiness',
      storageMode: 'ephemeral-in-memory',
      deploymentScope: 'private-single-user-dev-only',
      securityNotice:
        'Kimlik doğrulama ve kalıcı şifreli depolama henüz aktif değildir (Faz A.5). Yalnızca yerel/özel tek kullanıcılı ortamda çalıştırılmalıdır.',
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
      projects: projectRepository.listProjects(),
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
      const created = projectRepository.createProject({
        name,
        publicationTitle,
        issnOrCode,
      });
      return res.status(201).json({ project: created });
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  // 4. GET /api/projects/:projectId
  app.get('/api/projects/:projectId', (req, res) => {
    const snap = projectRepository.getWorkspaceSnapshot(req.params.projectId);
    if (!snap) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    return res.json(snap);
  });

  // 5. POST /api/projects/:projectId/files (Multipart upload)
  app.post('/api/projects/:projectId/files', upload.single('file'), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!req.file) {
        return res.status(400).json({ error: 'Yüklenecek dosya (file) bulunamadı.' });
      }
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const result = await projectRepository.ingestBuffer(
        projectId,
        originalName,
        req.file.buffer,
        false
      );
      return res.status(201).json(result);
    } catch (err) {
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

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

      const result = await projectRepository.ingestBuffer(
        projectId,
        fileName,
        buffer,
        true // marked as synthetic sample/test fixture
      );
      return res.status(201).json(result);
    } catch (err) {
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

  // 7. GET /api/files/:fileId/inspection
  app.get('/api/files/:fileId/inspection', (req, res) => {
    const report = projectRepository.getIdmlReport(req.params.fileId);
    if (!report) {
      return res.status(404).json({ error: 'Bu dosya için IDML yapısal denetim raporu bulunamadı.' });
    }
    return res.json(report);
  });

  // 8. GET /api/files/:fileId/articles
  app.get('/api/files/:fileId/articles', (req, res) => {
    const article = projectRepository.getArticleByFileId(req.params.fileId);
    if (!article) {
      return res.status(404).json({ error: 'Bu dosya için ayrıştırılmış DOCX makalesi bulunamadı.' });
    }
    return res.json(article);
  });

  // 9. GET /api/files/:fileId/download
  app.get('/api/files/:fileId/download', (req, res) => {
    const file = projectRepository.getFile(req.params.fileId);
    const buf = projectRepository.getFileBuffer(req.params.fileId);
    if (!file || !buf) {
      return res.status(404).json({ error: 'Dosya bulunamadı.' });
    }
    const inline = req.query.inline === '1';
    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
    res.setHeader('X-Source-SHA256', file.sha256);
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${file.sanitizedName}"`
    );
    return res.send(buf);
  });

  // 10. POST /api/issue-plans
  app.post('/api/issue-plans', (req, res) => {
    try {
      const payload = req.body;
      const projectId = String(payload?.projectId || '');
      const context = projectRepository.getValidationContextForProject(projectId);

      const newPlan: VersionedIssuePlan = {
        schemaVersion: SCHEMA_VERSION,
        planId: payload.planId || `plan-${crypto.randomUUID().slice(0, 8)}`,
        projectId,
        publicationId: payload.publicationId || `pub-${projectId}`,
        issueTitle: String(payload.issueTitle || 'Yeni Sayı Planı'),
        issueNumber: String(payload.issueNumber || '1'),
        version: 1,
        updatedAt: new Date().toISOString(),
        status: 'proposed',
        targetPageBudget: Number(payload.targetPageBudget || 64),
        articles: Array.isArray(payload.articles) ? payload.articles : [],
        createdBy: 'user-authored',
        nativeLayoutVerified: false,
        isSampleData: Boolean(payload.isSampleData),
      };

      const { warnings } = validateIssuePlanProposal(newPlan, context);
      projectRepository.saveIssuePlan(newPlan);
      return res.status(201).json({ plan: newPlan, warnings });
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  // 11. GET /api/issue-plans/:id
  app.get('/api/issue-plans/:id', (req, res) => {
    const plan = projectRepository.getIssuePlan(req.params.id);
    if (!plan) {
      return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    }
    return res.json({ plan });
  });

  // 12. PATCH /api/issue-plans/:id
  app.patch('/api/issue-plans/:id', (req, res) => {
    try {
      const existing = projectRepository.getIssuePlan(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Güncellenecek sayı planı bulunamadı.' });
      }
      const expectedVersion = Number(req.body?.expectedVersion);
      if (!Number.isInteger(expectedVersion)) {
        return res.status(400).json({
          error: 'Optimistik eşzamanlılık kontrolü için expectedVersion alanı zorunludur.',
        });
      }

      const context = projectRepository.getValidationContextForProject(existing.projectId);
      const { plan, warnings } = applyIssuePlanUpdate(
        existing,
        expectedVersion,
        {
          issueTitle: req.body.issueTitle,
          issueNumber: req.body.issueNumber,
          targetPageBudget: req.body.targetPageBudget,
          status: req.body.status,
          articles: req.body.articles,
        },
        context
      );

      projectRepository.saveIssuePlan(plan);
      return res.json({ plan, warnings });
    } catch (err) {
      const msg = (err as Error).message;
      const status = msg.includes('SURUM_CAKISMASI') ? 409 : 422;
      return res.status(status).json({ error: msg });
    }
  });

  // 13. GET /api/issue-plans/:id/export
  app.get('/api/issue-plans/:id/export', (req, res) => {
    const plan = projectRepository.getIssuePlan(req.params.id);
    if (!plan) {
      return res.status(404).json({ error: 'Dışa aktarılacak sayı planı bulunamadı.' });
    }
    const exportPayload = {
      exportMetadata: {
        exportedAt: new Date().toISOString(),
        validationStatus: 'schema-and-target-validated',
        nativeLayoutVerified: false,
        warning:
          'Sayfa tahminleri sezgiseldir (heuristic-unmeasured). Gerçek dizgi provası için yerel Adobe InDesign adaptörü (Faz D) gereklidir.',
      },
      issuePlan: plan,
    };
    const jsonBytes = Buffer.from(JSON.stringify(exportPayload, null, 2), 'utf8');
    const exportHash = crypto.createHash('sha256').update(jsonBytes).digest('hex').slice(0, 10);
    const filename = `issue-plan-${plan.planId}-v${plan.version}-${exportHash}.json`;

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(jsonBytes);
  });

  // 14. POST /api/operations/validate (Test semantic EditOperation invariant checking)
  app.post('/api/operations/validate', (req, res) => {
    try {
      const { fileId, operation, userApproved } = req.body ?? {};
      const report = projectRepository.getIdmlReport(String(fileId || ''));
      if (!report) {
        return res.status(404).json({ error: 'Hedef IDML denetim raporu bulunamadı.' });
      }
      const parsedOp = EditOperationSchema.parse(operation);
      const snap = projectRepository.getWorkspaceSnapshot(
        projectRepository.getFile(report.fileId)?.projectId || 'project-demo-mizan'
      );

      const approvedOperationIds = new Set<string>();
      if (userApproved) {
        approvedOperationIds.add(parsedOp.operationId);
      }

      const result = validateStoryTarget(parsedOp, {
        fingerprint: report.documentFingerprint,
        activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
        orphanStoryIds: new Set(
          report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)
        ),
        masterOnlyStoryIds: new Set(
          report.stories
            .filter((s) => s.storyContext === 'master-spread-only')
            .map((s) => s.storyId)
        ),
        unsupportedStoryIds: new Set(
          report.stories
            .filter((s) => s.editSafety === 'unsupported-read-only')
            .map((s) => s.storyId)
        ),
        knownFrameIds: new Set(report.textFrames.map((f) => f.frameId)),
        knownArchetypeIds: new Set((snap?.archetypes ?? []).map((a) => a.archetypeId)),
        approvedOperationIds,
      });

      return res.json({
        valid: result.valid,
        message: `İşlem (${parsedOp.operationId}) tüm yapısal ve semantik ön koşulları sağladı.`,
      });
    } catch (err) {
      return res.status(422).json({
        valid: false,
        error: (err as Error).message,
      });
    }
  });

  // 15. POST /api/render-jobs
  app.post('/api/render-jobs', async (req, res) => {
    try {
      const { adapterId, projectId, issuePlanId } = req.body ?? {};
      const adapter =
        adapterId === 'adobe-indesign-uxp-bridge' ? indesignAdapter : dryRunAdapter;

      const result = await adapter.render({
        projectId: String(projectId || 'project-demo-mizan'),
        issuePlanId: String(issuePlanId || 'plan-demo-01'),
        designProfileVersion: '0.1.0',
        approvedOperations: [],
        outputDirectoryId: 'ephemeral-out',
      });
      return res.json(result);
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  // 16. POST /api/ai/suggest-article (Opt-in server-side Gemini reasoning)
  app.post('/api/ai/suggest-article', async (req, res) => {
    try {
      const { projectId, articleId } = req.body ?? {};
      const snap = projectRepository.getWorkspaceSnapshot(String(projectId || ''));
      if (!snap) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      const article = snap.articles.find((a) => a.articleId === articleId);
      if (!article) {
        return res.status(404).json({ error: 'Makale bulunamadı.' });
      }
      const proposal = await suggestArticleArchetypeWithGemini(article, snap.archetypes);
      return res.json({ proposal });
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  return app;
}

async function startServer() {
  const app = await createAppServer();
  const port = Number(process.env.PORT) || 3000;

  if (process.env.NODE_ENV !== 'production') {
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

  app.listen(port, '0.0.0.0', () => {
    console.log(`FolioWeave Studio server running on http://0.0.0.0:${port}`);
  });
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
