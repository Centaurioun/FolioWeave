import type express from 'express';
import { z } from 'zod';
import type { ProjectRepository } from './repository.ts';

export const DesignDnaExtractRequestSchema = z.object({
  eraId: z.string().trim().min(1).max(80).optional(),
  eraLabel: z.string().trim().min(1).max(120).optional(),
}).strict();

export const DesignDnaActiveEraRequestSchema = z.object({
  eraId: z.string().trim().min(1).max(80),
  expectedStateVersion: z.number().int().positive(),
}).strict();

export interface DesignDnaEraRouteDeps {
  repository: ProjectRepository;
  assertWritable: () => void;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
  isProjectWriterAuthorityError: (err: unknown) => boolean;
}

export function registerDesignDnaEraRoutes(
  app: express.Express,
  deps: DesignDnaEraRouteDeps
): void {
  const {
    repository,
    assertWritable,
    isStandardLoopbackApiRequest,
    isProjectWriterAuthorityError,
  } = deps;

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

  app.post('/api/projects/:projectId/design-dna/active-era', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaActiveEraRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      assertWritable();
      const result = repository.setActiveDesignEra(
        req.params.projectId,
        parsed.data.eraId,
        parsed.data.expectedStateVersion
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
        message.startsWith('PROJE_BULUNAMADI') || message.startsWith('DESIGN_DNA_ERA_NOT_FOUND')
          ? 404
          : 422;
      return res.status(status).json({ error: message });
    }
  });
}
