import type express from 'express';
import { z } from 'zod';
import type { ProjectRepository } from '../repository.ts';
import { isProjectWriterAuthorityError } from '../writer-authority.ts';
import type { LoopbackRequestGuards } from './shared.ts';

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

export interface DesignDnaRouteDependencies {
  repository: ProjectRepository;
  guards: LoopbackRequestGuards;
}

export function registerDesignDnaRoutes(
  app: express.Express,
  deps: DesignDnaRouteDependencies
): void {
  const { repository, guards } = deps;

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
    if (!guards.isStandardLoopbackApiRequest(req)) {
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

  app.post('/api/projects/:projectId/design-dna/rules/:ruleId/review', (req, res) => {
    if (!guards.isStandardLoopbackApiRequest(req)) {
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
    if (!guards.isStandardLoopbackApiRequest(req)) {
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
    if (!guards.isStandardLoopbackApiRequest(req)) {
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
}
