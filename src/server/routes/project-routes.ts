import { gzipSync } from 'node:zlib';
import type express from 'express';
import { getAIProviderStatus } from '../../../packages/ai-provider/src/index.ts';
import { StoryFlowServiceError } from '../story-flow-service.ts';
import { isProjectWriterAuthorityError } from '../writer-authority.ts';
import type { ServerRuntimeContext } from '../services/server-context.ts';

function acceptsGzip(acceptEncoding: string | undefined): boolean {
  if (!acceptEncoding) return false;
  for (const part of acceptEncoding.split(',')) {
    const [encoding, ...params] = part.trim().toLowerCase().split(';');
    if (encoding?.trim() !== 'gzip') continue;
    const qParam = params.find((param) => param.trim().startsWith('q='));
    if (qParam) {
      const q = Number.parseFloat(qParam.trim().slice(2));
      if (Number.isNaN(q) || q <= 0) return false;
    }
    return true;
  }
  return false;
}

export function registerProjectRoutes(app: express.Express, ctx: ServerRuntimeContext): void {
  const { repository, storyFlowReviewService, localPairing, jobStore, claimJournal, dryRunAdapter, indesignAdapter, isStandardLoopbackApiRequest } = ctx;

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
}
