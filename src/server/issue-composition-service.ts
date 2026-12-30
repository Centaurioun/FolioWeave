import type { reconcileEditorialContent } from './editorial-reconciliation.ts';
import type { WordTransferSet } from './word-template-transfer.ts';
import crypto from 'node:crypto';
import {
  CompositionProducerBindingSchema,
  IssueCompositionRecordV2Schema,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  canonicalizeIssueCompositionProposal,
  isIssueCompositionRecordComplete,
} from '../../packages/contracts/src/index.ts';
import type {
  CompositionJobMetadata,
  CompositionProducerBinding,
  IssueCompositionRecord,
  IssueCompositionRequest,
  NativeArtifactMetadata,
  NativeJobRecord,
  NativeJobState,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { IdempotencyConflictError } from './native-job-store.ts';
import {
  CompositionRefusalError,
  validateAndResolveCompiledArticle,
  type ValidatedCompiledArticle,
} from './compiled-manuscript-composition.ts';
import { resolveOverflowSafeProfile } from './overflow-composition-profile.ts';

type CompleteCompositionRecord = ReturnType<typeof IssueCompositionRecordV2Schema.parse>;

export interface ResolvedCompositionArticle {
  article: StructuredArticle;
  sourceDocx: UploadedFileRecord;
  sourceDocxBytes: Buffer;
}

export interface ResolvedIssueComposition {
  project: ProjectRecord;
  sourceIdml: UploadedFileRecord;
  sourceIdmlBytes: Buffer;
  articles: ResolvedCompositionArticle[];
  plan: VersionedIssuePlan;
}

export interface IssueCompositionRepositoryPort {
  resolve(request: IssueCompositionRequest): ResolvedIssueComposition | undefined;
  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined;
  findCompositionByJobId(jobId: string): IssueCompositionRecord | undefined;
  saveIssueComposition(record: IssueCompositionRecord): void;
}

export interface IssueCompositionArtifactStorePort {
  list(): Promise<NativeArtifactMetadata[]>;
  read(artifactId: string): Promise<Buffer>;
  get?(artifactId: string): Promise<NativeArtifactMetadata | null>;
  findSourceBySha256?(projectId: string, sha256: string): Promise<NativeArtifactMetadata | null>;
  listByJobId?(jobId: string): Promise<NativeArtifactMetadata[]>;
  verifyIntegrity?(artifactId: string): Promise<NativeArtifactMetadata | void>;
  putSource(input: { projectId: string; bytes: Buffer }): Promise<NativeArtifactMetadata>;
  putDerivative(input: {
    projectId: string;
    sourceArtifactId: string;
    jobId: string;
    bytes: Buffer;
    validationStatus?: 'unverified' | 'structural';
  }): Promise<NativeArtifactMetadata>;
  putReport(input: { projectId: string; sourceArtifactId: string; jobId: string; bytes: Buffer }): Promise<NativeArtifactMetadata>;
}

export interface IssueCompositionJobStorePort {
  create(input: Omit<NativeJobRecord, 'schemaVersion' | 'jobId' | 'state' | 'jobVersion' | 'createdAt' | 'updatedAt'>): Promise<NativeJobRecord>;
  findIdempotent(projectId: string, key: string): Promise<NativeJobRecord | null>;
  get(jobId: string): Promise<NativeJobRecord | null>;
  transition(jobId: string, state: NativeJobState, details?: { resultArtifactIds?: string[]; failureCode?: string }): Promise<NativeJobRecord>;
}

export interface IssueCompositionOutput {
  overflowLayoutJson?: string;
  editorialReconciliation?: ReturnType<typeof reconcileEditorialContent>;
  bytes: Buffer;
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  classification: 'structurally-composed' | 'composition-incomplete' | 'composition-refused' | 'native-layout-unverified';
  producerBinding?: CompositionProducerBinding;
  structuralValidationReport: {
    status: 'passed';
    sourceSha256: string;
    outputSha256: string;
    sourceBytesPreserved: true;
    verifiedStories: string[];
    unchangedEntryCount: number;
    nativeLayoutVerified: false;
  };
}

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

function sha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function requestDigest(request: IssueCompositionRequest): string {
  const { proposalDigest: _proposalDigest, ...proposal } = request;
  return sha256(canonicalizeIssueCompositionProposal(proposal));
}

/** Cross-store coordinator. NativeJobStore owns key/digest idempotency; repo records are commit evidence. */
export class IssueCompositionService {
  private readonly inFlight = new Map<string, { digest: string; promise: Promise<CompleteCompositionRecord> }>();

  constructor(private readonly dependencies: IssueCompositionServiceDependencies) {}

  async compose(input: IssueCompositionRequest, editorTransfers?: WordTransferSet): Promise<CompleteCompositionRecord> {
    const request = IssueCompositionRequestSchema.parse(input);
    this.assertEditorTransferScope(request, editorTransfers);
    const digest = requestDigest(request);
    if (!request.proposalDigest || request.proposalDigest !== digest) throw new Error('COMPOSITION_PROPOSAL_DIGEST_MISMATCH');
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

  private async run(request: IssueCompositionRequest, digest: string, editorTransfers?: WordTransferSet): Promise<CompleteCompositionRecord> {
    const existingJob = await this.dependencies.jobs.findIdempotent(request.projectId, request.idempotencyKey);
    if (existingJob && existingJob.requestDigest !== digest) throw new IdempotencyConflictError();

    const context = this.dependencies.repository.resolve(request);
    if (!context) throw new Error('COMPOSITION_PROJECT_SOURCE_OR_PLAN_NOT_FOUND');
    const validated = await this.validate(request, context, editorTransfers);

    const sourceArtifact = await this.ensureSourceArtifact(request, context);
    let job = existingJob;
    if (!job) {
      await this.dependencies.fault?.('before-job-create');
      job = await this.dependencies.jobs.create({
        projectId: request.projectId,
        idempotencyKey: request.idempotencyKey,
        requestDigest: digest,
        mode: 'compose-idml',
        documentId: request.idmlSourceFileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId: request.planId,
        issuePlanVersion: request.planVersion,
        compositionMetadata: validated.compositionMetadata,
      });
      await this.dependencies.fault?.('after-job-create');
    }
    if (job.requestDigest !== digest) throw new IdempotencyConflictError();
    this.assertJobIdentityMatches(job, request, sourceArtifact.artifactId, validated.compositionMetadata);

    const saved = this.findRecord(request.projectId, digest, job.jobId);
    if (saved?.classification === 'composition-refused' && saved.refusalCode) {
      await this.finalizeRefusal(request, digest, job, saved);
    }
    if (saved?.lifecycleStatus === 'completed') {
      if (job.state !== 'succeeded' || !isIssueCompositionRecordComplete(saved)) {
        throw new Error('COMPOSITION_COMPLETED_RECORD_JOB_MISMATCH');
      }
      await this.verifyRecordArtifacts(saved, job);
      return saved as CompleteCompositionRecord;
    }
    if (job.state === 'failed') {
      if (saved?.lifecycleStatus === 'failed' && saved.refusalCode && saved.classification === 'composition-refused' &&
          saved.refusalCode === job.failureCode && !saved.derivativeArtifactId && !saved.qcArtifactId) {
        throw new CompositionRefusalError(saved.refusalCode);
      }
      throw new Error(`COMPOSITION_JOB_FAILED:${job.failureCode ?? 'unknown'}`);
    }

    if (job.state === 'queued') {
      await this.dependencies.fault?.('before-job-running');
      job = await this.dependencies.jobs.transition(job.jobId, 'running');
      await this.dependencies.fault?.('after-job-running');
    }

    if (job.state === 'succeeded') {
      return this.recoverSucceededJob(request, digest, context, sourceArtifact, job, saved);
    }

    // A durable record plus artifacts is enough to finish a retry without invoking the writer.
    if (saved?.derivativeArtifactId && saved.qcArtifactId) {
      await this.verifyRecordArtifacts(saved, job);
      try {
        return await this.commitPersistedArtifacts(request, digest, saved, job);
      } catch (error) {
        await this.markReconciliation(request, digest, job, saved);
        throw error;
      }
    }

    // Unknown outcomes with no manifest-visible output cannot be distinguished from a lost
    // immutable-store publication. Refuse to publish a second derivative under that job.
    if (job.state === 'reconciliation-required' && !(await this.hasVisibleJobArtifacts(job.jobId))) {
      throw new Error('COMPOSITION_RECONCILIATION_REQUIRED_NO_VISIBLE_ARTIFACTS');
    }

    if (!saved || saved.lifecycleStatus === 'queued' || saved.lifecycleStatus === 'running') {
      await this.persistLifecycle(request, digest, job.jobId, 'running', saved, validated.compositionMetadata);
    }
    let derivative: NativeArtifactMetadata | undefined;
    let qcArtifact: NativeArtifactMetadata | undefined;
    try {
      const output = await this.dependencies.compose({
        request,
        sourceIdmlBytes: context.sourceIdmlBytes,
        articles: context.articles.map(({ article, sourceDocxBytes }) => ({ article, sourceDocxBytes })),
        compiledArticles: validated.compiledArticles,
      });
      this.assertCompositionOutputValid(request, output);

      derivative = await this.getOrPutArtifact('derivative', request.projectId, sourceArtifact.artifactId, job.jobId, output.bytes);
      await this.dependencies.fault?.('after-derivative');
      const qcPayload = this.buildQc(request, digest, derivative.sha256, output, validated.compositionMetadata, editorTransfers);
      qcArtifact = await this.getOrPutArtifact('report', request.projectId, sourceArtifact.artifactId, job.jobId, qcPayload);
      await this.dependencies.fault?.('after-qc');

      const pendingRecord = this.buildRecord(request, digest, job.jobId, 'artifacts-published', {
        derivativeArtifactId: derivative.artifactId,
        derivativeSha256: derivative.sha256,
        qcArtifactId: qcArtifact.artifactId,
        classification: output.classification,
        producerBinding: output.producerBinding,
        compositionMetadata: validated.compositionMetadata,
        warnings: output.warnings,
      }, saved);
      await this.dependencies.fault?.('before-pending-record');
      this.dependencies.repository.saveIssueComposition(pendingRecord);
      await this.dependencies.fault?.('after-pending-record');
      await this.dependencies.fault?.('before-job-succeeded');
      try {
        job = await this.dependencies.jobs.transition(job.jobId, 'succeeded', {
          resultArtifactIds: [derivative.artifactId, qcArtifact.artifactId],
        });
      } catch (error) {
        const observed = await this.dependencies.jobs.get(job.jobId);
        await this.persistLifecycle(request, digest, job.jobId, 'reconciliation-required', pendingRecord);
        if (observed?.state === 'running') {
          try { await this.dependencies.jobs.transition(job.jobId, 'reconciliation-required'); } catch { /* outcome remains pending */ }
        }
        throw error;
      }
      await this.dependencies.fault?.('after-job-succeeded');
      return this.completeRecord(request, digest, pendingRecord, job);
    } catch (error) {
      if (error instanceof CompositionRefusalError && !derivative && !qcArtifact) {
        await this.handleRefusalFailure(request, digest, job, saved, error);
      }
      const observed = await this.dependencies.jobs.get(job.jobId).catch(() => null);
      const currentRecord = this.findRecord(request.projectId, digest, job.jobId) ?? saved;
      if (observed?.state !== 'succeeded' && observed?.state !== 'failed') {
        await this.markReconciliation(request, digest, observed ?? job, currentRecord, derivative, qcArtifact);
      } else if (observed?.state === 'succeeded' && currentRecord && currentRecord.lifecycleStatus !== 'completed') {
        await this.markReconciliation(request, digest, observed, currentRecord, derivative, qcArtifact);
      }
      throw error;
    }
  }

  private async markReconciliation(request: IssueCompositionRequest, digest: string, job: NativeJobRecord,
    currentRecord?: CompleteCompositionRecord, derivative?: NativeArtifactMetadata, qcArtifact?: NativeArtifactMetadata): Promise<void> {
    const persisted = this.findRecord(request.projectId, digest, job.jobId) ?? currentRecord;
    const visible = derivative && qcArtifact ? [] : await this.listJobArtifacts(job.jobId).catch(() => []);
    const derivativeRecord = derivative ?? visible.find((item) => item.jobId === job.jobId && item.kind === 'derivative');
    const qcRecord = qcArtifact ?? visible.find((item) => item.jobId === job.jobId && item.kind === 'report');
    if (persisted?.lifecycleStatus !== 'completed') {
      const candidate = this.buildRecord(request, digest, job.jobId, 'reconciliation-required', {
        ...(derivativeRecord ? { derivativeArtifactId: derivativeRecord.artifactId, derivativeSha256: derivativeRecord.sha256 } : {}),
        ...(qcRecord ? { qcArtifactId: qcRecord.artifactId } : {}),
        ...(persisted?.classification ? { classification: persisted.classification } : {}),
        warnings: persisted?.warnings ?? [],
      }, persisted);
      try { this.dependencies.repository.saveIssueComposition(candidate); } catch { /* preserve ambiguous durable outcome for restart inspection */ }
    }
    const current = await this.dependencies.jobs.get(job.jobId).catch(() => null);
    if (current && (current.state === 'running' || current.state === 'unknown-outcome')) {
      try { await this.dependencies.jobs.transition(current.jobId, 'reconciliation-required'); } catch { /* journal will be re-read on retry */ }
    }
  }

  private async handleRefusalFailure(
    request: IssueCompositionRequest,
    digest: string,
    job: NativeJobRecord,
    saved: CompleteCompositionRecord | undefined,
    error: CompositionRefusalError,
  ): Promise<never> {
    const existingRefusal = this.findRecord(request.projectId, digest, job.jobId);
    try {
      if (existingRefusal?.refusalCode && existingRefusal.refusalCode !== error.refusalCode) {
        throw new Error('COMPOSITION_REFUSAL_CODE_CHANGED');
      }
      const prior = existingRefusal ?? this.buildRecord(request, digest, job.jobId, 'running', { warnings: [] }, saved);
      return await this.finalizeRefusal(request, digest, job, prior, error.refusalCode);
    } catch (persistenceError) {
      if (persistenceError instanceof CompositionRefusalError) throw persistenceError;
      const observed = await this.dependencies.jobs.get(job.jobId).catch(() => null);
      const currentRefusal = this.findRecord(request.projectId, digest, job.jobId) ?? existingRefusal ?? saved;
      if (observed?.state === 'reconciliation-required' || observed?.state === 'unknown-outcome') {
        await this.markReconciliation(request, digest, observed, currentRefusal);
      }
      throw new Error(`COMPOSITION_REFUSAL_PERSISTENCE_UNCERTAIN:${(persistenceError as Error).message}`);
    }
  }

  private async finalizeRefusal(
    request: IssueCompositionRequest,
    digest: string,
    job: NativeJobRecord,
    prior: CompleteCompositionRecord,
    refusalCode = prior.refusalCode,
  ): Promise<never> {
    if (!refusalCode) throw new Error('COMPOSITION_REFUSAL_CODE_MISSING');
    if (prior.derivativeArtifactId || prior.derivativeSha256 || prior.qcArtifactId) throw new Error('COMPOSITION_REFUSAL_HAS_ARTIFACTS');
    if (prior.refusalCode && prior.refusalCode !== refusalCode) throw new Error('COMPOSITION_REFUSAL_CODE_CHANGED');
    const saveRefusal = (
      lifecycleStatus: CompleteCompositionRecord['lifecycleStatus'],
      existing: CompleteCompositionRecord,
    ): CompleteCompositionRecord => {
      const record = this.buildRecord(request, digest, job.jobId, lifecycleStatus, {
        classification: 'composition-refused',
        refusalCode,
        warnings: [refusalCode],
      }, existing);
      this.dependencies.repository.saveIssueComposition(record);
      return record;
    };

    let refusal = prior;
    if (!refusal.refusalCode) {
      refusal = saveRefusal('running', prior);
    }
    let observed = await this.dependencies.jobs.get(job.jobId);
    if (!observed) throw new Error('COMPOSITION_REFUSAL_JOB_MISSING');
    if (observed.state === 'running' && refusal.lifecycleStatus !== 'reconciliation-required') {
      try {
        observed = await this.dependencies.jobs.transition(job.jobId, 'failed', { failureCode: refusalCode });
      } catch (error) {
        observed = await this.dependencies.jobs.get(job.jobId).catch(() => null);
        if (observed?.state !== 'failed' || observed.failureCode !== refusalCode) {
          if (observed?.state === 'reconciliation-required' || observed?.state === 'unknown-outcome') {
            saveRefusal('reconciliation-required', refusal);
          }
          throw new Error(`COMPOSITION_REFUSAL_JOB_TRANSITION_UNCERTAIN:${(error as Error).message}`);
        }
      }
    }
    if (observed.state === 'running' || observed.state === 'reconciliation-required' || observed.state === 'unknown-outcome') {
      throw new Error('COMPOSITION_REFUSAL_REQUIRES_OPERATOR_RECONCILIATION');
    }
    if (observed.state !== 'failed' || observed.failureCode !== refusalCode) throw new Error('COMPOSITION_REFUSAL_JOB_STATE_MISMATCH');
    if (refusal.lifecycleStatus !== 'failed') {
      refusal = saveRefusal('failed', refusal);
    }
    throw new CompositionRefusalError(refusalCode);
  }

  private async validate(
    request: IssueCompositionRequest,
    context: ResolvedIssueComposition,
    editorTransfers?: WordTransferSet,
  ): Promise<{ compiledArticles: ValidatedCompiledArticle[]; compositionMetadata: CompositionJobMetadata }> {
    const { project, sourceIdml, articles, plan } = context;
    this.assertSourceAndPlanIdentity(request, context);
    this.assertOverflowSafePreflight(request, plan);

    const byId = new Map(articles.map((item) => [item.article.articleId, item]));
    if (byId.size !== articles.length || articles.length !== request.articles.length) {
      throw new Error('COMPOSITION_ARTICLE_SET_MISMATCH');
    }

    const compiledArticles: ValidatedCompiledArticle[] = [];
    for (const requested of request.articles) {
      const resolved = byId.get(requested.articleId);
      const binding = plan.articles.find((item) => item.articleId === requested.articleId);
      this.assertArticleAndBindingIdentity(project.projectId, sourceIdml.fileId, requested, resolved, binding);
      this.assertBlockLedgerMatches(requested, resolved.article);
      const compiled = await validateAndResolveCompiledArticle({
        reviewedTransfer: editorTransfers?.get(requested.articleId),
        article: resolved.article,
        sourceDocxBytes: resolved.sourceDocxBytes,
        requested,
        capabilities: request.capabilities,
      });
      if (compiled.paragraphs.length !== compiled.compilation.ir.blocks.length) {
        throw new CompositionRefusalError('WORD_SPACER_STYLE_REQUIRED');
      }
      compiledArticles.push(compiled);
    }

    const capabilities = compiledArticles[0]!.capabilities;
    const compositionMetadata: CompositionJobMetadata = {
      compiledIrSchemaVersion: SCHEMA_VERSION,
      capabilities,
      articleLossReportDigests: compiledArticles.map((item) => ({
        articleId: item.articleId,
        lossReportDigest: item.lossReportDigest,
        irRepresentationSha256: item.compilation.ir.fingerprints.representationSha256,
      })),
    };
    return { compiledArticles, compositionMetadata };
  }

  private async getArtifact(artifactId: string): Promise<NativeArtifactMetadata | undefined> {
    if (this.dependencies.artifacts.get) {
      return (await this.dependencies.artifacts.get(artifactId)) ?? undefined;
    }
    return (await this.dependencies.artifacts.list()).find((item) => item.artifactId === artifactId);
  }

  private async listJobArtifacts(jobId: string): Promise<NativeArtifactMetadata[]> {
    if (this.dependencies.artifacts.listByJobId) {
      return this.dependencies.artifacts.listByJobId(jobId);
    }
    return (await this.dependencies.artifacts.list()).filter((item) => item.jobId === jobId);
  }

  private async findSourceArtifact(projectId: string, digest: string): Promise<NativeArtifactMetadata | undefined> {
    if (this.dependencies.artifacts.findSourceBySha256) {
      return (await this.dependencies.artifacts.findSourceBySha256(projectId, digest)) ?? undefined;
    }
    return (await this.dependencies.artifacts.list()).find(
      (artifact) => artifact.kind === 'source' && artifact.projectId === projectId && artifact.sha256 === digest,
    );
  }

  private assertEditorTransferScope(request: IssueCompositionRequest, editorTransfers?: WordTransferSet): void {
    if (!editorTransfers) return;
    if (
      request.producer !== 'existing-story-v1' ||
      request.articles.length !== editorTransfers.size ||
      request.articles.some((article) => !editorTransfers.has(article.articleId))
    ) {
      throw new Error('WORD_TRANSFER_SCOPE_MISMATCH');
    }
  }

  private assertJobIdentityMatches(
    job: NativeJobRecord,
    request: IssueCompositionRequest,
    sourceArtifactId: string,
    compositionMetadata: CompositionJobMetadata,
  ): void {
    if (
      job.projectId !== request.projectId ||
      job.mode !== 'compose-idml' ||
      job.documentId !== request.idmlSourceFileId ||
      job.sourceArtifactId !== sourceArtifactId ||
      job.sourceSha256 !== request.idmlSourceSha256 ||
      job.issuePlanId !== request.planId ||
      job.issuePlanVersion !== request.planVersion ||
      (job.compositionMetadata && JSON.stringify(job.compositionMetadata) !== JSON.stringify(compositionMetadata))
    ) {
      throw new Error('COMPOSITION_JOB_IDENTITY_MISMATCH');
    }
  }

  private assertCompositionOutputValid(request: IssueCompositionRequest, output: IssueCompositionOutput): void {
    if (request.producer === 'overflow-safe-v1') {
      if (!output.producerBinding) throw new CompositionRefusalError('OVERFLOW_PRODUCER_BINDING_MISSING');
      CompositionProducerBindingSchema.parse(output.producerBinding);
      if (JSON.stringify(output.producerBinding.profileRef) !== JSON.stringify(request.profileRef)) {
        throw new CompositionRefusalError('OVERFLOW_PRODUCER_BINDING_MISMATCH');
      }
    } else if (output.producerBinding) {
      throw new Error('COMPOSITION_UNREQUESTED_PRODUCER_BINDING');
    }

    if (output.bytes.length === 0 || output.nativeLayoutVerified !== false || output.overset !== 'not-measured') {
      throw new Error('COMPOSITION_OUTPUT_PROOF_CLASSIFICATION_INVALID');
    }

    const qc = output.structuralValidationReport;
    if (
      output.classification !== 'structurally-composed' ||
      !qc ||
      qc.status !== 'passed' ||
      qc.sourceSha256 !== request.idmlSourceSha256 ||
      qc.outputSha256 !== sha256(output.bytes) ||
      qc.sourceBytesPreserved !== true ||
      qc.nativeLayoutVerified !== false ||
      qc.unchangedEntryCount < 0 ||
      !Number.isInteger(qc.unchangedEntryCount) ||
      JSON.stringify(qc.verifiedStories) !== JSON.stringify(request.articles.map((article) => article.targetStoryId))
    ) {
      throw new Error(`COMPOSITION_QC_NOT_COMPLETE:${output.classification}`);
    }
  }

  private assertSourceAndPlanIdentity(request: IssueCompositionRequest, context: ResolvedIssueComposition): void {
    const { project, sourceIdml, sourceIdmlBytes, plan } = context;
    if (project.projectId !== request.projectId || project.isSampleData) {
      throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
    }
    if (
      plan?.publicationTemplate &&
      (plan.publicationTemplate.layoutFileId !== sourceIdml.fileId ||
        plan.publicationTemplate.layoutSha256 !== sourceIdml.sha256)
    ) {
      throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
    }
    if (
      sourceIdml.projectId !== project.projectId ||
      sourceIdml.fileId !== request.idmlSourceFileId ||
      sourceIdml.kind !== 'idml' ||
      sourceIdml.sha256 !== request.idmlSourceSha256 ||
      sourceIdml.isSampleData
    ) {
      throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
    }
    if (
      plan.projectId !== project.projectId ||
      plan.planId !== request.planId ||
      plan.version !== request.planVersion ||
      plan.isSampleData
    ) {
      throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
    }
    if (
      sourceIdml.status !== 'parsed' ||
      sourceIdmlBytes.byteLength !== sourceIdml.sizeBytes ||
      sha256(sourceIdmlBytes) !== sourceIdml.sha256
    ) {
      throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
    }
  }

  private assertOverflowSafePreflight(request: IssueCompositionRequest, plan: VersionedIssuePlan): void {
    if (request.producer !== 'overflow-safe-v1') return;
    if (
      request.mode !== 'single' ||
      request.articles.length !== 1 ||
      !request.profileRef ||
      JSON.stringify(plan.compositionProfileRef) !== JSON.stringify(request.profileRef)
    ) {
      throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
    }
    try {
      resolveOverflowSafeProfile(request.profileRef);
    } catch (error) {
      throw new Error(`COMPOSITION_PROFILE_PREFLIGHT_INVALID:${(error as CompositionRefusalError).refusalCode ?? 'UNKNOWN'}`);
    }
  }

  private assertArticleAndBindingIdentity(
    projectId: string,
    sourceIdmlFileId: string,
    requested: IssueCompositionRequest['articles'][number],
    resolved: ResolvedCompositionArticle | undefined,
    binding: VersionedIssuePlan['articles'][number] | undefined,
  ): asserts resolved is ResolvedCompositionArticle {
    if (!resolved || !binding || !resolved.sourceDocx || !resolved.sourceDocxBytes) {
      throw new Error('COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH');
    }
    const { article, sourceDocx, sourceDocxBytes } = resolved;
    if (
      sourceDocx.fileId !== requested.docxFileId ||
      sourceDocx.sha256 !== requested.docxSha256 ||
      sourceDocx.projectId !== projectId ||
      sourceDocx.kind !== 'docx' ||
      sourceDocx.status !== 'parsed' ||
      sourceDocx.isSampleData ||
      article.isSampleData ||
      article.sourceFileId !== requested.docxFileId ||
      article.sourceSha256 !== requested.docxSha256
    ) {
      throw new Error('COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH');
    }
    if (
      sourceDocxBytes.byteLength !== sourceDocx.sizeBytes ||
      sha256(sourceDocxBytes) !== requested.docxSha256
    ) {
      throw new Error('COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH');
    }
    if (
      binding.bindingStatus !== 'confirmed' ||
      binding.targetIssueFileId !== sourceIdmlFileId ||
      binding.targetStoryId !== requested.targetStoryId
    ) {
      throw new Error('COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH');
    }
  }

  private assertBlockLedgerMatches(
    requested: IssueCompositionRequest['articles'][number],
    article: StructuredArticle,
  ): void {
    const mismatch = article.segments.length !== requested.blocks.length || requested.blocks.some((block, index) => {
      const segment = article.segments[index];
      return !segment ||
        block.orderIndex !== index ||
        block.sourceBlockId !== segment.sourceBlockId ||
        block.role !== segment.role ||
        block.preservationStatus !== segment.preservationStatus;
    });
    if (mismatch) {
      throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${requested.articleId}`);
    }
  }

  private async ensureSourceArtifact(request: IssueCompositionRequest, context: ResolvedIssueComposition): Promise<NativeArtifactMetadata> {
    const existing = await this.findSourceArtifact(request.projectId, request.idmlSourceSha256);
    const source = existing ?? await this.dependencies.artifacts.putSource({ projectId: request.projectId, bytes: context.sourceIdmlBytes });
    if (source.sha256 !== request.idmlSourceSha256 || source.sizeBytes !== context.sourceIdmlBytes.length) {
      throw new Error('COMPOSITION_SOURCE_ARTIFACT_INTEGRITY_FAILURE');
    }
    if (this.dependencies.artifacts.verifyIntegrity) {
      const verified = await this.dependencies.artifacts.verifyIntegrity(source.artifactId);
      if (verified && (verified.sha256 !== request.idmlSourceSha256 || verified.sizeBytes !== context.sourceIdmlBytes.length)) {
        throw new Error('COMPOSITION_SOURCE_ARTIFACT_INTEGRITY_FAILURE');
      }
    } else {
      const read = await this.dependencies.artifacts.read(source.artifactId);
      if (!read.equals(context.sourceIdmlBytes)) {
        throw new Error('COMPOSITION_SOURCE_ARTIFACT_INTEGRITY_FAILURE');
      }
    }
    return source;
  }

  private async getOrPutArtifact(kind: 'derivative' | 'report', projectId: string, sourceArtifactId: string, jobId: string, bytes: Buffer): Promise<NativeArtifactMetadata> {
    const digest = sha256(bytes);
    const entries = await this.listJobArtifacts(jobId);
    const byJob = entries.filter((item) => item.jobId === jobId && item.projectId === projectId && item.kind === kind);
    if (byJob.length > 1) throw new Error('COMPOSITION_DUPLICATE_ARTIFACTS_REQUIRE_RECONCILIATION');
    const existing = byJob.find((item) => item.sha256 === digest && item.sourceArtifactId === sourceArtifactId);
    if (existing) {
      if (kind === 'derivative' && this.dependencies.artifacts.verifyIntegrity) {
        if (existing.sizeBytes !== bytes.length) throw new Error('COMPOSITION_ARTIFACT_CONTENT_MISMATCH');
        const verified = await this.dependencies.artifacts.verifyIntegrity(existing.artifactId);
        if (verified && (verified.sha256 !== digest || verified.sizeBytes !== bytes.length)) {
          throw new Error('COMPOSITION_ARTIFACT_CONTENT_MISMATCH');
        }
      } else if (!(await this.dependencies.artifacts.read(existing.artifactId)).equals(bytes)) {
        throw new Error('COMPOSITION_ARTIFACT_CONTENT_MISMATCH');
      }
      return existing;
    }
    if (byJob.length) throw new Error('COMPOSITION_JOB_ARTIFACT_IDENTITY_CONFLICT');
    const artifact = kind === 'derivative'
      ? await this.dependencies.artifacts.putDerivative({ projectId, sourceArtifactId, jobId, bytes, validationStatus: 'structural' })
      : await this.dependencies.artifacts.putReport({ projectId, sourceArtifactId, jobId, bytes });
    if (artifact.sha256 !== digest || artifact.sizeBytes !== bytes.length) {
      throw new Error('COMPOSITION_ARTIFACT_INTEGRITY_FAILURE');
    }
    if (kind === 'derivative' && this.dependencies.artifacts.verifyIntegrity) {
      const verified = await this.dependencies.artifacts.verifyIntegrity(artifact.artifactId);
      if (verified && (verified.sha256 !== digest || verified.sizeBytes !== bytes.length)) {
        throw new Error('COMPOSITION_ARTIFACT_INTEGRITY_FAILURE');
      }
    } else if (!(await this.dependencies.artifacts.read(artifact.artifactId)).equals(bytes)) {
      throw new Error('COMPOSITION_ARTIFACT_INTEGRITY_FAILURE');
    }
    return artifact;
  }

  private buildQc(
    request: IssueCompositionRequest,
    digest: string,
    derivativeSha256: string,
    output: IssueCompositionOutput,
    compositionMetadata: CompositionJobMetadata,
    editorTransfers?: WordTransferSet,
  ): Buffer {
    return Buffer.from(JSON.stringify({
      schemaVersion: '1.0.0', kind: 'editable-idml-structural-qc', classification: output.classification,
      requestDigest: digest, projectId: request.projectId, planId: request.planId, planVersion: request.planVersion,
      idmlSourceFileId: request.idmlSourceFileId, idmlSourceSha256: request.idmlSourceSha256,
      compiledIrSchemaVersion: compositionMetadata.compiledIrSchemaVersion,
      capabilities: compositionMetadata.capabilities,
      articleLossReportDigests: compositionMetadata.articleLossReportDigests,
      compositionMetadata,
      articles: request.articles, derivativeSha256, warnings: output.warnings,
      ...(editorTransfers ? {
        wordTemplateTransfers: [...editorTransfers].map(([articleId, transfer]) => ({
          articleId, ...transfer, policy: 'editor-reviewed-template-typography-v1',
        })),
      } : {}),
      ...(output.producerBinding ? { producerBinding: output.producerBinding } : {}),
      ...(output.overflowLayoutJson ? { overflowLayoutJson: output.overflowLayoutJson } : {}),
      ...(output.editorialReconciliation ? { editorialReconciliation: output.editorialReconciliation } : {}),
      structuralValidationReport: output.structuralValidationReport,
      overset: 'not-measured', nativeLayoutVerified: false, nativeCompatibility: 'NOT TESTED',
    }, null, 2));
  }

  private async persistLifecycle(request: IssueCompositionRequest, digest: string, jobId: string,
    lifecycleStatus: CompleteCompositionRecord['lifecycleStatus'], existing?: CompleteCompositionRecord,
    compositionMetadata?: CompositionJobMetadata): Promise<void> {
    const record = this.buildRecord(request, digest, jobId, lifecycleStatus, {
      ...(existing?.derivativeArtifactId ? { derivativeArtifactId: existing.derivativeArtifactId, derivativeSha256: existing.derivativeSha256 } : {}),
      ...(existing?.qcArtifactId ? { qcArtifactId: existing.qcArtifactId } : {}),
      ...(existing?.classification ? { classification: existing.classification } : {}),
      ...(existing?.producerBinding ? { producerBinding: existing.producerBinding } : {}),
      ...(compositionMetadata ?? existing?.compositionMetadata ? { compositionMetadata: compositionMetadata ?? existing?.compositionMetadata } : {}),
      ...(existing?.refusalCode ? { refusalCode: existing.refusalCode } : {}),
      warnings: existing?.warnings ?? [],
    }, existing);
    this.dependencies.repository.saveIssueComposition(record);
  }

  private buildRecord(request: IssueCompositionRequest, digest: string, jobId: string,
    lifecycleStatus: CompleteCompositionRecord['lifecycleStatus'], fields: {
      derivativeArtifactId?: string; derivativeSha256?: string; qcArtifactId?: string;
      classification?: CompleteCompositionRecord['classification']; warnings: string[];
      producerBinding?: CompositionProducerBinding;
      compositionMetadata?: CompositionJobMetadata;
      refusalCode?: string;
    }, existing?: CompleteCompositionRecord): CompleteCompositionRecord {
    const now = (this.dependencies.now?.() ?? new Date()).toISOString();
    return IssueCompositionRecordV2Schema.parse({
      schemaVersion: SCHEMA_VERSION,
      compositionId: existing?.compositionId ?? `composition-${jobId}`,
      jobId, projectId: request.projectId, planId: request.planId, planVersion: request.planVersion,
      idmlSourceFileId: request.idmlSourceFileId, idmlSourceSha256: request.idmlSourceSha256,
      articles: request.articles.map((article) => ({
        articleId: article.articleId, docxFileId: article.docxFileId, docxSha256: article.docxSha256,
        targetStoryId: article.targetStoryId, blocks: article.blocks,
      })),
      requestDigest: digest, lifecycleStatus,
      producer: request.producer ?? 'existing-story-v1',
      ...(fields.producerBinding ? { producerBinding: fields.producerBinding } : {}),
      ...(fields.compositionMetadata ?? existing?.compositionMetadata ? { compositionMetadata: fields.compositionMetadata ?? existing?.compositionMetadata } : {}),
      ...(fields.refusalCode ? { refusalCode: fields.refusalCode } : {}),
      ...(fields.derivativeArtifactId ? { derivativeArtifactId: fields.derivativeArtifactId } : {}),
      ...(fields.derivativeSha256 ? { derivativeSha256: fields.derivativeSha256 } : {}),
      ...(fields.qcArtifactId ? { qcArtifactId: fields.qcArtifactId } : {}),
      ...(fields.classification ? { classification: fields.classification } : {}),
      warnings: [...fields.warnings], overset: 'not-measured', nativeLayoutVerified: false,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    });
  }

  private findRecord(projectId: string, digest: string, jobId: string): CompleteCompositionRecord | undefined {
    const record = this.dependencies.repository.findCompositionByJobId(jobId) ??
      this.dependencies.repository.findCompositionByRequestDigest(projectId, digest);
    if (!record || !('lifecycleStatus' in record)) return undefined;
    return IssueCompositionRecordV2Schema.parse(record);
  }

  /** Reopen the completed composition's authoritative artifacts before issuing native authority. */
  async verifyCompletedRecord(record: CompleteCompositionRecord): Promise<void> {
    const job = await this.dependencies.jobs.get(record.jobId);
    this.assertCompletedRecordMatchesJob(record, job);
    await this.verifyRecordArtifacts(record, job);
  }

  private assertCompletedRecordMatchesJob(
    record: CompleteCompositionRecord,
    job: NativeJobRecord | null,
  ): asserts job is NativeJobRecord {
    if (
      !isIssueCompositionRecordComplete(record) ||
      !job ||
      job.state !== 'succeeded' ||
      job.projectId !== record.projectId ||
      job.mode !== 'compose-idml' ||
      job.documentId !== record.idmlSourceFileId ||
      job.sourceSha256 !== record.idmlSourceSha256 ||
      job.issuePlanId !== record.planId ||
      job.issuePlanVersion !== record.planVersion ||
      job.requestDigest !== record.requestDigest
    ) {
      throw new Error('COMPOSITION_COMPLETED_RECORD_JOB_MISMATCH');
    }
  }

  private async verifyRecordArtifacts(record: CompleteCompositionRecord, job: NativeJobRecord): Promise<void> {
    if (!record.derivativeArtifactId || !record.derivativeSha256 || !record.qcArtifactId) {
      throw new Error('COMPOSITION_RECORD_ARTIFACTS_INCOMPLETE');
    }
    const [derivative, qc] = await Promise.all([
      this.getArtifact(record.derivativeArtifactId),
      this.getArtifact(record.qcArtifactId),
    ]);
    const verified = this.assertArtifactJobLineage(record, job, derivative, qc);

    if (this.dependencies.artifacts.verifyIntegrity) {
      const verifiedIntegrity = await this.dependencies.artifacts.verifyIntegrity(verified.derivative.artifactId);
      if (verifiedIntegrity && (verifiedIntegrity.sha256 !== record.derivativeSha256 || verifiedIntegrity.sizeBytes !== verified.derivative.sizeBytes)) {
        throw new Error('COMPOSITION_ARTIFACT_REOPEN_INTEGRITY_FAILURE');
      }
    } else {
      const derivativeBytes = await this.dependencies.artifacts.read(verified.derivative.artifactId);
      if (sha256(derivativeBytes) !== record.derivativeSha256) {
        throw new Error('COMPOSITION_ARTIFACT_REOPEN_INTEGRITY_FAILURE');
      }
    }
    const qcBytes = await this.dependencies.artifacts.read(verified.qc.artifactId);
    if (sha256(qcBytes) !== verified.qc.sha256) {
      throw new Error('COMPOSITION_ARTIFACT_REOPEN_INTEGRITY_FAILURE');
    }

    let report: unknown;
    try { report = JSON.parse(qcBytes.toString('utf8')); }
    catch { throw new Error('COMPOSITION_QC_REPORT_INVALID'); }
    const parsedReport = this.assertQcReportIdentity(record, report);
    this.assertQcArticlesIdentity(record, parsedReport.articles);
  }

  private assertArtifactJobLineage(
    record: CompleteCompositionRecord,
    job: NativeJobRecord,
    derivative: NativeArtifactMetadata | undefined,
    qc: NativeArtifactMetadata | undefined,
  ): { derivative: NativeArtifactMetadata; qc: NativeArtifactMetadata } {
    if (
      !derivative ||
      !qc ||
      derivative.kind !== 'derivative' ||
      qc.kind !== 'report' ||
      derivative.projectId !== record.projectId ||
      qc.projectId !== record.projectId ||
      derivative.sourceArtifactId !== job.sourceArtifactId ||
      qc.sourceArtifactId !== job.sourceArtifactId ||
      derivative.jobId !== job.jobId ||
      qc.jobId !== job.jobId ||
      derivative.validationStatus !== 'structural' ||
      qc.validationStatus !== 'structural' ||
      derivative.sha256 !== record.derivativeSha256
    ) {
      throw new Error('COMPOSITION_ARTIFACT_JOB_LINEAGE_MISMATCH');
    }
    if (job.state === 'succeeded') {
      const resultIds = job.resultArtifactIds;
      if (
        !resultIds?.includes(derivative.artifactId) ||
        !resultIds?.includes(qc.artifactId) ||
        resultIds.length !== 2 ||
        new Set(resultIds).size !== 2
      ) {
        throw new Error('COMPOSITION_ARTIFACT_JOB_LINEAGE_MISMATCH');
      }
    }
    return { derivative, qc };
  }

  private assertQcReportIdentity(record: CompleteCompositionRecord, report: unknown): Record<string, unknown> {
    if (!report || typeof report !== 'object') {
      throw new Error('COMPOSITION_QC_REPORT_IDENTITY_MISMATCH');
    }
    const parsed = report as Record<string, unknown>;
    if (
      parsed.classification !== 'structurally-composed' ||
      parsed.requestDigest !== record.requestDigest ||
      parsed.derivativeSha256 !== record.derivativeSha256 ||
      parsed.nativeLayoutVerified !== false ||
      parsed.overset !== 'not-measured' ||
      parsed.projectId !== record.projectId ||
      parsed.planId !== record.planId ||
      parsed.planVersion !== record.planVersion ||
      parsed.idmlSourceFileId !== record.idmlSourceFileId ||
      parsed.idmlSourceSha256 !== record.idmlSourceSha256 ||
      JSON.stringify(parsed.producerBinding ?? null) !== JSON.stringify(record.producerBinding ?? null) ||
      (record.compositionMetadata !== undefined &&
        JSON.stringify(parsed.compositionMetadata ?? null) !== JSON.stringify(record.compositionMetadata))
    ) {
      throw new Error('COMPOSITION_QC_REPORT_IDENTITY_MISMATCH');
    }
    return parsed;
  }

  private assertQcArticlesIdentity(record: CompleteCompositionRecord, qcArticles: unknown): void {
    const mismatch = !Array.isArray(qcArticles) || qcArticles.length !== record.articles.length || record.articles.some((article, index) => {
      const reported = qcArticles[index] as Record<string, unknown> | undefined;
      return !reported ||
        reported.articleId !== article.articleId ||
        reported.docxFileId !== article.docxFileId ||
        reported.docxSha256 !== article.docxSha256 ||
        reported.targetStoryId !== article.targetStoryId ||
        JSON.stringify(reported.blocks) !== JSON.stringify(article.blocks);
    });
    if (mismatch) {
      throw new Error('COMPOSITION_QC_ARTICLE_IDENTITY_MISMATCH');
    }
  }

  private async hasVisibleJobArtifacts(jobId: string): Promise<boolean> {
    return (await this.listJobArtifacts(jobId)).some((item) => item.jobId === jobId && (item.kind === 'derivative' || item.kind === 'report'));
  }

  private async recoverSucceededJob(request: IssueCompositionRequest, digest: string, context: ResolvedIssueComposition,
    sourceArtifact: NativeArtifactMetadata, job: NativeJobRecord, record?: CompleteCompositionRecord): Promise<CompleteCompositionRecord> {
    if (record?.derivativeArtifactId && record.qcArtifactId) {
      await this.verifyRecordArtifacts(record, job);
      return this.completeRecord(request, digest, record, job);
    }
    const resultIds = job.resultArtifactIds ?? [];
    const available = this.dependencies.artifacts.get
      ? (await Promise.all(resultIds.map((id) => this.getArtifact(id)))).filter((item): item is NativeArtifactMetadata => Boolean(item))
      : await this.listJobArtifacts(job.jobId);
    const derivative = available.find((item) => resultIds.includes(item.artifactId) && item.kind === 'derivative');
    const qc = available.find((item) => resultIds.includes(item.artifactId) && item.kind === 'report');
    if (!derivative || !qc) throw new Error('COMPOSITION_SUCCEEDED_JOB_ARTIFACTS_MISSING');
    let derivativeSha256: string;
    let qcBytes: Buffer;
    if (this.dependencies.artifacts.verifyIntegrity) {
      const [, loadedQcBytes] = await Promise.all([
        this.dependencies.artifacts.verifyIntegrity(derivative.artifactId),
        this.dependencies.artifacts.read(qc.artifactId),
      ]);
      derivativeSha256 = derivative.sha256;
      qcBytes = loadedQcBytes;
    } else {
      const [derivativeBytes, loadedQcBytes] = await Promise.all([
        this.dependencies.artifacts.read(derivative.artifactId),
        this.dependencies.artifacts.read(qc.artifactId),
      ]);
      derivativeSha256 = sha256(derivativeBytes);
      qcBytes = loadedQcBytes;
    }
    const report = JSON.parse(qcBytes.toString('utf8')) as {
      classification?: CompleteCompositionRecord['classification']; warnings?: string[];
      producerBinding?: CompositionProducerBinding;
    };
    const pending = this.buildRecord(request, digest, job.jobId, 'artifacts-published', {
      derivativeArtifactId: derivative.artifactId, derivativeSha256, qcArtifactId: qc.artifactId,
      classification: report.classification, warnings: report.warnings ?? [],
      ...(report.producerBinding ? { producerBinding: report.producerBinding } : {}),
    }, record);
    this.dependencies.repository.saveIssueComposition(pending);
    await this.verifyRecordArtifacts(pending, job);
    return this.completeRecord(request, digest, pending, job);
  }

  private async commitPersistedArtifacts(request: IssueCompositionRequest, digest: string, record: CompleteCompositionRecord,
    job: NativeJobRecord): Promise<CompleteCompositionRecord> {
    await this.verifyRecordArtifacts(record, job);
    if (job.state !== 'succeeded') {
      await this.dependencies.fault?.('before-job-succeeded');
      const next = await this.dependencies.jobs.transition(job.jobId, 'succeeded', {
        resultArtifactIds: [record.derivativeArtifactId!, record.qcArtifactId!],
      });
      await this.dependencies.fault?.('after-job-succeeded');
      return this.completeRecord(request, digest, record, next);
    }
    return this.completeRecord(request, digest, record, job);
  }

  private async completeRecord(request: IssueCompositionRequest, digest: string, record: CompleteCompositionRecord,
    job: NativeJobRecord): Promise<CompleteCompositionRecord> {
    if (job.state !== 'succeeded') throw new Error('COMPOSITION_JOB_NOT_SUCCEEDED');
    await this.verifyRecordArtifacts(record, job);
    const completed = this.buildRecord(request, digest, job.jobId, 'completed', {
      derivativeArtifactId: record.derivativeArtifactId,
      derivativeSha256: record.derivativeSha256,
      qcArtifactId: record.qcArtifactId,
      classification: 'structurally-composed',
      ...(record.producerBinding ? { producerBinding: record.producerBinding } : {}),
      warnings: record.warnings,
    }, record);
    await this.dependencies.fault?.('before-completed-record');
    this.dependencies.repository.saveIssueComposition(completed);
    await this.dependencies.fault?.('after-completed-record');
    const final = this.findRecord(request.projectId, digest, job.jobId) ?? completed;
    if (!isIssueCompositionRecordComplete(final)) throw new Error('COMPOSITION_COMPLETED_RECORD_VALIDATION_FAILURE');
    return final as CompleteCompositionRecord;
  }
}
