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
  getCompositionArtifact,
  listCompositionJobArtifacts,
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

const RECONCILABLE_JOB_STATES = new Set<NativeJobState>(['running', 'unknown-outcome']);
const PENDING_REFUSAL_JOB_STATES = new Set<NativeJobState>(['running', 'reconciliation-required', 'unknown-outcome']);
const UNCERTAIN_JOB_STATES = new Set<NativeJobState>(['reconciliation-required', 'unknown-outcome']);

function pickDefinedEntries<T extends Record<string, unknown>>(entries: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) result[key] = value;
  }
  return result as Partial<T>;
}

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
  const optional = pickDefinedEntries({
    producerBinding: fields.producerBinding,
    compositionMetadata: fields.compositionMetadata ?? existing?.compositionMetadata,
    refusalCode: fields.refusalCode,
    derivativeArtifactId: fields.derivativeArtifactId,
    derivativeSha256: fields.derivativeSha256,
    qcArtifactId: fields.qcArtifactId,
    classification: fields.classification,
  });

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
    ...optional,
    warnings: [...fields.warnings],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  });
}

function extractPersistedArtifactFields(existing?: CompleteCompositionRecord): Record<string, unknown> {
  if (!existing) return {};
  return pickDefinedEntries({
    derivativeArtifactId: existing.derivativeArtifactId,
    derivativeSha256: existing.derivativeSha256,
    qcArtifactId: existing.qcArtifactId,
    classification: existing.classification,
    producerBinding: existing.producerBinding,
    refusalCode: existing.refusalCode,
  });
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
    request,
    digest,
    jobId,
    lifecycleStatus,
    existing,
    now: ctx.now,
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
  const optional = pickDefinedEntries({
    derivativeArtifactId: derivativeRecord?.artifactId,
    derivativeSha256: derivativeRecord?.sha256,
    qcArtifactId: qcRecord?.artifactId,
    classification: persisted?.classification,
  });
  const candidate = buildCompositionRecord({
    request,
    digest,
    jobId: job.jobId,
    lifecycleStatus: 'reconciliation-required',
    existing: persisted,
    now: ctx.now,
    fields: { ...optional, warnings: persisted?.warnings ?? [] },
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
  const visible = derivative && qcArtifact ? [] : await listCompositionJobArtifacts(ctx.artifacts, job.jobId).catch(() => []);
  const findByKind = (kind: 'derivative' | 'report') => visible.find((item) => item.jobId === job.jobId && item.kind === kind);
  await saveReconciliationCandidate({
    ctx,
    request,
    digest,
    job,
    persisted,
    derivativeRecord: derivative ?? findByKind('derivative'),
    qcRecord: qcArtifact ?? findByKind('report'),
  });

  const current = await ctx.jobs.get(job.jobId).catch(() => null);
  if (!current || !RECONCILABLE_JOB_STATES.has(current.state)) return;
  try {
    await ctx.jobs.transition(current.jobId, 'reconciliation-required');
  } catch {
    /* journal will be re-read on retry */
  }
}

type RefusalRecordSaver = (
  status: CompleteCompositionRecord['lifecycleStatus'],
  existing: CompleteCompositionRecord,
) => CompleteCompositionRecord;

async function handleRefusalTransitionFailure(params: {
  ctx: CompositionRecoveryContext;
  jobId: string;
  refusal: CompleteCompositionRecord;
  refusalCode: string;
  saveRefusal: RefusalRecordSaver;
  error: unknown;
}): Promise<NativeJobRecord> {
  const { ctx, jobId, refusal, refusalCode, saveRefusal, error } = params;
  const observed = await ctx.jobs.get(jobId).catch(() => null);
  if (observed?.state === 'failed' && observed.failureCode === refusalCode) return observed;
  if (observed && UNCERTAIN_JOB_STATES.has(observed.state)) {
    saveRefusal('reconciliation-required', refusal);
  }
  throw new Error(`COMPOSITION_REFUSAL_JOB_TRANSITION_UNCERTAIN:${(error as Error).message}`);
}

async function transitionRefusalJob(params: {
  ctx: CompositionRecoveryContext;
  jobId: string;
  refusal: CompleteCompositionRecord;
  refusalCode: string;
  saveRefusal: RefusalRecordSaver;
}): Promise<NativeJobRecord> {
  const { ctx, jobId, refusal, refusalCode, saveRefusal } = params;
  const observed = await ctx.jobs.get(jobId);
  if (!observed) throw new Error('COMPOSITION_REFUSAL_JOB_MISSING');
  if (observed.state !== 'running' || refusal.lifecycleStatus === 'reconciliation-required') return observed;
  try {
    return await ctx.jobs.transition(jobId, 'failed', { failureCode: refusalCode });
  } catch (error) {
    return handleRefusalTransitionFailure({ ctx, jobId, refusal, refusalCode, saveRefusal, error });
  }
}

function assertRefusalPreconditions(prior: CompleteCompositionRecord, refusalCode: string | undefined): asserts refusalCode is string {
  if (!refusalCode) throw new Error('COMPOSITION_REFUSAL_CODE_MISSING');
  const hasAnyArtifact = [prior.derivativeArtifactId, prior.derivativeSha256, prior.qcArtifactId].some(Boolean);
  if (hasAnyArtifact) throw new Error('COMPOSITION_REFUSAL_HAS_ARTIFACTS');
  if (prior.refusalCode && prior.refusalCode !== refusalCode) throw new Error('COMPOSITION_REFUSAL_CODE_CHANGED');
}

function assertObservedRefusalJobMatches(observed: NativeJobRecord, refusalCode: string): void {
  if (PENDING_REFUSAL_JOB_STATES.has(observed.state)) {
    throw new Error('COMPOSITION_REFUSAL_REQUIRES_OPERATOR_RECONCILIATION');
  }
  if (observed.state !== 'failed' || observed.failureCode !== refusalCode) {
    throw new Error('COMPOSITION_REFUSAL_JOB_STATE_MISMATCH');
  }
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

  const saveRefusal: RefusalRecordSaver = (lifecycleStatus, existing) => {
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
  assertObservedRefusalJobMatches(observed, refusalCode);
  if (refusal.lifecycleStatus !== 'failed') refusal = saveRefusal('failed', refusal);
  throw new CompositionRefusalError(refusalCode);
}

async function reconcileUncertainRefusal(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  job: NativeJobRecord;
  fallbackRecord: CompleteCompositionRecord | undefined;
}): Promise<void> {
  const { ctx, request, digest, job, fallbackRecord } = params;
  const observed = await ctx.jobs.get(job.jobId).catch(() => null);
  const currentRefusal = findCompositionRecord(ctx.repository, request.projectId, digest, job.jobId) ?? fallbackRecord;
  if (observed && UNCERTAIN_JOB_STATES.has(observed.state)) {
    await markCompositionReconciliation({ ctx, request, digest, job, currentRecord: currentRefusal });
  }
}

function resolvePriorRefusalRecord(params: {
  ctx: CompositionRecoveryContext;
  request: IssueCompositionRequest;
  digest: string;
  jobId: string;
  existingRefusal: CompleteCompositionRecord | undefined;
  saved: CompleteCompositionRecord | undefined;
  refusalCode: string;
}): CompleteCompositionRecord {
  const { ctx, request, digest, jobId, existingRefusal, saved, refusalCode } = params;
  if (existingRefusal?.refusalCode && existingRefusal.refusalCode !== refusalCode) {
    throw new Error('COMPOSITION_REFUSAL_CODE_CHANGED');
  }
  return existingRefusal ?? buildCompositionRecord({
    request, digest, jobId, lifecycleStatus: 'running', fields: { warnings: [] }, existing: saved, now: ctx.now,
  });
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
    const prior = resolvePriorRefusalRecord({
      ctx, request, digest, jobId: job.jobId, existingRefusal, saved, refusalCode: error.refusalCode,
    });
    return await finalizeCompositionRefusal({ ctx, request, digest, job, prior, refusalCode: error.refusalCode });
  } catch (persistenceError) {
    if (persistenceError instanceof CompositionRefusalError) throw persistenceError;
    await reconcileUncertainRefusal({ ctx, request, digest, job, fallbackRecord: existingRefusal ?? saved });
    throw new Error(`COMPOSITION_REFUSAL_PERSISTENCE_UNCERTAIN:${(persistenceError as Error).message}`);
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

async function resolveSucceededArtifacts(
  artifacts: IssueCompositionArtifactStorePort,
  jobId: string,
  resultIds: readonly string[],
): Promise<{ derivative: NativeArtifactMetadata; qc: NativeArtifactMetadata }> {
  const available = artifacts.get
    ? (await Promise.all(resultIds.map((id) => getCompositionArtifact(artifacts, id)))).filter(
      (item): item is NativeArtifactMetadata => Boolean(item),
    )
    : await listCompositionJobArtifacts(artifacts, jobId);
  const derivative = available.find((item) => resultIds.includes(item.artifactId) && item.kind === 'derivative');
  const qc = available.find((item) => resultIds.includes(item.artifactId) && item.kind === 'report');
  if (!derivative || !qc) throw new Error('COMPOSITION_SUCCEEDED_JOB_ARTIFACTS_MISSING');
  return { derivative, qc };
}

async function verifyRecoveredArtifacts(
  artifacts: IssueCompositionArtifactStorePort,
  derivative: NativeArtifactMetadata,
  qc: NativeArtifactMetadata,
): Promise<{ derivativeSha256: string; qcBytes: Buffer }> {
  if (artifacts.verifyIntegrity) {
    const [, qcBytes] = await Promise.all([
      artifacts.verifyIntegrity(derivative.artifactId),
      artifacts.read(qc.artifactId),
    ]);
    return { derivativeSha256: derivative.sha256, qcBytes };
  }
  const [derivativeBytes, qcBytes] = await Promise.all([
    artifacts.read(derivative.artifactId),
    artifacts.read(qc.artifactId),
  ]);
  return { derivativeSha256: sha256Hex(derivativeBytes), qcBytes };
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
  const { derivative, qc } = await resolveSucceededArtifacts(ctx.artifacts, job.jobId, job.resultArtifactIds ?? []);
  const { derivativeSha256, qcBytes } = await verifyRecoveredArtifacts(ctx.artifacts, derivative, qc);
  const report = JSON.parse(qcBytes.toString('utf8')) as {
    classification?: IssueCompositionRecordV2['classification'];
    warnings?: string[];
    producerBinding?: CompositionProducerBinding;
  };
  const optional = pickDefinedEntries({ producerBinding: report.producerBinding });
  const pending = buildCompositionRecord({
    request,
    digest,
    jobId: job.jobId,
    lifecycleStatus: 'artifacts-published',
    fields: {
      derivativeArtifactId: derivative.artifactId,
      derivativeSha256,
      qcArtifactId: qc.artifactId,
      classification: report.classification,
      warnings: report.warnings ?? [],
      ...optional,
    },
    existing: record,
    now: ctx.now,
  });
  ctx.repository.saveIssueComposition(pending);
  await verifyCompositionRecordArtifacts(ctx.artifacts, pending, job);
  return completeCompositionRecord({ ctx, request, digest, record: pending, job });
}
