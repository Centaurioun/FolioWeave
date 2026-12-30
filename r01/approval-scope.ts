import crypto from 'node:crypto';
import {
  buildResolvedTargetProjection,
  canonicalizeIssueCompositionProposal,
  EditOperationSchema,
  isIssueCompositionRecordComplete,
} from '../packages/contracts/src/index.ts';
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

export async function resolveNativePublishingScope(
  ctx: Pick<ServerRouteContext, 'repository' | 'artifactStore' | 'issueCompositionService'>,
  compositionId: unknown,
  operationValue: unknown,
  runId: unknown,
) {
  const { repository, artifactStore, issueCompositionService } = ctx;
  if (typeof compositionId !== 'string') throw new Error('NATIVE_PUBLISH_COMPOSITION_REQUIRED');
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) throw new Error('NATIVE_PUBLISH_RUN_ID_INVALID');
  const candidate = repository.getIssueComposition(compositionId);
  if (!isIssueCompositionRecordComplete(candidate)) throw new Error('NATIVE_PUBLISH_COMPOSITION_NOT_COMPLETE');
  await issueCompositionService.verifyCompletedRecord(candidate);
  const nativeProducer = candidate.producer ?? 'existing-story-v1';
  const operation = EditOperationSchema.parse(operationValue);
  const article = candidate.articles.find((item) => item.articleId === operation.sourceArticleId);
  const sourceLayout = repository.getFile(candidate.idmlSourceFileId);
  const plan = repository.getIssuePlan(candidate.planId);
  if (!article || !operation.target.storyId || article.targetStoryId !== operation.target.storyId ||
      repository.getArticle(article.articleId)?.sourceFileId !== article.docxFileId ||
      repository.getFile(article.docxFileId)?.sha256 !== article.docxSha256 ||
      !sourceLayout || sourceLayout.sha256 !== candidate.idmlSourceSha256 ||
      !plan || plan.version !== candidate.planVersion || candidate.lifecycleStatus !== 'completed') {
    throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
  }
  let nativeProducerBindingSha256: string | undefined;
  if (nativeProducer === 'overflow-safe-v1') {
    if (!candidate.producerBinding || !plan.compositionProfileRef ||
        JSON.stringify(candidate.producerBinding.profileRef) !== JSON.stringify(plan.compositionProfileRef)) {
      throw new Error('NATIVE_PUBLISH_PRODUCER_BINDING_MISSING_OR_STALE');
    }
    resolveOverflowSafeProfile(candidate.producerBinding.profileRef);
    nativeProducerBindingSha256 = crypto.createHash('sha256')
      .update(canonicalizeIssueCompositionProposal(candidate.producerBinding), 'utf8').digest('hex');
  } else if (candidate.producerBinding !== undefined) {
    throw new Error('NATIVE_PUBLISH_PRODUCER_BINDING_MISMATCH');
  }
  const derivative = await artifactStore.get(candidate.derivativeArtifactId!);
  const derivativeBytes = await artifactStore.read(candidate.derivativeArtifactId!);
  if (!derivative || derivative.sha256 !== candidate.derivativeSha256 || !derivativeBytes ||
      crypto.createHash('sha256').update(derivativeBytes).digest('hex') !== candidate.derivativeSha256) {
    throw new Error('NATIVE_PUBLISH_COMPOSED_IDML_INTEGRITY_FAILURE');
  }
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
  const { repository } = ctx;
  const file = repository.getFile(fileId);
  const report = repository.getIdmlReport(fileId);
  if (!file || file.kind !== 'idml' || !report) throw new Error('IDML_DOCUMENT_NOT_FOUND');
  if (file.sha256 !== report.sha256) throw new Error('SOURCE_FINGERPRINT_MISMATCH');
  const plan = repository.getIssuePlan(planId);
  if (!plan || plan.projectId !== file.projectId) throw new Error('ISSUE_PLAN_PROJECT_MISMATCH');
  if (plan.version !== expectedVersion) throw new Error('STALE_ISSUE_PLAN_VERSION');
  if (effectiveOperation.operation === 'replace_story_content' || effectiveOperation.operation === 'assign_article_to_layout') {
    const article = plan.articles.find((candidate) => candidate.articleId === effectiveOperation.sourceArticleId);
    if (!article || article.bindingStatus !== 'confirmed') throw new Error('ISSUE_PLAN_BINDING_UNCONFIRMED');
    if (article.targetIssueFileId !== fileId || article.targetStoryId !== effectiveOperation.target.storyId) {
      throw new Error('ISSUE_PLAN_BINDING_MISMATCH');
    }
  }
  const capability = mutatingOperationCapabilities[effectiveOperation.operation];
  if (!capability) throw new Error('OPERATION_CAPABILITY_UNSUPPORTED');
  const operationDigest = sha256Utf8NfcJson(effectiveOperation);
  let resolvedTargetDigest: string | undefined;
  if (admissionBinding) {
    const targetSafetyFacts = computeTargetSafetyFacts(report, plan, effectiveOperation);
    resolvedTargetDigest = sha256Utf8NfcJson(
      buildResolvedTargetProjection({
        projectId: file.projectId,
        documentId: file.fileId,
        documentFingerprint: report.documentFingerprint,
        sourceArtifactId: admissionBinding.sourceArtifactId,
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
      ...(nativePublish && nativeScope ? {
        nativeCompositionId: nativeScope.nativeCompositionId,
        nativeSourceDocxSha256: nativeScope.nativeSourceDocxSha256,
        nativeComposedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
        ...(nativeScope.nativeProducerBindingSha256 ? { nativeProducerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
        nativeRunId: nativeScope.nativeRunId,
        nativePdfExportPreset: nativeScope.nativePdfExportPreset,
      } : {}),
      ...(admissionBinding ? { sourceArtifactId: admissionBinding.sourceArtifactId, resolvedTargetDigest } : {}),
    },
  };
}
