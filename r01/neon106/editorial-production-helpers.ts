import crypto from 'node:crypto';
import type express from 'express';
import {
  isIssueCompositionRecordComplete,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { buildIssueProductionOutput } from '../../src/server/production-output.ts';
import { IdempotencyConflictError } from '../../src/server/native-job-store.ts';
import { isProjectWriterAuthorityError } from '../../src/server/writer-authority.ts';
import { isKnownDomainValidationError } from '../server-security-middleware.ts';
import { canonicalJson, type ServerRouteContext } from '../server-context.ts';

function isManuscriptDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function parseManuscriptComparisonQuery(query: express.Request['query']): {
  original: string;
  originalSha: string;
  revised: string;
  revisedSha: string;
  start: number;
} | null {
  const { original, originalSha, revised, revisedSha, offset } = query;
  if (typeof original !== 'string' || typeof revised !== 'string') return null;
  if (!isManuscriptDigest(originalSha) || !isManuscriptDigest(revisedSha)) return null;
  if (typeof offset !== 'string' || !/^[0-9]{1,8}$/.test(offset)) return null;
  return { original, originalSha, revised, revisedSha, start: Number(offset) };
}

export function buildWordReviewImagesPage(
  assets: Array<{
    sha256?: string;
    contentType: string;
    byteLength: number;
    occurrences: Array<{ sourceOrder: number }>;
    captions: Array<{ text: string }>;
    rights: { status: string };
  }>,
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
      selectable: Boolean(
        a.occurrences.length &&
          a.sha256 &&
          a.rights.status !== 'restricted' &&
          (a.contentType === 'image/png' || a.contentType === 'image/jpeg'),
      ),
    })),
  };
}

export async function verifyCompositionDelivery(
  ctx: Pick<ServerRouteContext, 'artifactStore' | 'jobStore'>,
  record: NonNullable<ReturnType<ServerRouteContext['repository']['getIssueComposition']>>,
): Promise<{ status: number; error: string } | { job: NonNullable<Awaited<ReturnType<ServerRouteContext['jobStore']['get']>>> }> {
  if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) {
    return { status: 409, error: 'COMPOSITION_NOT_DURABLY_COMPLETE' };
  }
  const derivative = await ctx.artifactStore.get(record.derivativeArtifactId);
  const qc = await ctx.artifactStore.get(record.qcArtifactId);
  if (!derivative || !qc) return { status: 409, error: 'COMPOSITION_ARTIFACT_MISSING' };
  try {
    await ctx.artifactStore.read(record.derivativeArtifactId);
    await ctx.artifactStore.read(record.qcArtifactId);
  } catch {
    return { status: 409, error: 'COMPOSITION_ARTIFACT_INTEGRITY_FAILURE' };
  }
  const job = await ctx.jobStore.get(record.jobId);
  if (!job || job.state !== 'succeeded') return { status: 409, error: 'COMPOSITION_JOB_NOT_SUCCEEDED' };
  return { job };
}

function collectPlanArticles(
  repository: ServerRouteContext['repository'],
  plan: VersionedIssuePlan,
  projectId: string,
): { articles: StructuredArticle[]; sourceDocxBytesByFileId: Map<string, Buffer> } | null {
  const articleIds = new Set(plan.articles.map((item) => item.articleId));
  const articles: StructuredArticle[] = [];
  for (const articleId of articleIds) {
    const article = repository.getArticle(articleId);
    if (!article || repository.getFile(article.sourceFileId)?.projectId !== projectId) return null;
    articles.push(article);
  }
  return { articles, sourceDocxBytesByFileId: collectDocxBuffers(repository, articles) };
}

function collectDocxBuffers(repository: ServerRouteContext['repository'], articles: StructuredArticle[]) {
  const sourceDocxBytesByFileId = new Map<string, Buffer>();
  for (const article of articles) {
    const bytes = repository.getFileBuffer(article.sourceFileId);
    if (bytes) sourceDocxBytesByFileId.set(article.sourceFileId, bytes);
  }
  return sourceDocxBytesByFileId;
}

async function resolveExistingIdempotentOutput(ctx: {
  artifactStore: ServerRouteContext['artifactStore'];
  existing: NonNullable<Awaited<ReturnType<ServerRouteContext['jobStore']['findIdempotent']>>>;
  requestDigest: string;
}) {
  const { artifactStore, existing, requestDigest } = ctx;
  if (existing.requestDigest !== requestDigest) throw new IdempotencyConflictError();
  const artifacts = [];
  for (const artifactId of existing.resultArtifactIds ?? []) {
    const metadata = await artifactStore.get(artifactId);
    if (!metadata) return { status: 409, body: { error: 'PERSISTED_PRODUCTION_ARTIFACT_MISSING' } };
    try {
      await artifactStore.read(metadata.artifactId);
    } catch {
      return { status: 409, body: { error: 'PERSISTED_PRODUCTION_ARTIFACT_INTEGRITY_FAILURE' } };
    }
    artifacts.push({
      kind: 'production-package',
      fileId: metadata.artifactId,
      sha256: metadata.sha256,
      validationStatus: metadata.validationStatus,
    });
  }
  return {
    status: 200,
    body: {
      jobId: existing.jobId,
      status: existing.state === 'succeeded' ? 'structurally-validated' : existing.state,
      artifacts,
      warnings: ['Kalıcı idempotent üretim çıktısı döndürüldü.'],
      job: existing,
      nativeMutationEnabled: false,
    },
  };
}

function resolveLayoutSource(repository: ServerRouteContext['repository'], req: express.Request, plan: VersionedIssuePlan) {
  const projectId = String(req.body?.projectId ?? '');
  const layoutFileId = String(req.body?.layoutFileId ?? '');
  const idempotencyKey = String(req.body?.idempotencyKey ?? '');
  const validKey = idempotencyKey.length > 0 && idempotencyKey.length <= 256;
  const validLayout = projectId === plan.projectId && Boolean(layoutFileId);
  if (!validLayout || !validKey) {
    return { ok: false as const, status: 400, error: 'PROJECT_LAYOUT_AND_IDEMPOTENCY_KEY_REQUIRED' };
  }
  const rawLayoutFile = repository.getFile(layoutFileId);
  const layoutFile =
    rawLayoutFile && rawLayoutFile.projectId === projectId && rawLayoutFile.kind === 'idml' ? rawLayoutFile : undefined;
  const layoutBytes = repository.getFileBuffer(layoutFileId);
  const layoutReport = repository.getIdmlReport(layoutFileId);
  const hasSource = repository.hasProject(projectId);
  if (!hasSource || !layoutFile) return { ok: false as const, status: 404, error: 'PROJECT_LAYOUT_REPORT_OR_SOURCE_NOT_FOUND' };
  if (!layoutBytes || !layoutReport) {
    return { ok: false as const, status: 404, error: 'PROJECT_LAYOUT_REPORT_OR_SOURCE_NOT_FOUND' };
  }
  if (layoutFile.status !== 'parsed' && layoutFile.status !== 'partially-parsed') {
    return { ok: false as const, status: 422, error: 'IDML_LAYOUT_NOT_READY_FOR_STRUCTURAL_OUTPUT' };
  }
  return { ok: true as const, projectId, layoutFileId, idempotencyKey, layoutFile, layoutBytes, layoutReport };
}

export async function handleProductionOutputRequest(
  ctx: ServerRouteContext,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const { repository, artifactStore, jobStore, assertWritable } = ctx;
  try {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    const source = resolveLayoutSource(repository, req, plan);
    if (!source.ok) return res.status(source.status).json({ error: source.error });
    const { projectId, layoutFileId, idempotencyKey, layoutFile, layoutBytes, layoutReport } = source;
    const collected = collectPlanArticles(repository, plan, projectId);
    if (!collected) return res.status(422).json({ error: 'ISSUE_PLAN_REFERENCES_MISSING_ARTICLE' });

    const sourceArtifacts = await artifactStore.list();
    let sourceArtifact = sourceArtifacts.find(
      (item) => item.kind === 'source' && item.projectId === projectId && item.sha256 === layoutFile.sha256,
    );
    if (!sourceArtifact) {
      assertWritable();
      sourceArtifact = await artifactStore.putSource({ projectId, bytes: layoutBytes });
    }
    if (sourceArtifact.sha256 !== layoutFile.sha256) {
      return res.status(409).json({ error: 'LAYOUT_SOURCE_ARTIFACT_IDENTITY_MISMATCH' });
    }

    const requestIdentity = {
      projectId,
      planId: plan.planId,
      planVersion: plan.version,
      layoutFileId,
      layoutSha256: layoutFile.sha256,
      mode: 'issue-production-package',
    };
    const requestDigest = crypto.createHash('sha256').update(canonicalJson(requestIdentity)).digest('hex');
    const existing = await jobStore.findIdempotent(projectId, idempotencyKey);
    if (existing) {
      const replay = await resolveExistingIdempotentOutput({ artifactStore, existing, requestDigest });
      return res.status(replay.status).json(replay.body);
    }

    const generated = await buildIssueProductionOutput({
      projectId,
      plan,
      layoutFile,
      layoutBytes,
      layoutReport,
      articles: collected.articles,
      sourceDocxBytesByFileId: collected.sourceDocxBytesByFileId,
    });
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
      artifacts: [
        {
          kind: 'production-package',
          fileId: outputArtifact.artifactId,
          sha256: outputArtifact.sha256,
          validationStatus: outputArtifact.validationStatus,
          fileName: generated.fileName,
          contentType: generated.contentType,
        },
      ],
      warnings: generated.warnings,
      provenance: generated.provenance,
      nativeMutationEnabled: false,
    });
  } catch (err) {
    if (isProjectWriterAuthorityError(err)) throw err;
    if (err instanceof IdempotencyConflictError) return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REQUEST_CONFLICT' });
    if (isKnownDomainValidationError(err)) {
      return res.status(422).json({ error: err.message, nativeMutationEnabled: false });
    }
    return next(err);
  }
}
