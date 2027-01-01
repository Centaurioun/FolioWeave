import {
  IssueCompositionRequestSchema,
  isIssueCompositionRecordComplete,
  type IssueCompositionRequest,
  type NativeArtifactMetadata,
  type NativeJobRecord,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { IdempotencyConflictError } from './native-job-store.ts';
import {
  CompositionRefusalError,
  type ValidatedCompiledArticle,
} from './compiled-manuscript-composition.ts';
import type { WordTransferSet } from './word-template-transfer.ts';
import {
  RunArtifactMetadataCache,
  buildCompositionQcBuffer,
  ensureCompositionSourceArtifact,
  getOrPutCompositionArtifact,
  verifyCompositionRecordArtifacts,
  type IssueCompositionArtifactStorePort,
} from './production/composition-artifacts.ts';
import {
  buildCompositionRecord,
  completeCompositionRecord,
  finalizeCompositionRefusal,
  findCompositionRecord,
  handleCompositionRefusalFailure,
  markCompositionReconciliation,
  persistCompositionLifecycle,
  recoverSucceededCompositionJob,
  type CompleteCompositionRecord,
  type CompositionRecoveryContext,
  type IssueCompositionJobStorePort,
  type IssueCompositionRepositoryPort,
} from './production/composition-recovery.ts';
import {
  assertCompositionOutputValid,
  assertEditorTransferScope,
  assertJobIdentityMatches,
  computeCompositionRequestDigest,
  isRecordJobIdentityMatching,
  validateCompositionInputs,
  type IssueCompositionOutput,
  type ResolvedCompositionArticle,
  type ResolvedIssueComposition,
} from './production/composition-validation.ts';

export type {
  IssueCompositionArtifactStorePort,
  IssueCompositionJobStorePort,
  IssueCompositionOutput,
  IssueCompositionRepositoryPort,
  ResolvedCompositionArticle,
  ResolvedIssueComposition,
};

export interface IssueCompositionServiceDependencies {
  repository: IssueCompositionRepositoryPort;
  artifacts: IssueCompositionArtifactStorePort;
  jobs: IssueCompositionJobStorePort;
  compose(input: {
    request: IssueCompositionRequest;
    sourceIdmlBytes: Buffer;
    articles: Array<{ article: StructuredArticle; sourceDocxBytes: Buffer }>;
    compiledArticles?: ValidatedCompiledArticle[];
  }): Promise<IssueCompositionOutput> | IssueCompositionOutput;
  fault?: (point: string) => void | Promise<void>;
  now?: () => Date;
}

/** Cross-store coordinator. NativeJobStore owns key/digest idempotency; repo records are commit evidence. */
export class IssueCompositionService {
  private readonly inFlight = new Map<string, { digest: string; promise: Promise<CompleteCompositionRecord> }>();

  constructor(private readonly dependencies: IssueCompositionServiceDependencies) {}

  private createRecoveryCtx(runCache?: RunArtifactMetadataCache): CompositionRecoveryContext {
    return {
      repository: this.dependencies.repository,
      artifacts: this.dependencies.artifacts,
      jobs: this.dependencies.jobs,
      runCache,
      fault: this.dependencies.fault,
      now: this.dependencies.now,
    };
  }

  async compose(input: IssueCompositionRequest, editorTransfers?: WordTransferSet): Promise<CompleteCompositionRecord> {
    const request = IssueCompositionRequestSchema.parse(input);
    assertEditorTransferScope(request, editorTransfers);
    const digest = computeCompositionRequestDigest(request);
    if (!request.proposalDigest || request.proposalDigest !== digest) {
      throw new Error('COMPOSITION_PROPOSAL_DIGEST_MISMATCH');
    }
    const key = `${request.projectId}\u0000${request.idempotencyKey}`;
    const pending = this.inFlight.get(key);
    if (pending?.digest === digest) return pending.promise;
    if (pending) {
      await pending.promise.catch(() => undefined);
      return this.compose(request, editorTransfers);
    }
    const promise = this.run(request, digest, editorTransfers);
    this.inFlight.set(key, { digest, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key)?.promise === promise) this.inFlight.delete(key);
    }
  }

  /** Reopen the completed composition's authoritative artifacts before issuing native authority. */
  async verifyCompletedRecord(record: CompleteCompositionRecord): Promise<void> {
    const job = await this.dependencies.jobs.get(record.jobId);
    if (!isIssueCompositionRecordComplete(record) || !isRecordJobIdentityMatching(record, job)) {
      throw new Error('COMPOSITION_COMPLETED_RECORD_JOB_MISMATCH');
    }
    await verifyCompositionRecordArtifacts(this.dependencies.artifacts, record, job);
  }

  private async ensureCompositionJob(params: {
    request: IssueCompositionRequest;
    digest: string;
    sourceArtifactId: string;
    sourceSha256: string;
    compositionMetadata: Awaited<ReturnType<typeof validateCompositionInputs>>['compositionMetadata'];
    existingJob: NativeJobRecord | null;
  }): Promise<NativeJobRecord> {
    const { request, digest, sourceArtifactId, sourceSha256, compositionMetadata, existingJob } = params;
    let job = existingJob;
    if (!job) {
      await this.dependencies.fault?.('before-job-create');
      job = await this.dependencies.jobs.create({
        projectId: request.projectId,
        idempotencyKey: request.idempotencyKey,
        requestDigest: digest,
        mode: 'compose-idml',
        documentId: request.idmlSourceFileId,
        sourceArtifactId,
        sourceSha256,
        issuePlanId: request.planId,
        issuePlanVersion: request.planVersion,
        compositionMetadata,
      });
      await this.dependencies.fault?.('after-job-create');
    }
    if (job.requestDigest !== digest) throw new IdempotencyConflictError();
    assertJobIdentityMatches(job, request, sourceArtifactId, compositionMetadata);
    return job;
  }

  private async handleSavedOrTerminalJob(params: {
    request: IssueCompositionRequest;
    digest: string;
    job: NativeJobRecord;
    saved: CompleteCompositionRecord | undefined;
    recoveryCtx: CompositionRecoveryContext;
  }): Promise<CompleteCompositionRecord | null> {
    const { request, digest, job, saved, recoveryCtx } = params;
    if (saved?.classification === 'composition-refused' && saved.refusalCode) {
      await finalizeCompositionRefusal({ ctx: recoveryCtx, request, digest, job, prior: saved });
    }
    if (saved?.lifecycleStatus === 'completed') {
      return this.verifyAndReturnCompleted(saved, job, recoveryCtx.runCache);
    }
    if (job.state === 'failed') this.throwFailedJobError(job, saved);
    return null;
  }

  private async verifyAndReturnCompleted(
    saved: CompleteCompositionRecord,
    job: NativeJobRecord,
    runCache?: RunArtifactMetadataCache,
  ): Promise<CompleteCompositionRecord> {
    const validCompleted = job.state === 'succeeded' && isIssueCompositionRecordComplete(saved);
    if (!validCompleted) throw new Error('COMPOSITION_COMPLETED_RECORD_JOB_MISMATCH');
    await verifyCompositionRecordArtifacts(this.dependencies.artifacts, saved, job, runCache);
    return saved;
  }

  private throwFailedJobError(job: NativeJobRecord, saved: CompleteCompositionRecord | undefined): never {
    const isRefusalMatch =
      saved?.lifecycleStatus === 'failed' &&
      saved.classification === 'composition-refused' &&
      Boolean(saved.refusalCode) &&
      saved.refusalCode === job.failureCode;
    const hasNoArtifacts = !saved?.derivativeArtifactId && !saved?.qcArtifactId;
    if (isRefusalMatch && hasNoArtifacts) throw new CompositionRefusalError(saved!.refusalCode!);
    throw new Error(`COMPOSITION_JOB_FAILED:${job.failureCode ?? 'unknown'}`);
  }

  private async commitPersistedArtifacts(
    request: IssueCompositionRequest,
    digest: string,
    record: CompleteCompositionRecord,
    job: NativeJobRecord,
    recoveryCtx: CompositionRecoveryContext,
  ): Promise<CompleteCompositionRecord> {
    let currentJob = job;
    if (job.state !== 'succeeded') {
      await this.dependencies.fault?.('before-job-succeeded');
      currentJob = await this.dependencies.jobs.transition(job.jobId, 'succeeded', {
        resultArtifactIds: [record.derivativeArtifactId!, record.qcArtifactId!],
      });
      await this.dependencies.fault?.('after-job-succeeded');
    }
    return completeCompositionRecord({
      ctx: recoveryCtx,
      request,
      digest,
      record,
      job: currentJob,
      artifactsVerified: true,
    });
  }

  private async advanceJobAndPrepareExecution(params: {
    request: IssueCompositionRequest;
    digest: string;
    job: NativeJobRecord;
    saved: CompleteCompositionRecord | undefined;
    compositionMetadata: Awaited<ReturnType<typeof validateCompositionInputs>>['compositionMetadata'];
    recoveryCtx: CompositionRecoveryContext;
  }): Promise<{ job: NativeJobRecord; earlyResult?: CompleteCompositionRecord }> {
    const { request, digest, saved, compositionMetadata, recoveryCtx } = params;
    let { job } = params;
    if (job.state === 'queued') {
      await this.dependencies.fault?.('before-job-running');
      job = await this.dependencies.jobs.transition(job.jobId, 'running');
      await this.dependencies.fault?.('after-job-running');
    }
    if (job.state === 'succeeded') {
      return { job, earlyResult: await recoverSucceededCompositionJob({ ctx: recoveryCtx, request, digest, job, record: saved }) };
    }
    if (saved?.derivativeArtifactId && saved.qcArtifactId) {
      return { job, earlyResult: await this.finishSavedArtifacts(request, digest, saved, job, recoveryCtx) };
    }
    if (job.state === 'reconciliation-required' && !(await this.hasVisibleJobArtifacts(job.jobId, recoveryCtx.runCache))) {
      throw new Error('COMPOSITION_RECONCILIATION_REQUIRED_NO_VISIBLE_ARTIFACTS');
    }
    if (!saved || saved.lifecycleStatus === 'queued' || saved.lifecycleStatus === 'running') {
      await persistCompositionLifecycle({
        ctx: recoveryCtx, request, digest, jobId: job.jobId,
        lifecycleStatus: 'running', existing: saved, compositionMetadata,
      });
    }
    return { job };
  }

  private async run(request: IssueCompositionRequest, digest: string, editorTransfers?: WordTransferSet): Promise<CompleteCompositionRecord> {
    const runCache = new RunArtifactMetadataCache(this.dependencies.artifacts);
    const recoveryCtx = this.createRecoveryCtx(runCache);
    const existingJob = await this.dependencies.jobs.findIdempotent(request.projectId, request.idempotencyKey);
    if (existingJob && existingJob.requestDigest !== digest) throw new IdempotencyConflictError();

    const context = this.dependencies.repository.resolve(request);
    if (!context) throw new Error('COMPOSITION_PROJECT_SOURCE_OR_PLAN_NOT_FOUND');
    const validated = await validateCompositionInputs(request, context, editorTransfers);
    const sourceArtifact = await ensureCompositionSourceArtifact(this.dependencies.artifacts, request, context, runCache);

    const job = await this.ensureCompositionJob({
      request, digest, sourceArtifactId: sourceArtifact.artifactId,
      sourceSha256: sourceArtifact.sha256, compositionMetadata: validated.compositionMetadata, existingJob,
    });
    const saved = findCompositionRecord(this.dependencies.repository, request.projectId, digest, job.jobId);
    const terminalResult = await this.handleSavedOrTerminalJob({ request, digest, job, saved, recoveryCtx });
    if (terminalResult) return terminalResult;

    const prepared = await this.advanceJobAndPrepareExecution({
      request, digest, job, saved, compositionMetadata: validated.compositionMetadata, recoveryCtx,
    });
    if (prepared.earlyResult) return prepared.earlyResult;
    return this.executeAndPublish({
      request, digest, context, sourceArtifact, job: prepared.job, saved, validated, editorTransfers, recoveryCtx,
    });
  }

  private async finishSavedArtifacts(
    request: IssueCompositionRequest,
    digest: string,
    saved: CompleteCompositionRecord,
    job: NativeJobRecord,
    recoveryCtx: CompositionRecoveryContext,
  ): Promise<CompleteCompositionRecord> {
    await verifyCompositionRecordArtifacts(this.dependencies.artifacts, saved, job, recoveryCtx.runCache);
    try {
      return await this.commitPersistedArtifacts(request, digest, saved, job, recoveryCtx);
    } catch (error) {
      await markCompositionReconciliation({ ctx: recoveryCtx, request, digest, job, currentRecord: saved });
      throw error;
    }
  }

  private async executeAndPublish(params: {
    request: IssueCompositionRequest;
    digest: string;
    context: ResolvedIssueComposition;
    sourceArtifact: NativeArtifactMetadata;
    job: NativeJobRecord;
    saved: CompleteCompositionRecord | undefined;
    validated: Awaited<ReturnType<typeof validateCompositionInputs>>;
    editorTransfers?: WordTransferSet;
    recoveryCtx: CompositionRecoveryContext;
  }): Promise<CompleteCompositionRecord> {
    const { request, digest, context, sourceArtifact, saved, validated, editorTransfers, recoveryCtx } = params;
    let { job } = params;
    let derivative: NativeArtifactMetadata | undefined;
    let qcArtifact: NativeArtifactMetadata | undefined;
    try {
      const output = await this.dependencies.compose({
        request,
        sourceIdmlBytes: context.sourceIdmlBytes,
        articles: context.articles.map(({ article, sourceDocxBytes }) => ({ article, sourceDocxBytes })),
        compiledArticles: validated.compiledArticles,
      });
      assertCompositionOutputValid(request, output);

      derivative = await getOrPutCompositionArtifact({
        artifacts: this.dependencies.artifacts, kind: 'derivative', projectId: request.projectId,
        sourceArtifactId: sourceArtifact.artifactId, jobId: job.jobId, bytes: output.bytes, runCache: recoveryCtx.runCache,
      });
      await this.dependencies.fault?.('after-derivative');
      const qcPayload = buildCompositionQcBuffer({
        request, digest, derivativeSha256: derivative.sha256, output,
        compositionMetadata: validated.compositionMetadata, editorTransfers,
      });
      qcArtifact = await getOrPutCompositionArtifact({
        artifacts: this.dependencies.artifacts, kind: 'report', projectId: request.projectId,
        sourceArtifactId: sourceArtifact.artifactId, jobId: job.jobId, bytes: qcPayload, runCache: recoveryCtx.runCache,
      });
      await this.dependencies.fault?.('after-qc');

      const pendingRecord = buildCompositionRecord({
        request,
        digest,
        jobId: job.jobId,
        lifecycleStatus: 'artifacts-published',
        fields: {
          derivativeArtifactId: derivative.artifactId,
          derivativeSha256: derivative.sha256,
          qcArtifactId: qcArtifact.artifactId,
          classification: output.classification,
          producerBinding: output.producerBinding,
          compositionMetadata: validated.compositionMetadata,
          warnings: output.warnings,
        },
        existing: saved,
        now: this.dependencies.now,
      });
      await this.dependencies.fault?.('before-pending-record');
      this.dependencies.repository.saveIssueComposition(pendingRecord);
      await this.dependencies.fault?.('after-pending-record');

      job = await this.transitionJobSucceeded({ request, digest, job, pendingRecord, derivative, qcArtifact, recoveryCtx });
      return completeCompositionRecord({ ctx: recoveryCtx, request, digest, record: pendingRecord, job });
    } catch (error) {
      await this.handleExecuteFailure({ error, request, digest, job, saved, derivative, qcArtifact, recoveryCtx });
      throw error;
    }
  }

  private async transitionJobSucceeded(params: {
    request: IssueCompositionRequest;
    digest: string;
    job: NativeJobRecord;
    pendingRecord: CompleteCompositionRecord;
    derivative: NativeArtifactMetadata;
    qcArtifact: NativeArtifactMetadata;
    recoveryCtx: CompositionRecoveryContext;
  }): Promise<NativeJobRecord> {
    const { request, digest, job, pendingRecord, derivative, qcArtifact, recoveryCtx } = params;
    await this.dependencies.fault?.('before-job-succeeded');
    try {
      const next = await this.dependencies.jobs.transition(job.jobId, 'succeeded', {
        resultArtifactIds: [derivative.artifactId, qcArtifact.artifactId],
      });
      await this.dependencies.fault?.('after-job-succeeded');
      return next;
    } catch (error) {
      const observed = await this.dependencies.jobs.get(job.jobId);
      await persistCompositionLifecycle({
        ctx: recoveryCtx, request, digest, jobId: job.jobId,
        lifecycleStatus: 'reconciliation-required', existing: pendingRecord,
      });
      if (observed?.state === 'running') {
        try { await this.dependencies.jobs.transition(job.jobId, 'reconciliation-required'); } catch { /* outcome remains pending */ }
      }
      throw error;
    }
  }

  private async handleExecuteFailure(params: {
    error: unknown;
    request: IssueCompositionRequest;
    digest: string;
    job: NativeJobRecord;
    saved: CompleteCompositionRecord | undefined;
    derivative: NativeArtifactMetadata | undefined;
    qcArtifact: NativeArtifactMetadata | undefined;
    recoveryCtx: CompositionRecoveryContext;
  }): Promise<void> {
    const { error, request, digest, job, saved, derivative, qcArtifact, recoveryCtx } = params;
    if (error instanceof CompositionRefusalError && !derivative && !qcArtifact) {
      await handleCompositionRefusalFailure({ ctx: recoveryCtx, request, digest, job, saved, error });
    }
    const observed = await this.dependencies.jobs.get(job.jobId).catch(() => null);
    const currentRecord = findCompositionRecord(this.dependencies.repository, request.projectId, digest, job.jobId) ?? saved;
    if (this.requiresReconciliation(observed, currentRecord)) {
      await markCompositionReconciliation({ ctx: recoveryCtx, request, digest, job: observed ?? job, currentRecord, derivative, qcArtifact });
    }
  }

  private requiresReconciliation(
    observed: NativeJobRecord | null,
    currentRecord: CompleteCompositionRecord | undefined,
  ): boolean {
    if (observed?.state !== 'succeeded' && observed?.state !== 'failed') return true;
    return observed?.state === 'succeeded' && currentRecord !== undefined && currentRecord.lifecycleStatus !== 'completed';
  }

  private async hasVisibleJobArtifacts(jobId: string, runCache?: RunArtifactMetadataCache): Promise<boolean> {
    const items = runCache ? await runCache.list() : await this.dependencies.artifacts.list();
    return items.some((item) => item.jobId === jobId && (item.kind === 'derivative' || item.kind === 'report'));
  }
}
