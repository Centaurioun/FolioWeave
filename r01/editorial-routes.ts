import crypto from 'node:crypto';
import { z } from 'zod';
import {
  CompositionProfileRefSchema,
  IssuePlanArticleItemSchema,
  type IssuePlanTransitionAuditRecord,
  IssueSectionConstraintSchema,
  IssueCompositionRequestSchema,
  isIssueCompositionRecordComplete,
  ReviewedSectionTransitionSchema,
  SAFE_ISSUE_PLAN_ID_PATTERN,
  SafeIssuePlanIdSchema,
  SCHEMA_VERSION,
  type StructuredArticle,
  type VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../packages/contracts/src/index.ts';
import { SavedImagesPage, SavedImagesRequest } from '../packages/contracts/src/agent-proposals.ts';
import {
  applyIssuePlanUpdate,
  validateIssuePlanProposal,
} from '../packages/issue-planner/src/index.ts';
import { WordImageSelection, exportWordImages } from '../src/server/word-image-export.ts';
import { SelectiveRevision, selectiveWordRevision } from '../src/server/selective-word-revision.ts';
import { wordReviewMaterial, buildWordReviewBundle } from '../src/server/word-review-material.ts';
import { compareManuscripts } from '../src/server/manuscript-revisions.ts';
import { inspectProjectManuscript } from '../src/server/manuscript-readiness.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import {
  IssuePlanOptimizePreviewError,
  previewIssuePlanOptimization,
} from '../src/server/issue-plan-optimizer-preview.ts';
import { CompositionRefusalError, resolveOverflowSafeProfile } from '../src/server/overflow-composition-profile.ts';
import { reviewSavedImages } from '../src/server/issue-image-plan.ts';
import { buildStructuralDelivery, DeliveryRequest, LinkedDeliveryRequest } from '../src/server/structural-delivery.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';
import { IdempotencyConflictError } from '../src/server/native-job-store.ts';
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import {
  canonicalJson,
  DOWNLOAD_CSP_HEADER,
  getCookie,
  sanitizeExportPlanIdToken,
  type ServerRouteContext,
} from './server-context.ts';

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

export function registerEditorialRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    repository,
    artifactStore,
    jobStore,
    localPairing,
    issueCompositionService,
    validatePlanCompositionProfileRef,
    options,
    assertWritable,
    wrapWriterRoute,
    isSupportedDownloadRequest,
  } = ctx;

  app.post('/api/word-images', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = WordImageSelection.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELECTION' });
    try {
      const result = await exportWordImages(repository, parsed.data);
      if (localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== identity.actorId) {
        return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Validation-Status', 'editor-review-required');
      res.setHeader('X-Artifact-SHA256', result.sha256);
      res.setHeader('Content-Disposition', 'attachment; filename="word-images-' + result.sha256.slice(0, 16) + '.zip"');
      return res.type('application/zip').send(result.bytes);
    } catch { return res.status(409).json({ error: 'WORD_IMAGE_EXPORT_UNAVAILABLE' }); }
  }));

  app.post('/api/word-revision-copy', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = SelectiveRevision.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELECTION' });
    try {
      const result = await selectiveWordRevision(repository, parsed.data);
      if (localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== identity.actorId) {
        return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
      }
      if (result.kind === 'preview') return res.json(result);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Validation-Status', result.validationStatus);
      res.setHeader('X-Artifact-SHA256', result.sha256);
      res.setHeader('Content-Disposition', 'attachment; filename="revision-' + result.sha256.slice(0, 16) + '.docx"');
      return res.type('application/vnd.openxmlformats-officedocument.wordprocessingml.document').send(result.bytes);
    } catch { return res.status(409).json({ error: 'MANUAL_WORD_REVISION_REQUIRED' }); }
  }));

  app.get('/api/projects/:projectId/manuscript-comparison', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { original, originalSha, revised, revisedSha, offset } = req.query;
    if (typeof original !== 'string' || typeof revised !== 'string' ||
        typeof originalSha !== 'string' || typeof revisedSha !== 'string' ||
        typeof offset !== 'string' || !/^[0-9]{1,8}$/.test(offset) ||
        !/^[a-f0-9]{64}$/.test(originalSha) || !/^[a-f0-9]{64}$/.test(revisedSha)) {
      return res.status(400).json({ error: 'INVALID_REVISION_SOURCES' });
    }
    try {
      const { changes, summary } = await compareManuscripts(repository, req.params.projectId,
        { fileId: original, sourceSha256: originalSha }, { fileId: revised, sourceSha256: revisedSha });
      const start = Number(offset);
      return res.json({ summary, total: changes.length, offset: start, changes: changes.slice(start, start + 20) });
    } catch {
      return res.status(422).json({ error: 'REVISION_SOURCES_UNAVAILABLE' });
    }
  });

  app.get('/api/projects/:projectId/files/:fileId/word-review', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!isSupportedDownloadRequest(req)) return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    const hash = req.query.sourceSha256;
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return res.status(400).json({ error: 'SOURCE_HASH_REQUIRED' });
    try {
      const material = await wordReviewMaterial(repository, req.params.projectId, req.params.fileId, hash);
      if (req.query.mode === 'summary') return res.json(material.summary);
      if (req.query.mode === 'images') {
        if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
          return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
        }
        const offset = z.coerce.number().int().min(0).max(100000).safeParse(req.query.offset);
        if (!offset.success) return res.status(400).json({ error: 'INVALID_OFFSET' });
        const assets = material.ir.mediaLibrary.assets;
        const end = offset.data + 12;
        return res.json({ sourceSha256: hash, next: end < assets.length ? end : null,
          items: assets.slice(offset.data, end).map((a, i) => ({
            index: offset.data + i + 1, digest: a.sha256, type: a.contentType, bytes: a.byteLength,
            positions: a.occurrences.slice(0, 5).map(o => o.sourceOrder + 1),
            caption: a.captions[0]?.text.slice(0, 160),
            selectable: Boolean(a.occurrences.length && a.sha256 && a.rights.status !== 'restricted' &&
              (a.contentType === 'image/png' || a.contentType === 'image/jpeg')),
          })) });
      }
      if (req.query.mode !== 'bundle') return res.status(400).json({ error: 'INVALID_MODE' });
      const bundle = await buildWordReviewBundle(material);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Validation-Status', 'editor-review-required');
      res.setHeader('X-Artifact-SHA256', bundle.sha256);
      res.setHeader('Content-Disposition', 'attachment; filename="' + bundle.name + '"');
      return res.type('application/zip').send(bundle.bytes);
    } catch { return res.status(409).json({ error: 'WORD_REVIEW_UNAVAILABLE' }); }
  });

  app.get('/api/projects/:projectId/files/:fileId/manuscript-readiness', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { projectId, fileId } = req.params;
      const file = repository.getFile(fileId);
      if (!file || file.kind !== 'docx' || file.projectId !== projectId) {
        return res.status(404).json({ error: 'MANUSCRIPT_NOT_FOUND' });
      }
      if (req.query.sourceSha256 !== file.sha256) return res.status(409).json({ error: 'SOURCE_CHANGED' });
      const report = await inspectProjectManuscript(repository, projectId, fileId);
      if (!report) return res.status(404).json({ error: 'MANUSCRIPT_NOT_FOUND' });
      return res.json(report);
    } catch {
      return res.status(422).json({ error: 'MANUSCRIPT_INSPECTION_UNAVAILABLE' });
    }
  });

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

  app.post('/api/issue-plans/:id/compose-idml', wrapWriterRoute(async (req, res) => {
    try {
      const parsed = IssueCompositionRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'INVALID_COMPOSITION_REQUEST', details: parsed.error.issues });
      if (parsed.data.planId !== req.params.id) return res.status(409).json({ error: 'COMPOSITION_PLAN_ROUTE_MISMATCH' });
      assertWritable();
      const record = await issueCompositionService.compose(parsed.data);
      if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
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
  }));

  app.get('/api/compositions/:id', async (req, res) => {
    const record = repository.getIssueComposition(req.params.id);
    if (!record) return res.status(404).json({ error: 'COMPOSITION_NOT_FOUND' });
    if (record.projectId !== String(req.query.projectId ?? '')) return res.status(404).json({ error: 'COMPOSITION_NOT_FOUND' });
    if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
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
        try {
          const sourceIdmlFileId = payload.articles?.find(
            (article) => article.bindingStatus === 'confirmed' && article.targetIssueFileId,
          )?.targetIssueFileId;
          validatePlanCompositionProfileRef(payload.projectId, payload.compositionProfileRef, {
            sourceIdmlFileId: sourceIdmlFileId ?? undefined,
            targetPageBudget: payload.targetPageBudget,
          });
        } catch (error) {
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
        options.inspectIdmlForPreview ? { inspectIdml: options.inspectIdmlForPreview } : undefined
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
        try {
          const mergedArticles = payload.articles ?? existing.articles;
          const sourceIdmlFileId = mergedArticles.find(
            (article) => article.bindingStatus === 'confirmed' && article.targetIssueFileId,
          )?.targetIssueFileId;
          validatePlanCompositionProfileRef(existing.projectId, payload.compositionProfileRef, {
            planId: existing.planId,
            sourceIdmlFileId: sourceIdmlFileId ?? undefined,
            targetPageBudget: payload.targetPageBudget ?? existing.targetPageBudget,
          });
        } catch (error) {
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

  app.post('/api/issue-image-review', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const parsed = SavedImagesRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE_REVIEW' });
    const { projectId, planId, expectedVersion, offset } = parsed.data;
    const plan = repository.getIssuePlan(planId);
    if (!plan || plan.isSampleData || plan.projectId !== projectId || plan.version !== expectedVersion ||
        repository.getProject(projectId)?.isSampleData !== false) return res.status(409).json({ error: 'PLAN_UNAVAILABLE' });
    try {
      return res.json(SavedImagesPage.parse(reviewSavedImages(repository, plan, offset)));
    } catch { return res.status(409).json({ error: 'IMAGE_REVIEW_UNAVAILABLE' }); }
  });

  app.post('/api/linked-image-delivery', wrapWriterRoute(async (req, res) => {
    const session = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!session) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = LinkedDeliveryRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE_APPROVAL' });
    try {
      const delivery = await buildStructuralDelivery(parsed.data, repository, issueCompositionService,
        artifactStore, parsed.data.approvedImageHashes);
      if (localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== session.actorId) {
        return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Validation-Status', 'structural');
      res.setHeader('X-Artifact-SHA256', delivery.sha256);
      res.setHeader('Content-Disposition', 'attachment; filename="' + delivery.name + '"');
      return res.type('application/zip').send(delivery.bytes);
    } catch {
      return res.status(409).json({ error: 'LINKED_DELIVERY_UNAVAILABLE' });
    }
  }));

  app.post('/api/structural-delivery', wrapWriterRoute(async (req, res) => {
    const parsed = DeliveryRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_DELIVERY_REQUEST' });
    try {
      const delivery = await buildStructuralDelivery(parsed.data, repository, issueCompositionService, artifactStore);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Validation-Status', 'structural');
      res.setHeader('X-Artifact-SHA256', delivery.sha256);
      res.setHeader('X-Editorial-Paragraphs', String(delivery.editorialParagraphs));
      res.setHeader('X-Editorial-Runs', String(delivery.editorialRuns));
      res.setHeader('X-Remaining-Text-Stories', String(delivery.remaining.visibleWithText + delivery.remaining.otherWithText));
      res.setHeader('X-Image-Frames', String(delivery.dependencies.imageFrames));
      res.setHeader('X-Font-Names', String(delivery.dependencies.fontNames));
      res.setHeader('Content-Disposition', 'attachment; filename="' + delivery.name + '"');
      return res.send(delivery.bytes);
    } catch {
      return res.status(409).json({ error: 'DELIVERY_NOT_VERIFIED' });
    }
  }));

  app.post('/api/issue-plans/:id/production-output', wrapWriterRoute(async (req, res) => {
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
        return res.json({ jobId: existing.jobId, status: existing.state === 'succeeded' ? 'structurally-validated' : existing.state, artifacts, warnings: ['Kalıcı idempotent üretim çıktısı döndürüldü.'], job: existing, nativeMutationEnabled: false });
      }

      const generated = await buildIssueProductionOutput({ projectId, plan, layoutFile, layoutBytes, layoutReport, articles, sourceDocxBytesByFileId });
      assertWritable();
      let job = await jobStore.create({ projectId, idempotencyKey, requestDigest, mode: 'inspect', documentId: layoutFileId, sourceArtifactId: sourceArtifact.artifactId, sourceSha256: sourceArtifact.sha256, issuePlanId: plan.planId, issuePlanVersion: plan.version });
      job = await jobStore.transition(job.jobId, 'running');
      const outputArtifact = await artifactStore.putDerivative({ projectId, sourceArtifactId: sourceArtifact.artifactId, jobId: job.jobId, bytes: generated.bytes, validationStatus: generated.validationStatus });
      job = await jobStore.transition(job.jobId, 'succeeded', { resultArtifactIds: [outputArtifact.artifactId] });
      return res.status(201).json({
        jobId: job.jobId,
        status: 'structurally-validated',
        job,
        artifacts: [{ kind: 'production-package', fileId: outputArtifact.artifactId, sha256: outputArtifact.sha256, validationStatus: outputArtifact.validationStatus, fileName: generated.fileName, contentType: generated.contentType }],
        warnings: generated.warnings,
        provenance: generated.provenance,
        nativeMutationEnabled: false,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REQUEST_CONFLICT' });
      return res.status(422).json({ error: (err as Error).message, nativeMutationEnabled: false });
    }
  }));
}
