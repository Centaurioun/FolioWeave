import crypto from 'node:crypto';
import {
  CompositionProducerBindingSchema,
  SCHEMA_VERSION,
  canonicalizeIssueCompositionProposal,
  type CompositionJobMetadata,
  type CompositionProducerBinding,
  type IssueCompositionRecordV2,
  type IssueCompositionRequest,
  type NativeJobRecord,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  CompositionRefusalError,
  validateAndResolveCompiledArticle,
  type ValidatedCompiledArticle,
} from '../compiled-manuscript-composition.ts';
import { resolveOverflowSafeProfile } from '../overflow-composition-profile.ts';
import type { WordTransferSet } from '../word-template-transfer.ts';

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

export interface IssueCompositionOutput {
  overflowLayoutJson?: string;
  editorialReconciliation?: ReturnType<typeof import('../editorial-reconciliation.ts').reconcileEditorialContent>;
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

export function sha256Hex(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function computeCompositionRequestDigest(request: IssueCompositionRequest): string {
  const { proposalDigest: _proposalDigest, ...proposal } = request;
  return sha256Hex(canonicalizeIssueCompositionProposal(proposal));
}

export function assertEditorTransferScope(request: IssueCompositionRequest, editorTransfers?: WordTransferSet): void {
  if (!editorTransfers) return;
  const mismatch =
    request.producer !== 'existing-story-v1' ||
    request.articles.length !== editorTransfers.size ||
    request.articles.some((article) => !editorTransfers.has(article.articleId));
  if (mismatch) {
    throw new Error('WORD_TRANSFER_SCOPE_MISMATCH');
  }
}

function hasJobCoreIdentity(job: NativeJobRecord, request: IssueCompositionRequest, sourceArtifactId: string): boolean {
  return (
    job.projectId === request.projectId &&
    job.mode === 'compose-idml' &&
    job.documentId === request.idmlSourceFileId &&
    job.sourceArtifactId === sourceArtifactId &&
    job.sourceSha256 === request.idmlSourceSha256
  );
}

export function assertJobIdentityMatches(
  job: NativeJobRecord,
  request: IssueCompositionRequest,
  sourceArtifactId: string,
  compositionMetadata: CompositionJobMetadata,
): void {
  if (!hasJobCoreIdentity(job, request, sourceArtifactId)) throw new Error('COMPOSITION_JOB_IDENTITY_MISMATCH');
  if (job.issuePlanId !== request.planId || job.issuePlanVersion !== request.planVersion) {
    throw new Error('COMPOSITION_JOB_IDENTITY_MISMATCH');
  }
  if (job.compositionMetadata && JSON.stringify(job.compositionMetadata) !== JSON.stringify(compositionMetadata)) {
    throw new Error('COMPOSITION_JOB_IDENTITY_MISMATCH');
  }
}

function assertProducerBindingMatches(request: IssueCompositionRequest, output: IssueCompositionOutput): void {
  if (request.producer !== 'overflow-safe-v1') {
    if (output.producerBinding) throw new Error('COMPOSITION_UNREQUESTED_PRODUCER_BINDING');
    return;
  }
  if (!output.producerBinding) throw new CompositionRefusalError('OVERFLOW_PRODUCER_BINDING_MISSING');
  CompositionProducerBindingSchema.parse(output.producerBinding);
  if (JSON.stringify(output.producerBinding.profileRef) !== JSON.stringify(request.profileRef)) {
    throw new CompositionRefusalError('OVERFLOW_PRODUCER_BINDING_MISMATCH');
  }
}

function isQcReportConsistent(
  request: IssueCompositionRequest,
  output: IssueCompositionOutput,
): boolean {
  const qc = output.structuralValidationReport;
  if (output.classification !== 'structurally-composed' || !qc || qc.status !== 'passed') return false;
  if (qc.sourceSha256 !== request.idmlSourceSha256) return false;
  if (qc.outputSha256 !== sha256Hex(output.bytes)) return false;
  if (qc.sourceBytesPreserved !== true || qc.nativeLayoutVerified !== false) return false;
  if (qc.unchangedEntryCount < 0 || !Number.isInteger(qc.unchangedEntryCount)) return false;
  const expectedStories = request.articles.map((a) => a.targetStoryId);
  return JSON.stringify(qc.verifiedStories) === JSON.stringify(expectedStories);
}

export function assertCompositionOutputValid(request: IssueCompositionRequest, output: IssueCompositionOutput): void {
  assertProducerBindingMatches(request, output);
  if (output.bytes.length === 0) throw new Error('COMPOSITION_OUTPUT_PROOF_CLASSIFICATION_INVALID');
  if (output.nativeLayoutVerified !== false || output.overset !== 'not-measured') {
    throw new Error('COMPOSITION_OUTPUT_PROOF_CLASSIFICATION_INVALID');
  }
  if (!isQcReportConsistent(request, output)) {
    throw new Error(`COMPOSITION_QC_NOT_COMPLETE:${output.classification}`);
  }
}

function isSourceIdmlConsistent(
  request: IssueCompositionRequest,
  projectId: string,
  sourceIdml: UploadedFileRecord,
  sourceIdmlBytes: Buffer,
): boolean {
  if (sourceIdml.projectId !== projectId || sourceIdml.fileId !== request.idmlSourceFileId) return false;
  if (sourceIdml.kind !== 'idml' || sourceIdml.isSampleData || sourceIdml.status !== 'parsed') return false;
  if (sourceIdml.sha256 !== request.idmlSourceSha256 || sourceIdmlBytes.byteLength !== sourceIdml.sizeBytes) return false;
  return sha256Hex(sourceIdmlBytes) === sourceIdml.sha256;
}

function isPlanIdentityConsistent(
  request: IssueCompositionRequest,
  projectId: string,
  sourceIdml: UploadedFileRecord,
  plan: VersionedIssuePlan,
): boolean {
  if (plan.projectId !== projectId || plan.planId !== request.planId) return false;
  if (plan.version !== request.planVersion || plan.isSampleData) return false;
  if (!plan.publicationTemplate) return true;
  return plan.publicationTemplate.layoutFileId === sourceIdml.fileId && plan.publicationTemplate.layoutSha256 === sourceIdml.sha256;
}

export function assertSourceAndPlanIdentity(request: IssueCompositionRequest, context: ResolvedIssueComposition): void {
  const { project, sourceIdml, sourceIdmlBytes, plan } = context;
  if (project.projectId !== request.projectId || project.isSampleData) {
    throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
  }
  if (!isSourceIdmlConsistent(request, project.projectId, sourceIdml, sourceIdmlBytes)) {
    throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
  }
  if (!isPlanIdentityConsistent(request, project.projectId, sourceIdml, plan)) {
    throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
  }
}

export function assertOverflowSafePreflight(request: IssueCompositionRequest, plan: VersionedIssuePlan): void {
  if (request.producer !== 'overflow-safe-v1') return;
  if (!request.profileRef) throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
  if (JSON.stringify(plan.compositionProfileRef) !== JSON.stringify(request.profileRef)) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
  }
  validateOverflowSafeProfileRef(request.profileRef);
  if (plan.articles.some((item) => item.locked)) throw new CompositionRefusalError('OVERFLOW_PROFILE_LOCKED_ARTICLE_UNSUPPORTED');
  if (plan.sectionConstraints?.length) throw new CompositionRefusalError('OVERFLOW_PROFILE_SECTION_CONSTRAINT_UNSUPPORTED');
  if (request.mode !== 'single' || request.articles.length !== 1) throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
}

function validateOverflowSafeProfileRef(profileRef: NonNullable<IssueCompositionRequest['profileRef']>): void {
  try {
    resolveOverflowSafeProfile(profileRef);
  } catch (error) {
    throw new Error(`COMPOSITION_PROFILE_PREFLIGHT_INVALID:${(error as CompositionRefusalError).refusalCode ?? 'UNKNOWN'}`);
  }
}

function isDocxMetadataMatching(
  projectId: string,
  requested: IssueCompositionRequest['articles'][number],
  article: StructuredArticle,
  sourceDocx: UploadedFileRecord,
): boolean {
  if (sourceDocx.fileId !== requested.docxFileId || sourceDocx.sha256 !== requested.docxSha256) return false;
  if (sourceDocx.projectId !== projectId || sourceDocx.kind !== 'docx' || sourceDocx.status !== 'parsed') return false;
  if (sourceDocx.isSampleData || article.isSampleData) return false;
  return article.sourceFileId === requested.docxFileId && article.sourceSha256 === requested.docxSha256;
}

function isDocxSourceRecordValid(
  projectId: string,
  requested: IssueCompositionRequest['articles'][number],
  resolved: ResolvedCompositionArticle,
): boolean {
  if (!isDocxMetadataMatching(projectId, requested, resolved.article, resolved.sourceDocx)) return false;
  return resolved.sourceDocxBytes.byteLength === resolved.sourceDocx.sizeBytes &&
    sha256Hex(resolved.sourceDocxBytes) === requested.docxSha256;
}

function assertArticleAndBindingIdentity(
  projectId: string,
  sourceIdmlFileId: string,
  requested: IssueCompositionRequest['articles'][number],
  resolved: ResolvedCompositionArticle | undefined,
  binding: VersionedIssuePlan['articles'][number] | undefined,
): asserts resolved is ResolvedCompositionArticle {
  if (!resolved || !binding || !resolved.sourceDocx || !resolved.sourceDocxBytes) {
    throw new Error('COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH');
  }
  if (!isDocxSourceRecordValid(projectId, requested, resolved)) {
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

function hasMatchingSegment(
  segment: StructuredArticle['segments'][number] | undefined,
  block: IssueCompositionRequest['articles'][number]['blocks'][number],
  index: number,
): boolean {
  if (!segment) return false;
  return (
    block.orderIndex === index &&
    block.sourceBlockId === segment.sourceBlockId &&
    block.role === segment.role &&
    block.preservationStatus === segment.preservationStatus
  );
}

function assertBlockLedgerMatches(
  requested: IssueCompositionRequest['articles'][number],
  article: StructuredArticle,
): void {
  const mismatch = article.segments.length !== requested.blocks.length ||
    requested.blocks.some((block, index) => !hasMatchingSegment(article.segments[index], block, index));
  if (mismatch) throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${requested.articleId}`);
}

async function compileSingleRequestedArticle(params: {
  projectId: string;
  sourceIdmlFileId: string;
  requested: IssueCompositionRequest['articles'][number];
  resolved: ResolvedCompositionArticle | undefined;
  binding: VersionedIssuePlan['articles'][number] | undefined;
  capabilities: IssueCompositionRequest['capabilities'];
  editorTransfers?: WordTransferSet;
}): Promise<ValidatedCompiledArticle> {
  const { projectId, sourceIdmlFileId, requested, resolved, binding, capabilities, editorTransfers } = params;
  assertArticleAndBindingIdentity(projectId, sourceIdmlFileId, requested, resolved, binding);
  assertBlockLedgerMatches(requested, resolved.article);
  const compiled = await validateAndResolveCompiledArticle({
    reviewedTransfer: editorTransfers?.get(requested.articleId),
    article: resolved.article,
    sourceDocxBytes: Buffer.from(resolved.sourceDocxBytes),
    requested,
    capabilities,
  });
  if (compiled.paragraphs.length !== compiled.compilation.ir.blocks.length) {
    throw new CompositionRefusalError('WORD_SPACER_STYLE_REQUIRED');
  }
  return compiled;
}

export async function validateCompositionInputs(
  request: IssueCompositionRequest,
  context: ResolvedIssueComposition,
  editorTransfers?: WordTransferSet,
): Promise<{ compiledArticles: ValidatedCompiledArticle[]; compositionMetadata: CompositionJobMetadata }> {
  const { project, sourceIdml, articles, plan } = context;
  assertSourceAndPlanIdentity(request, context);
  assertOverflowSafePreflight(request, plan);

  const byId = new Map(articles.map((item) => [item.article.articleId, item]));
  if (byId.size !== articles.length || articles.length !== request.articles.length) {
    throw new Error('COMPOSITION_ARTICLE_SET_MISMATCH');
  }

  const compiledArticles: ValidatedCompiledArticle[] = [];
  for (const requested of request.articles) {
    const binding = plan.articles.find((item) => item.articleId === requested.articleId);
    compiledArticles.push(await compileSingleRequestedArticle({
      projectId: project.projectId, sourceIdmlFileId: sourceIdml.fileId,
      requested, resolved: byId.get(requested.articleId), binding,
      capabilities: request.capabilities, editorTransfers,
    }));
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

export function isRecordJobIdentityMatching(record: IssueCompositionRecordV2, job: NativeJobRecord | null): job is NativeJobRecord {
  if (!job || job.state !== 'succeeded') return false;
  const docMatch = job.projectId === record.projectId && job.mode === 'compose-idml' && job.documentId === record.idmlSourceFileId;
  const planMatch = job.sourceSha256 === record.idmlSourceSha256 && job.issuePlanId === record.planId && job.issuePlanVersion === record.planVersion;
  return docMatch && planMatch && job.requestDigest === record.requestDigest;
}
