import crypto from 'node:crypto';
import { buildResolvedTargetProjection } from '../packages/contracts/src/r14/approval-admission.ts';
import {
  canonicalizeIssueCompositionProposal,
  isIssueCompositionRecordComplete,
  type IssueCompositionRecordV2,
} from '../packages/contracts/src/r14/issue-composition.ts';
import { EditOperationSchema } from '../packages/contracts/src/r14/edit-operations.ts';
import type { ApprovalScope } from '../src/server/approval-store.ts';
import {
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from '../src/server/approval-claim-journal.ts';
import { resolveOverflowSafeProfile } from '../src/server/overflow-composition-profile.ts';
import {
  mutatingOperationCapabilities,
  type ServerRouteContext,
} from './server-context.ts';

function isArticleSourceMatching(
  repository: ServerRouteContext['repository'],
  article: IssueCompositionRecordV2['articles'][number],
): boolean {
  if (repository.getArticle(article.articleId)?.sourceFileId !== article.docxFileId) return false;
  return repository.getFile(article.docxFileId)?.sha256 === article.docxSha256;
}

function isPlanMatchingCompletedCandidate(
  plan: ReturnType<ServerRouteContext['repository']['getIssuePlan']>,
  candidate: IssueCompositionRecordV2,
): plan is NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>> {
  if (!plan || plan.version !== candidate.planVersion) return false;
  return candidate.lifecycleStatus === 'completed';
}

function assertCompositionIdentityMatches(
  repository: ServerRouteContext['repository'],
  candidate: IssueCompositionRecordV2,
  operation: ReturnType<typeof EditOperationSchema.parse>,
): {
  article: IssueCompositionRecordV2['articles'][number];
  plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>;
} {
  const article = candidate.articles.find((item) => item.articleId === operation.sourceArticleId);
  const sourceLayout = repository.getFile(candidate.idmlSourceFileId);
  const plan = repository.getIssuePlan(candidate.planId);
  if (!article || !operation.target.storyId) {
    throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
  }
  if (article.targetStoryId !== operation.target.storyId || !isArticleSourceMatching(repository, article)) {
    throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
  }
  if (!sourceLayout || sourceLayout.sha256 !== candidate.idmlSourceSha256) {
    throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
  }
  if (!isPlanMatchingCompletedCandidate(plan, candidate)) {
    throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
  }
  return { article, plan };
}

function resolveProducerBindingDigest(
  nativeProducer: string,
  candidate: IssueCompositionRecordV2,
  plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>,
): string | undefined {
  if (nativeProducer !== 'overflow-safe-v1') {
    if (candidate.producerBinding !== undefined) {
      throw new Error('NATIVE_PUBLISH_PRODUCER_BINDING_MISMATCH');
    }
    return undefined;
  }
  if (!candidate.producerBinding || !plan.compositionProfileRef) {
    throw new Error('NATIVE_PUBLISH_PRODUCER_BINDING_MISSING_OR_STALE');
  }
  const sameProfile =
    JSON.stringify(candidate.producerBinding.profileRef) === JSON.stringify(plan.compositionProfileRef);
  if (!sameProfile) {
    throw new Error('NATIVE_PUBLISH_PRODUCER_BINDING_MISSING_OR_STALE');
  }
  resolveOverflowSafeProfile(candidate.producerBinding.profileRef);
  return crypto
    .createHash('sha256')
    .update(canonicalizeIssueCompositionProposal(candidate.producerBinding), 'utf8')
    .digest('hex');
}

async function verifyComposedDerivativeIntegrity(
  artifactStore: ServerRouteContext['artifactStore'],
  candidate: IssueCompositionRecordV2,
): Promise<void> {
  const derivative = await artifactStore.get(candidate.derivativeArtifactId!);
  const derivativeBytes = await artifactStore.read(candidate.derivativeArtifactId!);
  if (!derivative || derivative.sha256 !== candidate.derivativeSha256) {
    throw new Error('NATIVE_PUBLISH_COMPOSED_IDML_INTEGRITY_FAILURE');
  }
  const actualSha = derivativeBytes
    ? crypto.createHash('sha256').update(derivativeBytes).digest('hex')
    : undefined;
  if (actualSha !== candidate.derivativeSha256) {
    throw new Error('NATIVE_PUBLISH_COMPOSED_IDML_INTEGRITY_FAILURE');
  }
}

export async function resolveNativePublishingScope(
  ctx: Pick<ServerRouteContext, 'repository' | 'artifactStore' | 'issueCompositionService'>,
  compositionId: unknown,
  operationValue: unknown,
  runId: unknown,
) {
  const { repository, artifactStore, issueCompositionService } = ctx;
  if (typeof compositionId !== 'string') throw new Error('NATIVE_PUBLISH_COMPOSITION_REQUIRED');
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new Error('NATIVE_PUBLISH_RUN_ID_INVALID');
  }
  const candidate = repository.getIssueComposition(compositionId);
  if (!isIssueCompositionRecordComplete(candidate)) throw new Error('NATIVE_PUBLISH_COMPOSITION_NOT_COMPLETE');
  await issueCompositionService.verifyCompletedRecord(candidate);

  const nativeProducer = candidate.producer ?? 'existing-story-v1';
  const operation = EditOperationSchema.parse(operationValue);
  const { article, plan } = assertCompositionIdentityMatches(repository, candidate, operation);
  const nativeProducerBindingSha256 = resolveProducerBindingDigest(nativeProducer, candidate, plan);
  await verifyComposedDerivativeIntegrity(artifactStore, candidate);

  return {
    nativeProducer,
    nativeCompositionId: candidate.compositionId,
    nativeSourceDocxSha256: article.docxSha256,
    nativeComposedIdmlSha256: candidate.derivativeSha256!,
    ...(nativeProducerBindingSha256 ? { nativeProducerBindingSha256 } : {}),
    nativeRunId: runId,
    nativePdfExportPreset: '[High Quality Print]',
    nativeComposition: candidate,
    nativeStoryId: article.targetStoryId,
  };
}

export type ResolvedNativePublishingScope = Awaited<ReturnType<typeof resolveNativePublishingScope>>;

function assertArticleBindingForOperation(
  plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>,
  fileId: string,
  effectiveOperation: ReturnType<typeof EditOperationSchema.parse>,
): void {
  const requiresBinding =
    effectiveOperation.operation === 'replace_story_content' ||
    effectiveOperation.operation === 'assign_article_to_layout';
  if (!requiresBinding) return;
  const article = plan.articles.find((candidate) => candidate.articleId === effectiveOperation.sourceArticleId);
  if (!article || article.bindingStatus !== 'confirmed') throw new Error('ISSUE_PLAN_BINDING_UNCONFIRMED');
  if (article.targetIssueFileId !== fileId || article.targetStoryId !== effectiveOperation.target.storyId) {
    throw new Error('ISSUE_PLAN_BINDING_MISMATCH');
  }
}

function computeResolvedTargetDigest(params: {
  file: NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>>;
  report: NonNullable<ReturnType<ServerRouteContext['repository']['getIdmlReport']>>;
  plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>;
  effectiveOperation: ReturnType<typeof EditOperationSchema.parse>;
  operationDigest: string;
  sourceArtifactId: string;
}): string {
  const { file, report, plan, effectiveOperation, operationDigest, sourceArtifactId } = params;
  const targetSafetyFacts = computeTargetSafetyFacts(report, plan, effectiveOperation);
  return sha256Utf8NfcJson(
    buildResolvedTargetProjection({
      projectId: file.projectId,
      documentId: file.fileId,
      documentFingerprint: report.documentFingerprint,
      sourceArtifactId,
      sourceSha256: file.sha256,
      planId: plan.planId,
      planVersion: plan.version,
      operationDigest,
      operation: effectiveOperation.operation,
      target: effectiveOperation.target,
      ...(effectiveOperation.sourceArticleId !== undefined
        ? { sourceArticleId: effectiveOperation.sourceArticleId }
        : {}),
      ...(effectiveOperation.bindingState !== undefined
        ? { bindingState: effectiveOperation.bindingState }
        : {}),
      targetSafetyFacts,
    }),
  );
}

function buildNativeScopeExtension(
  nativePublish: boolean,
  nativeScope: ResolvedNativePublishingScope | undefined,
): Partial<ApprovalScope> {
  if (!nativePublish || !nativeScope) return {};
  return {
    nativeCompositionId: nativeScope.nativeCompositionId,
    nativeSourceDocxSha256: nativeScope.nativeSourceDocxSha256,
    nativeComposedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
    ...(nativeScope.nativeProducerBindingSha256
      ? { nativeProducerBindingSha256: nativeScope.nativeProducerBindingSha256 }
      : {}),
    nativeRunId: nativeScope.nativeRunId,
    nativePdfExportPreset: nativeScope.nativePdfExportPreset,
  };
}

function loadValidatedIdmlAndPlan(
  repository: ServerRouteContext['repository'],
  fileId: string,
  planId: string,
  expectedVersion: number,
): {
  file: NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>>;
  report: NonNullable<ReturnType<ServerRouteContext['repository']['getIdmlReport']>>;
  plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>;
} {
  const file = repository.getFile(fileId);
  const report = repository.getIdmlReport(fileId);
  if (!file || file.kind !== 'idml') throw new Error('IDML_DOCUMENT_NOT_FOUND');
  if (!report) throw new Error('IDML_DOCUMENT_NOT_FOUND');
  if (file.sha256 !== report.sha256) throw new Error('SOURCE_FINGERPRINT_MISMATCH');
  const plan = repository.getIssuePlan(planId);
  if (!plan || plan.projectId !== file.projectId) throw new Error('ISSUE_PLAN_PROJECT_MISMATCH');
  if (plan.version !== expectedVersion) throw new Error('STALE_ISSUE_PLAN_VERSION');
  return { file, report, plan };
}

export function buildApprovalScope(
  ctx: Pick<ServerRouteContext, 'repository'>,
  fileId: string,
  planId: string,
  expectedVersion: number,
  effectiveOperation: ReturnType<typeof EditOperationSchema.parse>,
  admissionBinding?: { sourceArtifactId: string },
  nativePublish = false,
  nativeScope?: ResolvedNativePublishingScope,
): {
  scope: ApprovalScope;
  report: NonNullable<ReturnType<ServerRouteContext['repository']['getIdmlReport']>>;
  plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>;
  file: NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>>;
} {
  const { file, report, plan } = loadValidatedIdmlAndPlan(ctx.repository, fileId, planId, expectedVersion);
  assertArticleBindingForOperation(plan, fileId, effectiveOperation);

  const capability = mutatingOperationCapabilities[effectiveOperation.operation];
  if (!capability) throw new Error('OPERATION_CAPABILITY_UNSUPPORTED');
  const operationDigest = sha256Utf8NfcJson(effectiveOperation);
  const resolvedTargetDigest = admissionBinding
    ? computeResolvedTargetDigest({
        file,
        report,
        plan,
        effectiveOperation,
        operationDigest,
        sourceArtifactId: admissionBinding.sourceArtifactId,
      })
    : undefined;

  return {
    file,
    plan,
    report,
    scope: {
      projectId: file.projectId,
      documentId: file.fileId,
      sourceSha256: file.sha256,
      documentFingerprint: report.documentFingerprint,
      operationDigest,
      planId: plan.planId,
      planVersion: plan.version,
      capabilities: [...(nativePublish ? [capability, 'native-publish'] : [capability])],
      ...(nativePublish ? { nativePublish: true } : {}),
      ...buildNativeScopeExtension(nativePublish, nativeScope),
      ...(admissionBinding ? { sourceArtifactId: admissionBinding.sourceArtifactId, resolvedTargetDigest } : {}),
    },
  };
}
