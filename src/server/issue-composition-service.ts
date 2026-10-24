import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { IssueCompositionRecordSchema, IssueCompositionRequestSchema } from '../../packages/contracts/src/index.ts';
import type {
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

export interface ResolvedIssueComposition {
  project: ProjectRecord;
  sourceIdml: UploadedFileRecord;
  sourceIdmlBytes: Buffer;
  sourceDocx: UploadedFileRecord;
  sourceDocxBytes: Buffer;
  article: StructuredArticle;
  plan: VersionedIssuePlan;
}

export interface IssueCompositionRepositoryPort {
  resolve(request: IssueCompositionRequest): ResolvedIssueComposition | undefined;
  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined;
  saveIssueComposition(record: IssueCompositionRecord): void;
}

export interface IssueCompositionArtifactStorePort {
  list(): Promise<NativeArtifactMetadata[]>;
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
  transition(jobId: string, state: NativeJobState, details?: { resultArtifactIds?: string[]; failureCode?: string }): Promise<NativeJobRecord>;
}

export interface IssueCompositionOutput {
  bytes: Buffer;
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
}

export interface IssueCompositionServiceDependencies {
  repository: IssueCompositionRepositoryPort;
  artifacts: IssueCompositionArtifactStorePort;
  jobs?: IssueCompositionJobStorePort;
  compose(input: {
    request: IssueCompositionRequest;
    sourceIdmlBytes: Buffer;
    sourceDocxBytes: Buffer;
    article: StructuredArticle;
  }): Promise<IssueCompositionOutput> | IssueCompositionOutput;
  now?: () => Date;
}

function digestRequest(request: IssueCompositionRequest): string {
  // Property order is fixed by constructing a fresh object. Idempotency keys are
  // deliberately excluded: the digest names the requested composition content.
  const identity = {
    projectId: request.projectId,
    issuePlanId: request.issuePlanId,
    issuePlanVersion: request.issuePlanVersion,
    sourceIdmlFileId: request.sourceIdmlFileId,
    sourceIdmlSha256: request.sourceIdmlSha256,
    articleId: request.articleId,
    sourceDocxFileId: request.sourceDocxFileId,
    sourceDocxSha256: request.sourceDocxSha256,
    targetStoryId: request.targetStoryId,
    styleMappings: request.styleMappings,
    blockAccounting: request.blockAccounting,
    confirmed: request.confirmed,
  };
  return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * Validates caller intent against repository state, composes on copied bytes,
 * and stores the derivative and QC report using the existing artifact store.
 */
export class IssueCompositionService {
  private readonly inFlight = new Map<string, Promise<IssueCompositionRecord>>();

  constructor(private readonly dependencies: IssueCompositionServiceDependencies) {}

  async compose(request: IssueCompositionRequest): Promise<IssueCompositionRecord> {
    request = IssueCompositionRequestSchema.parse(request);
    const context = this.dependencies.repository.resolve(request);
    if (!context) throw new Error('COMPOSITION_PROJECT_SOURCE_OR_PLAN_NOT_FOUND');
    this.validate(request, context);
    const requestDigest = digestRequest(request);

    const existing = this.dependencies.repository.findCompositionByRequestDigest(request.projectId, requestDigest);
    if (existing) return existing;
    const active = this.inFlight.get(requestDigest);
    if (active) return active;

    const work = this.composeAndPersist(request, context, requestDigest);
    this.inFlight.set(requestDigest, work);
    try {
      return await work;
    } catch (error) {
      this.inFlight.delete(requestDigest);
      throw error;
    }
  }

  private validate(request: IssueCompositionRequest, context: ResolvedIssueComposition): void {
    const { project, sourceIdml, sourceIdmlBytes, sourceDocx, sourceDocxBytes, article, plan } = context;
    if (project.projectId !== request.projectId || project.isSampleData ||
        sourceIdml.projectId !== project.projectId || sourceIdml.fileId !== request.sourceIdmlFileId ||
        sourceIdml.kind !== 'idml' || sourceIdml.sha256 !== request.sourceIdmlSha256 ||
        sourceDocx.projectId !== project.projectId || sourceDocx.fileId !== request.sourceDocxFileId ||
        sourceDocx.kind !== 'docx' || sourceDocx.sha256 !== request.sourceDocxSha256 ||
        article.articleId !== request.articleId || article.sourceFileId !== sourceDocx.fileId ||
        article.sourceSha256 !== sourceDocx.sha256 || article.isSampleData ||
        plan.projectId !== project.projectId || plan.planId !== request.issuePlanId ||
        plan.version !== request.issuePlanVersion || plan.isSampleData) {
      throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
    }
    if (sourceIdml.status !== 'parsed' || sourceDocx.status !== 'parsed') {
      throw new Error('COMPOSITION_SOURCE_NOT_FULLY_PARSED');
    }
    if (sourceIdmlBytes.byteLength !== sourceIdml.sizeBytes || sha256(sourceIdmlBytes) !== sourceIdml.sha256 ||
        sourceDocxBytes.byteLength !== sourceDocx.sizeBytes || sha256(sourceDocxBytes) !== sourceDocx.sha256) {
      throw new Error('COMPOSITION_SOURCE_BYTES_FINGERPRINT_MISMATCH');
    }
    const binding = plan.articles.find((item) => item.articleId === article.articleId);
    if (!request.confirmed || !binding || binding.bindingStatus !== 'confirmed' ||
        binding.targetIssueFileId !== sourceIdml.fileId || binding.targetStoryId !== request.targetStoryId) {
      throw new Error('COMPOSITION_BINDING_OR_CONFIRMATION_INVALID');
    }

    const segments = article.segments;
    const accounting = request.blockAccounting.filter((item) => item.articleId === article.articleId);
    if (accounting.length !== segments.length || segments.some((segment, index) => {
      const item = accounting[index];
      const styleMapping = request.styleMappings.find((mapping) => mapping.editorialRole === segment.role);
      const hasWholeBlockCharacterStyle = segment.inlineFormatting.hasBold || segment.inlineFormatting.hasItalic || segment.inlineFormatting.hasUnderline ||
        segment.paragraphFormatting?.hasParagraphDefaultBold || segment.paragraphFormatting?.hasParagraphDefaultItalic;
      return !item || item.sourceFileId !== sourceDocx.fileId || item.sourceSha256 !== sourceDocx.sha256 ||
        item.sourceBlockId !== segment.sourceBlockId ||
        item.disposition !== 'placed' || item.targetStoryId !== request.targetStoryId ||
        segment.preservationStatus !== 'preserved' || segment.unsupportedFormattingFlags.length > 0 ||
        segment.role === 'table' || segment.role === 'footnote' || segment.role === 'unsupported' ||
        segment.inlineFormatting.isPartialRunFormatting || segment.inlineFormatting.hasLinks || segment.inlineFormatting.hasFootnoteRefs ||
        (hasWholeBlockCharacterStyle && !styleMapping?.characterStyleId) || !styleMapping;
    })) {
      throw new Error('COMPOSITION_BLOCK_ACCOUNTING_MISMATCH');
    }
    if (request.blockAccounting.some((item) => item.articleId !== article.articleId)) {
      throw new Error('COMPOSITION_BLOCK_ACCOUNTING_EXTRA_ARTICLE');
    }
    if (request.styleMappings.length === 0) throw new Error('COMPOSITION_STYLE_MAPPING_REQUIRED');
  }

  private async ensureSourceArtifact(
    projectId: string,
    bytes: Buffer,
    expectedSha256: string
  ): Promise<NativeArtifactMetadata> {
    const existing = (await this.dependencies.artifacts.list()).find((artifact) =>
      artifact.kind === 'source' && artifact.projectId === projectId && artifact.sha256 === expectedSha256
    );
    const artifact = existing ?? await this.dependencies.artifacts.putSource({ projectId, bytes: Buffer.from(bytes) });
    if (artifact.sha256 !== expectedSha256 || artifact.sizeBytes !== bytes.byteLength) {
      throw new Error('COMPOSITION_SOURCE_ARTIFACT_IDENTITY_MISMATCH');
    }
    return artifact;
  }

  private async composeAndPersist(
    request: IssueCompositionRequest,
    context: ResolvedIssueComposition,
    requestDigest: string
  ): Promise<IssueCompositionRecord> {
    const output = await this.dependencies.compose({
      request,
      sourceIdmlBytes: Buffer.from(context.sourceIdmlBytes),
      sourceDocxBytes: Buffer.from(context.sourceDocxBytes),
      article: context.article,
    });
    if (output.nativeLayoutVerified !== false || output.overset !== 'not-measured' || output.bytes.length === 0) {
      throw new Error('COMPOSITION_OUTPUT_PROOF_CLASSIFICATION_INVALID');
    }
    const sourceArtifact = await this.ensureSourceArtifact(
      request.projectId, context.sourceIdmlBytes, request.sourceIdmlSha256
    );
    let job = this.dependencies.jobs ? await this.dependencies.jobs.create({
      projectId: request.projectId,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      mode: 'compose-idml',
      documentId: request.sourceIdmlFileId,
      sourceArtifactId: sourceArtifact.artifactId,
      sourceSha256: sourceArtifact.sha256,
      issuePlanId: request.issuePlanId,
      issuePlanVersion: request.issuePlanVersion,
    }) : undefined;
    if (job && job.state === 'queued') job = await this.dependencies.jobs!.transition(job.jobId, 'running');
    else if (job && job.state !== 'running') throw new Error('COMPOSITION_JOB_NOT_RESTARTABLE');
    const lineageId = job?.jobId ?? `composition-${requestDigest}`;
    try {
    const derivative = await this.dependencies.artifacts.putDerivative({
      projectId: request.projectId,
      sourceArtifactId: sourceArtifact.artifactId,
      jobId: lineageId,
      bytes: Buffer.from(output.bytes),
      validationStatus: 'structural',
    });
    const classification = request.blockAccounting.some((block) => block.disposition !== 'placed')
      ? 'composition-incomplete' : 'structurally-composed';
    const qcPayload = Buffer.from(JSON.stringify({
      schemaVersion: '1.0.0',
      kind: 'editable-idml-structural-qc',
      classification,
      requestDigest,
      projectId: request.projectId,
      issuePlanId: request.issuePlanId,
      issuePlanVersion: request.issuePlanVersion,
      sourceIdmlFileId: request.sourceIdmlFileId,
      sourceIdmlSha256: request.sourceIdmlSha256,
      sourceDocxFileId: request.sourceDocxFileId,
      sourceDocxSha256: request.sourceDocxSha256,
      articleId: request.articleId,
      targetStoryId: request.targetStoryId,
      sourceBlockPlacementLedger: request.blockAccounting,
      derivativeSha256: derivative.sha256,
      warnings: output.warnings,
      overset: 'not-measured',
      nativeLayoutVerified: false,
      nativeCompatibility: 'NOT TESTED',
    }, null, 2));
    const qcArtifact = await this.dependencies.artifacts.putReport({
      projectId: request.projectId,
      sourceArtifactId: sourceArtifact.artifactId,
      jobId: lineageId,
      bytes: qcPayload,
    });
    const record: IssueCompositionRecord = {
      schemaVersion: '1.0.0',
      compositionId: `composition-${randomUUID()}`,
      jobId: job?.jobId ?? lineageId,
      projectId: request.projectId,
      issuePlanId: request.issuePlanId,
      issuePlanVersion: request.issuePlanVersion,
      sourceIdmlFileId: request.sourceIdmlFileId,
      sourceIdmlSha256: request.sourceIdmlSha256,
      articleId: request.articleId,
      sourceDocxFileId: request.sourceDocxFileId,
      sourceDocxSha256: request.sourceDocxSha256,
      targetStoryId: request.targetStoryId,
      derivativeArtifactId: derivative.artifactId,
      derivativeSha256: derivative.sha256,
      qcArtifactId: qcArtifact.artifactId,
      requestDigest,
      classification,
      blockAccounting: request.blockAccounting,
      warnings: [...output.warnings],
      overset: 'not-measured',
      nativeLayoutVerified: false,
      createdAt: (this.dependencies.now?.() ?? new Date()).toISOString(),
    };
    const parsedRecord = IssueCompositionRecordSchema.parse(record);
    this.dependencies.repository.saveIssueComposition(parsedRecord);
    if (job) await this.dependencies.jobs!.transition(job.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId, qcArtifact.artifactId] });
    return parsedRecord;
    } catch (error) {
      if (job?.state === 'running') {
        try { await this.dependencies.jobs!.transition(job.jobId, 'failed', { failureCode: 'COMPOSITION_PERSISTENCE_OR_ARTIFACT_FAILURE' }); }
        catch { /* Keep the original failure; job store itself will retain any poisoned-write evidence. */ }
      }
      throw error;
    }
  }
}
