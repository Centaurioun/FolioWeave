import crypto from 'node:crypto';
import type express from 'express';
import { z } from 'zod';
import { SCHEMA_VERSION } from '../../../packages/contracts/src/common.ts';
import type { StructuredArticle } from '../../../packages/contracts/src/docx.ts';
import {
  IssueCompositionRequestSchema,
  isIssueCompositionRecordComplete,
} from '../../../packages/contracts/src/composition.ts';
import {
  CompositionProfileRefSchema,
  IssuePlanArticleItemSchema,
  IssueSectionConstraintSchema,
  ReviewedSectionTransitionSchema,
  SAFE_ISSUE_PLAN_ID_PATTERN,
  SafeIssuePlanIdSchema,
  VersionedIssuePlanSchema,
  type IssuePlanTransitionAuditRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/issue-plan.ts';
import {
  applyIssuePlanUpdate,
  validateIssuePlanProposal,
} from '../../../packages/issue-planner/src/index.ts';
import {
  IssuePlanOptimizePreviewError,
  previewIssuePlanOptimization,
} from '../issue-plan-optimizer-preview.ts';
import { IdempotencyConflictError } from '../native-job-store.ts';
import { compileArticleForComposition } from '../compiled-manuscript-composition.ts';
import { CompositionRefusalError, resolveOverflowSafeProfile } from '../overflow-composition-profile.ts';
import { buildIssueProductionOutput } from '../production-output.ts';
import { isProjectWriterAuthorityError } from '../writer-authority.ts';
import { canonicalJson, type ServerRuntimeContext } from '../services/server-context.ts';

const DOWNLOAD_CSP_HEADER = "default-src 'none'; sandbox";

function sanitizeExportPlanIdToken(planId: string): string {
  const sanitized = planId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 80);
  return sanitized || 'plan';
}

const IssuePlanCreateRequestSchema = z.object({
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
}).strict();

const IssuePlanPatchRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  issueTitle: z.string().optional(),
  issueNumber: z.string().optional(),
  targetPageBudget: z.number().int().positive().optional(),
  status: VersionedIssuePlanSchema.shape.status.optional(),
  articles: z.array(IssuePlanArticleItemSchema.strict()).optional(),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
  compositionProfileRef: CompositionProfileRefSchema.nullable().optional(),
  reviewedTransition: ReviewedSectionTransitionSchema.optional(),
}).strict();

export function registerIssuePlanRoutes(app: express.Express, ctx: ServerRuntimeContext): void {
  const { assertWritable, options, repository, artifactStore, jobStore, issueCompositionService } = ctx;

  app.get('/api/projects/:projectId/articles/:articleId/compiled-manuscript', async (req, res) => {
    try {
      const snapshot = repository.getWorkspaceSnapshot(req.params.projectId);
      if (!snapshot) return res.status(404).json({ error: 'PROJECT_NOT_FOUND' });
      const article = repository.getArticle(req.params.articleId);
      if (!article) return res.status(404).json({ error: 'ARTICLE_NOT_FOUND' });
      const sourceFile = snapshot.files.find((file) => file.fileId === article.sourceFileId && file.kind === 'docx');
      const sourceDocxBytes = sourceFile ? repository.getFileBuffer(sourceFile.fileId) : undefined;
      if (!sourceFile || !sourceDocxBytes) return res.status(404).json({ error: 'ARTICLE_SOURCE_DOCX_NOT_FOUND' });
      const compiled = await compileArticleForComposition({
        article,
        sourceDocxBytes: Buffer.from(sourceDocxBytes),
      });
      return res.json({
        contract: compiled.contract,
        lossReport: compiled.lossReport,
        lossReportDigest: compiled.lossReportDigest,
      });
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  app.post('/api/issue-plans/:id/compose-idml', async (req, res) => {
    try {
      const parsed = IssueCompositionRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'INVALID_COMPOSITION_REQUEST', details: parsed.error.issues });
      if (parsed.data.planId !== req.params.id) return res.status(409).json({ error: 'COMPOSITION_PLAN_ROUTE_MISMATCH' });
      assertWritable();
      const record = await issueCompositionService.compose(parsed.data);
      if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) {
        return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
      }
      const job = await jobStore.get(record.jobId);
      if (!job || job.state !== 'succeeded') return res.status(409).json({ error: 'COMPOSITION_JOB_NOT_SUCCEEDED' });
      return res.status(201).json({
        composition: record,
        job,
        idmlDownloadUrl: `/api/artifacts/${encodeURIComponent(record.derivativeArtifactId)}/download`,
        qcDownloadUrl: `/api/artifacts/${encodeURIComponent(record.qcArtifactId)}/download`,
        nativeLayoutVerified: false,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof CompositionRefusalError) {
        return res.status(422).json({ error: 'COMPOSITION_REFUSED', refusalCode: err.refusalCode, nativeLayoutVerified: false });
      }
      const message = (err as Error).message;
      const status = message.includes('NOT_FOUND') ? 404 : message.includes('SURUM') ? 409 : 422;
      return res.status(status).json({ error: message, nativeLayoutVerified: false });
    }
  });

  app.get('/api/compositions/:id', async (req, res) => {
    const record = repository.getIssueComposition(req.params.id);
    if (!record) return res.status(404).json({ error: 'COMPOSITION_NOT_FOUND' });
    if (record.projectId !== String(req.query.projectId ?? '')) return res.status(404).json({ error: 'COMPOSITION_NOT_FOUND' });
    if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) {
      return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
    }
    const derivative = await artifactStore.get(record.derivativeArtifactId);
    const qc = await artifactStore.get(record.qcArtifactId);
    if (!derivative || !qc) return res.status(409).json({ error: 'COMPOSITION_ARTIFACT_MISSING' });
    try {
      await artifactStore.read(record.derivativeArtifactId);
      await artifactStore.read(record.qcArtifactId);
    } catch {
      return res.status(409).json({ error: 'COMPOSITION_ARTIFACT_INTEGRITY_FAILURE' });
    }
    const job = await jobStore.get(record.jobId);
    if (!job || job.state !== 'succeeded') return res.status(409).json({ error: 'COMPOSITION_JOB_NOT_SUCCEEDED' });
    return res.json({
      composition: record,
      job,
      idmlDownloadUrl: `/api/artifacts/${encodeURIComponent(record.derivativeArtifactId)}/download`,
      qcDownloadUrl: `/api/artifacts/${encodeURIComponent(record.qcArtifactId)}/download`,
    });
  });

  // 10. POST /api/issue-plans
  app.post('/api/issue-plans', (req, res) => {
    try {
      const parsed = IssuePlanCreateRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_REQUEST', details: parsed.error.issues });
      const payload = parsed.data;
      if (payload.compositionProfileRef) {
        try { resolveOverflowSafeProfile(payload.compositionProfileRef); }
        catch (error) {
          return res.status(422).json({ error: 'INVALID_COMPOSITION_PROFILE_REF', refusalCode: (error as Error).message });
        }
      }
      const projectId = payload.projectId;
      const context = repository.getValidationContextForProject(projectId);
      const requestedPlanId = typeof payload?.planId === 'string' ? payload.planId.trim() : '';
      if (requestedPlanId && !SAFE_ISSUE_PLAN_ID_PATTERN.test(requestedPlanId)) {
        return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_ID' });
      }
      const planId = requestedPlanId || `plan-${crypto.randomUUID().slice(0, 8)}`;
      if (repository.getIssuePlan(planId)) return res.status(409).json({ error: 'ISSUE_PLAN_ID_ALREADY_EXISTS' });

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
      return res.status(201).json({ plan: newPlan, warnings });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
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

  // 11c. POST /api/projects/:id/issue-plans/optimize-preview (read-only dry-run schedule & budget optimization)
  app.post('/api/projects/:id/issue-plans/optimize-preview', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await previewIssuePlanOptimization(
        repository,
        req.params.id,
        req.body,
        options.inspectIdmlForPreview ? { inspectIdml: options.inspectIdmlForPreview } : undefined,
      );
      return res.json(result);
    } catch (error) {
      if (error instanceof IssuePlanOptimizePreviewError) {
        return res.status(error.status).json({
          error: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        });
      }
      return res.status(422).json({
        error: 'OPTIMIZE_PREVIEW_FAILED',
        message: (error as Error).message || 'Optimizasyon önizlemesi hesaplanamadı.',
      });
    }
  });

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
        context,
      );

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
      return res.json({
        plan,
        warnings,
        ...(transitionRecord ? { transitionRecord } : {}),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const msg = (err as Error).message;
      const status = msg.includes('SURUM_CAKISMASI') ? 409 : 422;
      return res.status(status).json({ error: msg });
    }
  });

  // 13. GET /api/issue-plans/:id/export
  app.get('/api/issue-plans/:id/export', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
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
    const safePlanId = sanitizeExportPlanIdToken(plan.planId);
    const filename = `issue-plan-${safePlanId}-v${plan.version}-${exportHash}.json`;

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(jsonBytes);
  });

  app.post('/api/issue-plans/:id/production-output', async (req, res) => {
    try {
      const plan = repository.getIssuePlan(req.params.id);
      if (!plan) return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
      const projectId = String(req.body?.projectId ?? '');
      const layoutFileId = String(req.body?.layoutFileId ?? '');
      const idempotencyKey = String(req.body?.idempotencyKey ?? '');
      if (projectId !== plan.projectId || !layoutFileId || !idempotencyKey || idempotencyKey.length > 256) {
        return res.status(400).json({ error: 'PROJECT_LAYOUT_AND_IDEMPOTENCY_KEY_REQUIRED' });
      }
      const hasProject = repository.hasProject(projectId);
      const rawLayoutFile = repository.getFile(layoutFileId);
      const layoutFile = rawLayoutFile && rawLayoutFile.projectId === projectId && rawLayoutFile.kind === 'idml' ? rawLayoutFile : undefined;
      const layoutBytes = repository.getFileBuffer(layoutFileId);
      const layoutReport = repository.getIdmlReport(layoutFileId);
      if (!hasProject || !layoutFile || !layoutBytes || !layoutReport) return res.status(404).json({ error: 'PROJECT_LAYOUT_REPORT_OR_SOURCE_NOT_FOUND' });
      if (layoutFile.status !== 'parsed' && layoutFile.status !== 'partially-parsed') {
        return res.status(422).json({ error: 'IDML_LAYOUT_NOT_READY_FOR_STRUCTURAL_OUTPUT' });
      }
      const articleIds = new Set(plan.articles.map((item) => item.articleId));
      const articles: StructuredArticle[] = [];
      for (const articleId of articleIds) {
        const article = repository.getArticle(articleId);
        const sourceFile = article ? repository.getFile(article.sourceFileId) : undefined;
        if (article && sourceFile?.projectId === projectId) {
          articles.push(article);
        }
      }
      if (articles.length !== articleIds.size) return res.status(422).json({ error: 'ISSUE_PLAN_REFERENCES_MISSING_ARTICLE' });
      const sourceDocxBytesByFileId = new Map<string, Buffer>();
      for (const article of articles) {
        const bytes = repository.getFileBuffer(article.sourceFileId);
        if (bytes) sourceDocxBytesByFileId.set(article.sourceFileId, bytes);
      }
      const sourceArtifacts = await artifactStore.list();
      let sourceArtifact = sourceArtifacts.find((item) => item.kind === 'source' && item.projectId === projectId && item.sha256 === layoutFile.sha256);
      if (!sourceArtifact) {
        assertWritable();
        sourceArtifact = await artifactStore.putSource({ projectId, bytes: layoutBytes });
      }
      if (sourceArtifact.sha256 !== layoutFile.sha256) return res.status(409).json({ error: 'LAYOUT_SOURCE_ARTIFACT_IDENTITY_MISMATCH' });

      const requestIdentity = { projectId, planId: plan.planId, planVersion: plan.version, layoutFileId, layoutSha256: layoutFile.sha256, mode: 'issue-production-package' };
      const requestDigest = crypto.createHash('sha256').update(canonicalJson(requestIdentity)).digest('hex');
      const existing = await jobStore.findIdempotent(projectId, idempotencyKey);
      if (existing) {
        if (existing.requestDigest !== requestDigest) throw new IdempotencyConflictError();
        const artifacts = [];
        for (const artifactId of existing.resultArtifactIds ?? []) {
          const metadata = await artifactStore.get(artifactId);
          if (!metadata) return res.status(409).json({ error: 'PERSISTED_PRODUCTION_ARTIFACT_MISSING' });
          try { await artifactStore.read(metadata.artifactId); }
          catch { return res.status(409).json({ error: 'PERSISTED_PRODUCTION_ARTIFACT_INTEGRITY_FAILURE' }); }
          artifacts.push({ kind: 'production-package', fileId: metadata.artifactId, sha256: metadata.sha256, validationStatus: metadata.validationStatus });
        }
        return res.json({
          jobId: existing.jobId,
          status: existing.state === 'succeeded' ? 'structurally-validated' : existing.state,
          artifacts,
          warnings: ['Kalıcı idempotent üretim çıktısı döndürüldü.'],
          job: existing,
          nativeMutationEnabled: false,
        });
      }

      const generated = await buildIssueProductionOutput({ projectId, plan, layoutFile, layoutBytes, layoutReport, articles, sourceDocxBytesByFileId });
      assertWritable();
      let job = await jobStore.create({
        projectId,
        idempotencyKey,
        requestDigest,
        mode: 'inspect',
        documentId: layoutFileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId: plan.planId,
        issuePlanVersion: plan.version,
      });
      job = await jobStore.transition(job.jobId, 'running');
      const outputArtifact = await artifactStore.putDerivative({
        projectId,
        sourceArtifactId: sourceArtifact.artifactId,
        jobId: job.jobId,
        bytes: generated.bytes,
        validationStatus: generated.validationStatus,
      });
      job = await jobStore.transition(job.jobId, 'succeeded', { resultArtifactIds: [outputArtifact.artifactId] });
      return res.status(201).json({
        jobId: job.jobId,
        status: 'structurally-validated',
        job,
        artifacts: [{
          kind: 'production-package',
          fileId: outputArtifact.artifactId,
          sha256: outputArtifact.sha256,
          validationStatus: outputArtifact.validationStatus,
          fileName: generated.fileName,
          contentType: generated.contentType,
        }],
        warnings: generated.warnings,
        provenance: generated.provenance,
        nativeMutationEnabled: false,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REQUEST_CONFLICT' });
      return res.status(422).json({ error: (err as Error).message, nativeMutationEnabled: false });
    }
  });
}
