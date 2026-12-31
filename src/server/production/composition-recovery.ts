import {
  IssueCompositionRecordV2Schema,
  SCHEMA_VERSION,
  isIssueCompositionRecordComplete,
  type CompositionJobMetadata,
  type CompositionProducerBinding,
  type IssueCompositionRecord,
  type IssueCompositionRecordV2,
  type IssueCompositionRequest,
  type NativeArtifactMetadata,
  type NativeJobRecord,
  type NativeJobState,
} from '../../../packages/contracts/src/index.ts';
import { CompositionRefusalError } from '../compiled-manuscript-composition.ts';
import {
  verifyCompositionRecordArtifacts,
  type IssueCompositionArtifactStorePort,
} from './composition-artifacts.ts';
import { sha256Hex } from './composition-validation.ts';

export interface IssueCompositionRepositoryPort {
  resolve(request: IssueCompositionRequest): import('./composition-validation.ts').ResolvedIssueComposition | undefined;
  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined;
  findCompositionByJobId(jobId: string): IssueCompositionRecord | undefined;
  saveIssueComposition(record: IssueCompositionRecord): void;
}

export interface IssueCompositionJobStorePort {
  create(input: Omit<NativeJobRecord, 'schemaVersion' | 'jobId' | 'state' | 'jobVersion' | 'createdAt' | 'updatedAt'>): Promise<NativeJobRecord>;
  findIdempotent(projectId: string, key: string): Promise<NativeJobRecord | null>;
  get(jobId: string): Promise<NativeJobRecord | null>;
  transition(jobId: string, state: NativeJobState, details?: { resultArtifactIds?: string[]; failureCode?: string }): Promise<NativeJobRecord>;
}

export interface CompositionRecoveryContext {
  readonly repository: IssueCompositionRepositoryPort;
  readonly artifacts: IssueCompositionArtifactStorePort;
  readonly jobs: IssueCompositionJobStorePort;
  readonly fault?: (point: string) => void | Promise<void>;
  readonly now?: () => Date;
}

export type CompleteCompositionRecord = ReturnType<typeof IssueCompositionRecordV2Schema.parse>;

export function findCompositionRecord(
  repository: IssueCompositionRepositoryPort,
  projectId: string,
  digest: string,
  jobId: string,
): CompleteCompositionRecord | undefined {
  const record =
    repository.findCompositionByJobId(jobId) ??
    repository.findCompositionByRequestDigest(projectId, digest);
  if (!record || !('lifecycleStatus' in record)) return undefined;
  return IssueCompositionRecordV2Schema.parse(record);
}

export function buildCompositionRecord(params: {
  request: IssueCompositionRequest;
  digest: string;
  jobId: string;
  lifecycleStatus: CompleteCompositionRecord['lifecycleStatus'];
  fields: {
    derivativeArtifactId?: string;
    derivativeSha256?: string;
    qcArtifactId?: string;
    classification?: CompleteCompositionRecord['classification'];
    warnings: string[];
    producerBinding?: CompositionProducerBinding;
    compositionMetadata?: CompositionJobMetadata;
    refusalCode?: string;
  };
  existing?: CompleteCompositionRecord;
  now?: () => Date;
}): CompleteCompositionRecord {
  const { request, digest, jobId, lifecycleStatus, fields, existing, now } = params;
  const timestamp = (now?.() ?? new Date()).toISOString();
  const metadata = fields.compositionMetadata ?? existing?.compositionMetadata;
  return IssueCompositionRecordV2Schema.parse({
    schemaVersion: SCHEMA_VERSION,
    compositionId: existing?.compositionId ?? `composition-${jobId}`,
    jobId,
    projectId: request.projectId,
    planId: request.planId,
    planVersion: request.planVersion,
    idmlSourceFileId: request.idmlSourceFileId,
    idmlSourceSha256: request.idmlSourceSha256,
    articles: request.articles.map((article) => ({
      articleId: article.articleId,
      docxFileId: article.docxFileId,
      docxSha256: article.docxSha256,
      targetStoryId: article.targetStoryId,
      blocks: article.blocks,
    })),
    requestDigest: digest,
    lifecycleStatus,
    producer: request.producer ?? 'existing-story-v1',
    ...(fields.producerBinding ? { producerBinding: fields.producerBinding } : {}),
    ...(metadata ? { compositionMetadata: metadata } : {}),
    ...(fields.refusalCode ? { refusalCode: fields.refusalCode } : {}),
    ...(fields.derivativeArtifactId ? { derivativeArtifactId: fields.derivativeArtifactId } : {}),
    ...(fields.derivativeSha256 ? { derivativeSha256: fields.derivativeSha256 } : {}),
    ...(fields.qcArtifactId ? { qcArtifactId: fields.qcArtifactId } : {}),
    ...(fields.classification ? { classification: fields.classification } : {}),
    warnings: [...fields.warnings],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  });
}

function extractPersistedArtifactFields(existing?: CompleteCompositionRecord): Record<string, unknown> {
  if (!existing) return {};
  return {
    ...(existing.derivativeArtifactId ? { derivativeArtifactId: existing.derivativeArtifactId, derivativeSha256: existing.derivativeSha256 } : {}),
    ...(existing.qcArtifactId ? { qcArtifactId: existing.qcArtifactId } : {}),
    ...(existing.classification ? { classification: existing.classification } : {}),
    ...(existing.producerBinding ? { producerBinding: existing.producerBinding } : {}),
    ...(existing.refusalCode ? { refusalCode: existing.refusalCode } : {}),
  };
}

export async function persistCompositionLifecycle(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  jobId: string;
  lifecycleStatus: CompleteCompositionRecord['lifecycleStatus'];
  existing?: CompleteCompositionRecord;
  compositionMetadata?: CompositionJobMetadata;
}): Promise<void> {
  const { ctx, request, digest, jobId, lifecycleStatus, existing, compositionMetadata } = params;
  const metadata = compositionMetadata ?? existing?.compositionMetadata;
  const record = buildCompositionRecord({
    request, digest, jobId, lifecycleStatus, existing, now: ctx.now,
    fields: {
      ...extractPersistedArtifactFields(existing),
      ...(metadata ? { compositionMetadata: metadata } : {}),
      warnings: existing?.warnings ?? [],
    },
  });
  ctx.repository.saveIssueComposition(record);
}

async function saveReconciliationCandidate(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  job: NativeJobRecord;
  persisted: CompleteCompositionRecord | undefined;
  derivativeRecord: NativeArtifactMetadata | undefined;
  qcRecord: NativeArtifactMetadata | undefined;
}): Promise<void> {
  const { ctx, request, digest, job, persisted, derivativeRecord, qcRecord } = params;
  if (persisted?.lifecycleStatus === 'completed') return;
  const candidate = buildCompositionRecord({
    request, digest, jobId: job.jobId, lifecycleStatus: 'reconciliation-required', existing: persisted, now: ctx.now,
    fields: {
      ...(derivativeRecord ? { derivativeArtifactId: derivativeRecord.artifactId, derivativeSha256: derivativeRecord.sha256 } : {}),
      ...(qcRecord ? { qcArtifactId: qcRecord.artifactId } : {}),
      ...(persisted?.classification ? { classification: persisted.classification } : {}),
      warnings: persisted?.warnings ?? [],
    },
  });
  try {
    ctx.repository.saveIssueComposition(candidate);
  } catch {
    /* preserve ambiguous durable outcome for restart inspection */
  }
}

export async function markCompositionReconciliation(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  job: NativeJobRecord;
  currentRecord?: CompleteCompositionRecord;
  derivative?: NativeArtifactMetadata;
  qcArtifact?: NativeArtifactMetadata;
}): Promise<void> {
  const { ctx, request, digest, job, currentRecord, derivative, qcArtifact } = params;
  const persisted = findCompositionRecord(ctx.repository, request.projectId, digest, job.jobId) ?? currentRecord;
  const visible = await ctx.artifacts.list().catch(() => []);
  const derivativeRecord = derivative ?? visible.find((item) => item.jobId === job.jobId && item.kind === 'derivative');
  const qcRecord = qcArtifact ?? visible.find((item) => item.jobId === job.jobId && item.kind === 'report');
  await saveReconciliationCandidate({ ctx, request, digest, job, persisted, derivativeRecord, qcRecord });

  const current = await ctx.jobs.get(job.jobId).catch(() => null);
  if (current && (current.state === 'running' || current.state === 'unknown-outcome')) {
    try {
      await ctx.jobs.transition(current.jobId, 'reconciliation-required');
    } catch {
      /* journal will be re-read on retry */
    }
  }
}

async function handleRefusalTransitionFailure(
  ctx: CompositionRecoveryContext,
  jobId: string,
  refusal: CompleteCompositionRecord,
  refusalCode: string,
  saveRefusal: (status: CompleteCompositionRecord['lifecycleStatus'], existing: CompleteCompositionRecord) => CompleteCompositionRecord,
  error: unknown,
): Promise<NativeJobRecord> {
  const observed = await ctx.jobs.get(jobId).catch(() => null);
  if (observed?.state === 'failed' && observed.failureCode === refusalCode) return observed;
  if (observed?.state === 'reconciliation-required' || observed?.state === 'unknown-outcome') {
    saveRefusal('reconciliation-required', refusal);
  }
  throw new Error(`COMPOSITION_REFUSAL_JOB_TRANSITION_UNCERTAIN:${(error as Error).message}`);
}

async function transitionRefusalJob(params: {
  ctx: CompositionRecoveryContext;
  jobId: string;
  refusal: CompleteCompositionRecord;
  refusalCode: string;
  saveRefusal: (status: CompleteCompositionRecord['lifecycleStatus'], existing: CompleteCompositionRecord) => CompleteCompositionRecord;
}): Promise<NativeJobRecord> {
  const { ctx, jobId, refusal, refusalCode, saveRefusal } = params;
  const observed = await ctx.jobs.get(jobId);
  if (!observed) throw new Error('COMPOSITION_REFUSAL_JOB_MISSING');
  if (observed.state !== 'running' || refusal.lifecycleStatus === 'reconciliation-required') return observed;
  try {
    return await ctx.jobs.transition(jobId, 'failed', { failureCode: refusalCode });
  } catch (error) {
    return handleRefusalTransitionFailure(ctx, jobId, refusal, refusalCode, saveRefusal, error);
  }
}

function assertRefusalPreconditions(prior: CompleteCompositionRecord, refusalCode: string | undefined): asserts refusalCode is string {
  if (!refusalCode) throw new Error('COMPOSITION_REFUSAL_CODE_MISSING');
  if (prior.derivativeArtifactId || prior.derivativeSha256 || prior.qcArtifactId) {
    throw new Error('COMPOSITION_REFUSAL_HAS_ARTIFACTS');
  }
  if (prior.refusalCode && prior.refusalCode !== refusalCode) throw new Error('COMPOSITION_REFUSAL_CODE_CHANGED');
}

export async function finalizeCompositionRefusal(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  job: NativeJobRecord;
  prior: CompleteCompositionRecord;
  refusalCode?: string;
}): Promise<never> {
  const { ctx, request, digest, job, prior } = params;
  const refusalCode = params.refusalCode ?? prior.refusalCode;
  assertRefusalPreconditions(prior, refusalCode);

  const saveRefusal = (
    lifecycleStatus: CompleteCompositionRecord['lifecycleStatus'],
    existing: CompleteCompositionRecord,
  ): CompleteCompositionRecord => {
    const record = buildCompositionRecord({
      request, digest, jobId: job.jobId, lifecycleStatus,
      fields: { classification: 'composition-refused', refusalCode, warnings: [refusalCode] },
      existing, now: ctx.now,
    });
    ctx.repository.saveIssueComposition(record);
    return record;
  };

  let refusal = prior.refusalCode ? prior : saveRefusal('running', prior);
  const observed = await transitionRefusalJob({ ctx, jobId: job.jobId, refusal, refusalCode, saveRefusal });
  const pendingStates = new Set(['running', 'reconciliation-required', 'unknown-outcome']);
  if (pendingStates.has(observed.state)) throw new Error('COMPOSITION_REFUSAL_REQUIRES_OPERATOR_RECONCILIATION');
  if (observed.state !== 'failed' || observed.failureCode !== refusalCode) {
    throw new Error('COMPOSITION_REFUSAL_JOB_STATE_MISMATCH');
  }
  if (refusal.lifecycleStatus !== 'failed') refusal = saveRefusal('failed', refusal);
  throw new CompositionRefusalError(refusalCode);
}

export async function handleCompositionRefusalFailure(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  job: NativeJobRecord;
  saved: CompleteCompositionRecord | undefined;
  error: CompositionRefusalError;
}): Promise<never> {
  const { ctx, request, digest, job, saved, error } = params;
  const existingRefusal = findCompositionRecord(ctx.repository, request.projectId, digest, job.jobId);
  try {
    if (existingRefusal?.refusalCode && existingRefusal.refusalCode !== error.refusalCode) {
      throw new Error('COMPOSITION_REFUSAL_CODE_CHANGED');
    }
    const prior = existingRefusal ?? buildCompositionRecord({
      request, digest, jobId: job.jobId, lifecycleStatus: 'running', fields: { warnings: [] }, existing: saved, now: ctx.now,
    });
    return await finalizeCompositionRefusal({ ctx, request, digest, job, prior, refusalCode: error.refusalCode });
  } catch (persistenceError) {
    if (persistenceError instanceof CompositionRefusalError) throw persistenceError;
    await reconcileUncertainRefusal(ctx, request, digest, job, existingRefusal ?? saved);
    throw new Error(`COMPOSITION_REFUSAL_PERSISTENCE_UNCERTAIN:${(persistenceError as Error).message}`);
  }
}

async function reconcileUncertainRefusal(
  ctx: CompositionRecoveryContext,
  request: IssueCompositionRequest,
  digest: string,
  job: NativeJobRecord,
  fallbackRecord: CompleteCompositionRecord | undefined,
): Promise<void> {
  const observed = await ctx.jobs.get(job.jobId).catch(() => null);
  const currentRefusal = findCompositionRecord(ctx.repository, request.projectId, digest, job.jobId) ?? fallbackRecord;
  if (observed?.state === 'reconciliation-required' || observed?.state === 'unknown-outcome') {
    await markCompositionReconciliation({ ctx, request, digest, job, currentRecord: currentRefusal });
  }
}

export async function completeCompositionRecord(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  record: CompleteCompositionRecord;
  job: NativeJobRecord;
}): Promise<CompleteCompositionRecord> {
  const { ctx, request, digest, record, job } = params;
  if (job.state !== 'succeeded') throw new Error('COMPOSITION_JOB_NOT_SUCCEEDED');
  await verifyCompositionRecordArtifacts(ctx.artifacts, record, job);
  const completed = buildCompositionRecord({
    request,
    digest,
    jobId: record.jobId,
    lifecycleStatus: 'completed',
    fields: {
      derivativeArtifactId: record.derivativeArtifactId,
      derivativeSha256: record.derivativeSha256,
      qcArtifactId: record.qcArtifactId,
      classification: 'structurally-composed',
      ...(record.producerBinding ? { producerBinding: record.producerBinding } : {}),
      warnings: record.warnings,
    },
    existing: record,
    now: ctx.now,
  });
  await ctx.fault?.('before-completed-record');
  ctx.repository.saveIssueComposition(completed);
  await ctx.fault?.('after-completed-record');
  const final = findCompositionRecord(ctx.repository, request.projectId, digest, job.jobId) ?? completed;
  if (!isIssueCompositionRecordComplete(final)) throw new Error('COMPOSITION_COMPLETED_RECORD_VALIDATION_FAILURE');
  return final;
}

export async function recoverSucceededCompositionJob(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  job: NativeJobRecord;
  record?: CompleteCompositionRecord;
}): Promise<CompleteCompositionRecord> {
  const { ctx, request, digest, job, record } = params;
  if (record?.derivativeArtifactId && record.qcArtifactId) {
    await verifyCompositionRecordArtifacts(ctx.artifacts, record, job);
    return completeCompositionRecord({ ctx, request, digest, record, job });
  }
  const resultIds = job.resultArtifactIds ?? [];
  const available = await ctx.artifacts.list();
  const derivative = available.find((item) => resultIds.includes(item.artifactId) && item.kind === 'derivative');
  const qc = available.find((item) => resultIds.includes(item.artifactId) && item.kind === 'report');
  if (!derivative || !qc) throw new Error('COMPOSITION_SUCCEEDED_JOB_ARTIFACTS_MISSING');

  const [derivativeBytes, qcBytes] = await Promise.all([
    ctx.artifacts.read(derivative.artifactId),
    ctx.artifacts.read(qc.artifactId),
  ]);
  const report = JSON.parse(qcBytes.toString('utf8')) as {
    classification?: IssueCompositionRecordV2['classification'];
    warnings?: string[];
    producerBinding?: CompositionProducerBinding;
  };
  const pending = buildCompositionRecord({
    request,
    digest,
    jobId: job.jobId,
    lifecycleStatus: 'artifacts-published',
    fields: {
      derivativeArtifactId: derivative.artifactId,
      derivativeSha256: sha256Hex(derivativeBytes),
      qcArtifactId: qc.artifactId,
      classification: report.classification,
      warnings: report.warnings ?? [],
      ...(report.producerBinding ? { producerBinding: report.producerBinding } : {}),
    },
    existing: record,
    now: ctx.now,
  });
  ctx.repository.saveIssueComposition(pending);
  await verifyCompositionRecordArtifacts(ctx.artifacts, pending, job);
  return completeCompositionRecord({ ctx, request, digest, record: pending, job });
}
