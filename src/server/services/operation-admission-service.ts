import crypto from 'node:crypto';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  assertNoDuplicateRawJsonKeys,
  buildResolvedTargetProjection,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
} from '../../../packages/contracts/src/approval.ts';
import {
  canonicalizeIssueCompositionProposal,
  isIssueCompositionRecordComplete,
} from '../../../packages/contracts/src/composition.ts';
import { EditOperationSchema, validateStoryTarget } from '../../../packages/contracts/src/native-authority.ts';
import {
  signNativePublishingApproval,
  type NativePublishingApproval,
} from '../../../packages/native-bridge/src/index.ts';
import {
  admitApprovedNativeOperation,
  ApprovalAdmissionError,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from '../approval-claim-journal.ts';
import type { ApprovalScope } from '../approval-store.ts';
import type { LocalPairingIdentity } from '../local-pairing.ts';
import { IdempotencyConflictError } from '../native-job-store.ts';
import { resolveOverflowSafeProfile } from '../overflow-composition-profile.ts';
import { isProjectWriterAuthorityError } from '../writer-authority.ts';
import {
  getOperationContext,
  isMutatingOperation,
  mutatingOperationCapabilities,
  type ServerRuntimeContext,
} from './server-context.ts';

export interface OperationHttpResult {
  statusCode: number;
  body: Record<string, unknown>;
}

const ALLOWED_ADMISSION_BODY_KEYS = new Set([
  'contractId',
  'contractVersion',
  'schemaFingerprint',
  'projectId',
  'fileId',
  'planId',
  'expectedVersion',
  'approvalId',
  'idempotencyKey',
  'mode',
  'operation',
  'bindingDigest',
  'operationDigest',
  'resolvedTargetDigest',
  'sourceSha256',
  'sourceArtifactId',
  'documentFingerprint',
  'hostObservation',
  'allowSyntheticHostClaimPromotion',
  'nativePublish',
  'compositionId',
]);

export class OperationAdmissionService {
  private readonly ctx: ServerRuntimeContext;

  constructor(ctx: ServerRuntimeContext) {
    this.ctx = ctx;
  }

  async ensureSourceArtifactForFile(
    file: NonNullable<ReturnType<ServerRuntimeContext['repository']['getFile']>>,
  ) {
    const { artifactStore, repository } = this.ctx;
    const existing = (await artifactStore.list()).find(
      (item) => item.kind === 'source' && item.projectId === file.projectId && item.sha256 === file.sha256,
    );
    if (existing) return existing;
    const bytes = repository.getFileBuffer(file.fileId);
    if (!bytes) throw new Error('SOURCE_ARTIFACT_NOT_FOUND');
    this.ctx.assertWritable();
    const created = await artifactStore.putSource({ projectId: file.projectId, bytes });
    if (created.sha256 !== file.sha256) throw new Error('SOURCE_ARTIFACT_IDENTITY_MISMATCH');
    return created;
  }

  async resolveNativePublishingScope(compositionId: unknown, operationValue: unknown, runId: unknown) {
    const { repository, issueCompositionService, artifactStore } = this.ctx;
    if (typeof compositionId !== 'string') throw new Error('NATIVE_PUBLISH_COMPOSITION_REQUIRED');
    if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
      throw new Error('NATIVE_PUBLISH_RUN_ID_INVALID');
    }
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
      nativeProducerBindingSha256 = crypto
        .createHash('sha256')
        .update(canonicalizeIssueCompositionProposal(candidate.producerBinding), 'utf8')
        .digest('hex');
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

  buildApprovalScope(
    fileId: string,
    planId: string,
    expectedVersion: number,
    effectiveOperation: ReturnType<typeof EditOperationSchema.parse>,
    admissionBinding?: { sourceArtifactId: string },
    nativePublish = false,
    nativeScope?: Awaited<ReturnType<OperationAdmissionService['resolveNativePublishingScope']>>,
  ): {
    scope: ApprovalScope;
    report: NonNullable<ReturnType<ServerRuntimeContext['repository']['getIdmlReport']>>;
    plan: NonNullable<ReturnType<ServerRuntimeContext['repository']['getIssuePlan']>>;
    file: NonNullable<ReturnType<ServerRuntimeContext['repository']['getFile']>>;
  } {
    const { repository } = this.ctx;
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

  async createApproval(
    rawBody: unknown,
    rawBodyText: string | undefined,
    actorId: string,
  ): Promise<OperationHttpResult> {
    const { repository, approvalStore, options } = this.ctx;
    try {
      if (rawBodyText !== undefined) {
        assertNoDuplicateRawJsonKeys(rawBodyText);
      }
      if (rawBody !== undefined) {
        canonicalizeUtf8NfcJson(rawBody, { isProxy: nodeTypes.isProxy });
      }
      const body = (rawBody ?? {}) as Record<string, unknown>;
      const { fileId, operation, planId, expectedVersion, expiresInSeconds, nativePublish, compositionId, idempotencyKey } = body;
      if (nativePublish !== undefined && typeof nativePublish !== 'boolean') {
        return { statusCode: 400, body: { error: 'INVALID_NATIVE_PUBLISH_SCOPE' } };
      }
      if (nativePublish === true) {
        return { statusCode: 409, body: { error: 'EXECUTION_AUTHORITY_REQUIRED', nativeMutationEnabled: false } };
      }
      canonicalizeUtf8NfcJson(operation, { isProxy: nodeTypes.isProxy });
      canonicalizeUtf8NfcJson(
        {
          fileId: fileId ?? null,
          planId: planId ?? null,
          ...(compositionId !== undefined ? { compositionId } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        },
        { isProxy: nodeTypes.isProxy },
      );
      const parsedOperation = EditOperationSchema.parse(operation);
      if (!isMutatingOperation(parsedOperation.operation)) {
        return { statusCode: 400, body: { error: 'READ_ONLY_OPERATION_DOES_NOT_NEED_APPROVAL' } };
      }
      if (typeof planId !== 'string' || !Number.isSafeInteger(expectedVersion)) {
        return { statusCode: 400, body: { error: 'ISSUE_PLAN_VERSION_REQUIRED' } };
      }
      const targetFile = repository.getFile(String(fileId || ''));
      if (!targetFile || targetFile.kind !== 'idml') {
        throw new Error('IDML_DOCUMENT_NOT_FOUND');
      }
      const sourceArtifact = await this.ensureSourceArtifactForFile(targetFile);
      const effectiveOperation = { ...parsedOperation, requiresApproval: true };
      const { scope, report } = this.buildApprovalScope(
        String(fileId || ''),
        planId,
        expectedVersion as number,
        effectiveOperation,
        { sourceArtifactId: sourceArtifact.artifactId },
        false,
        undefined,
      );
      const archetypes = repository.getProjectArchetypes(targetFile.projectId);
      const semanticContext = getOperationContext(
        report,
        scope.sourceSha256,
        new Set(archetypes.map((archetype) => archetype.archetypeId)),
        new Set(),
      );
      // Approval recording follows a full preflight, but never executes a native mutation.
      validateStoryTarget({ ...effectiveOperation, requiresApproval: false }, semanticContext);
      const requestedTtl = Number(expiresInSeconds ?? 300);
      if (!Number.isInteger(requestedTtl) || requestedTtl < 1 || requestedTtl > 900) {
        return { statusCode: 400, body: { error: 'APPROVAL_TTL_OUT_OF_RANGE' } };
      }
      canonicalizeUtf8NfcJson(scope, { isProxy: nodeTypes.isProxy });
      this.ctx.assertWritable();
      const approval = await approvalStore.create(
        scope,
        actorId,
        new Date((options.now ?? Date.now)() + requestedTtl * 1000).toISOString(),
      );
      return {
        statusCode: 201,
        body: {
          approval,
          contractRef: {
            contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
            contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
            schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
          },
          nativeMutationEnabled: false,
        },
      };
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      if (error instanceof CanonicalizationError) {
        return {
          statusCode: 422,
          body: { error: error.code, detail: error.message, nativeMutationEnabled: false },
        };
      }
      return { statusCode: 422, body: { error: (error as Error).message, nativeMutationEnabled: false } };
    }
  }

  async revokeApproval(approvalId: string, actorId: string): Promise<OperationHttpResult> {
    try {
      this.ctx.assertWritable();
      const revoked = await this.ctx.approvalStore.revoke(approvalId, actorId);
      return { statusCode: 200, body: { approval: revoked, nativeMutationEnabled: false } };
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return { statusCode: 422, body: { error: (error as Error).message, nativeMutationEnabled: false } };
    }
  }

  async validateOperation(
    body: Record<string, unknown>,
    sessionIdentity: { actorId: string } | null,
  ): Promise<OperationHttpResult> {
    const { repository, approvalStore } = this.ctx;
    try {
      const { fileId, operation, planId, expectedVersion, approvalId, nativePublish, compositionId, idempotencyKey } = body;
      const file = repository.getFile(String(fileId || ''));
      const report = repository.getIdmlReport(String(fileId || ''));
      if (!file || file.kind !== 'idml' || !report) {
        return { statusCode: 404, body: { error: 'Hedef IDML denetim raporu bulunamadı.' } };
      }
      const parsedOp = EditOperationSchema.parse(operation);
      const requiresApproval = isMutatingOperation(parsedOp.operation) || parsedOp.requiresApproval;
      const semanticOperation = { ...parsedOp, requiresApproval: false };
      const archetypes = repository.getProjectArchetypes(file.projectId);
      let authorizationStatus: 'not-required' | 'approval-required' | 'recorded-approval-verified' = 'not-required';

      // Complete the read-only semantic preflight before reporting any authorization success.
      const result = validateStoryTarget(
        semanticOperation,
        getOperationContext(
          report,
          file.sha256,
          new Set(archetypes.map((archetype) => archetype.archetypeId)),
          new Set(),
        ),
      );

      if (requiresApproval) {
        authorizationStatus = 'approval-required';
        if (typeof planId !== 'string' || !Number.isSafeInteger(expectedVersion) || typeof approvalId !== 'string') {
          return {
            statusCode: 422,
            body: {
              valid: false,
              authorizationStatus,
              nativeMutationEnabled: false,
              error: 'ONAY_GEREKLI: Güncel sayı planına bağlı sunucu onayı gereklidir.',
            },
          };
        }
        const approvalOperation = { ...parsedOp, requiresApproval: true };
        const storedApproval = await approvalStore.get(approvalId);
        const admissionBinding = storedApproval?.scope.sourceArtifactId !== undefined
          ? { sourceArtifactId: storedApproval.scope.sourceArtifactId }
          : undefined;
        const nativeScope = nativePublish === true
          ? await this.resolveNativePublishingScope(compositionId, approvalOperation, idempotencyKey)
          : undefined;
        if (nativeScope && (nativeScope.nativeComposition.projectId !== file.projectId ||
            nativeScope.nativeComposition.planId !== planId || nativeScope.nativeComposition.planVersion !== expectedVersion ||
            nativeScope.nativeComposition.idmlSourceFileId !== file.fileId || nativeScope.nativeStoryId !== approvalOperation.target.storyId)) {
          throw new Error('NATIVE_PUBLISH_COMPOSITION_SCOPE_MISMATCH');
        }
        const { scope } = this.buildApprovalScope(
          file.fileId,
          planId,
          expectedVersion as number,
          approvalOperation,
          admissionBinding,
          nativePublish === true,
          nativeScope,
        );
        const approvalVerified = sessionIdentity
          ? await approvalStore.verify(approvalId, scope, sessionIdentity.actorId)
          : false;
        if (!approvalVerified) {
          return {
            statusCode: 422,
            body: {
              valid: false,
              authorizationStatus,
              nativeMutationEnabled: false,
              error: 'ONAY_GEREKLI: Sunucu tarafından kaydedilen, güncel ve kullanılmamış bir onay bulunamadı.',
            },
          };
        }
        authorizationStatus = 'recorded-approval-verified';
      }

      return {
        statusCode: 200,
        body: {
          valid: result.valid,
          authorizationStatus,
          nativeMutationEnabled: false,
          preservationStatus: result.preservationStatus,
          message: `İşlem (${parsedOp.operationId}) salt okunur anlamsal ön kontrolden geçti; yerel belge değişikliği devre dışıdır.`,
        },
      };
    } catch (err) {
      return {
        statusCode: 422,
        body: {
          valid: false,
          authorizationStatus: 'denied',
          nativeMutationEnabled: false,
          error: (err as Error).message,
        },
      };
    }
  }

  async admitOperation(
    rawBody: unknown,
    rawBodyJson: string | undefined,
    identity: LocalPairingIdentity | null,
  ): Promise<OperationHttpResult> {
    const { repository, artifactStore, approvalStore, claimJournal, jobStore, approvalHmacKey, options } = this.ctx;
    const disabled = { nativeMutationEnabled: false, nativeCommandDispatches: 0 as const };

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return {
        statusCode: 400,
        body: { error: 'ERR_SCHEMA_FIELD_VIOLATION', code: 'ERR_SCHEMA_FIELD_VIOLATION', ...disabled },
      };
    }
    const record = rawBody as Record<string, unknown>;
    if (record.nativePublish !== undefined && typeof record.nativePublish !== 'boolean') {
      return { statusCode: 400, body: { error: 'INVALID_NATIVE_PUBLISH_SCOPE', ...disabled } };
    }
    if (Object.is(record.nativePublish, true)) {
      return { statusCode: 409, body: { error: 'EXECUTION_AUTHORITY_REQUIRED', ...disabled } };
    }
    if (Object.hasOwn(record, 'actorId')) {
      return {
        statusCode: 403,
        body: { error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled },
      };
    }
    if (!identity) {
      return {
        statusCode: 401,
        body: { error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled },
      };
    }

    for (const key of Object.keys(record)) {
      if (!ALLOWED_ADMISSION_BODY_KEYS.has(key)) {
        return {
          statusCode: 422,
          body: {
            error: 'ERR_SCHEMA_FIELD_VIOLATION',
            code: 'ERR_SCHEMA_FIELD_VIOLATION',
            message: `Unrecognized admission field: ${key}`,
            ...disabled,
          },
        };
      }
    }

    try {
      const fileId = typeof record.fileId === 'string' ? record.fileId : '';
      const resolvedFile = fileId ? repository.getFile(fileId) : undefined;
      const projectId = typeof record.projectId === 'string'
        ? record.projectId
        : (resolvedFile?.projectId ?? '');
      let nativeScope: Awaited<ReturnType<OperationAdmissionService['resolveNativePublishingScope']>> | undefined;
      if (record.nativePublish === true) {
        if (!approvalHmacKey) throw new Error('NATIVE_APPROVAL_ISSUANCE_DISABLED_KEY_NOT_CONFIGURED');
        nativeScope = await this.resolveNativePublishingScope(record.compositionId, record.operation, record.idempotencyKey);
        const candidate = nativeScope.nativeComposition;
        if (candidate.projectId !== projectId || candidate.planId !== record.planId || candidate.planVersion !== record.expectedVersion ||
            candidate.idmlSourceFileId !== fileId || candidate.idmlSourceSha256 !== resolvedFile?.sha256) {
          throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
        }
      }

      this.ctx.assertWritable();
      const result = await admitApprovedNativeOperation({
        claimJournal,
        approvalStore,
        jobStore,
        sessionIdentity: identity,
        callerSuppliedActorId: record.actorId,
        contractId: record.contractId,
        contractVersion: record.contractVersion,
        schemaFingerprint: record.schemaFingerprint,
        projectId,
        fileId,
        planId: typeof record.planId === 'string' ? record.planId : '',
        expectedVersion: record.expectedVersion as number,
        approvalId: typeof record.approvalId === 'string' ? record.approvalId : '',
        idempotencyKey: typeof record.idempotencyKey === 'string' ? record.idempotencyKey : '',
        mode: (record.mode as 'mutate' | 'inspect' | 'compose-idml' | undefined) ?? 'mutate',
        operation: record.operation,
        rawBodyJson,
        expectedBindingDigest: record.bindingDigest,
        expectedOperationDigest: record.operationDigest,
        expectedResolvedTargetDigest: record.resolvedTargetDigest,
        expectedSourceSha256: record.sourceSha256,
        expectedSourceArtifactId: record.sourceArtifactId,
        expectedDocumentFingerprint: record.documentFingerprint,
        hostObservation: record.hostObservation,
        allowSyntheticHostClaimPromotion: record.allowSyntheticHostClaimPromotion,
        nativePublish: record.nativePublish === true,
        ...(nativeScope ? {
          nativePublishScope: {
            compositionId: nativeScope.nativeCompositionId,
            producer: nativeScope.nativeProducer,
            sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
            composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
            ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
            runId: nativeScope.nativeRunId,
            pdfExportPreset: nativeScope.nativePdfExportPreset,
            nativeAuthorityContract: {
              contractId: NATIVE_AUTHORITY_CONTRACT_ID,
              contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
              schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
            },
          },
        } : {}),
        now: options.now,
        resolveCurrentState: async () => {
          const file = repository.getFile(fileId);
          const report = repository.getIdmlReport(fileId);
          const plan = repository.getIssuePlan(typeof record.planId === 'string' ? record.planId : '');
          if (!file || file.kind !== 'idml' || !report || !plan) {
            throw new ApprovalAdmissionError(
              'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
              404,
              'IDML_DOCUMENT_OR_PLAN_NOT_FOUND',
            );
          }
          const sourceArtifact = (await artifactStore.list()).find(
            (item) => item.kind === 'source' && item.projectId === file.projectId && item.sha256 === file.sha256,
          );
          if (!sourceArtifact) {
            throw new ApprovalAdmissionError(
              'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
              409,
              'SOURCE_ARTIFACT_NOT_FOUND',
            );
          }
          const archetypes = repository.getProjectArchetypes(file.projectId);
          const semanticContext = getOperationContext(
            report,
            file.sha256,
            new Set(archetypes.map((archetype) => archetype.archetypeId)),
            new Set(),
          );
          return { file, report, plan, sourceArtifact, semanticContext };
        },
      });

      if (result.outcome === 'reconciled-aborted') {
        return {
          statusCode: 409,
          body: {
            error: 'RECONCILED_ABORTED_APPROVAL_EXHAUSTED',
            code: 'RECONCILED_ABORTED_APPROVAL_EXHAUSTED',
            status: result.outcome,
            claim: result.claim,
            digests: result.digests,
            ...disabled,
          },
        };
      }

      let nativePublishingApproval: NativePublishingApproval | undefined;
      let nativeAdmissionClaim;
      if (record.nativePublish === true && result.job && result.claim && nativeScope) {
        const approval = await approvalStore.get(result.claim.approvalId);
        const operation = EditOperationSchema.parse(record.operation);
        const operationDigest = sha256Utf8NfcJson(record.operation);
        if (!approval || approval.consumedAt === null || approval.revokedAt !== null || approval.actorId !== identity.actorId ||
            approval.scope.nativePublish !== true || !approval.scope.capabilities.includes('native-publish') ||
            approval.scope.operationDigest !== result.claim.operationDigest || result.claim.operationDigest !== operationDigest ||
            approval.scope.documentId !== nativeScope.nativeComposition.idmlSourceFileId ||
            approval.scope.sourceSha256 !== nativeScope.nativeComposition.idmlSourceSha256 ||
            approval.scope.planId !== nativeScope.nativeComposition.planId || approval.scope.planVersion !== nativeScope.nativeComposition.planVersion ||
            approval.scope.nativeCompositionId !== nativeScope.nativeCompositionId ||
            approval.scope.nativeSourceDocxSha256 !== nativeScope.nativeSourceDocxSha256 ||
            approval.scope.nativeComposedIdmlSha256 !== nativeScope.nativeComposedIdmlSha256 ||
            approval.scope.nativeProducerBindingSha256 !== nativeScope.nativeProducerBindingSha256 ||
            approval.scope.nativeRunId !== nativeScope.nativeRunId ||
            approval.scope.nativePdfExportPreset !== nativeScope.nativePdfExportPreset ||
            result.claim.projectId !== nativeScope.nativeComposition.projectId || result.claim.actorId !== identity.actorId) {
          throw new Error('NATIVE_PUBLISH_CONSUMED_APPROVAL_SCOPE_MISMATCH');
        }
        const runId = nativeScope.nativeRunId;
        const outputScope = path.resolve(process.cwd(), '.local', 'artifacts', 'publishing', runId);
        nativeAdmissionClaim = {
          claimId: result.claim.claimId,
          jobId: result.claim.jobId,
          approvalId: result.claim.approvalId,
          actorId: result.claim.actorId,
          operationId: operation.operationId,
          requestDigest: result.claim.requestDigest,
          bindingDigest: result.claim.bindingDigest,
          operationDigest: result.claim.operationDigest,
          resolvedTargetDigest: result.claim.resolvedTargetDigest,
          sourceArtifactId: result.claim.sourceArtifactId,
          sourceSha256: nativeScope.nativeComposition.idmlSourceSha256,
          sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
          composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
          documentFingerprint: approval.scope.documentFingerprint,
          targetStoryId: operation.target.storyId!,
          expectedVersion: nativeScope.nativeComposition.planVersion,
          planVersion: nativeScope.nativeComposition.planVersion,
          outputScope,
          nativePublishScope: {
            compositionId: nativeScope.nativeCompositionId,
            producer: nativeScope.nativeProducer,
            nativeAuthorityContract: {
              contractId: NATIVE_AUTHORITY_CONTRACT_ID,
              contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
              schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
            },
            sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
            composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
            ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
            runId: nativeScope.nativeRunId,
            pdfExportPreset: nativeScope.nativePdfExportPreset,
          },
          state: 'job_admitted' as const,
        };
        nativePublishingApproval = signNativePublishingApproval({
          jobId: result.job.jobId,
          actorId: identity.actorId,
          operationId: operation.operationId,
          operation: 'native-publish',
          sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
          sourceIdmlSha256: nativeScope.nativeComposition.idmlSourceSha256,
          templateInddSha256: null,
          composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
          documentFingerprint: approval.scope.documentFingerprint,
          targetStoryId: operation.target.storyId!,
          expectedVersion: nativeScope.nativeComposition.planVersion,
          planVersion: nativeScope.nativeComposition.planVersion,
          outputScope,
          pdfExportPreset: nativeScope.nativePdfExportPreset,
          nativeAuthorityContract: {
            contractId: NATIVE_AUTHORITY_CONTRACT_ID,
            contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
            schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
          },
          producer: nativeScope.nativeProducer,
          ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
          approvedAt: approval.createdAt,
          expiresAt: approval.expiresAt,
        }, approvalHmacKey!);
      }

      return {
        statusCode: result.outcome === 'admitted' ? 201 : 200,
        body: {
          status: result.outcome,
          jobId: result.job?.jobId,
          job: result.job,
          claim: result.claim,
          digests: result.digests,
          ...(nativePublishingApproval ? { nativePublishingApproval, nativeAdmissionClaim } : {}),
          ...disabled,
        },
      };
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) {
        return {
          statusCode: 409,
          body: {
            error: 'ERR_IDEMPOTENCY_CONFLICT',
            code: 'ERR_IDEMPOTENCY_CONFLICT',
            message: err.message,
            ...disabled,
          },
        };
      }
      if (err instanceof ApprovalAdmissionError) {
        return {
          statusCode: err.httpStatus,
          body: {
            error: err.code,
            code: err.code,
            reason: err.reason,
            message: err.message,
            ...disabled,
          },
        };
      }
      return {
        statusCode: 422,
        body: {
          error: 'ERR_ADMISSION_FAILED',
          message: (err as Error).message,
          ...disabled,
        },
      };
    }
  }
}
