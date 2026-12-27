import { createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import {
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  isValidNativeProducerAuthority,
  isValidNativeProducerAuthorityPair,
  canonicalizeUtf8NfcJson,
  type SemanticDocumentContext,
} from '../../contracts/src/index.ts';
import type { OverflowLayoutResult } from '../../story-flow/src/index.ts';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';
import type { ExpectedStyleMetric } from './composed-idml-verification.ts';
import type {
  acquireDurableHostLock,
  DurableHostLockOptions,
  ReservationState,
} from './durable-host-lock.ts';
import type { PdfFileInspector } from './pdf-proof-service.ts';
import type { PlacementGuardFields } from './placement-guard-builder.ts';
import type { DurableRecoveryStore } from './recovery-engine.ts';

export interface AdmissionClaimBinding {
  readonly claimId: string;
  readonly jobId: string;
  readonly approvalId: string;
  readonly actorId: string;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly bindingDigest: string;
  readonly operationDigest: string;
  readonly resolvedTargetDigest: string;
  readonly sourceArtifactId: string;
  /** Admitted document/IDML SHA-256 matching approval.scope.sourceSha256 and job.sourceSha256. */
  readonly sourceSha256: string;
  /** Optional explicit DOCX manuscript SHA-256 when bound at admission time. */
  readonly sourceDocxSha256?: string;
  /** Optional composed IDML derivative SHA-256; distinct from the base sourceSha256. */
  readonly composedIdmlSha256?: string | null;
  readonly documentFingerprint: string;
  readonly targetStoryId: string;
  readonly expectedVersion: number;
  readonly planVersion: number;
  readonly outputScope: string;
  readonly nativePublishScope?: {
    readonly producer?: 'existing-story-v1' | 'overflow-safe-v1' | 'overflow-safe-v2';
    readonly nativeAuthorityContract?: {
      readonly contractId: string;
      readonly contractVersion: number;
      readonly schemaFingerprint: string;
    };
    readonly compositionId: string;
    readonly sourceDocxSha256: string;
    readonly composedIdmlSha256: string;
    readonly runId: string;
    readonly pdfExportPreset: string;
    readonly producerBindingSha256?: string;
  };
  readonly state: 'job_admitted';
}

export interface AdmissionClaimVerificationContext {
  readonly jobId: string;
  readonly actorId: string;
  readonly operationId: string;
  readonly sourceDocxSha256: string;
  readonly templateInddSha256: string | null;
  readonly composedIdmlSha256?: string | null;
  readonly documentFingerprint: string;
  readonly targetStoryId: string;
  readonly expectedVersion: number;
  readonly planVersion: number;
  readonly outputScope: string;
}

export type AdmissionClaimVerifier = (
  binding: AdmissionClaimBinding,
  context: AdmissionClaimVerificationContext,
) => Promise<void> | void;

export interface NativeJobDispatchTransitionReceipt {
  readonly jobId: string;
  readonly previousState: 'queued';
  readonly nextState: 'running';
  readonly jobVersion: number;
  readonly transitionDigest: string;
  readonly hostLockId: string;
  readonly committedAt: string;
}

export interface PostDispatchBarrierDiagnostics {
  readonly stage: string;
  readonly recoveryBarrierPersisted: boolean;
  readonly recoveryBarrierError?: string;
  readonly unknownOutcomeNotified: boolean;
  readonly unknownOutcomeHookError?: string;
  readonly hostLockEscalated: boolean;
  readonly hostLockStateAfter: ReservationState;
  readonly hostLockEscalationError?: string;
}

export function attachBarrierDiagnostics(
  primaryError: unknown,
  diagnostics: PostDispatchBarrierDiagnostics,
): void {
  if (!primaryError || typeof primaryError !== 'object') return;
  const target = primaryError as Record<string, unknown>;
  if (!target.barrierDiagnostics) {
    target.barrierDiagnostics = diagnostics;
  }
}

export type PostDispatchBarrierRecorder = (params: {
  readonly primaryError: unknown;
  readonly reason: string;
  readonly stage: string;
  readonly recordMetadata?: Parameters<DurableRecoveryStore['recordTransition']>[2];
}) => Promise<PostDispatchBarrierDiagnostics>;

export function createPostDispatchBarrierRecorder(context: {
  readonly jobId: string;
  readonly lock: Awaited<ReturnType<typeof acquireDurableHostLock>>;
  readonly recoveryStore: DurableRecoveryStore;
  readonly jobLifecycleHooks?: NativeJobLifecycleHooks;
}): PostDispatchBarrierRecorder {
  const { jobId, lock, recoveryStore, jobLifecycleHooks } = context;

  const escalateHostLockBarrier = async (
    reason: string,
    stage: string,
    extraDetails?: Record<string, unknown>,
  ): Promise<{ escalated: boolean; error?: string }> => {
    try {
      const preservePreflightStep =
        lock.payload.details?.operation === 'preflight-host' && typeof lock.payload.details?.step === 'string';
      const transitionDetails: Record<string, unknown> = {
        error: reason,
        barrierStage: stage,
        ...(preservePreflightStep ? {} : { step: stage }),
        ...extraDetails,
      };
      if (lock.state === 'dispatched' || lock.state === 'response-received') {
        await lock.transitionState('unknown-outcome', transitionDetails);
      }
      if (lock.state === 'unknown-outcome') {
        await lock.transitionState('reconciliation-required', transitionDetails);
      }
      return { escalated: lock.state === 'reconciliation-required' };
    } catch (escalationErr) {
      return {
        escalated: false,
        error: escalationErr instanceof Error ? escalationErr.message : String(escalationErr),
      };
    }
  };

  return async (params) => {
    let recoveryBarrierPersisted = false;
    let recoveryBarrierError: string | undefined;
    try {
      await recoveryStore.recordTransition(jobId, 'UNKNOWN_RECOVERY_BARRIER', params.recordMetadata);
      recoveryBarrierPersisted = true;
    } catch (storeErr) {
      recoveryBarrierError = storeErr instanceof Error ? storeErr.message : String(storeErr);
    }

    let unknownOutcomeNotified = false;
    let unknownOutcomeHookError: string | undefined;
    if (jobLifecycleHooks?.onUnknownOutcome) {
      try {
        await jobLifecycleHooks.onUnknownOutcome({
          jobId,
          error: params.reason,
          stage: params.stage,
        });
        unknownOutcomeNotified = true;
      } catch (hookErr) {
        unknownOutcomeHookError = hookErr instanceof Error ? hookErr.message : String(hookErr);
      }
    }

    const escalation = await escalateHostLockBarrier(params.reason, params.stage, {
      recoveryBarrierPersisted,
      ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
      ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
    });

    const diagnostics: PostDispatchBarrierDiagnostics = {
      stage: params.stage,
      recoveryBarrierPersisted,
      ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
      unknownOutcomeNotified,
      ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
      hostLockEscalated: escalation.escalated,
      hostLockStateAfter: lock.state,
      ...(escalation.error ? { hostLockEscalationError: escalation.error } : {}),
    };
    attachBarrierDiagnostics(params.primaryError, diagnostics);
    return diagnostics;
  };
}

export interface NativeJobLifecycleHooks {
  readonly onBeforeDispatch: (info: { jobId: string; hostLockId: string; runDir: string }) => Promise<NativeJobDispatchTransitionReceipt>;
  readonly onSucceeded: (info: { jobId: string; hostLockId: string; runDir: string }) => Promise<void> | void;
  readonly onFailed: (info: { jobId: string; error: string; stage: string }) => Promise<void> | void;
  readonly onUnknownOutcome: (info: { jobId: string; error: string; stage: string }) => Promise<void> | void;
}

export function assertValidJobLifecycleHooks(
  hooks: NativeJobLifecycleHooks | undefined,
): asserts hooks is NativeJobLifecycleHooks {
  if (
    !hooks ||
    typeof hooks.onBeforeDispatch !== 'function' ||
    typeof hooks.onSucceeded !== 'function' ||
    typeof hooks.onFailed !== 'function' ||
    typeof hooks.onUnknownOutcome !== 'function'
  ) {
    throw new Error(
      'ERR_DURABLE_JOB_LIFECYCLE_REQUIRED: live native execution requires complete jobLifecycleHooks (onBeforeDispatch, onSucceeded, onFailed, onUnknownOutcome)',
    );
  }
}

export function assertValidDispatchTransitionReceipt(
  receipt: unknown,
  expectedJobId: string,
  expectedHostLockId: string,
): NativeJobDispatchTransitionReceipt {
  if (!receipt || typeof receipt !== 'object') {
    throw new Error(
      'ERR_DURABLE_JOB_LIFECYCLE_RECEIPT_INVALID: onBeforeDispatch must return a durable NativeJobDispatchTransitionReceipt object',
    );
  }
  const r = receipt as Record<string, unknown>;
  if (
    r.jobId !== expectedJobId ||
    r.previousState !== 'queued' ||
    r.nextState !== 'running' ||
    typeof r.jobVersion !== 'number' ||
    !Number.isSafeInteger(r.jobVersion) ||
    r.jobVersion < 2 ||
    typeof r.transitionDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(r.transitionDigest) ||
    r.hostLockId !== expectedHostLockId ||
    typeof r.committedAt !== 'string' ||
    !Number.isFinite(Date.parse(r.committedAt))
  ) {
    throw new Error(
      'ERR_DURABLE_JOB_LIFECYCLE_RECEIPT_INVALID: onBeforeDispatch returned an invalid or scope-mismatched transition receipt',
    );
  }
  return r as unknown as NativeJobDispatchTransitionReceipt;
}

export interface NativePublishingEngineOptions {
  readonly workspaceRoot?: string;
  readonly outputDir?: string;
  readonly authorizedOutputRoot?: string;
  readonly runId?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly runner?: AppleEventScriptRunner;
  readonly pdfExportPreset?: string;
  readonly timeoutMs?: number;
  readonly durableLockOptions?: DurableHostLockOptions;
  readonly recoveryStore?: DurableRecoveryStore;
  readonly admissionClaimVerifier?: AdmissionClaimVerifier;
  readonly jobLifecycleHooks?: NativeJobLifecycleHooks;
  readonly verifyReopen?: boolean;
  readonly pdfInspector?: PdfFileInspector;
  readonly composedVerificationMode?: 'live-qualification' | 'synthetic-harness';
  readonly allowDiagnosticFallback?: boolean;
  readonly popplerSearchDirs?: readonly string[];
}

export interface NativePublishingRequest extends PlacementGuardFields {
  readonly jobId: string;
  readonly docxPath: string;
  readonly targetStoryId: string;
  readonly semanticContext: SemanticDocumentContext;
  readonly expectedVersion: number;
  readonly currentPlanVersion: number;
  readonly expectedDocumentFingerprint?: string;
  readonly templateInddPath?: string;
  readonly composedIdmlPath?: string;
  readonly overflowLayout?: OverflowLayoutResult;
  readonly expectedOverflowPlanRevision?: number;
  readonly expectedOverflowFrameAssignmentsHash?: string;
  readonly expectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly expectedFontFamilies?: readonly string[];
  readonly approvedOperationId?: string;
  readonly approval?: NativePublishingApproval;
  readonly admissionClaim?: AdmissionClaimBinding;
  readonly options?: NativePublishingEngineOptions;
}

export const MAX_APPROVAL_LIFETIME_MS = 15 * 60_000;
export const DEFAULT_PDF_EXPORT_PRESET = '[High Quality Print]';
export const APPROVED_PDF_EXPORT_PRESETS: readonly string[] = Object.freeze([
  '[High Quality Print]',
  '[Press Quality]',
  '[PDF/X-4:2008]',
  '[PDF/X-1a:2001]',
]);
const APPROVED_PDF_EXPORT_PRESET_SET = new Set<string>(APPROVED_PDF_EXPORT_PRESETS);

export function assertApprovedPdfExportPreset(preset: string | undefined): string {
  const effective = preset ?? DEFAULT_PDF_EXPORT_PRESET;
  if (typeof effective !== 'string' || !APPROVED_PDF_EXPORT_PRESET_SET.has(effective)) {
    throw new Error(
      `ERR_PDF_EXPORT_PRESET_UNAPPROVED: "${String(effective)}" is not in the approved PDF export preset allowlist`,
    );
  }
  return effective;
}

export interface NativePublishingApproval {
  readonly jobId: string;
  readonly actorId: string;
  readonly operationId: string;
  readonly operation: string;
  readonly sourceDocxSha256: string;
  readonly sourceIdmlSha256: string;
  readonly templateInddSha256: string | null;
  readonly composedIdmlSha256?: string | null;
  readonly documentFingerprint: string;
  readonly targetStoryId: string;
  readonly expectedVersion: number;
  readonly planVersion: number;
  readonly outputScope: string;
  readonly pdfExportPreset?: string;
  /** v2 contract reference is required for newly issued native authority; absent only on historical v1 approvals. */
  readonly nativeAuthorityContract?: {
    readonly contractId: string;
    readonly contractVersion: number;
    readonly schemaFingerprint: string;
  };
  readonly producer?: 'existing-story-v1' | 'overflow-safe-v1' | 'overflow-safe-v2';
  readonly producerBindingSha256?: string;
  readonly approvedAt: string;
  readonly expiresAt: string;
  readonly signature: string;
}

function approvalScope(approval: Omit<NativePublishingApproval, 'signature'>): string {
  return canonicalizeUtf8NfcJson({
    jobId: approval.jobId,
    actorId: approval.actorId,
    operationId: approval.operationId,
    operation: approval.operation,
    sourceDocxSha256: approval.sourceDocxSha256,
    ...(approval.sourceIdmlSha256 !== undefined ? { sourceIdmlSha256: approval.sourceIdmlSha256 } : {}),
    templateInddSha256: approval.templateInddSha256,
    ...(approval.composedIdmlSha256 !== undefined ? { composedIdmlSha256: approval.composedIdmlSha256 } : {}),
    documentFingerprint: approval.documentFingerprint,
    targetStoryId: approval.targetStoryId,
    expectedVersion: approval.expectedVersion,
    planVersion: approval.planVersion,
    outputScope: approval.outputScope,
    ...(approval.pdfExportPreset !== undefined ? { pdfExportPreset: approval.pdfExportPreset } : {}),
    ...(approval.nativeAuthorityContract !== undefined ? { nativeAuthorityContract: approval.nativeAuthorityContract } : {}),
    ...(approval.producer !== undefined ? { producer: approval.producer } : {}),
    ...(approval.producerBindingSha256 !== undefined ? { producerBindingSha256: approval.producerBindingSha256 } : {}),
    approvedAt: approval.approvedAt,
    expiresAt: approval.expiresAt,
  });
}

export function signNativePublishingApproval(
  approval: Omit<NativePublishingApproval, 'signature'>,
  key: string,
): NativePublishingApproval {
  if (Buffer.byteLength(key, 'utf8') < 32) throw new Error('APPROVAL_HMAC_KEY_TOO_SHORT');
  return {
    ...approval,
    signature: createHmac('sha256', key).update(approvalScope(approval)).digest('hex'),
  };
}

export type VerifyNativePublishingApproval = (
  approval: NativePublishingApproval | undefined,
  request: NativePublishingRequest,
  sourceDocxSha256: string,
  templateInddSha256: string | null,
  outputScope: string,
  approvedPdfExportPreset: string,
  composedIdmlSha256: string | null,
) => boolean;

export function verifyNativePublishingApprovalWithKey(
  approval: NativePublishingApproval | undefined,
  request: NativePublishingRequest,
  sourceDocxSha256: string,
  templateInddSha256: string | null,
  outputScope: string,
  approvedPdfExportPreset: string,
  composedIdmlSha256: string | null,
  key: string | undefined,
): boolean {
  if (!key || !approval) return false;
  const fingerprint = request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint;
  if (
    approval.jobId !== request.jobId ||
    typeof approval.actorId !== 'string' ||
    approval.actorId.trim().length === 0 ||
    approval.operationId !== request.approvedOperationId ||
    approval.operation !== 'native-publish' ||
    approval.sourceDocxSha256 !== sourceDocxSha256 ||
    !/^[a-f0-9]{64}$/i.test(approval.sourceIdmlSha256) ||
    (request.admissionClaim !== undefined && approval.sourceIdmlSha256 !== request.admissionClaim.sourceSha256) ||
    approval.templateInddSha256 !== templateInddSha256 ||
    (approval.composedIdmlSha256 ?? null) !== composedIdmlSha256 ||
    approval.documentFingerprint !== fingerprint ||
    approval.targetStoryId !== request.targetStoryId ||
    approval.expectedVersion !== request.expectedVersion ||
    approval.planVersion !== request.currentPlanVersion ||
    approval.outputScope !== outputScope ||
    (approval.pdfExportPreset ?? DEFAULT_PDF_EXPORT_PRESET) !== approvedPdfExportPreset
    || (approval.producerBindingSha256 ?? null) !== (request.admissionClaim?.nativePublishScope?.producerBindingSha256 ?? null)
    || (approval.producer ?? 'existing-story-v1') !== (request.admissionClaim?.nativePublishScope?.producer ?? 'existing-story-v1')
  ) {
    return false;
  }
  if (approval.nativeAuthorityContract !== undefined) {
    if (approval.nativeAuthorityContract.contractId !== NATIVE_AUTHORITY_CONTRACT_ID ||
        approval.nativeAuthorityContract.contractVersion !== NATIVE_AUTHORITY_CONTRACT_VERSION ||
        approval.nativeAuthorityContract.schemaFingerprint !== NATIVE_AUTHORITY_SCHEMA_FINGERPRINT ||
        !request.admissionClaim?.nativePublishScope?.nativeAuthorityContract ||
        approval.nativeAuthorityContract.contractId !== request.admissionClaim.nativePublishScope.nativeAuthorityContract.contractId ||
        approval.nativeAuthorityContract.contractVersion !== request.admissionClaim.nativePublishScope.nativeAuthorityContract.contractVersion ||
        approval.nativeAuthorityContract.schemaFingerprint !== request.admissionClaim.nativePublishScope.nativeAuthorityContract.schemaFingerprint) return false;
  }
  if (request.admissionClaim) {
    if (!isValidNativeProducerAuthorityPair({
      approval: {
        contract: approval.nativeAuthorityContract,
        producer: approval.producer,
        producerBindingSha256: approval.producerBindingSha256,
      },
      claim: {
        contract: request.admissionClaim.nativePublishScope?.nativeAuthorityContract,
        producer: request.admissionClaim.nativePublishScope?.producer,
        producerBindingSha256: request.admissionClaim.nativePublishScope?.producerBindingSha256,
      },
    })) return false;
  } else if (!isValidNativeProducerAuthority({
    contract: approval.nativeAuthorityContract,
    producer: approval.producer,
    producerBindingSha256: approval.producerBindingSha256,
    allowLegacyV1: true,
  })) return false;
  const approvedAtMs = Date.parse(approval.approvedAt);
  const expiresAtMs = Date.parse(approval.expiresAt);
  const nowMs = Date.now();
  if (
    !Number.isFinite(approvedAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= approvedAtMs ||
    expiresAtMs - approvedAtMs > MAX_APPROVAL_LIFETIME_MS ||
    nowMs < approvedAtMs ||
    nowMs >= expiresAtMs
  ) {
    return false;
  }
  if (typeof approval.signature !== 'string' || !/^[0-9a-f]{64}$/i.test(approval.signature)) {
    return false;
  }
  let payload: string;
  try {
    payload = approvalScope(approval);
  } catch {
    return false;
  }
  const expected = Buffer.from(createHmac('sha256', key).update(payload).digest('hex'), 'hex');
  const supplied = Buffer.from(approval.signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function verifyNativePublishingApproval(
  approval: NativePublishingApproval | undefined,
  request: NativePublishingRequest,
  sourceDocxSha256: string,
  templateInddSha256: string | null,
  outputScope: string,
  approvedPdfExportPreset: string,
  composedIdmlSha256: string | null,
): boolean {
  return verifyNativePublishingApprovalWithKey(
    approval,
    request,
    sourceDocxSha256,
    templateInddSha256,
    outputScope,
    approvedPdfExportPreset,
    composedIdmlSha256,
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY,
  );
}

export async function verifyAdmissionClaimBinding(
  binding: AdmissionClaimBinding | undefined,
  verifier: AdmissionClaimVerifier | undefined,
  context: AdmissionClaimVerificationContext,
  approval: NativePublishingApproval,
): Promise<void> {
  if (!binding || !verifier) {
    throw new Error(
      'ERR_ADMISSION_CLAIM_REQUIRED: live native execution requires a verified server-issued AdmissionClaimBinding and verifier',
    );
  }
  if (
    binding.state !== 'job_admitted' ||
    !binding.claimId ||
    !binding.approvalId ||
    !binding.requestDigest ||
    !binding.bindingDigest ||
    !binding.operationDigest ||
    !binding.resolvedTargetDigest ||
    !binding.sourceArtifactId
  ) {
    throw new Error('ERR_ADMISSION_CLAIM_MISMATCH: admission claim is missing required digest fields or is not in job_admitted state');
  }
  if (
    binding.jobId !== context.jobId ||
    binding.actorId !== context.actorId ||
    binding.operationId !== context.operationId ||
    !binding.sourceSha256 ||
    (context.composedIdmlSha256 !== undefined &&
      context.composedIdmlSha256 !== null &&
      binding.composedIdmlSha256 !== context.composedIdmlSha256) ||
    (binding.sourceDocxSha256 !== undefined && binding.sourceDocxSha256 !== context.sourceDocxSha256) ||
    binding.documentFingerprint !== context.documentFingerprint ||
    binding.targetStoryId !== context.targetStoryId ||
    binding.expectedVersion !== context.expectedVersion ||
    binding.planVersion !== context.planVersion ||
    binding.outputScope !== context.outputScope
  ) {
    throw new Error('ERR_ADMISSION_CLAIM_MISMATCH: admission claim binding does not match invocation scope');
  }
  if (approval.operation === 'native-publish') {
    const nativeScope = binding.nativePublishScope;
    const producer = nativeScope?.producer ?? 'existing-story-v1';
    if (
      !nativeScope ||
      nativeScope.sourceDocxSha256 !== context.sourceDocxSha256 ||
      nativeScope.composedIdmlSha256 !== context.composedIdmlSha256 ||
      (nativeScope.producerBindingSha256 ?? null) !== (approval.producerBindingSha256 ?? null) ||
      producer !== (approval.producer ?? 'existing-story-v1') ||
      ((producer === 'overflow-safe-v1' || producer === 'overflow-safe-v2') && (!nativeScope.nativeAuthorityContract ||
        nativeScope.nativeAuthorityContract.contractId !== NATIVE_AUTHORITY_CONTRACT_ID ||
        nativeScope.nativeAuthorityContract.contractVersion !== NATIVE_AUTHORITY_CONTRACT_VERSION ||
        nativeScope.nativeAuthorityContract.schemaFingerprint !== NATIVE_AUTHORITY_SCHEMA_FINGERPRINT ||
        !/^[a-f0-9]{64}$/.test(nativeScope.producerBindingSha256 ?? ''))) ||
      (producer === 'existing-story-v1' && nativeScope.producerBindingSha256 !== undefined) ||
      nativeScope.runId !== path.basename(context.outputScope) ||
      nativeScope.pdfExportPreset !== approval.pdfExportPreset
    ) {
      throw new Error('ERR_ADMISSION_CLAIM_MISMATCH: native publishing scope does not match signed invocation');
    }
  } else if (binding.nativePublishScope !== undefined) {
    throw new Error('ERR_ADMISSION_CLAIM_MISMATCH: unexpected native publishing scope');
  }
  await verifier(binding, context);
}
