import type express from 'express';
import type { RenderJobService } from '../services/render-job-service.ts';

export function registerRenderJobRoutes(
  app: express.Express,
  renderJobs: RenderJobService,
): void {
  // Read-only, project-scoped projection for durable job history. Keep host/worker
  // lifecycle material private to the local job journal.
  app.get('/api/render-jobs', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const outcome = await renderJobs.listRenderJobs(req.query.projectId);
    return res.status(outcome.statusCode).json(outcome.body);
  });

  // 15. POST /api/render-jobs
  app.post('/api/render-jobs', async (req, res) => {
    const outcome = await renderJobs.createRenderJob((req.body ?? {}) as Record<string, unknown>);
    return res.status(outcome.statusCode).json(outcome.body);
  });
}
