import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import type express from 'express';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  assertNoDuplicateRawJsonKeys,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
  EditOperationSchema,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  validateStoryTarget,
} from '../../../packages/contracts/src/index.ts';
import {
  signNativePublishingApproval,
  type NativePublishingApproval,
} from '../../../packages/native-bridge/src/index.ts';
import {
  ApprovalAdmissionError,
  admitApprovedNativeOperation,
  sha256Utf8NfcJson,
  type ApprovalClaimJournal,
} from '../approval-claim-journal.ts';
import type { LocalApprovalStore } from '../approval-store.ts';
import type { LocalArtifactStore } from '../artifact-store.ts';
import type { LocalPairing } from '../local-pairing.ts';
import { IdempotencyConflictError, type NativeJobStore } from '../native-job-store.ts';
import type { ProjectRepository } from '../repository.ts';
import { strictJsonPreflightMiddleware } from '../strict-json-preflight.ts';
import { isProjectWriterAuthorityError } from '../writer-authority.ts';
import type { ScopeResolvers } from './execution-authority-wiring.ts';
import {
  getCookie,
  getOperationContext,
  isMutatingOperation,
  type LoopbackRequestGuards,
  type WriterRouteControls,
} from './shared.ts';

export interface OperationRouteDependencies {
  repository: ProjectRepository;
  artifactStore: LocalArtifactStore;
  approvalStore: LocalApprovalStore;
  claimJournal: ApprovalClaimJournal;
  jobStore: NativeJobStore;
  localPairing: LocalPairing;
  approvalHmacKey: string | undefined;
  resolvers: ScopeResolvers;
  guards: LoopbackRequestGuards;
  writerControls: WriterRouteControls;
  now?: () => number;
}

export function registerOperationRoutes(
  app: express.Express,
  deps: OperationRouteDependencies
): void {
  const {
    repository,
    artifactStore,
    approvalStore,
    claimJournal,
    jobStore,
    localPairing,
    approvalHmacKey,
    resolvers,
    writerControls,
  } = deps;
  const { assertWritable, wrapWriterRoute } = writerControls;
  const { ensureSourceArtifactForFile, resolveNativePublishingScope, buildApprovalScope } = resolvers;

  app.post('/api/operations/approvals', strictJsonPreflightMiddleware, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.guards.isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED', nativeMutationEnabled: false });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeMutationEnabled: false });
    try {
      const rawBodyText = (req as express.Request & { rawBodyText?: string }).rawBodyText;
      if (rawBodyText !== undefined) {
        assertNoDuplicateRawJsonKeys(rawBodyText);
      }
      if (req.body !== undefined) {
        canonicalizeUtf8NfcJson(req.body, { isProxy: nodeTypes.isProxy });
      }
      const { fileId, operation, planId, expectedVersion, expiresInSeconds, nativePublish, compositionId, idempotencyKey } = req.body ?? {};
      if (nativePublish !== undefined && typeof nativePublish !== 'boolean') {
        return res.status(400).json({ error: 'INVALID_NATIVE_PUBLISH_SCOPE' });
      }
      if (nativePublish === true) return res.status(409).json({ error: 'EXECUTION_AUTHORITY_REQUIRED', nativeMutationEnabled: false });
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
        return res.status(400).json({ error: 'READ_ONLY_OPERATION_DOES_NOT_NEED_APPROVAL' });
      }
      if (typeof planId !== 'string' || !Number.isSafeInteger(expectedVersion)) {
        return res.status(400).json({ error: 'ISSUE_PLAN_VERSION_REQUIRED' });
      }
      const targetFile = repository.getFile(String(fileId || ''));
      if (!targetFile || targetFile.kind !== 'idml') {
        throw new Error('IDML_DOCUMENT_NOT_FOUND');
      }
      const sourceArtifact = await ensureSourceArtifactForFile(targetFile);
      const effectiveOperation = { ...parsedOperation, requiresApproval: true };
      const nativeScope = nativePublish === true
        ? await resolveNativePublishingScope(compositionId, effectiveOperation, idempotencyKey)
        : undefined;
      if (nativeScope && (nativeScope.nativeComposition.projectId !== targetFile.projectId ||
          nativeScope.nativeComposition.planId !== planId || nativeScope.nativeComposition.planVersion !== expectedVersion ||
          nativeScope.nativeComposition.idmlSourceFileId !== String(fileId || '') || nativeScope.nativeStoryId !== effectiveOperation.target.storyId)) {
        throw new Error('NATIVE_PUBLISH_COMPOSITION_SCOPE_MISMATCH');
      }
      const { scope, report } = buildApprovalScope(
        String(fileId || ''),
        planId,
        expectedVersion,
        effectiveOperation,
        { sourceArtifactId: sourceArtifact.artifactId },
        nativePublish === true,
        nativeScope,
      );
      const archetypes = repository.getProjectArchetypes(targetFile.projectId);
      const semanticContext = getOperationContext(
        report,
        scope.sourceSha256,
        new Set(archetypes.map((archetype) => archetype.archetypeId)),
        new Set()
      );
      // Approval recording follows a full preflight, but never executes a native mutation.
      validateStoryTarget({ ...effectiveOperation, requiresApproval: false }, semanticContext);
      const requestedTtl = Number(expiresInSeconds ?? 300);
      if (!Number.isInteger(requestedTtl) || requestedTtl < 1 || requestedTtl > 900) {
        return res.status(400).json({ error: 'APPROVAL_TTL_OUT_OF_RANGE' });
      }
      canonicalizeUtf8NfcJson(scope, { isProxy: nodeTypes.isProxy });
      assertWritable();
      const approval = await approvalStore.create(
        scope,
        identity.actorId,
        new Date((deps.now ?? Date.now)() + requestedTtl * 1000).toISOString()
      );
      return res.status(201).json({
        approval,
        contractRef: {
          contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
          contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
          schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        },
        nativeMutationEnabled: false,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      if (error instanceof CanonicalizationError) {
        return res.status(422).json({ error: error.code, detail: error.message, nativeMutationEnabled: false });
      }
      return res.status(422).json({ error: (error as Error).message, nativeMutationEnabled: false });
    }
  }));

  app.post('/api/operations/approvals/:approvalId/revoke', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.guards.isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    try {
      assertWritable();
      const revoked = await approvalStore.revoke(req.params.approvalId, identity.actorId);
      return res.json({ approval: revoked, nativeMutationEnabled: false });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(422).json({ error: (error as Error).message, nativeMutationEnabled: false });
    }
  }));

  // Semantic preflight and approval verification are read-only; no route in G0-POLICY performs native writes.
  app.post('/api/operations/validate', async (req, res) => {
    try {
      const { fileId, operation, planId, expectedVersion, approvalId, nativePublish, compositionId, idempotencyKey } = req.body ?? {};
      const file = repository.getFile(String(fileId || ''));
      const report = repository.getIdmlReport(String(fileId || ''));
      if (!file || file.kind !== 'idml' || !report) {
        return res.status(404).json({ error: 'Hedef IDML denetim raporu bulunamadı.' });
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
          new Set()
        )
      );

      if (requiresApproval) {
        authorizationStatus = 'approval-required';
        if (typeof planId !== 'string' || !Number.isSafeInteger(expectedVersion) || typeof approvalId !== 'string') {
          return res.status(422).json({
            valid: false,
            authorizationStatus,
            nativeMutationEnabled: false,
            error: 'ONAY_GEREKLI: Güncel sayı planına bağlı sunucu onayı gereklidir.',
          });
        }
        const approvalOperation = { ...parsedOp, requiresApproval: true };
        const storedApproval = await approvalStore.get(approvalId);
        const admissionBinding = storedApproval?.scope.sourceArtifactId !== undefined
          ? { sourceArtifactId: storedApproval.scope.sourceArtifactId }
          : undefined;
        const nativeScope = nativePublish === true
          ? await resolveNativePublishingScope(compositionId, approvalOperation, idempotencyKey)
          : undefined;
        if (nativeScope && (nativeScope.nativeComposition.projectId !== file.projectId ||
            nativeScope.nativeComposition.planId !== planId || nativeScope.nativeComposition.planVersion !== expectedVersion ||
            nativeScope.nativeComposition.idmlSourceFileId !== file.fileId || nativeScope.nativeStoryId !== approvalOperation.target.storyId)) {
          throw new Error('NATIVE_PUBLISH_COMPOSITION_SCOPE_MISMATCH');
        }
        const { scope } = buildApprovalScope(file.fileId, planId, expectedVersion, approvalOperation, admissionBinding, nativePublish === true, nativeScope);
        const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
        const approvalVerified = identity
          ? await approvalStore.verify(approvalId, scope, identity.actorId)
          : false;
        if (!approvalVerified) {
          return res.status(422).json({
            valid: false,
            authorizationStatus,
            nativeMutationEnabled: false,
            error: 'ONAY_GEREKLI: Sunucu tarafından kaydedilen, güncel ve kullanılmamış bir onay bulunamadı.',
          });
        }
        authorizationStatus = 'recorded-approval-verified';
      }

      return res.json({
        valid: result.valid,
        authorizationStatus,
        nativeMutationEnabled: false,
        preservationStatus: result.preservationStatus,
        message: `İşlem (${parsedOp.operationId}) salt okunur anlamsal ön kontrolden geçti; yerel belge değişikliği devre dışıdır.`,
      });
    } catch (err) {
      return res.status(422).json({
        valid: false,
        authorizationStatus: 'denied',
        nativeMutationEnabled: false,
        error: (err as Error).message,
      });
    }
  });

  // Atomic single-use approval consumption + durable queued job admission (Option B).
  // Preserves nativeMutationEnabled: false and never dispatches to live InDesign.
  app.post('/api/operations/admit', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeMutationEnabled: false, nativeCommandDispatches: 0 as const };
    if (!deps.guards.isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_ADMISSION_ORIGIN_REQUIRED', ...disabled });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'ERR_SCHEMA_FIELD_VIOLATION', code: 'ERR_SCHEMA_FIELD_VIOLATION', ...disabled });
    }
    const record = body as Record<string, unknown>;
    if (record.nativePublish !== undefined && typeof record.nativePublish !== 'boolean') {
      return res.status(400).json({ error: 'INVALID_NATIVE_PUBLISH_SCOPE', ...disabled });
    }
    if (Object.is(record.nativePublish, true)) {
      return res.status(409).json({ error: 'EXECUTION_AUTHORITY_REQUIRED', ...disabled });
    }
    if (Object.hasOwn(record, 'actorId')) {
      return res.status(403).json({ error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) {
      return res.status(401).json({ error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled });
    }

    const allowedAdmissionBodyKeys = new Set([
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
    for (const key of Object.keys(record)) {
      if (!allowedAdmissionBodyKeys.has(key)) {
        return res.status(422).json({
          error: 'ERR_SCHEMA_FIELD_VIOLATION',
          code: 'ERR_SCHEMA_FIELD_VIOLATION',
          message: `Unrecognized admission field: ${key}`,
          ...disabled,
        });
      }
    }

    try {
      const fileId = typeof record.fileId === 'string' ? record.fileId : '';
      const resolvedFile = fileId ? repository.getFile(fileId) : undefined;
      const projectId = typeof record.projectId === 'string'
        ? record.projectId
        : (resolvedFile?.projectId ?? '');
      const rawBodyJson = (req as express.Request & { rawBodyText?: string }).rawBodyText;
      let nativeScope: Awaited<ReturnType<typeof resolveNativePublishingScope>> | undefined;
      if (record.nativePublish === true) {
        if (!approvalHmacKey) throw new Error('NATIVE_APPROVAL_ISSUANCE_DISABLED_KEY_NOT_CONFIGURED');
        nativeScope = await resolveNativePublishingScope(record.compositionId, record.operation, record.idempotencyKey);
        const candidate = nativeScope.nativeComposition;
        if (candidate.projectId !== projectId || candidate.planId !== record.planId || candidate.planVersion !== record.expectedVersion ||
            candidate.idmlSourceFileId !== fileId || candidate.idmlSourceSha256 !== resolvedFile?.sha256) {
          throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
        }
      }

      assertWritable();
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
        ...(nativeScope ? { nativePublishScope: {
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
        } } : {}),
        now: deps.now,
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
        return res.status(409).json({
          error: 'RECONCILED_ABORTED_APPROVAL_EXHAUSTED',
          code: 'RECONCILED_ABORTED_APPROVAL_EXHAUSTED',
          status: result.outcome,
          claim: result.claim,
          digests: result.digests,
          ...disabled,
        });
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

      return res.status(result.outcome === 'admitted' ? 201 : 200).json({
        status: result.outcome,
        jobId: result.job?.jobId,
        job: result.job,
        claim: result.claim,
        digests: result.digests,
        ...(nativePublishingApproval ? { nativePublishingApproval, nativeAdmissionClaim } : {}),
        ...disabled,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) {
        return res.status(409).json({
          error: 'ERR_IDEMPOTENCY_CONFLICT',
          code: 'ERR_IDEMPOTENCY_CONFLICT',
          message: err.message,
          ...disabled,
        });
      }
      if (err instanceof ApprovalAdmissionError) {
        return res.status(err.httpStatus).json({
          error: err.code,
          code: err.code,
          reason: err.reason,
          message: err.message,
          ...disabled,
        });
      }
      return res.status(422).json({
        error: 'ERR_ADMISSION_FAILED',
        message: (err as Error).message,
        ...disabled,
      });
    }
  }));
}
