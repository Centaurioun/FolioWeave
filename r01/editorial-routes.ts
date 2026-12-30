import crypto from 'node:crypto';
import type express from 'express';
import { z } from 'zod';
import {
  CompositionProfileRefSchema,
  IssuePlanArticleItemSchema,
  type CompositionProfileRef,
  type IssuePlanTransitionAuditRecord,
  IssueSectionConstraintSchema,
  IssueCompositionRequestSchema,
  isIssueCompositionRecordComplete,
  type ReviewedSectionTransition,
  ReviewedSectionTransitionSchema,
  SAFE_ISSUE_PLAN_ID_PATTERN,
  SafeIssuePlanIdSchema,
  SCHEMA_VERSION,
  type VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../packages/contracts/src/index.ts';
import { SavedImagesPage, SavedImagesRequest } from '../packages/contracts/src/agent-proposals.ts';
import {
  applyIssuePlanUpdate,
  computeLayoutConstraintHash,
  detectUnicodeScriptsAndDirection,
  LayoutConstraintContractSchema,
  validateIssuePlanProposal,
  verifyLayoutConstraintContractIntegrity,
  type LayoutConstraintContract,
  type WritingDirection,
} from '../packages/issue-planner/src/index.ts';
import {
  guardPaginationPlanProposal,
  type PaginationGuardResult,
  type SourceProseSnapshot,
} from '../packages/story-flow/src/index.ts';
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
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import {
  DOWNLOAD_CSP_HEADER,
  getCookie,
  sanitizeExportPlanIdToken,
  type ServerRouteContext,
} from './server-context.ts';
import {
  handleProductionOutputRequest,
  parseManuscriptComparisonQuery,
  verifyCompositionDelivery,
} from './neon106/editorial-production-helpers.ts';

type WordReviewMediaAsset = Awaited<ReturnType<typeof wordReviewMaterial>>['ir']['mediaLibrary']['assets'][number];

const SourceProseSnapshotRequestSchema = z.object({
  articleId: z.string().min(1),
  blockIds: z.array(z.string().min(1)),
  wordCount: z.number().int().min(0),
}).strict();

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
  proposedProse: z.array(SourceProseSnapshotRequestSchema).optional(),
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
  proposedProse: z.array(SourceProseSnapshotRequestSchema).optional(),
  reviewedTransition: ReviewedSectionTransitionSchema.optional(),
}).strict();

const nodeSha256Hex = (utf8Text: string): string =>
  crypto.createHash('sha256').update(utf8Text, 'utf8').digest('hex');

function evaluateIssuePlanPreflightGuards(
  repository: ServerRouteContext['repository'],
  plan: VersionedIssuePlan,
  expectedVersion: number,
  proposedProseOverride?: readonly SourceProseSnapshot[],
): {
  paginationGuard: PaginationGuardResult;
  layoutConstraintContract: LayoutConstraintContract;
  layoutConstraintHash: string;
} {
  const sourceProse: SourceProseSnapshot[] = [];
  const sourceDocumentFingerprints: Record<string, string> = {};
  const detectedDirections = new Set<'ltr' | 'rtl' | 'mixed'>();

  for (const item of plan.articles) {
    const article = repository.getArticle(item.articleId);
    if (!article) continue;
    sourceProse.push({
      articleId: article.articleId,
      blockIds: article.segments.map((segment) => segment.sourceBlockId),
      wordCount: article.lossAccounting.totalWordsExtracted,
    });
    if (/^[a-f0-9]{64}$/i.test(article.sourceSha256)) {
      sourceDocumentFingerprints[article.articleId] = article.sourceSha256.toLowerCase();
    }
    const combinedText = article.segments.map((segment) => segment.text).join('\n');
    const directionReport = detectUnicodeScriptsAndDirection(combinedText);
    if (directionReport.detectedDirection !== 'neutral') {
      detectedDirections.add(directionReport.detectedDirection);
    }
  }

  const paginationGuard = guardPaginationPlanProposal({
    plan,
    expectedVersion,
    sourceProse,
    proposedProse: proposedProseOverride ?? sourceProse,
  });

  const writingDirection: WritingDirection =
    detectedDirections.has('mixed') || (detectedDirections.has('ltr') && detectedDirections.has('rtl'))
      ? 'mixed'
      : detectedDirections.has('rtl')
        ? 'rtl'
        : 'ltr';

  const layoutConstraintContract = LayoutConstraintContractSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: plan.planId,
    projectId: plan.projectId,
    expectedPlanVersion: plan.version,
    targetPageBudget: plan.targetPageBudget,
    writingDirection,
    typographyLocale: 'tr-TR',
    evidenceClassification: 'heuristic-unmeasured',
    nativeLayoutVerified: false,
    sourceDocumentFingerprints,
    sectionConstraints: plan.sectionConstraints ?? [],
    lockedArticles: plan.articles
      .filter((item) => item.locked)
      .map((item) => ({
        articleId: item.articleId,
        lockedPosition: item.position,
        ...(item.sectionLabel ? { lockedSectionLabel: item.sectionLabel } : {}),
        ...(item.archetypeCandidates[0] ? { lockedArchetypeId: item.archetypeCandidates[0] } : {}),
        ...(item.targetIssueFileId !== undefined ? { targetIssueFileId: item.targetIssueFileId } : {}),
        ...(item.targetStoryId !== undefined ? { targetStoryId: item.targetStoryId } : {}),
      })),
    notes: paginationGuard.warnings,
  });

  const layoutConstraintHash = computeLayoutConstraintHash(layoutConstraintContract, {
    sha256Hex: nodeSha256Hex,
  });
  verifyLayoutConstraintContractIntegrity(layoutConstraintContract, layoutConstraintHash, {
    sha256Hex: nodeSha256Hex,
  });

  return {
    paginationGuard,
    layoutConstraintContract,
    layoutConstraintHash,
  };
}

function isPlanAvailableForImageReview(
  repository: ServerRouteContext['repository'],
  plan: ReturnType<ServerRouteContext['repository']['getIssuePlan']>,
  projectId: string,
  expectedVersion: number,
): plan is VersionedIssuePlan {
  if (!plan || plan.isSampleData) return false;
  if (plan.projectId !== projectId || plan.version !== expectedVersion) return false;
  return repository.getProject(projectId)?.isSampleData === false;
}

function isMatchingProjectDocx(
  file: ReturnType<ServerRouteContext['repository']['getFile']>,
  projectId: string,
): file is NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>> {
  if (!file || file.kind !== 'docx') return false;
  return file.projectId === projectId;
}

function isWordReviewAssetSelectable(asset: WordReviewMediaAsset): boolean {
  if (!asset.occurrences.length || !asset.sha256) return false;
  if (asset.rights.status === 'restricted') return false;
  return asset.contentType === 'image/png' || asset.contentType === 'image/jpeg';
}

function formatWordReviewImagesPage(
  assets: readonly WordReviewMediaAsset[],
  sourceSha256: string,
  offset: number,
) {
  const end = offset + 12;
  return {
    sourceSha256,
    next: end < assets.length ? end : null,
    items: assets.slice(offset, end).map((a, i) => ({
      index: offset + i + 1,
      digest: a.sha256,
      type: a.contentType,
      bytes: a.byteLength,
      positions: a.occurrences.slice(0, 5).map((o) => o.sourceOrder + 1),
      caption: a.captions[0]?.text.slice(0, 160),
      selectable: isWordReviewAssetSelectable(a),
    })),
  };
}

function sendEditorDownload(
  res: express.Response,
  params: {
    validationStatus: string;
    sha256: string;
    filename: string;
    contentType: string;
    bytes: Buffer;
  },
) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
  res.setHeader('X-Validation-Status', params.validationStatus);
  res.setHeader('X-Artifact-SHA256', params.sha256);
  res.setHeader('Content-Disposition', 'attachment; filename="' + params.filename + '"');
  return res.type(params.contentType).send(params.bytes);
}

function validateCompositionProfileRef(profileRef: CompositionProfileRef | null | undefined): string | null {
  if (!profileRef) return null;
  try {
    resolveOverflowSafeProfile(profileRef);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

function buildNewIssuePlan(
  payload: z.infer<typeof IssuePlanCreateRequestSchema>,
  planId: string,
): VersionedIssuePlan {
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId,
    projectId: payload.projectId,
    publicationId: payload.publicationId || `pub-${payload.projectId}`,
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
  };
  if (payload.sectionConstraints !== undefined) plan.sectionConstraints = payload.sectionConstraints;
  if (payload.compositionProfileRef) plan.compositionProfileRef = payload.compositionProfileRef;
  return plan;
}

function buildTransitionAuditRecord(
  plan: VersionedIssuePlan,
  priorVersion: number,
  reviewedTransition: ReviewedSectionTransition | undefined,
): IssuePlanTransitionAuditRecord | undefined {
  if (!reviewedTransition) return undefined;
  return {
    transitionId: `transition-${crypto.randomUUID()}`,
    planId: plan.planId,
    projectId: plan.projectId,
    priorVersion,
    nextVersion: plan.version,
    transitionType: reviewedTransition.transitionType,
    affectedSectionIds: reviewedTransition.affectedSectionIds,
    reason: reviewedTransition.reason,
    recordedAt: plan.updatedAt,
  };
}

function handleWordReviewImagesMode(
  ctx: ServerRouteContext,
  req: express.Request,
  res: express.Response,
  assets: readonly WordReviewMediaAsset[],
  hash: string,
) {
  if (!ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
    return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  }
  const offset = z.coerce.number().int().min(0).max(100000).safeParse(req.query.offset);
  if (!offset.success) return res.status(400).json({ error: 'INVALID_OFFSET' });
  return res.json(formatWordReviewImagesPage(assets, hash, offset.data));
}

async function handleWordReviewRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!ctx.isSupportedDownloadRequest(req)) return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
  const hash = req.query.sourceSha256;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return res.status(400).json({ error: 'SOURCE_HASH_REQUIRED' });
  try {
    const material = await wordReviewMaterial(ctx.repository, req.params.projectId, req.params.fileId, hash);
    if (req.query.mode === 'summary') return res.json(material.summary);
    if (req.query.mode === 'images') {
      return handleWordReviewImagesMode(ctx, req, res, material.ir.mediaLibrary.assets, hash);
    }
    if (req.query.mode !== 'bundle') return res.status(400).json({ error: 'INVALID_MODE' });
    const bundle = await buildWordReviewBundle(material);
    return sendEditorDownload(res, {
      validationStatus: 'editor-review-required',
      sha256: bundle.sha256,
      filename: bundle.name,
      contentType: 'application/zip',
      bytes: bundle.bytes,
    });
  } catch {
    return res.status(409).json({ error: 'WORD_REVIEW_UNAVAILABLE' });
  }
}

function resolveRequestedPlanId(rawPlanId: string | undefined): { ok: true; planId: string } | { ok: false } {
  const trimmed = typeof rawPlanId === 'string' ? rawPlanId.trim() : '';
  if (trimmed && !SAFE_ISSUE_PLAN_ID_PATTERN.test(trimmed)) return { ok: false };
  return { ok: true, planId: trimmed || `plan-${crypto.randomUUID().slice(0, 8)}` };
}

function handleCreateIssuePlanRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  try {
    const parsed = IssuePlanCreateRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_REQUEST', details: parsed.error.issues });
    const payload = parsed.data;
    const profileError = validateCompositionProfileRef(payload.compositionProfileRef);
    if (profileError) return res.status(422).json({ error: 'INVALID_COMPOSITION_PROFILE_REF', refusalCode: profileError });

    const resolvedId = resolveRequestedPlanId(payload.planId);
    if (!resolvedId.ok) return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_ID' });
    if (ctx.repository.getIssuePlan(resolvedId.planId)) return res.status(409).json({ error: 'ISSUE_PLAN_ID_ALREADY_EXISTS' });

    const context = ctx.repository.getValidationContextForProject(payload.projectId);
    const newPlan = buildNewIssuePlan(payload, resolvedId.planId);
    const { warnings: validationWarnings } = validateIssuePlanProposal(newPlan, context);
    const { paginationGuard, layoutConstraintContract, layoutConstraintHash } =
      evaluateIssuePlanPreflightGuards(ctx.repository, newPlan, 1, payload.proposedProse);
    const warnings = Array.from(new Set([...validationWarnings, ...paginationGuard.warnings]));
    ctx.repository.saveIssuePlan(newPlan);
    return res.status(201).json({
      plan: newPlan,
      warnings,
      paginationGuard,
      layoutConstraintContract,
      layoutConstraintHash,
    });
  } catch (err) {
    if (isProjectWriterAuthorityError(err)) throw err;
    return res.status(422).json({ error: (err as Error).message });
  }
}

function handlePatchIssuePlanRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  try {
    const existing = ctx.repository.getIssuePlan(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Güncellenecek sayı planı bulunamadı.' });
    const parsed = IssuePlanPatchRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_PATCH', details: parsed.error.issues });
    const payload = parsed.data;
    const profileError = validateCompositionProfileRef(payload.compositionProfileRef);
    if (profileError) return res.status(422).json({ error: 'INVALID_COMPOSITION_PROFILE_REF', refusalCode: profileError });

    const context = ctx.repository.getValidationContextForProject(existing.projectId);
    const { plan, warnings: validationWarnings, reviewedTransition } = applyIssuePlanUpdate(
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
    const { paginationGuard, layoutConstraintContract, layoutConstraintHash } =
      evaluateIssuePlanPreflightGuards(
        ctx.repository,
        plan,
        payload.expectedVersion + 1,
        payload.proposedProse,
      );
    const warnings = Array.from(new Set([...validationWarnings, ...paginationGuard.warnings]));
    const transitionRecord = buildTransitionAuditRecord(plan, existing.version, reviewedTransition);
    ctx.repository.saveIssuePlan(plan, transitionRecord);
    return res.json({
      plan,
      warnings,
      paginationGuard,
      layoutConstraintContract,
      layoutConstraintHash,
      ...(transitionRecord ? { transitionRecord } : {}),
    });
  } catch (err) {
    if (isProjectWriterAuthorityError(err)) throw err;
    const msg = (err as Error).message;
    return res.status(msg.includes('SURUM_CAKISMASI') ? 409 : 422).json({ error: msg });
  }
}

async function handleWordImagesRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const identity = ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'));
  if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  const parsed = WordImageSelection.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELECTION' });
  try {
    const result = await exportWordImages(ctx.repository, parsed.data);
    if (ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== identity.actorId) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    }
    return sendEditorDownload(res, {
      validationStatus: 'editor-review-required',
      sha256: result.sha256,
      filename: 'word-images-' + result.sha256.slice(0, 16) + '.zip',
      contentType: 'application/zip',
      bytes: result.bytes,
    });
  } catch {
    return res.status(409).json({ error: 'WORD_IMAGE_EXPORT_UNAVAILABLE' });
  }
}

async function handleWordRevisionCopyRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const identity = ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'));
  if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  const parsed = SelectiveRevision.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELECTION' });
  try {
    const result = await selectiveWordRevision(ctx.repository, parsed.data);
    if (ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== identity.actorId) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    }
    if (result.kind === 'preview') return res.json(result);
    return sendEditorDownload(res, {
      validationStatus: result.validationStatus,
      sha256: result.sha256,
      filename: 'revision-' + result.sha256.slice(0, 16) + '.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: result.bytes,
    });
  } catch {
    return res.status(409).json({ error: 'MANUAL_WORD_REVISION_REQUIRED' });
  }
}

async function handleManuscriptComparisonRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'no-store');
  const params = parseManuscriptComparisonQuery(req.query);
  if (!params) return res.status(400).json({ error: 'INVALID_REVISION_SOURCES' });
  try {
    const { changes, summary } = await compareManuscripts(
      ctx.repository,
      req.params.projectId,
      { fileId: params.original, sourceSha256: params.originalSha },
      { fileId: params.revised, sourceSha256: params.revisedSha },
    );
    return res.json({
      summary,
      total: changes.length,
      offset: params.start,
      changes: changes.slice(params.start, params.start + 20),
    });
  } catch {
    return res.status(422).json({ error: 'REVISION_SOURCES_UNAVAILABLE' });
  }
}

async function handleManuscriptReadinessRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { projectId, fileId } = req.params;
    const file = ctx.repository.getFile(fileId);
    if (!isMatchingProjectDocx(file, projectId)) return res.status(404).json({ error: 'MANUSCRIPT_NOT_FOUND' });
    if (req.query.sourceSha256 !== file.sha256) return res.status(409).json({ error: 'SOURCE_CHANGED' });
    const report = await inspectProjectManuscript(ctx.repository, projectId, fileId);
    if (!report) return res.status(404).json({ error: 'MANUSCRIPT_NOT_FOUND' });
    return res.json(report);
  } catch {
    return res.status(422).json({ error: 'MANUSCRIPT_INSPECTION_UNAVAILABLE' });
  }
}

async function handleCompiledManuscriptRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  try {
    const snapshot = ctx.repository.getWorkspaceSnapshot(req.params.projectId);
    if (!snapshot) return res.status(404).json({ error: 'PROJECT_NOT_FOUND' });
    const article = ctx.repository.getArticle(req.params.articleId);
    if (!article) return res.status(404).json({ error: 'ARTICLE_NOT_FOUND' });
    const sourceFile = snapshot.files.find((file) => file.fileId === article.sourceFileId && file.kind === 'docx');
    const sourceDocxBytes = sourceFile ? ctx.repository.getFileBuffer(sourceFile.fileId) : undefined;
    if (!sourceFile || !sourceDocxBytes) return res.status(404).json({ error: 'ARTICLE_SOURCE_DOCX_NOT_FOUND' });
    const compiled = await compileArticleForComposition({ article, sourceDocxBytes: Buffer.from(sourceDocxBytes) });
    return res.json({
      contract: compiled.contract,
      lossReport: compiled.lossReport,
      lossReportDigest: compiled.lossReportDigest,
    });
  } catch (err) {
    return res.status(422).json({ error: (err as Error).message });
  }
}

function sendComposeIdmlError(res: express.Response, err: unknown) {
  if (isProjectWriterAuthorityError(err)) throw err;
  if (err instanceof CompositionRefusalError) {
    return res.status(422).json({ error: 'COMPOSITION_REFUSED', refusalCode: err.refusalCode, nativeLayoutVerified: false });
  }
  const message = (err as Error).message;
  const status = message.includes('NOT_FOUND') ? 404 : message.includes('SURUM') ? 409 : 422;
  return res.status(status).json({ error: message, nativeLayoutVerified: false });
}

async function handleComposeIdmlRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  try {
    const parsed = IssueCompositionRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_COMPOSITION_REQUEST', details: parsed.error.issues });
    if (parsed.data.planId !== req.params.id) return res.status(409).json({ error: 'COMPOSITION_PLAN_ROUTE_MISMATCH' });
    ctx.assertWritable();
    const record = await ctx.issueCompositionService.compose(parsed.data);
    if (!isIssueCompositionRecordComplete(record)) return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
    if (!record.derivativeArtifactId || !record.qcArtifactId) {
      return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
    }
    const job = await ctx.jobStore.get(record.jobId);
    if (!job || job.state !== 'succeeded') return res.status(409).json({ error: 'COMPOSITION_JOB_NOT_SUCCEEDED' });
    return res.status(201).json({
      composition: record,
      job,
      idmlDownloadUrl: `/api/artifacts/${encodeURIComponent(record.derivativeArtifactId)}/download`,
      qcDownloadUrl: `/api/artifacts/${encodeURIComponent(record.qcArtifactId)}/download`,
      nativeLayoutVerified: false,
    });
  } catch (err) {
    return sendComposeIdmlError(res, err);
  }
}

async function handleGetCompositionRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  const record = ctx.repository.getIssueComposition(req.params.id);
  if (!record || record.projectId !== String(req.query.projectId ?? '')) {
    return res.status(404).json({ error: 'COMPOSITION_NOT_FOUND' });
  }
  const verified = await verifyCompositionDelivery({ artifactStore: ctx.artifactStore, jobStore: ctx.jobStore }, record);
  if ('error' in verified) return res.status(verified.status).json({ error: verified.error });
  return res.json({
    composition: record,
    job: verified.job,
    idmlDownloadUrl: `/api/artifacts/${encodeURIComponent(record.derivativeArtifactId!)}/download`,
    qcDownloadUrl: `/api/artifacts/${encodeURIComponent(record.qcArtifactId!)}/download`,
  });
}

async function handleOptimizePreviewRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await previewIssuePlanOptimization(
      ctx.repository,
      req.params.id,
      req.body,
      ctx.options.inspectIdmlForPreview ? { inspectIdml: ctx.options.inspectIdmlForPreview } : undefined,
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
}

function handleExportIssuePlanRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  const plan = ctx.repository.getIssuePlan(req.params.id);
  if (!plan) return res.status(404).json({ error: 'Dışa aktarılacak sayı planı bulunamadı.' });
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
  const filename = `issue-plan-${sanitizeExportPlanIdToken(plan.planId)}-v${plan.version}-${exportHash}.json`;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(jsonBytes);
}

function handleIssueImageReviewRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const parsed = SavedImagesRequest.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE_REVIEW' });
  const { projectId, planId, expectedVersion, offset } = parsed.data;
  const plan = ctx.repository.getIssuePlan(planId);
  if (!isPlanAvailableForImageReview(ctx.repository, plan, projectId, expectedVersion)) {
    return res.status(409).json({ error: 'PLAN_UNAVAILABLE' });
  }
  try {
    return res.json(SavedImagesPage.parse(reviewSavedImages(ctx.repository, plan, offset)));
  } catch {
    return res.status(409).json({ error: 'IMAGE_REVIEW_UNAVAILABLE' });
  }
}

async function handleLinkedImageDeliveryRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  const session = ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'));
  if (!session) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  const parsed = LinkedDeliveryRequest.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE_APPROVAL' });
  try {
    const delivery = await buildStructuralDelivery(
      parsed.data,
      ctx.repository,
      ctx.issueCompositionService,
      ctx.artifactStore,
      parsed.data.approvedImageHashes,
    );
    if (ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== session.actorId) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    return sendEditorDownload(res, {
      validationStatus: 'structural',
      sha256: delivery.sha256,
      filename: delivery.name,
      contentType: 'application/zip',
      bytes: delivery.bytes,
    });
  } catch {
    return res.status(409).json({ error: 'LINKED_DELIVERY_UNAVAILABLE' });
  }
}

async function handleStructuralDeliveryRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  const parsed = DeliveryRequest.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_DELIVERY_REQUEST' });
  try {
    const delivery = await buildStructuralDelivery(parsed.data, ctx.repository, ctx.issueCompositionService, ctx.artifactStore);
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
}

export function registerEditorialRoutes(ctx: ServerRouteContext): void {
  const { app, repository, wrapWriterRoute } = ctx;

  app.post('/api/word-images', wrapWriterRoute((req, res) => handleWordImagesRequest(ctx, req, res)));
  app.post('/api/word-revision-copy', wrapWriterRoute((req, res) => handleWordRevisionCopyRequest(ctx, req, res)));
  app.get('/api/projects/:projectId/manuscript-comparison', (req, res) => handleManuscriptComparisonRequest(ctx, req, res));
  app.get('/api/projects/:projectId/files/:fileId/word-review', (req, res) => handleWordReviewRequest(ctx, req, res));
  app.get('/api/projects/:projectId/files/:fileId/manuscript-readiness', (req, res) =>
    handleManuscriptReadinessRequest(ctx, req, res),
  );
  app.get('/api/projects/:projectId/articles/:articleId/compiled-manuscript', (req, res) =>
    handleCompiledManuscriptRequest(ctx, req, res),
  );
  app.post('/api/issue-plans/:id/compose-idml', wrapWriterRoute((req, res) => handleComposeIdmlRequest(ctx, req, res)));
  app.get('/api/compositions/:id', (req, res) => handleGetCompositionRequest(ctx, req, res));
  app.post('/api/issue-plans', (req, res) => handleCreateIssuePlanRequest(ctx, req, res));
  app.get('/api/issue-plans/:id', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    return res.json({ plan });
  });
  app.get('/api/issue-plans/:id/transitions', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    return res.json({ transitions: repository.listIssuePlanTransitions(plan.planId) });
  });
  app.post('/api/projects/:id/issue-plans/optimize-preview', (req, res) => handleOptimizePreviewRequest(ctx, req, res));
  app.patch('/api/issue-plans/:id', (req, res) => handlePatchIssuePlanRequest(ctx, req, res));
  app.get('/api/issue-plans/:id/export', (req, res) => handleExportIssuePlanRequest(ctx, req, res));
  app.post('/api/issue-image-review', (req, res) => handleIssueImageReviewRequest(ctx, req, res));
  app.post('/api/linked-image-delivery', wrapWriterRoute((req, res) => handleLinkedImageDeliveryRequest(ctx, req, res)));
  app.post('/api/structural-delivery', wrapWriterRoute((req, res) => handleStructuralDeliveryRequest(ctx, req, res)));
  app.post(
    '/api/issue-plans/:id/production-output',
    wrapWriterRoute((req, res) => handleProductionOutputRequest(ctx, req, res)),
  );
}
