import crypto from 'node:crypto';
import path from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { types as nodeTypes } from 'node:util';
import type express from 'express';
import { z } from 'zod';
import {
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
} from '../../../packages/contracts/src/approval.ts';
import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/composition.ts';
import { EditOperationSchema, validateStoryTarget } from '../../../packages/contracts/src/native-authority.ts';
import { validateOverflowLayoutBinding } from '../../../packages/idml-core/src/index.ts';
import {
  signNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
  type AdmissionClaimBinding,
  type NativePublishingRequest,
  type VerifyNativePublishingApproval,
} from '../../../packages/native-bridge/src/index.ts';
import { sha256Utf8NfcJson } from '../approval-claim-journal.ts';
import { openExecutionAuthority } from '../execution-authority-store.ts';
import { registerExecutionAuthorityRoutes } from '../execution-authority-routes.ts';
import { ExecutionCoordinator } from '../execution-coordinator.ts';
import { createCoordinatedNativeWorker } from '../coordinated-native-worker.ts';
import { materializeExecutionInput } from '../execution-input-materializer.ts';
import { createExecutionDispatchFence } from '../execution-dispatch-fence.ts';
import { createCoordinatedRecoveryReceipts } from '../coordinated-recovery-verifier.ts';
import type { OperationAdmissionService } from './operation-admission-service.ts';
import {
  getCookie,
  getOperationContext,
  type ServerRuntimeContext,
} from './server-context.ts';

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

export class ExecutionAuthorityFacade {
  private readonly ctx: ServerRuntimeContext;
  private readonly operationAdmission: OperationAdmissionService;
  private readonly executionAuthorityRoot: string;

  constructor(ctx: ServerRuntimeContext, operationAdmission: OperationAdmissionService) {
    this.ctx = ctx;
    this.operationAdmission = operationAdmission;
    this.executionAuthorityRoot = path.resolve(
      ctx.options.executionAuthorityRoot ?? path.join(ctx.dataRoot, 'execution-authority-v1'),
    );
  }

  private executionWorkspaceIdentity(): string {
    const root = realpathSync(this.executionAuthorityRoot);
    const stat = statSync(root, { bigint: true });
    return crypto.createHash('sha256').update(JSON.stringify([root, String(stat.dev), String(stat.ino)])).digest('hex');
  }

  async resolveExecutionDescriptor(value: unknown) {
    const { repository, artifactStore } = this.ctx;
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
    const native = await this.operationAdmission.resolveNativePublishingScope(descriptor.compositionId, operation, productionRunId);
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
    const matches = (await artifactStore.list()).filter(
      (a) => a.kind === 'source' && a.projectId === file.projectId && a.sha256 === file.sha256,
    );
    if (matches.length !== 1) throw new Error('EXECUTION_AUTHORITY_SOURCE_AMBIGUOUS');
    const sourceArtifact = matches[0]!;
    const { scope, report } = (() => {
      try {
        const built = this.operationAdmission.buildApprovalScope(
          file.fileId,
          descriptor.planId,
          descriptor.expectedVersion,
          operation,
          { sourceArtifactId: sourceArtifact.artifactId },
          true,
          native,
        );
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
    const semanticContext = getOperationContext(
      report,
      file.sha256,
      new Set(archetypes.map((a) => a.archetypeId)),
      new Set(),
    );
    validateStoryTarget({ ...operation, requiresApproval: false }, semanticContext);
    // Persist only JSON data; the same projection is recomputed before dispatch.
    return { descriptor, productionRunId, scope, operation, native, semanticContext, sourceArtifact, overflowLayout };
  }

  private executionProjection(resolved: Awaited<ReturnType<ExecutionAuthorityFacade['resolveExecutionDescriptor']>>) {
    return {
      productionRunId: resolved.productionRunId,
      workspaceIdentity: this.executionWorkspaceIdentity(),
      descriptor: resolved.descriptor,
      approvalScope: resolved.scope,
    };
  }

  openAuthority() {
    const { approvalHmacKey, options, writerFenceToken } = this.ctx;
    const receipts = approvalHmacKey ? createCoordinatedRecoveryReceipts({
      directory: path.join(this.executionAuthorityRoot, 'recovery-receipts'),
      key: Buffer.from(approvalHmacKey, 'utf8'),
      ...(options.now ? { now: options.now } : {}),
    }) : undefined;
    return openExecutionAuthority({
      dataRoot: this.executionAuthorityRoot,
      ...(receipts ? { recoveryVerifier: receipts.verifier, preIntentVerifier: receipts.preIntentVerifier } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
    });
  }

  async execute(
    authority: ReturnType<typeof openExecutionAuthority>,
    input: { runId: string; actorId: string; admissionId: string },
  ) {
    const { approvalHmacKey, repository, artifactStore } = this.ctx;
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
    const worker = createCoordinatedNativeWorker<ReturnType<ExecutionAuthorityFacade['executionProjection']>>({
      trustedDataRoot: this.executionAuthorityRoot,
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
            ...(complete ? [complete.idmlSourceFileId, ...complete.articles.map((a) => a.docxFileId)] : []),
          ])];
          const articleIds = [...new Set([
            ...(descriptor.operation.sourceArticleId ? [descriptor.operation.sourceArticleId] : []),
            ...(complete?.articles.map((a) => a.articleId) ?? []),
          ])];
          const hashBytes = (bytes: Buffer | undefined) => bytes
            ? crypto.createHash('sha256').update(bytes).digest('hex')
            : null;
          return {
            workspaceIdentity: this.executionWorkspaceIdentity(),
            composition: composition ?? null,
            plan: repository.getIssuePlan(descriptor.planId) ?? null,
            report: repository.getIdmlReport(descriptor.fileId) ?? null,
            files: fileIds.map((id) => ({
              id,
              record: repository.getFile(id) ?? null,
              bytesSha256: hashBytes(repository.getFileBuffer(id)),
            })),
            articles: articleIds.map((id) => ({ id, record: repository.getArticle(id) ?? null })),
            project: workspace?.project ?? null,
            designProfile: workspace?.designProfile ?? null,
          };
        });
        const resolved = await this.resolveExecutionDescriptor(descriptor);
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
        if (canonicalizeUtf8NfcJson(this.executionProjection(resolved), { isProxy: nodeTypes.isProxy }) !==
            canonicalizeUtf8NfcJson(execution.scope, { isProxy: nodeTypes.isProxy })) {
          throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
        }
        const admission = authority.getAdmission(execution.runId, execution.actorId, execution.admissionId);
        if (admission.state !== 'reserved') throw new Error('EXECUTION_AUTHORITY_INVALID_STATE');
        const { scope, operation, native, semanticContext, overflowLayout } = resolved;
        const article = native.nativeComposition.articles.find((a) => a.articleId === operation.sourceArticleId);
        const docx = article && repository.getFileBuffer(article.docxFileId);
        const composed = await artifactStore.read(native.nativeComposition.derivativeArtifactId!);
        if (!docx || crypto.createHash('sha256').update(docx).digest('hex') !== native.nativeSourceDocxSha256 ||
            crypto.createHash('sha256').update(composed).digest('hex') !== native.nativeComposedIdmlSha256) {
          throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
        }
        const workspaceRoot = realpathSync(this.executionAuthorityRoot);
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
        }, approvalHmacKey);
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
        const claimJson = canonicalizeUtf8NfcJson(admissionClaim, { isProxy: nodeTypes.isProxy });
        const request: NativePublishingRequest = {
          jobId: admission.jobId,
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
              onBeforeDispatch: async () => { throw new Error('EXECUTION_AUTHORITY_COORDINATOR_REQUIRED'); },
              onSucceeded: () => {},
              onFailed: () => {},
              onUnknownOutcome: () => {},
            },
          },
        };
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
        return { ...run, scope: run.scope as ReturnType<ExecutionAuthorityFacade['executionProjection']> };
      },
    };
    return new ExecutionCoordinator(port, worker).execute(input);
  }

  registerRoutes(app: express.Express): void {
    const { assertWritable, wrapWriterRoute, localPairing, options, isSameOriginLoopbackBrowserRequest } = this.ctx;
    registerExecutionAuthorityRoutes(app, {
      authenticate: (req) => isSameOriginLoopbackBrowserRequest(req)
        ? localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId ?? null
        : null,
      wrapRoute: wrapWriterRoute,
      assertWritable,
      resolveScope: async (value) => this.executionProjection(await this.resolveExecutionDescriptor(value)),
      openAuthority: () => this.openAuthority(),
      execute: (authority, input) => this.execute(authority, input),
      ...(options.now ? { now: options.now } : {}),
    });
  }
}
