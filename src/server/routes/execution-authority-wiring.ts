import crypto from 'node:crypto';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import { realpathSync, statSync } from 'node:fs';
import type express from 'express';
import { z } from 'zod';
import {
  CanonicalizationError,
  EditOperationSchema,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  buildResolvedTargetProjection,
  canonicalizeIssueCompositionProposal,
  canonicalizeUtf8NfcJson,
  isIssueCompositionRecordComplete,
  validateStoryTarget,
} from '../../../packages/contracts/src/index.ts';
import { validateOverflowLayoutBinding } from '../../../packages/idml-core/src/index.ts';
import {
  signNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
  type AdmissionClaimBinding,
  type NativePublishingRequest,
  type VerifyNativePublishingApproval,
} from '../../../packages/native-bridge/src/index.ts';
import { computeTargetSafetyFacts, sha256Utf8NfcJson } from '../approval-claim-journal.ts';
import type { ApprovalScope } from '../approval-store.ts';
import type { LocalArtifactStore } from '../artifact-store.ts';
import { createCoordinatedNativeWorker } from '../coordinated-native-worker.ts';
import { createCoordinatedRecoveryReceipts } from '../coordinated-recovery-verifier.ts';
import { registerExecutionAuthorityRoutes } from '../execution-authority-routes.ts';
import { openExecutionAuthority } from '../execution-authority-store.ts';
import { ExecutionCoordinator } from '../execution-coordinator.ts';
import { createExecutionDispatchFence } from '../execution-dispatch-fence.ts';
import { materializeExecutionInput } from '../execution-input-materializer.ts';
import type { IssueCompositionService } from '../issue-composition-service.ts';
import type { LocalPairing } from '../local-pairing.ts';
import { resolveOverflowSafeProfile } from '../overflow-composition-profile.ts';
import type { ProjectRepository } from '../repository.ts';
import type { WriterFenceToken } from '../writer-authority.ts';
import {
  getCookie,
  getOperationContext,
  mutatingOperationCapabilities,
  type LoopbackRequestGuards,
  type WriterRouteControls,
} from './shared.ts';

export interface ExecutionAuthorityWiringDependencies {
  repository: ProjectRepository;
  artifactStore: LocalArtifactStore;
  issueCompositionService: IssueCompositionService;
  localPairing: LocalPairing;
  approvalHmacKey: string | undefined;
  executionAuthorityRoot: string;
  guards: LoopbackRequestGuards;
  writerControls: WriterRouteControls;
  writerFenceToken?: WriterFenceToken;
  now?: () => number;
}

export function createScopeResolvers(deps: Pick<
  ExecutionAuthorityWiringDependencies,
  'repository' | 'artifactStore' | 'issueCompositionService' | 'writerControls'
>) {
  const { repository, artifactStore, issueCompositionService, writerControls } = deps;
  const { assertWritable } = writerControls;

  const ensureSourceArtifactForFile = async (
    file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
  ) => {
    const existing = (await artifactStore.list()).find(
      (item) => item.kind === 'source' && item.projectId === file.projectId && item.sha256 === file.sha256,
    );
    if (existing) return existing;
    const bytes = repository.getFileBuffer(file.fileId);
    if (!bytes) throw new Error('SOURCE_ARTIFACT_NOT_FOUND');
    assertWritable();
    const created = await artifactStore.putSource({ projectId: file.projectId, bytes });
    if (created.sha256 !== file.sha256) throw new Error('SOURCE_ARTIFACT_IDENTITY_MISMATCH');
    return created;
  };

  const resolveNativePublishingScope = async (compositionId: unknown, operationValue: unknown, runId: unknown) => {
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
  };

  const buildApprovalScope = (
    fileId: string,
    planId: string,
    expectedVersion: number,
    effectiveOperation: ReturnType<typeof EditOperationSchema.parse>,
    admissionBinding?: { sourceArtifactId: string },
    nativePublish = false,
    nativeScope?: Awaited<ReturnType<typeof resolveNativePublishingScope>>,
  ): {
    scope: ApprovalScope;
    report: NonNullable<ReturnType<ProjectRepository['getIdmlReport']>>;
    plan: NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
    file: NonNullable<ReturnType<ProjectRepository['getFile']>>;
  } => {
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
  };

  return {
    ensureSourceArtifactForFile,
    resolveNativePublishingScope,
    buildApprovalScope,
  };
}

export type ScopeResolvers = ReturnType<typeof createScopeResolvers>;

export function registerExecutionAuthorityWiring(
  app: express.Express,
  deps: ExecutionAuthorityWiringDependencies
): ScopeResolvers {
  const { repository, artifactStore, localPairing, approvalHmacKey, executionAuthorityRoot } = deps;
  const resolvers = createScopeResolvers(deps);
  const { resolveNativePublishingScope, buildApprovalScope } = resolvers;

  // The HTTP request names application objects only. All hashes, paths, actor
  // identities and native approval material are resolved by the server.
  const executionDescriptorSchema = z.strictObject({
    compositionId: z.string().min(1).max(200),
    fileId: z.string().min(1).max(200),
    planId: z.string().min(1).max(200),
    expectedVersion: z.number().int().positive(),
    operation: EditOperationSchema,
    // Preserve the producer's JSON bytes because its digest uses JSON.stringify.
    overflowLayoutJson: z.string().max(800_000).optional(),
  });

  async function resolveExecutionDescriptor(value: unknown) {
    try {
      canonicalizeUtf8NfcJson(value, { isProxy: nodeTypes.isProxy });
    } catch (error) {
      if (error instanceof CanonicalizationError) {
        throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
      }
      throw error;
    }
    const parsed = executionDescriptorSchema.parse(value);
    // The server derives the stable production identity; callers cannot mint
    // another run for the same composition, source article and target story.
    let productionRunId: string;
    try {
      productionRunId = 'r59-' + sha256Utf8NfcJson([
        parsed.compositionId, parsed.operation.sourceArticleId ?? null, parsed.operation.target.storyId ?? null,
      ]);
    } catch (error) {
      if (error instanceof CanonicalizationError) {
        throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
      }
      throw error;
    }
    const descriptor = parsed;
    const operation = { ...descriptor.operation, requiresApproval: true };
    if (operation.operation !== 'replace_story_content' || !operation.target.storyId) {
      throw new Error('EXECUTION_AUTHORITY_UNSUPPORTED_OPERATION');
    }
    const native = await resolveNativePublishingScope(descriptor.compositionId, operation, productionRunId);
    let overflowLayout: ReturnType<typeof validateOverflowLayoutBinding>['layout'] | undefined;
    if (native.nativeProducer === 'overflow-safe-v1') {
      const binding = native.nativeComposition.producerBinding;
      const json = descriptor.overflowLayoutJson;
      if (!binding || !json || crypto.createHash('sha256').update(json, 'utf8').digest('hex') !== binding.overflowLayoutSha256) {
        throw new Error('EXECUTION_AUTHORITY_OVERFLOW_LAYOUT_MISMATCH');
      }
      const validated = validateOverflowLayoutBinding(JSON.parse(json), {
        expectedStoryId: native.nativeStoryId,
        expectedSourceTextHash: binding.sourceTextHash,
        expectedPlanRevision: descriptor.expectedVersion,
        expectedSourceDocumentSha256: native.nativeComposition.idmlSourceSha256,
        expectedFrameAssignmentsHash: binding.frameAssignmentsHash,
      });
      if (validated.binding.typographyHash !== binding.typographyHash ||
          canonicalizeUtf8NfcJson(validated.binding.orderedFrameIds, { isProxy: nodeTypes.isProxy }) !==
            canonicalizeUtf8NfcJson(binding.orderedFrameIds, { isProxy: nodeTypes.isProxy }) ||
          validated.layout.totalPagesUsed !== binding.totalPagesUsed ||
          validated.layout.totalFramesUsed !== binding.totalFramesUsed) {
        throw new Error('EXECUTION_AUTHORITY_OVERFLOW_BINDING_MISMATCH');
      }
      overflowLayout = validated.layout;
    } else if (descriptor.overflowLayoutJson !== undefined) {
      throw new Error('EXECUTION_AUTHORITY_UNEXPECTED_OVERFLOW_LAYOUT');
    }
    const file = repository.getFile(descriptor.fileId);
    if (!file || file.kind !== 'idml' || native.nativeComposition.idmlSourceFileId !== file.fileId ||
        native.nativeComposition.projectId !== file.projectId || native.nativeComposition.planId !== descriptor.planId ||
        native.nativeComposition.planVersion !== descriptor.expectedVersion || native.nativeStoryId !== operation.target.storyId) {
      throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
    }
    const matches = (await artifactStore.list()).filter(a => a.kind === 'source' && a.projectId === file.projectId && a.sha256 === file.sha256);
    if (matches.length !== 1) throw new Error('EXECUTION_AUTHORITY_SOURCE_AMBIGUOUS');
    const sourceArtifact = matches[0]!;
    const { scope, report } = (() => {
      try {
        const built = buildApprovalScope(file.fileId, descriptor.planId, descriptor.expectedVersion,
          operation, { sourceArtifactId: sourceArtifact.artifactId }, true, native);
        canonicalizeUtf8NfcJson(built.scope, { isProxy: nodeTypes.isProxy });
        return built;
      } catch (error) {
        if (error instanceof CanonicalizationError) {
          throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
        }
        throw error;
      }
    })();
    const archetypes = repository.getProjectArchetypes(file.projectId);
    const semanticContext = getOperationContext(report, file.sha256,
      new Set(archetypes.map(a => a.archetypeId)), new Set());
    validateStoryTarget({ ...operation, requiresApproval: false }, semanticContext);
    // Persist only JSON data; the same projection is recomputed before dispatch.
    return { descriptor, productionRunId, scope, operation, native, semanticContext, sourceArtifact, overflowLayout };
  }

  function executionWorkspaceIdentity() {
    const root = realpathSync(executionAuthorityRoot);
    const stat = statSync(root, { bigint: true });
    return crypto.createHash('sha256').update(JSON.stringify([root, String(stat.dev), String(stat.ino)])).digest('hex');
  }

  function executionProjection(resolved: Awaited<ReturnType<typeof resolveExecutionDescriptor>>) {
    return { productionRunId: resolved.productionRunId, workspaceIdentity: executionWorkspaceIdentity(),
      descriptor: resolved.descriptor, approvalScope: resolved.scope };
  }

  registerExecutionAuthorityRoutes(app, {
    authenticate: (req) => deps.guards.isSameOriginLoopbackBrowserRequest(req)
      ? localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId ?? null : null,
    wrapRoute: deps.writerControls.wrapWriterRoute,
    assertWritable: deps.writerControls.assertWritable,
    resolveScope: async (value) => executionProjection(await resolveExecutionDescriptor(value)),
    openAuthority: () => {
      const receipts = approvalHmacKey ? createCoordinatedRecoveryReceipts({
        directory: path.join(executionAuthorityRoot, 'recovery-receipts'), key: Buffer.from(approvalHmacKey, 'utf8'),
        ...(deps.now ? { now: deps.now } : {}),
      }) : undefined;
      return openExecutionAuthority({ dataRoot: executionAuthorityRoot,
        ...(receipts ? { recoveryVerifier: receipts.verifier, preIntentVerifier: receipts.preIntentVerifier } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.writerFenceToken ? { fenceToken: deps.writerFenceToken } : {}),
      });
    },
    execute: async (authority, input) => {
      // The coordinator owns the durable reservation and terminal outcome. No
      // legacy job admission or caller supplied native request is accepted.
      if (!approvalHmacKey) {
        throw new Error('EXECUTION_AUTHORITY_NATIVE_KEY_UNAVAILABLE');
      }
      const verifyApproval: VerifyNativePublishingApproval = (
        approval,
        request,
        sourceDocxSha256,
        templateInddSha256,
        outputScope,
        approvedPdfExportPreset,
        composedIdmlSha256,
      ) => verifyNativePublishingApprovalWithKey(
        approval,
        request,
        sourceDocxSha256,
        templateInddSha256,
        outputScope,
        approvedPdfExportPreset,
        composedIdmlSha256,
        approvalHmacKey,
      );
      const worker = createCoordinatedNativeWorker<ReturnType<typeof executionProjection>>({
        trustedDataRoot: executionAuthorityRoot,
        verifyApproval,
        resolveRequest: async (execution) => {
          // Capture before any asynchronous resolver work. Repository records
          // are application-owned and changed cooperatively on this JS thread.
          // Artifact bytes are independently verified by the store and the
          // materializer. The admitted source artifact identity is in scope.
          const descriptor = execution.scope.descriptor;
          const assertFresh = createExecutionDispatchFence(() => {
            const composition = repository.getIssueComposition(descriptor.compositionId);
            const complete = isIssueCompositionRecordComplete(composition) ? composition : undefined;
            const workspace = composition && repository.getWorkspaceSnapshot(composition.projectId);
            const fileIds = [...new Set([
              descriptor.fileId,
              ...(complete ? [complete.idmlSourceFileId, ...complete.articles.map(a => a.docxFileId)] : []),
            ])];
            const articleIds = [...new Set([
              ...(descriptor.operation.sourceArticleId ? [descriptor.operation.sourceArticleId] : []),
              ...(complete?.articles.map(a => a.articleId) ?? []),
            ])];
            const hashBytes = (bytes: Buffer | undefined) => bytes
              ? crypto.createHash('sha256').update(bytes).digest('hex') : null;
            return {
              workspaceIdentity: executionWorkspaceIdentity(),
              composition: composition ?? null,
              plan: repository.getIssuePlan(descriptor.planId) ?? null,
              report: repository.getIdmlReport(descriptor.fileId) ?? null,
              files: fileIds.map(id => ({ id, record: repository.getFile(id) ?? null,
                bytesSha256: hashBytes(repository.getFileBuffer(id)) })),
              articles: articleIds.map(id => ({ id, record: repository.getArticle(id) ?? null })),
              project: workspace?.project ?? null,
              designProfile: workspace?.designProfile ?? null,
            };
          });
          const resolved = await resolveExecutionDescriptor(descriptor);
          assertFresh();
          // An async resolver may have observed an intermediate record even
          // when the final snapshot has returned to its original value.
          if (canonicalizeUtf8NfcJson(resolved.native.nativeComposition, { isProxy: nodeTypes.isProxy }) !==
              canonicalizeUtf8NfcJson(repository.getIssueComposition(descriptor.compositionId), { isProxy: nodeTypes.isProxy })) {
            throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
          }
          const sourceBytes = repository.getFileBuffer(descriptor.fileId);
          if (!sourceBytes || crypto.createHash('sha256').update(sourceBytes).digest('hex') !== resolved.scope.sourceSha256) {
            throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
          }
          if (canonicalizeUtf8NfcJson(executionProjection(resolved), { isProxy: nodeTypes.isProxy }) !==
              canonicalizeUtf8NfcJson(execution.scope, { isProxy: nodeTypes.isProxy })) {
            throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
          }
          const admission = authority.getAdmission(execution.runId, execution.actorId, execution.admissionId);
          if (admission.state !== 'reserved') throw new Error('EXECUTION_AUTHORITY_INVALID_STATE');
          const { scope, operation, native, semanticContext, overflowLayout } = resolved;
          const article = native.nativeComposition.articles.find(a => a.articleId === operation.sourceArticleId);
          const docx = article && repository.getFileBuffer(article.docxFileId);
          const composed = await artifactStore.read(native.nativeComposition.derivativeArtifactId!);
          if (!docx || crypto.createHash('sha256').update(docx).digest('hex') !== native.nativeSourceDocxSha256 ||
              crypto.createHash('sha256').update(composed).digest('hex') !== native.nativeComposedIdmlSha256) {
            throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
          }
          const workspaceRoot = realpathSync(executionAuthorityRoot);
          const [docxPath, composedIdmlPath] = await Promise.all([
            materializeExecutionInput(workspaceRoot, docx, native.nativeSourceDocxSha256, 'docx'),
            materializeExecutionInput(workspaceRoot, composed, native.nativeComposedIdmlSha256, 'idml'),
          ]);
          const outputScope = path.join(workspaceRoot, '.local', 'artifacts', 'publishing', resolved.productionRunId);
          const nativeAuthorityContract = {
            contractId: NATIVE_AUTHORITY_CONTRACT_ID,
            contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
            schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
          };
          const approval = signNativePublishingApproval({
            jobId: admission.jobId, actorId: execution.actorId, operationId: operation.operationId,
            operation: 'native-publish', sourceDocxSha256: native.nativeSourceDocxSha256,
            sourceIdmlSha256: scope.sourceSha256, templateInddSha256: null,
            composedIdmlSha256: native.nativeComposedIdmlSha256, documentFingerprint: scope.documentFingerprint,
            targetStoryId: native.nativeStoryId, expectedVersion: descriptor.expectedVersion,
            planVersion: descriptor.expectedVersion, outputScope, pdfExportPreset: native.nativePdfExportPreset,
            nativeAuthorityContract, producer: native.nativeProducer,
            ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
            approvedAt: new Date(admission.issuedAt).toISOString(), expiresAt: new Date(admission.expiresAt).toISOString(),
          }, approvalHmacKey);
          const admissionClaim: AdmissionClaimBinding = {
            claimId: execution.admissionId, jobId: admission.jobId, approvalId: admission.approvalId,
            actorId: execution.actorId, operationId: operation.operationId,
            requestDigest: admission.requestDigest, bindingDigest: execution.scopeDigest,
            operationDigest: scope.operationDigest, resolvedTargetDigest: scope.resolvedTargetDigest!,
            sourceArtifactId: resolved.sourceArtifact.artifactId, sourceSha256: scope.sourceSha256,
            sourceDocxSha256: native.nativeSourceDocxSha256, composedIdmlSha256: native.nativeComposedIdmlSha256,
            documentFingerprint: scope.documentFingerprint, targetStoryId: native.nativeStoryId,
            expectedVersion: descriptor.expectedVersion, planVersion: descriptor.expectedVersion, outputScope,
            nativePublishScope: { producer: native.nativeProducer, nativeAuthorityContract,
              compositionId: native.nativeCompositionId, sourceDocxSha256: native.nativeSourceDocxSha256,
              composedIdmlSha256: native.nativeComposedIdmlSha256, runId: resolved.productionRunId,
              ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
              pdfExportPreset: native.nativePdfExportPreset },
            state: 'job_admitted' as const,
          };
          const claimJson = canonicalizeUtf8NfcJson(admissionClaim, { isProxy: nodeTypes.isProxy });
          const request: NativePublishingRequest = {
            jobId: admission.jobId, docxPath, composedIdmlPath, targetStoryId: native.nativeStoryId,
            semanticContext, expectedVersion: descriptor.expectedVersion, currentPlanVersion: descriptor.expectedVersion,
            expectedDocumentFingerprint: scope.documentFingerprint, approvedOperationId: operation.operationId,
            ...(overflowLayout ? { overflowLayout } : {}),
            approval, admissionClaim,
            options: {
              runId: resolved.productionRunId, workspaceRoot, pdfExportPreset: native.nativePdfExportPreset,
              admissionClaimVerifier: (claim) => {
                if (canonicalizeUtf8NfcJson(claim, { isProxy: nodeTypes.isProxy }) !== claimJson) {
                  throw new Error('EXECUTION_AUTHORITY_CLAIM_MISMATCH');
                }
              },
              // Dispatch and terminal transitions are recorded by the coordinator.
              jobLifecycleHooks: {
                onBeforeDispatch: async () => { throw new Error('EXECUTION_AUTHORITY_COORDINATOR_REQUIRED'); },
                onSucceeded: () => {}, onFailed: () => {}, onUnknownOutcome: () => {},
              },
            },
          };
          assertFresh();
          return { request, assertFresh, binding: { runId: execution.runId, actorId: execution.actorId,
            admissionId: execution.admissionId, reservationId: execution.reservationId,
            scopeDigest: execution.scopeDigest, jobId: admission.jobId } };
        },
      });
      const port = {
        ...authority,
        getRun: (runId: string, actorId: string) => {
          const run = authority.getRun(runId, actorId);
          // The worker re-resolves and compares this persisted projection before use.
          return { ...run, scope: run.scope as ReturnType<typeof executionProjection> };
        },
      };
      return new ExecutionCoordinator(port, worker).execute(input);
    },
    ...(deps.now ? { now: deps.now } : {}),
  });

  return resolvers;
}
