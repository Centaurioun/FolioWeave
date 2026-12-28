import crypto from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import {
  CompositionProfileRefSchema,
  IssuePlanArticleItemSchema,
  IssueSectionConstraintSchema,
  SAFE_ISSUE_PLAN_ID_PATTERN,
  SafeIssuePlanIdSchema,
  SCHEMA_VERSION,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import { resolveOverflowSafeProfile } from './overflow-composition-profile.ts';
import type { ProjectRepository } from './repository.ts';
import { ActiveIssuePlanError } from './repository-issue-plans.ts';
import { isProjectWriterAuthorityError } from './writer-authority.ts';

export const IssuePlanCreateRequestSchema = z.object({
  projectId: z.string().min(1),
  planId: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() : value),
    z.union([z.literal(''), SafeIssuePlanIdSchema]).optional(),
  ),
  publicationId: z.string().optional(),
  issueTitle: z.string().optional(),
  issueNumber: z.string().optional(),
  targetPageBudget: z.number().int().positive().optional(),
  articles: z.array(IssuePlanArticleItemSchema.strict()).optional(),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
  compositionProfileRef: CompositionProfileRefSchema.optional(),
  isSampleData: z.boolean().optional(),
  activate: z.boolean().optional(),
}).strict();

export const SetActiveIssuePlanRequestSchema = z.object({
  planId: z.string().trim().min(1),
}).strict();

export function registerIssuePlanRoutes(app: Express, repository: ProjectRepository): void {
  // PATCH /api/projects/:id/active-issue-plan
  app.patch('/api/projects/:id/active-issue-plan', (req, res) => {
    try {
      const parsed = SetActiveIssuePlanRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: 'INVALID_ACTIVE_ISSUE_PLAN_REQUEST',
          details: parsed.error.issues,
        });
      }
      const project = repository.setActiveIssuePlan(req.params.id, parsed.data.planId);
      const plan = repository.getIssuePlan(parsed.data.planId);
      return res.json({
        project,
        activeIssuePlanId: project.activeIssuePlanId,
        plan,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof ActiveIssuePlanError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  // 10. POST /api/issue-plans
  app.post('/api/issue-plans', (req, res) => {
    try {
      const parsed = IssuePlanCreateRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_REQUEST', details: parsed.error.issues });
      }
      const payload = parsed.data;
      if (payload.compositionProfileRef) {
        try {
          resolveOverflowSafeProfile(payload.compositionProfileRef);
        } catch (error) {
          return res.status(422).json({
            error: 'INVALID_COMPOSITION_PROFILE_REF',
            refusalCode: (error as Error).message,
          });
        }
      }
      const projectId = payload.projectId;
      const projectSummary = repository.getProjectMetadataSummary(projectId);
      if (!projectSummary) {
        return res.status(404).json({ error: 'PROJECT_NOT_FOUND', message: 'Proje bulunamadı.' });
      }
      if (projectSummary.isSampleData) {
        return res.status(409).json({
          error: 'SAMPLE_PROJECT_READ_ONLY',
          message: 'Örnek proje salt okunurdur; yeni sayı planı eklenemez.',
        });
      }
      const context = repository.getValidationContextForProject(projectId);
      const requestedPlanId = typeof payload?.planId === 'string' ? payload.planId.trim() : '';
      if (requestedPlanId && !SAFE_ISSUE_PLAN_ID_PATTERN.test(requestedPlanId)) {
        return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_ID' });
      }
      const planId = requestedPlanId || `plan-${crypto.randomUUID().slice(0, 8)}`;
      if (repository.getIssuePlan(planId)) {
        return res.status(409).json({ error: 'ISSUE_PLAN_ID_ALREADY_EXISTS' });
      }

      const newPlan: VersionedIssuePlan = {
        schemaVersion: SCHEMA_VERSION,
        planId,
        projectId,
        publicationId: payload.publicationId || `pub-${projectId}`,
        issueTitle: payload.issueTitle || 'Yeni Sayı Planı',
        issueNumber: payload.issueNumber || '1',
        version: 1,
        updatedAt: new Date().toISOString(),
        status: 'proposed',
        targetPageBudget: payload.targetPageBudget ?? 64,
        articles: payload.articles ?? [],
        createdBy: 'user-authored',
        nativeLayoutVerified: false,
        isSampleData: payload.isSampleData ?? false,
        ...(payload.sectionConstraints === undefined ? {} : { sectionConstraints: payload.sectionConstraints }),
        ...(payload.compositionProfileRef ? { compositionProfileRef: payload.compositionProfileRef } : {}),
      };

      const { warnings } = validateIssuePlanProposal(newPlan, context);
      repository.saveIssuePlan(newPlan);
      const updatedProject = payload.activate === true
        ? repository.setActiveIssuePlan(projectId, newPlan.planId)
        : undefined;
      return res.status(201).json({
        plan: newPlan,
        warnings,
        ...(updatedProject ? { project: updatedProject, activeIssuePlanId: updatedProject.activeIssuePlanId } : {}),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof ActiveIssuePlanError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  // 11. GET /api/issue-plans/:id
  app.get('/api/issue-plans/:id', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) {
      return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    }
    return res.json({ plan });
  });

  // 11b. GET /api/issue-plans/:id/transitions (read-only audit history)
  app.get('/api/issue-plans/:id/transitions', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) {
      return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    }
    return res.json({ transitions: repository.listIssuePlanTransitions(plan.planId) });
  });
}
