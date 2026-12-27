import crypto from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import {
  CompositionProfileRefSchema,
  IssuePlanArticleItemSchema,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraintSchema,
  ReviewedSectionTransitionSchema,
  VersionedIssuePlanSchema,
} from '../../packages/contracts/src/index.ts';
import { applyIssuePlanUpdate } from '../../packages/issue-planner/src/index.ts';
import { resolveOverflowSafeProfile } from './overflow-composition-profile.ts';
import {
  auditProjectTypography,
  PreflightGuardError,
  verifyIssuePlanGuards,
  verifyOptionalPlanPatchGuards,
} from './preflight-guard-service.ts';
import type { ProjectRepository } from './repository.ts';
import { isProjectWriterAuthorityError } from './writer-authority.ts';

const IssuePlanPatchRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  issueTitle: z.string().optional(),
  issueNumber: z.string().optional(),
  targetPageBudget: z.number().int().positive().optional(),
  status: VersionedIssuePlanSchema.shape.status.optional(),
  articles: z.array(IssuePlanArticleItemSchema.strict()).optional(),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
  compositionProfileRef: CompositionProfileRefSchema.nullable().optional(),
  expectedLayoutConstraintSha256: z.string().min(1).optional(),
  enforcePaginationGuards: z.boolean().optional(),
  reviewedTransition: ReviewedSectionTransitionSchema.optional(),
}).strict();


export function registerProjectTypographyAuditRoute(app: Express, repository: ProjectRepository): void {
  // 4b. GET /api/projects/:projectId/typography-audit (Read-only Turkish typography & BiDi preflight)
  app.get('/api/projects/:projectId/typography-audit', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const report = auditProjectTypography(repository, req.params.projectId);
    if (!report) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    return res.json(report);
  });

}

export function registerIssuePlanGuardVerificationRoute(app: Express, repository: ProjectRepository): void {
  // 11b. POST /api/issue-plans/:id/verify-guards (Read-only pagination & layout constraint contract preflight)
  app.post('/api/issue-plans/:id/verify-guards', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const report = verifyIssuePlanGuards(repository, req.params.id, req.body);
      if (!report) {
        return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
      }
      return res.json(report);
    } catch (error) {
      if (error instanceof PreflightGuardError) {
        return res.status(error.status).json({
          error: error.message,
          code: error.code,
          ...(error.details !== undefined ? { details: error.details } : {}),
        });
      }
      return res.status(422).json({ error: (error as Error).message });
    }
  });

}

export interface IssuePlanPatchRouteDependencies {
  repository: ProjectRepository;
  applyIssuePlanUpdate: typeof applyIssuePlanUpdate;
  resolveOverflowSafeProfile: typeof resolveOverflowSafeProfile;
  verifyOptionalPlanPatchGuards: typeof verifyOptionalPlanPatchGuards;
  isProjectWriterAuthorityError: typeof isProjectWriterAuthorityError;
}

export function registerIssuePlanPatchRoute(
  app: Express,
  dependencies: IssuePlanPatchRouteDependencies,
): void {
  const {
    repository,
    applyIssuePlanUpdate,
    resolveOverflowSafeProfile,
    verifyOptionalPlanPatchGuards,
    isProjectWriterAuthorityError,
  } = dependencies;
  // 12. PATCH /api/issue-plans/:id
  app.patch('/api/issue-plans/:id', (req, res) => {
    try {
      const existing = repository.getIssuePlan(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Güncellenecek sayı planı bulunamadı.' });
      }
      const parsed = IssuePlanPatchRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_PATCH', details: parsed.error.issues });
      const payload = parsed.data;
      if (payload.compositionProfileRef) {
        try { resolveOverflowSafeProfile(payload.compositionProfileRef); }
        catch (error) {
          return res.status(422).json({ error: 'INVALID_COMPOSITION_PROFILE_REF', refusalCode: (error as Error).message });
        }
      }

      const context = repository.getValidationContextForProject(existing.projectId);
      const { plan, warnings, reviewedTransition } = applyIssuePlanUpdate(
        existing,
        payload.expectedVersion,
        {
          issueTitle: payload.issueTitle,
          issueNumber: payload.issueNumber,
          targetPageBudget: payload.targetPageBudget,
          status: payload.status,
          articles: payload.articles,
          sectionConstraints: payload.sectionConstraints,
          compositionProfileRef: payload.compositionProfileRef,
          reviewedTransition: payload.reviewedTransition,
        },
        context
      );

      const hasOptInGuards =
        payload.expectedLayoutConstraintSha256 !== undefined ||
        payload.enforcePaginationGuards === true;
      const optInResult = hasOptInGuards
        ? verifyOptionalPlanPatchGuards({
            existingPlan: existing,
            updatedPlan: plan,
            repository,
            expectedLayoutConstraintSha256: payload.expectedLayoutConstraintSha256,
            enforcePaginationGuards: payload.enforcePaginationGuards,
          })
        : null;

      const transitionRecord: IssuePlanTransitionAuditRecord | undefined = reviewedTransition
        ? {
            transitionId: `transition-${crypto.randomUUID()}`,
            planId: plan.planId,
            projectId: plan.projectId,
            priorVersion: existing.version,
            nextVersion: plan.version,
            transitionType: reviewedTransition.transitionType,
            affectedSectionIds: reviewedTransition.affectedSectionIds,
            reason: reviewedTransition.reason,
            recordedAt: plan.updatedAt,
          }
        : undefined;

      repository.saveIssuePlan(plan, transitionRecord);
      const combinedWarnings = optInResult
        ? Array.from(new Set([...warnings, ...optInResult.warnings]))
        : warnings;
      return res.json({
        plan,
        warnings: combinedWarnings,
        ...(transitionRecord ? { transitionRecord } : {}),
        ...(optInResult?.paginationGuard ? { paginationGuard: optInResult.paginationGuard } : {}),
        ...(optInResult?.canonicalSha256 ? { canonicalSha256: optInResult.canonicalSha256 } : {}),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const msg = (err as Error).message;
      const status = msg.includes('SURUM_CAKISMASI') ? 409 : 422;
      return res.status(status).json({ error: msg });
    }
  });

}
