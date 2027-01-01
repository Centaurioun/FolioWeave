import { MeasuredOverflow } from '../../packages/native-bridge/src/controlled-fit.ts';
import crypto from 'node:crypto';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { types as nodeTypes } from 'node:util';
import {
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  canonicalizeUtf8NfcJson,
  isIssueCompositionRecordComplete,
} from '../../packages/contracts/src/index.ts';
import {
  signNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
  type AdmissionClaimBinding,
  type NativePublishingRequest,
  type VerifyNativePublishingApproval,
} from '../../packages/native-bridge/src/native-publishing-engine.ts';
import { editorialDelivery } from '../../src/server/editorial-delivery.ts';
import { recordNativeDelivery } from '../../src/server/native-issue-delivery.ts';
import { compileArticleForComposition } from '../../src/server/compiled-manuscript-composition.ts';
import { ExecutionCoordinator } from '../../src/server/execution-coordinator.ts';
import { createCoordinatedNativeWorker } from '../../src/server/coordinated-native-worker.ts';
import { materializeExecutionInput } from '../../src/server/execution-input-materializer.ts';
import { createExecutionDispatchFence } from '../../src/server/execution-dispatch-fence.ts';
import type { ServerRouteContext } from '../server-context.ts';
import {
  executionProjection,
  executionWorkspaceIdentity,
  resolveExecutionDescriptor,
  type ExecutionProjection,
  type ResolvedExecutionDescriptor,
} from './execution-authority-scope.ts';

const SAFE_FAILURE_CODES = [
  'NATIVE_OVERSET_DETECTED',
  'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
  'NATIVE_MISSING_FONTS',
  'NATIVE_LINKS',
  'NATIVE_TYPOGRAPHY_MISMATCH',
  'NATIVE_STORY_IDENTITY_MISMATCH',
  'NATIVE_PDF_FAILED',
  'PDF_TEXT_COVERAGE_FAILED',
  'NATIVE_HOST_UNAVAILABLE',
  'NATIVE_ISSUE_CHANGED',
];

type DispatchSnapshotDescriptor = {
  readonly compositionId: string;
  readonly fileId: string;
  readonly planId: string;
  readonly operation: { readonly sourceArticleId?: string };
};

const sha256Buf = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

function captureDispatchSnapshot(
  ctx: ServerRouteContext,
  descriptor: DispatchSnapshotDescriptor,
) {
  const { repository, executionAuthorityRoot } = ctx;
  const composition = repository.getIssueComposition(descriptor.compositionId);
  const complete = isIssueCompositionRecordComplete(composition) ? composition : undefined;
  const project = composition ? (repository.getProject(composition.projectId) ?? null) : null;
  const designProfile = composition ? (repository.getProjectDesignProfile(composition.projectId) ?? null) : null;
  const fileIds = [
    ...new Set([
      descriptor.fileId,
      ...(repository.getIssuePlan(descriptor.planId)?.plannedImages ?? []).map((row) => row.fileId),
      ...(complete ? [complete.idmlSourceFileId, ...complete.articles.map((a) => a.docxFileId)] : []),
    ]),
  ];
  const articleIds = [
    ...new Set([
      ...(descriptor.operation.sourceArticleId ? [descriptor.operation.sourceArticleId] : []),
      ...(complete?.articles.map((a) => a.articleId) ?? []),
    ]),
  ];
  return {
    workspaceIdentity: executionWorkspaceIdentity(executionAuthorityRoot),
    composition: composition ?? null,
    plan: repository.getIssuePlan(descriptor.planId) ?? null,
    report: repository.getIdmlReport(descriptor.fileId) ?? null,
    files: fileIds.map((id) => {
      const buf = repository.getFileBuffer(id);
      return { id, record: repository.getFile(id) ?? null, bytesSha256: buf ? sha256Buf(buf) : null };
    }),
    articles: articleIds.map((id) => ({ id, record: repository.getArticle(id) ?? null })),
    project,
    designProfile,
  };
}

function isPlannedBindingMatching(
  planned: ReturnType<NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>['articles']['find']>,
  binding: ResolvedExecutionDescriptor['native']['nativeComposition']['articles'][number],
  idmlSourceFileId: string,
): boolean {
  if (!planned || planned.bindingStatus !== 'confirmed') return false;
  return planned.targetStoryId === binding.targetStoryId && planned.targetIssueFileId === idmlSourceFileId;
}

function isDocxSourceFileValid(
  source: ReturnType<ServerRouteContext['repository']['getFile']>,
  projectId: string,
  expectedSha256: string,
): source is NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>> {
  if (!source) return false;
  if (source.projectId !== projectId || source.kind !== 'docx') return false;
  if (source.status !== 'parsed' || source.isSampleData) return false;
  return source.sha256 === expectedSha256;
}

function isArticleBindingSourceValid(ctx: {
  planned: ReturnType<NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>['articles']['find']>;
  source: ReturnType<ServerRouteContext['repository']['getFile']>;
  manuscript: ReturnType<ServerRouteContext['repository']['getArticle']>;
  bytes: Buffer | undefined;
  binding: ResolvedExecutionDescriptor['native']['nativeComposition']['articles'][number];
  projectId: string;
  idmlSourceFileId: string;
}): boolean {
  const { planned, source, manuscript, bytes, binding, projectId, idmlSourceFileId } = ctx;
  if (!isPlannedBindingMatching(planned, binding, idmlSourceFileId)) return false;
  if (!isDocxSourceFileValid(source, projectId, binding.docxSha256)) return false;
  if (!manuscript || manuscript.sourceFileId !== source.fileId) return false;
  if (manuscript.sourceSha256 !== binding.docxSha256) return false;
  return Boolean(bytes) && bytes!.length === source.sizeBytes && sha256Buf(bytes!) === binding.docxSha256;
}

function resolveNativePlan(repository: ServerRouteContext['repository'], native: ResolvedExecutionDescriptor['native']) {
  const composition = native.nativeComposition;
  const plan = repository.getIssuePlan(composition.planId);
  if (!plan || plan.version !== composition.planVersion) throw new Error('NATIVE_ISSUE_PLAN_SCOPE_CHANGED');
  if (plan.projectId !== composition.projectId || plan.articles.length !== composition.articles.length) {
    throw new Error('NATIVE_ISSUE_PLAN_SCOPE_CHANGED');
  }
  return plan;
}

async function buildIssueTextChecks(
  repository: ServerRouteContext['repository'],
  native: ResolvedExecutionDescriptor['native'],
): Promise<Array<NonNullable<NativePublishingRequest['issueTextChecks']>[number]>> {
  const currentPlan = resolveNativePlan(repository, native);
  const issueTextChecks: Array<NonNullable<NativePublishingRequest['issueTextChecks']>[number]> = [];
  for (const binding of native.nativeComposition.articles) {
    const planned = currentPlan.articles.find((a) => a.articleId === binding.articleId);
    const source = repository.getFile(binding.docxFileId);
    const manuscript = repository.getArticle(binding.articleId);
    const bytes = repository.getFileBuffer(binding.docxFileId);
    if (
      !isArticleBindingSourceValid({
        planned,
        source,
        manuscript,
        bytes,
        binding,
        projectId: currentPlan.projectId,
        idmlSourceFileId: native.nativeComposition.idmlSourceFileId,
      })
    ) {
      throw new Error('NATIVE_ISSUE_SOURCE_CHANGED');
    }
    const compiled = await compileArticleForComposition({ article: manuscript!, sourceDocxBytes: bytes! });
    if (compiled.coverage.requiresReview) throw new Error('NATIVE_ISSUE_EDITORIAL_REVIEW_REQUIRED');
    const evidence = native.nativeComposition.compositionMetadata?.articleLossReportDigests.find(
      (e) => e.articleId === binding.articleId,
    );
    const ledgerOk =
      Boolean(evidence) &&
      evidence!.lossReportDigest === compiled.lossReportDigest &&
      evidence!.irRepresentationSha256 === compiled.compilation.ir.fingerprints.representationSha256 &&
      !compiled.compilation.ir.blocks.some((b) => b.kind !== 'paragraph');
    if (!ledgerOk) throw new Error('NATIVE_ISSUE_LEDGER_CHANGED');

    const texts = compiled.compilation.ir.blocks.map((b) => b.text.replace(/\r\n?|\n/g, '\u2028'));
    issueTextChecks.push({
      storyId: binding.targetStoryId,
      position: planned!.position,
      sourceSha256: source!.sha256,
      paragraphsSha256: crypto.createHash('sha256').update(JSON.stringify(texts)).digest('hex'),
    });
  }
  return issueTextChecks;
}

function buildApprovalAndClaim(ctx: {
  resolved: ResolvedExecutionDescriptor;
  execution: { actorId: string; admissionId: string; scopeDigest: string };
  admission: { jobId: string; approvalId: string; requestDigest: string; issuedAt: number; expiresAt: number };
  outputScope: string;
  approvalHmacKey: string;
}) {
  const { resolved, execution, admission, outputScope, approvalHmacKey } = ctx;
  const { descriptor, scope, operation, native } = resolved;
  const nativeAuthorityContract = {
    contractId: NATIVE_AUTHORITY_CONTRACT_ID,
    contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
    schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  };
  const approval = signNativePublishingApproval(
    {
      jobId: admission.jobId,
      actorId: execution.actorId,
      operationId: operation.operationId,
      operation: 'native-publish',
      sourceDocxSha256: native.nativeSourceDocxSha256,
      sourceIdmlSha256: scope.sourceSha256,
      templateInddSha256: null,
      composedIdmlSha256: native.nativeComposedIdmlSha256,
      documentFingerprint: scope.documentFingerprint,
      targetStoryId: native.nativeStoryId,
      expectedVersion: descriptor.expectedVersion,
      planVersion: descriptor.expectedVersion,
      outputScope,
      pdfExportPreset: native.nativePdfExportPreset,
      nativeAuthorityContract,
      producer: native.nativeProducer,
      ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
      approvedAt: new Date(admission.issuedAt).toISOString(),
      expiresAt: new Date(admission.expiresAt).toISOString(),
    },
    approvalHmacKey,
  );
  const admissionClaim: AdmissionClaimBinding = {
    claimId: execution.admissionId,
    jobId: admission.jobId,
    approvalId: admission.approvalId,
    actorId: execution.actorId,
    operationId: operation.operationId,
    requestDigest: admission.requestDigest,
    bindingDigest: execution.scopeDigest,
    operationDigest: scope.operationDigest,
    resolvedTargetDigest: scope.resolvedTargetDigest!,
    sourceArtifactId: resolved.sourceArtifact.artifactId,
    sourceSha256: scope.sourceSha256,
    sourceDocxSha256: native.nativeSourceDocxSha256,
    composedIdmlSha256: native.nativeComposedIdmlSha256,
    documentFingerprint: scope.documentFingerprint,
    targetStoryId: native.nativeStoryId,
    expectedVersion: descriptor.expectedVersion,
    planVersion: descriptor.expectedVersion,
    outputScope,
    nativePublishScope: {
      producer: native.nativeProducer,
      nativeAuthorityContract,
      compositionId: native.nativeCompositionId,
      sourceDocxSha256: native.nativeSourceDocxSha256,
      composedIdmlSha256: native.nativeComposedIdmlSha256,
      runId: resolved.productionRunId,
      ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
      pdfExportPreset: native.nativePdfExportPreset,
    },
    state: 'job_admitted' as const,
  };
  return { approval, admissionClaim };
}

function verifyResolvedScopeFreshness(
  ctx: Pick<ServerRouteContext, 'repository' | 'executionAuthorityRoot'>,
  executionScope: unknown,
  descriptor: DispatchSnapshotDescriptor,
  resolved: ResolvedExecutionDescriptor,
): void {
  const compCanonical = canonicalizeUtf8NfcJson(resolved.native.nativeComposition, { isProxy: nodeTypes.isProxy });
  const liveCanonical = canonicalizeUtf8NfcJson(ctx.repository.getIssueComposition(descriptor.compositionId), {
    isProxy: nodeTypes.isProxy,
  });
  if (compCanonical !== liveCanonical) throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');

  const sourceBytes = ctx.repository.getFileBuffer(descriptor.fileId);
  if (!sourceBytes || sha256Buf(sourceBytes) !== resolved.scope.sourceSha256) {
    throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
  }
  const projected = canonicalizeUtf8NfcJson(executionProjection(ctx.executionAuthorityRoot, resolved), {
    isProxy: nodeTypes.isProxy,
  });
  if (projected !== canonicalizeUtf8NfcJson(executionScope, { isProxy: nodeTypes.isProxy })) {
    throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
  }
}

async function loadAndVerifyDispatchInputs(
  ctx: Pick<ServerRouteContext, 'repository' | 'artifactStore'>,
  resolved: ResolvedExecutionDescriptor,
): Promise<{ docx: Buffer; composed: Buffer }> {
  const { operation, native } = resolved;
  const article = native.nativeComposition.articles.find((a) => a.articleId === operation.sourceArticleId);
  const docx = article && ctx.repository.getFileBuffer(article.docxFileId);
  const composed = await ctx.artifactStore.read(native.nativeComposition.derivativeArtifactId!);
  if (!docx || sha256Buf(docx) !== native.nativeSourceDocxSha256) {
    throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
  }
  if (sha256Buf(composed) !== native.nativeComposedIdmlSha256) {
    throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
  }
  const editorialQc = await ctx.artifactStore.read(native.nativeComposition.qcArtifactId!);
  await editorialDelivery(ctx.repository, native.nativeComposition, editorialQc, composed);
  return { docx, composed };
}

function buildNativePublishingRequest(params: {
  resolved: ResolvedExecutionDescriptor;
  admissionJobId: string;
  docxPath: string;
  composedIdmlPath: string;
  workspaceRoot: string;
  approval: ReturnType<typeof buildApprovalAndClaim>['approval'];
  admissionClaim: AdmissionClaimBinding;
  claimJson: string;
  issueTextChecks: NonNullable<NativePublishingRequest['issueTextChecks']>;
}): NativePublishingRequest {
  const {
    resolved,
    admissionJobId,
    docxPath,
    composedIdmlPath,
    workspaceRoot,
    approval,
    admissionClaim,
    claimJson,
    issueTextChecks,
  } = params;
  const { descriptor, scope, operation, native, semanticContext, overflowLayout } = resolved;
  return {
    issueTextChecks,
    ...(descriptor.trackingConsent ? { trackingConsent: descriptor.trackingConsent } : {}),
    ...(resolved.issueImages ? { issueImages: resolved.issueImages } : {}),
    jobId: admissionJobId,
    docxPath,
    composedIdmlPath,
    targetStoryId: native.nativeStoryId,
    semanticContext,
    expectedVersion: descriptor.expectedVersion,
    currentPlanVersion: descriptor.expectedVersion,
    expectedDocumentFingerprint: scope.documentFingerprint,
    approvedOperationId: operation.operationId,
    ...(overflowLayout ? { overflowLayout } : {}),
    approval,
    admissionClaim,
    options: {
      runId: resolved.productionRunId,
      workspaceRoot,
      pdfExportPreset: native.nativePdfExportPreset,
      admissionClaimVerifier: (claim) => {
        if (canonicalizeUtf8NfcJson(claim, { isProxy: nodeTypes.isProxy }) !== claimJson) {
          throw new Error('EXECUTION_AUTHORITY_CLAIM_MISMATCH');
        }
      },
      // Dispatch and terminal transitions are recorded by the coordinator.
      jobLifecycleHooks: {
        onBeforeDispatch: async () => {
          throw new Error('EXECUTION_AUTHORITY_COORDINATOR_REQUIRED');
        },
        onSucceeded: () => {},
        onFailed: () => {},
        onUnknownOutcome: () => {},
      },
    },
  };
}

export async function executeAuthorityRun(
  ctx: ServerRouteContext,
  authority: Parameters<Parameters<typeof import('../../src/server/execution-authority-routes.ts').registerExecutionAuthorityRoutes>[1]['execute']>[0],
  input: Parameters<Parameters<typeof import('../../src/server/execution-authority-routes.ts').registerExecutionAuthorityRoutes>[1]['execute']>[1],
  productionFailures: Map<string, string | MeasuredOverflow>,
) {
  const { repository, executionAuthorityRoot, approvalHmacKey, writerFenceToken } = ctx;
  // The coordinator owns the durable reservation and terminal outcome. No
  // legacy job admission or caller supplied native request is accepted.
  if (!approvalHmacKey) {
    throw new Error('EXECUTION_AUTHORITY_NATIVE_KEY_UNAVAILABLE');
  }
  if (!writerFenceToken) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  }
  const fencePolicy = { mode: 'fenced', token: writerFenceToken } as const;
  const verifyApproval: VerifyNativePublishingApproval = (...args) =>
    verifyNativePublishingApprovalWithKey(...args, approvalHmacKey);

  const worker = createCoordinatedNativeWorker<ExecutionProjection>({
    trustedDataRoot: executionAuthorityRoot,
    onDelivery: (receipt) => recordNativeDelivery(executionAuthorityRoot, approvalHmacKey, receipt, fencePolicy),
    verifyApproval,
    resolveRequest: async (execution) => {
      const descriptor = execution.scope.descriptor;
      const assertFresh = createExecutionDispatchFence(() => captureDispatchSnapshot(ctx, descriptor));
      const resolved = await resolveExecutionDescriptor(ctx, descriptor);
      assertFresh();
      verifyResolvedScopeFreshness(ctx, execution.scope, descriptor, resolved);

      const admission = authority.getAdmission(execution.runId, execution.actorId, execution.admissionId);
      if (admission.state !== 'reserved') throw new Error('EXECUTION_AUTHORITY_INVALID_STATE');

      const { docx, composed } = await loadAndVerifyDispatchInputs(ctx, resolved);
      assertFresh();

      const workspaceRoot = realpathSync(executionAuthorityRoot);
      const [docxPath, composedIdmlPath] = await Promise.all([
        materializeExecutionInput(workspaceRoot, docx, resolved.native.nativeSourceDocxSha256, 'docx', { fencePolicy }),
        materializeExecutionInput(workspaceRoot, composed, resolved.native.nativeComposedIdmlSha256, 'idml', { fencePolicy }),
      ]);
      const outputScope = path.join(workspaceRoot, '.local', 'artifacts', 'publishing', resolved.productionRunId);
      const { approval, admissionClaim } = buildApprovalAndClaim({
        resolved,
        execution,
        admission,
        outputScope,
        approvalHmacKey,
      });
      const claimJson = canonicalizeUtf8NfcJson(admissionClaim, { isProxy: nodeTypes.isProxy });
      const issueTextChecks = await buildIssueTextChecks(repository, resolved.native);
      const request = buildNativePublishingRequest({
        resolved,
        admissionJobId: admission.jobId,
        docxPath,
        composedIdmlPath,
        workspaceRoot,
        approval,
        admissionClaim,
        claimJson,
        issueTextChecks,
      });
      assertFresh();
      return {
        request,
        assertFresh,
        binding: {
          runId: execution.runId,
          actorId: execution.actorId,
          admissionId: execution.admissionId,
          reservationId: execution.reservationId,
          scopeDigest: execution.scopeDigest,
          jobId: admission.jobId,
        },
      };
    },
  });

  const port = {
    ...authority,
    getRun: (runId: string, actorId: string) => {
      const run = authority.getRun(runId, actorId);
      // The worker re-resolves and compares this persisted projection before use.
      return { ...run, scope: run.scope as ExecutionProjection };
    },
  };
  try {
    return await new ExecutionCoordinator(port, worker).execute(input);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (typeof code === 'string' && SAFE_FAILURE_CODES.includes(code)) {
      if (productionFailures.size >= 128) productionFailures.delete(productionFailures.keys().next().value!);
      productionFailures.set(input.runId, error instanceof MeasuredOverflow ? error : code);
    }
    throw error;
  }
}
