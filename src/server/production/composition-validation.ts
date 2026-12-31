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
import {
  isOverflowSafeDnaV3ProfileRef,
  resolveOverflowSafeProfile,
  type ResolvedPublicationCompositionProfile,
} from '../overflow-composition-profile.ts';
import type { WordTransferSet } from '../word-template-transfer.ts';

export type ResolveCompositionProfileFn = (input: {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdmlFileId: string;
}) => ResolvedPublicationCompositionProfile;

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

function allEqual(pairs: ReadonlyArray<readonly [unknown, unknown]>): boolean {
  return pairs.every(([left, right]) => left === right);
}

export function assertEditorTransferScope(request: IssueCompositionRequest, editorTransfers?: WordTransferSet): void {
  if (!editorTransfers) return;
  const scopeMatches =
    request.producer === 'existing-story-v1' &&
    request.articles.length === editorTransfers.size &&
    request.articles.every((article) => editorTransfers.has(article.articleId));
  if (!scopeMatches) throw new Error('WORD_TRANSFER_SCOPE_MISMATCH');
}

export function assertJobIdentityMatches(
  job: NativeJobRecord,
  request: IssueCompositionRequest,
  sourceArtifactId: string,
  compositionMetadata: CompositionJobMetadata,
): void {
  const identityOk = allEqual([
    [job.projectId, request.projectId],
    [job.mode, 'compose-idml'],
    [job.documentId, request.idmlSourceFileId],
    [job.sourceArtifactId, sourceArtifactId],
    [job.sourceSha256, request.idmlSourceSha256],
    [job.issuePlanId, request.planId],
    [job.issuePlanVersion, request.planVersion],
  ]);
  const metadataMismatch =
    Boolean(job.compositionMetadata) &&
    JSON.stringify(job.compositionMetadata) !== JSON.stringify(compositionMetadata);
  if (!identityOk || metadataMismatch) throw new Error('COMPOSITION_JOB_IDENTITY_MISMATCH');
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

function isQcReportConsistent(request: IssueCompositionRequest, output: IssueCompositionOutput): boolean {
  const qc = output.structuralValidationReport;
  if (output.classification !== 'structurally-composed' || !qc) return false;
  const fieldsOk = allEqual([
    [qc.status, 'passed'],
    [qc.sourceSha256, request.idmlSourceSha256],
    [qc.outputSha256, sha256Hex(output.bytes)],
    [qc.sourceBytesPreserved, true],
    [qc.nativeLayoutVerified, false],
  ]);
  if (!fieldsOk) return false;
  if (qc.unchangedEntryCount < 0 || !Number.isInteger(qc.unchangedEntryCount)) return false;
  const expectedStories = request.articles.map((a) => a.targetStoryId);
  return JSON.stringify(qc.verifiedStories) === JSON.stringify(expectedStories);
}

export function assertCompositionOutputValid(request: IssueCompositionRequest, output: IssueCompositionOutput): void {
  assertProducerBindingMatches(request, output);
  const proofInvalid = output.bytes.length === 0 || output.nativeLayoutVerified !== false || output.overset !== 'not-measured';
  if (proofInvalid) throw new Error('COMPOSITION_OUTPUT_PROOF_CLASSIFICATION_INVALID');
  if (!isQcReportConsistent(request, output)) {
    throw new Error(`COMPOSITION_QC_NOT_COMPLETE:${output.classification}`);
  }
}

function isSourceIdmlConsistent(params: {
  request: IssueCompositionRequest;
  projectId: string;
  sourceIdml: UploadedFileRecord;
  sourceIdmlBytes: Buffer;
}): boolean {
  const { request, projectId, sourceIdml, sourceIdmlBytes } = params;
  const fieldsOk = allEqual([
    [sourceIdml.projectId, projectId],
    [sourceIdml.fileId, request.idmlSourceFileId],
    [sourceIdml.kind, 'idml'],
    [sourceIdml.isSampleData, false],
    [sourceIdml.status, 'parsed'],
    [sourceIdml.sha256, request.idmlSourceSha256],
    [sourceIdmlBytes.byteLength, sourceIdml.sizeBytes],
  ]);
  return fieldsOk && sha256Hex(sourceIdmlBytes) === sourceIdml.sha256;
}

function isPlanIdentityConsistent(params: {
  request: IssueCompositionRequest;
  projectId: string;
  sourceIdml: UploadedFileRecord;
  plan: VersionedIssuePlan;
}): boolean {
  const { request, projectId, sourceIdml, plan } = params;
  const fieldsOk = allEqual([
    [plan.projectId, projectId],
    [plan.planId, request.planId],
    [plan.version, request.planVersion],
    [plan.isSampleData, false],
  ]);
  if (!fieldsOk) return false;
  if (!plan.publicationTemplate) return true;
  return allEqual([
    [plan.publicationTemplate.layoutFileId, sourceIdml.fileId],
    [plan.publicationTemplate.layoutSha256, sourceIdml.sha256],
  ]);
}

export function assertSourceAndPlanIdentity(request: IssueCompositionRequest, context: ResolvedIssueComposition): void {
  const { project, sourceIdml, sourceIdmlBytes, plan } = context;
  const checks = [
    project.projectId === request.projectId && !project.isSampleData,
    isSourceIdmlConsistent({ request, projectId: project.projectId, sourceIdml, sourceIdmlBytes }),
    isPlanIdentityConsistent({ request, projectId: project.projectId, sourceIdml, plan }),
  ];
  if (checks.some((ok) => !ok)) {
    throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
  }
}

function validateOverflowSafeProfileRef(profileRef: NonNullable<IssueCompositionRequest['profileRef']>): void {
  try {
    resolveOverflowSafeProfile(profileRef);
  } catch (error) {
    throw new Error(`COMPOSITION_PROFILE_PREFLIGHT_INVALID:${(error as CompositionRefusalError).refusalCode ?? 'UNKNOWN'}`);
  }
}

function assertSingleModePlanRef(request: IssueCompositionRequest, plan: VersionedIssuePlan): void {
  if (!request.profileRef) throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
  if (JSON.stringify(plan.compositionProfileRef) !== JSON.stringify(request.profileRef)) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
  }
  validateOverflowSafeProfileRef(request.profileRef);
  if (request.mode !== 'single' || request.articles.length !== 1) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
  }
}

function assertDnaV3PlanRef(
  request: IssueCompositionRequest,
  context: ResolvedIssueComposition,
  resolveCompositionProfile?: ResolveCompositionProfileFn,
): ResolvedPublicationCompositionProfile {
  if (request.mode === 'single' && request.articles.length !== 1) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
  }
  if (request.articles.length === 0) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:OVERFLOW_ARTICLE_SET_MISMATCH');
  }
  if (!resolveCompositionProfile) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:COMPOSITION_PROFILE_RESOLVER_UNAVAILABLE');
  }
  const resolvedProfile = resolveCompositionProfile({
    projectId: context.project.projectId,
    plan: context.plan,
    sourceIdmlFileId: context.sourceIdml.fileId,
  });
  if (JSON.stringify(resolvedProfile.profileRef) !== JSON.stringify(request.profileRef)) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
  }
  return resolvedProfile;
}

export function assertOverflowSafePreflight(
  request: IssueCompositionRequest,
  context: ResolvedIssueComposition,
  resolveCompositionProfile?: ResolveCompositionProfileFn,
): { isDnaV3: boolean; resolvedProfile?: ResolvedPublicationCompositionProfile } {
  if (request.producer !== 'overflow-safe-v1') return { isDnaV3: false };
  const { plan } = context;
  if (!request.profileRef || JSON.stringify(plan.compositionProfileRef) !== JSON.stringify(request.profileRef)) {
    throw new Error('COMPOSITION_PROFILE_PREFLIGHT_INVALID:PLAN_BINDING_MISMATCH');
  }
  if (isOverflowSafeDnaV3ProfileRef(request.profileRef)) {
    const resolvedProfile = assertDnaV3PlanRef(request, context, resolveCompositionProfile);
    if (plan.articles.some((item) => item.locked)) throw new CompositionRefusalError('OVERFLOW_PROFILE_LOCKED_ARTICLE_UNSUPPORTED');
    if (plan.sectionConstraints?.length) throw new CompositionRefusalError('OVERFLOW_PROFILE_SECTION_CONSTRAINT_UNSUPPORTED');
    return { isDnaV3: true, resolvedProfile };
  }
  assertSingleModePlanRef(request, plan);
  if (plan.articles.some((item) => item.locked)) throw new CompositionRefusalError('OVERFLOW_PROFILE_LOCKED_ARTICLE_UNSUPPORTED');
  if (plan.sectionConstraints?.length) throw new CompositionRefusalError('OVERFLOW_PROFILE_SECTION_CONSTRAINT_UNSUPPORTED');
  return { isDnaV3: false };
}

function isDocxSourceRecordValid(params: {
  projectId: string;
  requested: IssueCompositionRequest['articles'][number];
  resolved: ResolvedCompositionArticle;
}): boolean {
  const { projectId, requested, resolved } = params;
  const { article, sourceDocx, sourceDocxBytes } = resolved;
  const fieldsOk = allEqual([
    [sourceDocx.fileId, requested.docxFileId],
    [sourceDocx.sha256, requested.docxSha256],
    [sourceDocx.projectId, projectId],
    [sourceDocx.kind, 'docx'],
    [sourceDocx.status, 'parsed'],
    [sourceDocx.isSampleData, false],
    [article.isSampleData, false],
    [article.sourceFileId, requested.docxFileId],
    [article.sourceSha256, requested.docxSha256],
    [sourceDocxBytes.byteLength, sourceDocx.sizeBytes],
  ]);
  return fieldsOk && sha256Hex(sourceDocxBytes) === requested.docxSha256;
}

function assertArticleAndBindingIdentity(params: {
  projectId: string;
  sourceIdmlFileId: string;
  requested: IssueCompositionRequest['articles'][number];
  resolved: ResolvedCompositionArticle | undefined;
  binding: VersionedIssuePlan['articles'][number] | undefined;
}): asserts params is {
  projectId: string;
  sourceIdmlFileId: string;
  requested: IssueCompositionRequest['articles'][number];
  resolved: ResolvedCompositionArticle;
  binding: VersionedIssuePlan['articles'][number];
} {
  const { projectId, sourceIdmlFileId, requested, resolved, binding } = params;
  if (!resolved || !binding || !resolved.sourceDocx || !resolved.sourceDocxBytes) {
    throw new Error('COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH');
  }
  const sourceOk = isDocxSourceRecordValid({ projectId, requested, resolved });
  const bindingOk = allEqual([
    [binding.bindingStatus, 'confirmed'],
    [binding.targetIssueFileId, sourceIdmlFileId],
    [binding.targetStoryId, requested.targetStoryId],
  ]);
  if (!sourceOk || !bindingOk) throw new Error('COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH');
}

function hasMatchingSegment(
  segment: StructuredArticle['segments'][number] | undefined,
  block: IssueCompositionRequest['articles'][number]['blocks'][number],
  index: number,
): boolean {
  if (!segment) return false;
  return allEqual([
    [block.orderIndex, index],
    [block.sourceBlockId, segment.sourceBlockId],
    [block.role, segment.role],
    [block.preservationStatus, segment.preservationStatus],
  ]);
}

function assertBlockLedgerMatches(
  requested: IssueCompositionRequest['articles'][number],
  article: StructuredArticle,
): void {
  const mismatch =
    article.segments.length !== requested.blocks.length ||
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
  allowStructuredTablesAndEndnotes?: boolean;
}): Promise<ValidatedCompiledArticle> {
  const {
    projectId,
    sourceIdmlFileId,
    requested,
    resolved,
    binding,
    capabilities,
    editorTransfers,
    allowStructuredTablesAndEndnotes = false,
  } = params;
  assertArticleAndBindingIdentity({ projectId, sourceIdmlFileId, requested, resolved, binding });
  assertBlockLedgerMatches(requested, resolved!.article);
  const compiled = await validateAndResolveCompiledArticle({
    reviewedTransfer: editorTransfers?.get(requested.articleId),
    article: resolved!.article,
    sourceDocxBytes: Buffer.from(resolved!.sourceDocxBytes),
    requested,
    capabilities,
    allowStructuredTablesAndEndnotes,
  });
  const bodyParagraphCount = allowStructuredTablesAndEndnotes
    ? compiled.paragraphs.filter((p) => !p.endnote).length
    : compiled.paragraphs.length;
  if (bodyParagraphCount !== compiled.compilation.ir.blocks.length) {
    throw new CompositionRefusalError('WORD_SPACER_STYLE_REQUIRED');
  }
  return compiled;
}

export async function validateCompositionInputs(
  request: IssueCompositionRequest,
  context: ResolvedIssueComposition,
  editorTransfers?: WordTransferSet,
  resolveCompositionProfile?: ResolveCompositionProfileFn,
): Promise<{
  compiledArticles: ValidatedCompiledArticle[];
  compositionMetadata: CompositionJobMetadata;
  resolvedProfile?: ResolvedPublicationCompositionProfile;
}> {
  const { project, sourceIdml, articles, plan } = context;
  assertSourceAndPlanIdentity(request, context);
  const { isDnaV3, resolvedProfile } = assertOverflowSafePreflight(request, context, resolveCompositionProfile);

  const byId = new Map(articles.map((item) => [item.article.articleId, item]));
  if (byId.size !== articles.length || articles.length !== request.articles.length) {
    throw new Error('COMPOSITION_ARTICLE_SET_MISMATCH');
  }

  const compiledArticles: ValidatedCompiledArticle[] = [];
  for (const requested of request.articles) {
    const binding = plan.articles.find((item) => item.articleId === requested.articleId);
    compiledArticles.push(await compileSingleRequestedArticle({
      projectId: project.projectId,
      sourceIdmlFileId: sourceIdml.fileId,
      requested,
      resolved: byId.get(requested.articleId),
      binding,
      capabilities: request.capabilities,
      editorTransfers,
      allowStructuredTablesAndEndnotes: isDnaV3,
    }));
  }

  const capabilities = compiledArticles[0]!.capabilities;
  return {
    compiledArticles,
    compositionMetadata: {
      compiledIrSchemaVersion: SCHEMA_VERSION,
      capabilities,
      articleLossReportDigests: compiledArticles.map((item) => ({
        articleId: item.articleId,
        lossReportDigest: item.lossReportDigest,
        irRepresentationSha256: item.compilation.ir.fingerprints.representationSha256,
      })),
    },
    ...(resolvedProfile ? { resolvedProfile } : {}),
  };
}

export function isRecordJobIdentityMatching(record: IssueCompositionRecordV2, job: NativeJobRecord | null): job is NativeJobRecord {
  if (!job) return false;
  return allEqual([
    [job.state, 'succeeded'],
    [job.projectId, record.projectId],
    [job.mode, 'compose-idml'],
    [job.documentId, record.idmlSourceFileId],
    [job.sourceSha256, record.idmlSourceSha256],
    [job.issuePlanId, record.planId],
    [job.issuePlanVersion, record.planVersion],
    [job.requestDigest, record.requestDigest],
  ]);
}
