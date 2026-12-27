import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  isValidNativeProducerAuthority,
  isValidNativeProducerAuthorityPair,
  canonicalizeUtf8NfcJson,
  SCHEMA_VERSION,
  validateStoryTarget,
  type EditOperation,
  type IdmlInspectionReport,
  type SemanticDocumentContext,
} from '../../contracts/src/index.ts';
import {
  buildDocxContentLedger,
  type DocxContentLedger,
} from '../../docx-core/src/index.ts';
import {
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
} from '../../idml-core/src/composer/index.ts';
import {
  inspectIdmlBuffer,
  loadAndValidateZipArchive,
} from '../../idml-core/src/index.ts';
import {
  analyzeStoryFlows,
  computeOverflowSourceTextHash,
  type OverflowLayoutResult,
} from '../../story-flow/src/index.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  DEFAULT_WORKSPACE_ROOT,
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
  type FileDigestAndStat,
} from './appleevent-runner.ts';
import { safeCloseTargetDocument } from './cleanup.ts';
import {
  buildAndVerifyIdmlToNativeIdentityMapping,
  ComposedIdmlVerificationError,
  inspectComposedNativeDocument,
  verifyComposedNativeTypographyAndFonts,
  verifyNativeStoryTextFidelity,
  type ComposedNativeTypographyVerificationResult,
  type ExpectedStyleMetric,
  type IdmlToNativeIdentityMapping,
  type NativeStoryTextFidelityResult,
} from './composed-idml-verification.ts';
import {
  acquireDurableHostLock,
  COORDINATED_HOST_LOCK_PATH,
  resolveMachineWideLockFilePath,
  validateHostIdentity,
  withDurableHostLock,
  type DurableHostLockOptions,
  type ReservationState,
} from './durable-host-lock.ts';
import {
  runSyntheticReadinessWorker,
  type SyntheticLifecycleEvent,
  type SyntheticReadinessReceipt,
  type SyntheticWorkerOptions,
} from './synthetic-readiness-worker.ts';
import {
  produceEditableInddDerivative,
  type InddDerivativeReceipt,
} from './indd-derivative-service.ts';
import {
  assertLivePdfQualificationAcceptance,
  exportNativePdfProof,
  PdfProofExportError,
  type HonestProofClassification,
  type NativePdfProofReceipt,
  type PdfExtractorTrust,
  type PdfFileInspector,
  type PdfInspectionSummary,
  type PdfTextStatus,
} from './pdf-proof-service.ts';
import { assertHostIdleAndClean } from './preflight.ts';
import { assertNoAutoRetryAllowed, DurableRecoveryStore } from './recovery-engine.ts';
import { createFirstDocumentSpawnFence } from './native-dispatch-fence.ts';
import {
  DocxPlacementError,
  placeDocxIntoNativeStory,
  validateOverflowLayoutBeforePlacement,
  type NativeDocxPlacementReceipt,
} from './story-placement-service.ts';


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
    readonly producer?: 'existing-story-v1' | 'overflow-safe-v1';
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

function attachBarrierDiagnostics(primaryError: unknown, diagnostics: PostDispatchBarrierDiagnostics): void {
  if (!primaryError || typeof primaryError !== 'object') return;
  const target = primaryError as Record<string, unknown>;
  if (!target.barrierDiagnostics) {
    target.barrierDiagnostics = diagnostics;
  }
}

export interface NativeJobLifecycleHooks {
  readonly onBeforeDispatch: (info: { jobId: string; hostLockId: string; runDir: string }) => Promise<NativeJobDispatchTransitionReceipt>;
  readonly onSucceeded: (info: { jobId: string; hostLockId: string; runDir: string }) => Promise<void> | void;
  readonly onFailed: (info: { jobId: string; error: string; stage: string }) => Promise<void> | void;
  readonly onUnknownOutcome: (info: { jobId: string; error: string; stage: string }) => Promise<void> | void;
}

function assertValidJobLifecycleHooks(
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

function assertValidDispatchTransitionReceipt(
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

export interface NativePublishingRequest {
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

const SAFE_RUN_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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
  readonly producer?: 'existing-story-v1' | 'overflow-safe-v1';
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

function verifyNativePublishingApproval(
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

async function verifyAdmissionClaimBinding(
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
      (producer === 'overflow-safe-v1' && (!nativeScope.nativeAuthorityContract ||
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

export interface ComposedIdmlQualificationSummary {
  readonly qualificationEvidenceMode: 'live-poppler-verified' | 'synthetic-harness-non-qualification';
  readonly liveQualificationAccepted: boolean;
  readonly composedIdmlPath: string;
  readonly composedIdmlSha256Before: string;
  readonly composedIdmlSha256After: string;
  readonly sourceDocxSha256Before: string;
  readonly sourceDocxSha256After: string;
  readonly workingCopyPath: string;
  readonly workingCopySha256: string;
  readonly storyOverwriteBypassed: true;
  readonly preSaveMapping: IdmlToNativeIdentityMapping;
  readonly postReopenMapping: IdmlToNativeIdentityMapping;
  readonly preSaveTextFidelity: NativeStoryTextFidelityResult;
  readonly postReopenTextFidelity: NativeStoryTextFidelityResult;
  readonly preSaveTypography: ComposedNativeTypographyVerificationResult;
  readonly postReopenTypography: ComposedNativeTypographyVerificationResult;
  readonly pdfPageCount: number;
  readonly pdfTextStatus?: PdfTextStatus;
  readonly extractorTrust?: PdfExtractorTrust;
  readonly pdfInspection?: PdfInspectionSummary;
}

export interface NativePublishingEngineReceipt {
  readonly ok: true;
  readonly jobId: string;
  readonly runId: string;
  readonly runDir: string;
  readonly host: {
    readonly name: string;
    readonly version: string;
    readonly preflightDocumentCount: number;
    readonly postCloseDocumentCount: number;
  };
  readonly sourceDocx: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  };
  readonly placement: {
    readonly targetStoryId: string;
    readonly placedBlockCount: number;
    readonly placedCharacterCount: number;
    readonly placedParagraphCount: number;
    readonly textMatchVerified: boolean;
    readonly overflows: boolean;
  };
  readonly derivativeIndd: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly saved: boolean;
    readonly reopenVerified: boolean;
  };
  readonly pdfProof: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly classification: HonestProofClassification;
    readonly exportPreset: string;
    readonly pageCount?: number;
    readonly pdfTextStatus?: PdfTextStatus;
    readonly extractorTrust?: PdfExtractorTrust;
    readonly pdfInspection?: PdfInspectionSummary;
    readonly preflightSummary: {
      readonly hasOverset: boolean;
      readonly oversetStoryIds: readonly string[];
      readonly hasMissingFonts: boolean;
      readonly missingFonts: readonly string[];
    };
  };
  readonly composedIdmlQualification?: ComposedIdmlQualificationSummary;
  readonly provenanceDigest: string;
  readonly jobDispatchReceipt?: NativeJobDispatchTransitionReceipt;
  readonly timingsMs: {
    readonly preflightMs: number;
    readonly fixtureMs: number;
    readonly placementMs: number;
    readonly derivativeSaveMs: number;
    readonly pdfExportMs: number;
    readonly closeMs: number;
    readonly totalMs: number;
  };
  readonly capturedAt: string;
}

function assertValidRunId(runId: string): void {
  if (
    typeof runId !== 'string' ||
    !SAFE_RUN_ID_REGEX.test(runId) ||
    runId.includes('..')
  ) {
    throw new Error(
      `PUBLISHING_RUN_ID_INVALID: runId must match ${SAFE_RUN_ID_REGEX.source} and contain no traversal or separator characters`,
    );
  }
}

async function assertPrivateNonSymlinkDirectory(dirPath: string, errorCode: string): Promise<void> {
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${errorCode}: directory must exist, be a real directory, and not be a symlink (${dirPath})`);
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (currentUid !== null && st.uid !== currentUid) {
    throw new Error(`${errorCode}: directory must be owned by the current user (${dirPath})`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`${errorCode}: directory permissions must not allow group/other access (${dirPath})`);
  }
}

async function isAllowedSystemDirSymlink(candidatePath: string, uid: number): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const expectedTarget =
    candidatePath === '/tmp' ? '/private/tmp' :
    candidatePath === '/var' ? '/private/var' :
    null;
  if (!expectedTarget) return false;
  if (typeof process.getuid === 'function' && uid !== 0) return false;
  const resolved = await realpath(candidatePath).catch(() => null);
  return resolved === expectedTarget;
}

async function assertNoSymlinkAncestors(dirPath: string, errorCode: string): Promise<void> {
  const resolved = path.resolve(dirPath);
  const { root } = path.parse(resolved);
  const relative = path.relative(root, resolved);
  if (!relative) return;
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const st = await lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) break;
    if (st.isSymbolicLink() && !(await isAllowedSystemDirSymlink(current, st.uid))) {
      throw new Error(`${errorCode}: symlink ancestor is forbidden (${current})`);
    }
  }
}

async function resolveConfinedOutputPath(
  workspaceRoot: string,
  outputDir: string | undefined,
  runId: string,
  authorizedOutputRoot?: string,
): Promise<{ canonicalAuthorizedRoot: string; targetDir: string; rel: string; usingDefaultPublishingRoot: boolean }> {
  assertValidRunId(runId);
  const resolvedWorkspace = await realpath(path.resolve(workspaceRoot));
  let canonicalAuthorizedRoot: string;
  let usingDefaultPublishingRoot = false;
  if (authorizedOutputRoot) {
    const resolvedAuth = path.resolve(authorizedOutputRoot);
    const existingAuth = await lstat(resolvedAuth).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (existingAuth) {
      await assertPrivateNonSymlinkDirectory(resolvedAuth, 'PUBLISHING_DIR_UNSAFE');
    }
    canonicalAuthorizedRoot = existingAuth ? await realpath(resolvedAuth) : resolvedAuth;
  } else {
    usingDefaultPublishingRoot = true;
    canonicalAuthorizedRoot = path.join(resolvedWorkspace, '.local', 'artifacts', 'publishing');
  }

  const targetDir = outputDir
    ? path.resolve(outputDir)
    : path.join(canonicalAuthorizedRoot, runId);
  const rel = path.relative(canonicalAuthorizedRoot, targetDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `PUBLISHING_DIR_OUT_OF_BOUNDS: target output directory (${targetDir}) must be strictly inside authorized publishing root (${canonicalAuthorizedRoot})`,
    );
  }
  return { canonicalAuthorizedRoot, targetDir, rel, usingDefaultPublishingRoot };
}

async function rollbackCreatedClaims(
  createdClaims: ReadonlyArray<{ claimPath: string; dev: number; ino: number; requestDigest: string }>,
): Promise<void> {
  for (let i = createdClaims.length - 1; i >= 0; i -= 1) {
    const entry = createdClaims[i];
    try {
      const lst = await lstat(entry.claimPath);
      if (
        lst.isSymbolicLink() ||
        !lst.isFile() ||
        Number(lst.dev) !== entry.dev ||
        Number(lst.ino) !== entry.ino ||
        lst.nlink !== 1
      ) {
        continue;
      }
      const fh = await open(entry.claimPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const fst = await fh.stat();
        if (Number(fst.dev) !== entry.dev || Number(fst.ino) !== entry.ino || fst.nlink !== 1) {
          continue;
        }
        const raw = await fh.readFile('utf8');
        const parsed = JSON.parse(raw) as { requestDigest?: unknown };
        if (parsed.requestDigest !== entry.requestDigest) {
          continue;
        }
      } finally {
        await fh.close();
      }
      await unlink(entry.claimPath);
    } catch {
      // Never mask the original claim failure with a best-effort rollback error.
    }
  }
}

async function claimDurableNativeInvocation(jobId: string, operationId: string, requestDigest: string, coordinated = false): Promise<void> {
  const lockDirectoryPath = path.dirname(coordinated ? COORDINATED_HOST_LOCK_PATH : resolveMachineWideLockFilePath());
  await assertNoSymlinkAncestors(lockDirectoryPath, 'NATIVE_JOB_CLAIM_STORE_UNSAFE');
  await mkdir(lockDirectoryPath, { recursive: true, mode: 0o700 });
  await assertPrivateNonSymlinkDirectory(lockDirectoryPath, 'NATIVE_JOB_CLAIM_STORE_UNSAFE');

  const claimsDirectoryPath = path.join(lockDirectoryPath, 'native-job-claims');
  await mkdir(claimsDirectoryPath, { recursive: true, mode: 0o700 });
  await assertPrivateNonSymlinkDirectory(claimsDirectoryPath, 'NATIVE_JOB_CLAIM_STORE_UNSAFE');

  const createdClaims: Array<{ claimPath: string; dev: number; ino: number; requestDigest: string }> = [];
  try {
    for (const [claimType, claimValue] of [['job', jobId], ['approval', operationId]] as const) {
      const claimPath = path.join(claimsDirectoryPath, `${claimType}-${createHash('sha256').update(claimValue).digest('hex')}.json`);
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(claimPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new Error(`NATIVE_JOB_REPLAY_REFUSED: durable ${claimType} claim already exists`);
        }
        throw error;
      }
      try {
        await handle.writeFile(`${JSON.stringify({ claimType, claimValue, requestDigest, claimedAt: new Date().toISOString() })}\n`, 'utf8');
        await handle.sync();
        const st = await handle.stat();
        createdClaims.push({
          claimPath,
          dev: Number(st.dev),
          ino: Number(st.ino),
          requestDigest,
        });
      } finally {
        await handle.close();
      }
      const directory = await open(claimsDirectoryPath, fsConstants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } catch (error) {
    if (createdClaims.length > 0) {
      await rollbackCreatedClaims(createdClaims);
    }
    throw error;
  }
}

export async function ensureSafePublishingDirectory(
  workspaceRoot: string,
  outputDir?: string,
  runId?: string,
  authorizedOutputRoot?: string,
): Promise<string> {
  const effectiveRunId = runId ?? `publish-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const { canonicalAuthorizedRoot, targetDir, rel, usingDefaultPublishingRoot } = await resolveConfinedOutputPath(
    workspaceRoot,
    outputDir,
    effectiveRunId,
    authorizedOutputRoot,
  );

  const resolvedRoot = await realpath(path.resolve(workspaceRoot));
  if (usingDefaultPublishingRoot) {
    const ancestors = [
      path.join(resolvedRoot, '.local'),
      path.join(resolvedRoot, '.local', 'artifacts'),
      canonicalAuthorizedRoot,
    ];
    for (const dir of ancestors) {
      await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err?.code !== 'EEXIST') throw err;
      });
      await assertPrivateNonSymlinkDirectory(dir, 'PUBLISHING_DIR_UNSAFE');
    }
  } else {
    await assertNoSymlinkAncestors(canonicalAuthorizedRoot, 'PUBLISHING_DIR_UNSAFE');
    await mkdir(canonicalAuthorizedRoot, { recursive: true, mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err?.code !== 'EEXIST') throw err;
    });
    await assertPrivateNonSymlinkDirectory(canonicalAuthorizedRoot, 'PUBLISHING_DIR_UNSAFE');
  }

  let current = canonicalAuthorizedRoot;
  for (const segment of rel.split(path.sep)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`PUBLISHING_DIR_OUT_OF_BOUNDS: traversal segment rejected in output directory (${targetDir})`);
    }
    current = path.join(current, segment);
    await mkdir(current, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err?.code !== 'EEXIST') throw err;
    });
    await assertPrivateNonSymlinkDirectory(current, 'PUBLISHING_DIR_UNSAFE');
  }

  const canonicalTarget = await realpath(targetDir);
  if (canonicalTarget !== targetDir) {
    throw new Error(`PUBLISHING_DIR_UNSAFE: target directory resolved through a symlink or alias (${targetDir} -> ${canonicalTarget})`);
  }
  const canonicalRel = path.relative(canonicalAuthorizedRoot, canonicalTarget);
  if (!canonicalRel || canonicalRel.startsWith('..') || path.isAbsolute(canonicalRel)) {
    throw new Error(`PUBLISHING_DIR_OUT_OF_BOUNDS: canonical target directory escaped authorized publishing root (${canonicalTarget})`);
  }
  return canonicalTarget;
}

interface ComposedIdmlPreDispatchResult {
  readonly composedReport: IdmlInspectionReport;
  readonly expectedOrderedFrameIds: readonly string[];
  readonly expectedBlocks: ReadonlyArray<{ readonly text: string; readonly styleName: string | null }>;
  readonly effectiveExpectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly effectiveExpectedFontFamilies?: readonly string[];
}

function buildComposedIdmlPageLookup(idmlReport: IdmlInspectionReport): {
  readonly pageIndexById: Map<string, number>;
  readonly pageOriginById: Map<string, { readonly top: number; readonly left: number }>;
} {
  const docSpreads = idmlReport.spreads.filter((s) => s.spreadType === 'document-spread');
  const docPages = docSpreads.flatMap((s) => s.pages);
  const pageOriginById = new Map<string, { readonly top: number; readonly left: number }>();
  for (const page of docPages) {
    const origin = page.worldBounds ?? page.geometricBounds;
    pageOriginById.set(page.pageId, {
      top: origin ? origin.top : 0,
      left: origin ? origin.left : 0,
    });
  }
  const pageNumbers = docPages.map((p) => (/^[1-9]\d*$/.test(p.name) ? Number(p.name) : NaN));
  const allUniquePositiveIntegers =
    docPages.length > 0 &&
    pageNumbers.every((n) => Number.isSafeInteger(n) && n >= 1) &&
    new Set(pageNumbers).size === pageNumbers.length;
  const orderedPages = allUniquePositiveIntegers
    ? [...docPages].sort((a, b) => Number(a.name) - Number(b.name))
    : docPages;
  const pageIndexById = new Map<string, number>();
  for (let idx = 0; idx < orderedPages.length; idx += 1) {
    pageIndexById.set(orderedPages[idx]!.pageId, idx);
  }
  return { pageIndexById, pageOriginById };
}

async function runComposedIdmlPreDispatchGate(input: {
  readonly request: NativePublishingRequest;
  readonly docxBuffer: Buffer;
  readonly docxStat: FileDigestAndStat;
  readonly composedIdmlBuffer: Buffer;
  readonly composedIdmlStat: FileDigestAndStat;
  readonly fingerprint: string;
  readonly effectiveContext: SemanticDocumentContext;
}): Promise<ComposedIdmlPreDispatchResult> {
  const { request, docxBuffer, docxStat, composedIdmlBuffer, composedIdmlStat, fingerprint, effectiveContext } = input;

  if (request.expectedVersion !== request.currentPlanVersion) {
    throw new DocxPlacementError(
      'SURUM_CAKISMASI',
      `Plan version conflict (expected: v${request.expectedVersion}, current: v${request.currentPlanVersion})`,
    );
  }

  const op: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: request.approvedOperationId ?? request.approval!.operationId,
    documentFingerprint: fingerprint,
    operation: 'replace_story_content',
    target: { storyId: request.targetStoryId },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: true,
  };
  validateStoryTarget(op, effectiveContext);

  const contentLedger: DocxContentLedger = await buildDocxContentLedger(docxBuffer, {
    articleId: `art-${request.targetStoryId}`,
    sourceFileId: `file-${docxStat.sha256.slice(0, 12)}`,
    fileName: path.basename(docxStat.canonicalPath),
  });

  const unsupportedBlocks = contentLedger.blocks.filter((b) => b.classification === 'unsupported');
  if (
    unsupportedBlocks.length > 0 ||
    contentLedger.accounting.unsupportedBlocks > 0 ||
    contentLedger.accounting.unsupportedConstructCount > 0 ||
    contentLedger.unsupportedConstructs.length > 0
  ) {
    throw new DocxPlacementError(
      'DESTEKLENMEYEN_ICERIK',
      'DOCX contains unsupported block(s) or constructs. Cannot qualify composed IDML without content loss.',
    );
  }

  const ledgerParagraphBlocks = contentLedger.blocks.filter((b) => b.kind === 'paragraph');
  if (ledgerParagraphBlocks.length === 0) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains zero text blocks.');
  }
  if (ledgerParagraphBlocks.length !== contentLedger.blocks.length) {
    throw new DocxPlacementError(
      'DESTEKLENMEYEN_ICERIK',
      `DOCX contains non-paragraph blocks (${contentLedger.blocks.length - ledgerParagraphBlocks.length}); composed IDML qualification requires pure paragraph blocks.`,
    );
  }
  if (ledgerParagraphBlocks.every((b) => b.text.length === 0)) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains only empty paragraph text.');
  }

  const composedReport = await inspectIdmlBuffer(composedIdmlBuffer, {
    fileId: `composed-${composedIdmlStat.sha256.slice(0, 12)}`,
    fileName: path.basename(composedIdmlStat.canonicalPath),
  });
  if (composedReport.documentFingerprint !== fingerprint) {
    throw new Error(
      `COMPOSED_IDML_FINGERPRINT_MISMATCH: expected "${fingerprint}", got "${composedReport.documentFingerprint}"`,
    );
  }
  const targetStory = composedReport.stories.find((s) => s.storyId === request.targetStoryId);
  if (
    !targetStory ||
    !targetStory.isActive ||
    targetStory.storyContext !== 'document-active' ||
    targetStory.editSafety !== 'safe-editable'
  ) {
    throw new Error(
      `COMPOSED_IDML_TARGET_INVALID: Story "${request.targetStoryId}" is not active and safe-editable in composed IDML.`,
    );
  }
  if (composedReport.counts.pages < 2) {
    throw new Error(
      `COMPOSED_IDML_INSUFFICIENT_PAGES: Composed IDML must contain >= 2 pages (got ${composedReport.counts.pages}).`,
    );
  }

  const storyFlows = analyzeStoryFlows(composedReport);
  const targetFlow = storyFlows.find((f) => f.storyId === request.targetStoryId);
  if (!targetFlow || targetFlow.status !== 'verified-structural-chain' || targetFlow.orderedFrameIds.length === 0) {
    throw new Error(
      `COMPOSED_IDML_THREAD_INVALID: Story "${request.targetStoryId}" thread chain is not valid (${targetFlow?.status ?? 'missing'}).`,
    );
  }

  if (request.overflowLayout !== undefined) {
    const expectedSourceTextHash = computeOverflowSourceTextHash(
      ledgerParagraphBlocks.map((b) => ({
        sourceBlockId: b.id,
        orderIndex: b.sourceOrder,
        text: b.text,
      })),
    );
    const validated = validateOverflowLayoutBinding(request.overflowLayout, {
      expectedStoryId: request.targetStoryId,
      expectedSourceTextHash,
      expectedPlanRevision: request.currentPlanVersion,
    });
    const assignments = validated.layout.frameAssignments;
    if (
      targetFlow.orderedFrameIds.length !== assignments.length ||
      targetFlow.orderedFrameIds.some((id, idx) => id !== assignments[idx]!.frameId)
    ) {
      throw new Error(
        `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML ordered frames [${targetFlow.orderedFrameIds.join(', ')}] do not match overflowLayout frameAssignments [${assignments.map((a) => a.frameId).join(', ')}].`,
      );
    }
    if (composedReport.counts.pages < validated.layout.totalPagesUsed) {
      throw new Error(
        `COMPOSED_IDML_OVERFLOW_MISMATCH: composed IDML page count (${composedReport.counts.pages}) < overflowLayout totalPagesUsed (${validated.layout.totalPagesUsed}).`,
      );
    }
    const frameById = new Map(composedReport.textFrames.map((f) => [f.frameId, f]));
    const { pageIndexById, pageOriginById } = buildComposedIdmlPageLookup(composedReport);
    for (const assignment of assignments) {
      const idmlFrame = frameById.get(assignment.frameId);
      if (!idmlFrame || idmlFrame.pageId !== assignment.pageId || idmlFrame.spreadId !== assignment.spreadId) {
        throw new Error(
          `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" page/spread assignment (${String(idmlFrame?.pageId)}/${String(idmlFrame?.spreadId)}) does not match overflowLayout (${assignment.pageId}/${assignment.spreadId}).`,
        );
      }
      const actualPageIndex = idmlFrame.pageId ? pageIndexById.get(idmlFrame.pageId) : undefined;
      if (actualPageIndex !== assignment.pageIndex) {
        throw new Error(
          `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" pageIndex (${String(actualPageIndex)}) does not match overflowLayout (${assignment.pageIndex}).`,
        );
      }
      if (assignment.boundsPt) {
        const pageOrigin = pageOriginById.get(assignment.pageId) ?? { top: 0, left: 0 };
        const polygon = idmlFrame.geometry?.polygon;
        const idmlLocalBounds =
          polygon && polygon.length >= 3
            ? {
                top: Math.min(...polygon.map((p) => p.y)) - pageOrigin.top,
                left: Math.min(...polygon.map((p) => p.x)) - pageOrigin.left,
                bottom: Math.max(...polygon.map((p) => p.y)) - pageOrigin.top,
                right: Math.max(...polygon.map((p) => p.x)) - pageOrigin.left,
              }
            : idmlFrame.worldBounds
            ? {
                top: idmlFrame.worldBounds.top - pageOrigin.top,
                left: idmlFrame.worldBounds.left - pageOrigin.left,
                bottom: idmlFrame.worldBounds.bottom - pageOrigin.top,
                right: idmlFrame.worldBounds.right - pageOrigin.left,
              }
            : idmlFrame.bounds;
        if (!idmlLocalBounds) {
          throw new Error(`COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" lacks geometry bounds.`);
        }
        const delta = Math.max(
          Math.abs(idmlLocalBounds.top - assignment.boundsPt.top),
          Math.abs(idmlLocalBounds.left - assignment.boundsPt.left),
          Math.abs(idmlLocalBounds.bottom - assignment.boundsPt.bottom),
          Math.abs(idmlLocalBounds.right - assignment.boundsPt.right),
        );
        if (delta > 1.0) {
          throw new Error(
            `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" bounds delta (${delta.toFixed(3)} pt) exceeds 1.0 pt against overflowLayout.`,
          );
        }
      }
    }
  }

  const { entries } = await loadAndValidateZipArchive(composedIdmlBuffer, {
    archiveLabel: 'IDML',
    maxCompressedBytes: 25 * 1024 * 1024,
    maxUncompressedBytes: 80 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
    maxEntries: 1500,
    maxCompressionRatio: 120,
  });
  const storyEntry = entries.get(targetStory.filePath);
  if (!storyEntry) {
    throw new Error(`COMPOSED_IDML_STORY_MISSING: "${targetStory.filePath}" not found in IDML archive.`);
  }
  const idmlParagraphs = extractStoryParagraphsFromXml(storyEntry.buffer.toString('utf8'));
  if (idmlParagraphs.length !== ledgerParagraphBlocks.length) {
    throw new DocxPlacementError(
      'METIN_UYUSMAZLIGI',
      `Composed IDML story "${request.targetStoryId}" paragraph count (${idmlParagraphs.length}) does not match DOCX Content Ledger (${ledgerParagraphBlocks.length}).`,
    );
  }
  for (let i = 0; i < ledgerParagraphBlocks.length; i += 1) {
    const expectedNormalized = ledgerParagraphBlocks[i]!.text.replace(/\r\n?|\n/g, '\u2028');
    if (idmlParagraphs[i]!.text !== expectedNormalized) {
      throw new DocxPlacementError(
        'METIN_UYUSMAZLIGI',
        `Composed IDML story "${request.targetStoryId}" text mismatch against DOCX Content Ledger at paragraph ${i}.`,
      );
    }
  }

  const expectedBlocks = ledgerParagraphBlocks.map((b, idx) => ({
    text: b.text,
    styleName: idmlParagraphs[idx]!.paragraphStyleId || null,
  }));

  let effectiveExpectedStyleMetrics = request.expectedStyleMetrics;
  if (!effectiveExpectedStyleMetrics) {
    const derived: Record<string, ExpectedStyleMetric> = {};
    for (const st of composedReport.styles) {
      if (st.kind !== 'paragraph' || typeof st.pointSize !== 'number' || !Number.isFinite(st.pointSize) || st.pointSize <= 0) {
        continue;
      }
      const parsedLeading = st.leading !== null ? Number(st.leading) : NaN;
      if (!Number.isFinite(parsedLeading) || parsedLeading <= 0) {
        continue;
      }
      derived[st.styleId] = { pointSize: st.pointSize, leading: parsedLeading };
      if (st.name) {
        derived[st.name] = { pointSize: st.pointSize, leading: parsedLeading };
      }
    }
    if (Object.keys(derived).length > 0) {
      effectiveExpectedStyleMetrics = derived;
    }
  }

  if (!effectiveExpectedStyleMetrics || Object.keys(effectiveExpectedStyleMetrics).length === 0) {
    throw new Error(
      `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Composed IDML story "${request.targetStoryId}" has no resolved positive numeric pointSize/leading paragraph style metrics in Resources/Styles.xml.`,
    );
  }

  const stripParagraphStylePrefix = (styleName: string): string =>
    styleName.startsWith('ParagraphStyle/')
      ? styleName.slice('ParagraphStyle/'.length)
      : styleName;

  const normalizedStyleMetrics = new Map<string, ExpectedStyleMetric>();
  for (const [key, metric] of Object.entries(effectiveExpectedStyleMetrics)) {
    if (
      metric &&
      typeof metric.pointSize === 'number' &&
      Number.isFinite(metric.pointSize) &&
      metric.pointSize > 0 &&
      typeof metric.leading === 'number' &&
      Number.isFinite(metric.leading) &&
      metric.leading > 0
    ) {
      normalizedStyleMetrics.set(key, metric);
      normalizedStyleMetrics.set(stripParagraphStylePrefix(key), metric);
    }
  }

  for (let i = 0; i < expectedBlocks.length; i += 1) {
    const blockStyle = expectedBlocks[i]!.styleName;
    if (typeof blockStyle !== 'string' || blockStyle.trim().length === 0) {
      throw new Error(
        `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Paragraph ${i} in composed IDML story "${request.targetStoryId}" is missing a paragraphStyleId.`,
      );
    }
    const resolvedMetric =
      normalizedStyleMetrics.get(blockStyle) ??
      normalizedStyleMetrics.get(stripParagraphStylePrefix(blockStyle));
    if (
      !resolvedMetric ||
      typeof resolvedMetric.pointSize !== 'number' ||
      !Number.isFinite(resolvedMetric.pointSize) ||
      resolvedMetric.pointSize <= 0 ||
      typeof resolvedMetric.leading !== 'number' ||
      !Number.isFinite(resolvedMetric.leading) ||
      resolvedMetric.leading <= 0
    ) {
      throw new Error(
        `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Paragraph ${i} style "${blockStyle}" lacks numeric positive pointSize/leading in source IDML Resources/Styles.xml.`,
      );
    }
  }

  const effectiveExpectedFontFamilies =
    request.expectedFontFamilies ??
    (composedReport.fonts.length > 0 ? composedReport.fonts : undefined);

  return {
    composedReport,
    expectedOrderedFrameIds: targetFlow.orderedFrameIds,
    expectedBlocks,
    effectiveExpectedStyleMetrics,
    effectiveExpectedFontFamilies,
  };
}

export type CommitNativeDispatchIntent = (info: {
  jobId: string; hostLockId: string; runDir: string;
}) => NativeJobDispatchTransitionReceipt;
export type PrepareNativeHostLock = (info: {
  jobId: string; hostLockId: string; runDir: string;
}) => void;

// Direct callers have no authority to dispatch a native operation.
export async function executeNativePublishingPipeline(
  _request: NativePublishingRequest,
): Promise<NativePublishingEngineReceipt> {
  throw new Error('ERR_COORDINATED_NATIVE_DISPATCH_REQUIRED: use the server coordinator');
}

export async function executeCoordinatedNativePublishingPipeline(
  request: NativePublishingRequest,
  commitDispatchIntent: CommitNativeDispatchIntent,
  trustedDataRoot: string,
  prepareHostLock: PrepareNativeHostLock,
  assertDispatchFresh: () => void,
  verifyApproval?: VerifyNativePublishingApproval,
): Promise<NativePublishingEngineReceipt> {
  if (typeof commitDispatchIntent !== 'function' || typeof prepareHostLock !== 'function' ||
      typeof assertDispatchFresh !== 'function' || !trustedDataRoot || !path.isAbsolute(trustedDataRoot) ||
      (verifyApproval !== undefined && typeof verifyApproval !== 'function')) {
    throw new Error('ERR_TRUSTED_NATIVE_COORDINATOR_REQUIRED');
  }
  const options = request.options;
  if (options && (
    'verifyApproval' in options ||
    Object.keys(options).some(key => ![
      'workspaceRoot', 'runId', 'pdfExportPreset', 'admissionClaimVerifier', 'jobLifecycleHooks',
    ].includes(key))
  )) throw new Error('ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN');
  if (process.env.FOLIOWEAVE_HOST_LOCK_PATH !== undefined ||
      options?.runner !== undefined || options?.recoveryStore !== undefined ||
      options?.hostRuntimeJsxPath !== undefined || options?.durableLockOptions?.lockFilePath !== undefined ||
      options?.durableLockOptions?.workspaceRoot !== undefined ||
      options?.durableLockOptions?.reconcileStaleLock !== undefined ||
      options?.durableLockOptions?.heartbeatIntervalMs !== undefined ||
      options?.durableLockOptions?.staleTimeoutMs !== undefined ||
      options?.pdfInspector !== undefined || options?.popplerSearchDirs !== undefined ||
      options?.composedVerificationMode === 'synthetic-harness') {
    throw new Error('ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN');
  }
  const canonicalRoot = await realpath(trustedDataRoot);
  if (canonicalRoot !== path.resolve(trustedDataRoot)) throw new Error('ERR_NONCANONICAL_NATIVE_DATA_ROOT');
  return await executeNativePublishingPipelineInternal({
    ...request,
    options: { ...options, recoveryStore: new DurableRecoveryStore(canonicalRoot) },
  }, commitDispatchIntent, prepareHostLock, assertDispatchFresh, verifyApproval);
}

// Test-only entry. A supplied runner is mandatory, so this path can never
// fall back to the AppleEvent runner.
export async function executeSyntheticNativePublishingPipeline(
  request: NativePublishingRequest,
  verifyApproval?: VerifyNativePublishingApproval,
): Promise<NativePublishingEngineReceipt> {
  if (!process.env.NODE_TEST_CONTEXT || typeof request.options?.runner !== 'function') {
    throw new Error('ERR_SYNTHETIC_NATIVE_TEST_RUNNER_REQUIRED');
  }
  return await executeNativePublishingPipelineInternal(request, undefined, undefined, undefined, verifyApproval);
}

async function executeNativePublishingPipelineInternal(
  request: NativePublishingRequest,
  commitDispatchIntent?: CommitNativeDispatchIntent,
  prepareHostLock?: PrepareNativeHostLock,
  assertDispatchFresh?: () => void,
  verifyApproval?: VerifyNativePublishingApproval,
): Promise<NativePublishingEngineReceipt> {
  if (request.composedIdmlPath && request.templateInddPath) {
    throw new Error(
      'ERR_CONFLICTING_DOCUMENT_INPUTS: composedIdmlPath and templateInddPath are mutually exclusive.',
    );
  }
  if (request.composedIdmlPath && request.targetStoryId === 'auto') {
    throw new Error(
      'ERR_EXPLICIT_STORY_REQUIRED: targetStoryId cannot be "auto" when composedIdmlPath is supplied.',
    );
  }
  const composedMode: 'live-qualification' | 'synthetic-harness' =
    request.options?.composedVerificationMode ?? 'live-qualification';
  if (request.composedIdmlPath) {
    if (composedMode !== 'live-qualification' && composedMode !== 'synthetic-harness') {
      throw new Error(
        `ERR_INVALID_COMPOSED_VERIFICATION_MODE: unsupported composedVerificationMode "${String(composedMode)}".`,
      );
    }
    if (composedMode === 'live-qualification') {
      if (request.options?.pdfInspector !== undefined || request.options?.popplerSearchDirs !== undefined) {
        throw new PdfProofExportError(
          'PDF_INSPECTOR_INJECTION_FORBIDDEN',
          'Live composed-IDML qualification prohibits external pdfInspector or custom popplerSearchDirs injection.',
        );
      }
      if (request.options?.allowDiagnosticFallback === true) {
        throw new PdfProofExportError(
          'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
          'Live composed-IDML qualification prohibits diagnostic PDF fallback.',
        );
      }
    } else if (request.options?.runner === undefined) {
      throw new Error(
        'ERR_SYNTHETIC_HARNESS_REQUIRES_MOCK_RUNNER: composedVerificationMode="synthetic-harness" is prohibited with the live AppleEvent runner.',
      );
    }
  }
  if (!request.approval) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }
  const approvedPdfExportPreset = assertApprovedPdfExportPreset(request.options?.pdfExportPreset);
  const startTotalMs = performance.now();
  const workspaceRoot = await realpath(path.resolve(request.options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = request.options?.runId ?? `pub-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const { targetDir: expectedOutputScope } = await resolveConfinedOutputPath(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );

  // 1. Verify and hash source DOCX (and optional template INDD or composed IDML) BEFORE approval verification
  const docxStat = await verifyAndHashRegularFile(request.docxPath);
  let templateStatBefore: FileDigestAndStat | null = null;
  if (request.templateInddPath) {
    templateStatBefore = await verifyAndHashRegularFile(request.templateInddPath);
  }
  const templateInddSha256 = templateStatBefore ? templateStatBefore.sha256 : null;

  let composedIdmlStatBefore: FileDigestAndStat | null = null;
  if (request.composedIdmlPath) {
    composedIdmlStatBefore = await verifyAndHashRegularFile(request.composedIdmlPath);
  }
  const composedIdmlSha256 = composedIdmlStatBefore ? composedIdmlStatBefore.sha256 : null;

  const effectiveVerifyApproval = verifyApproval ?? verifyNativePublishingApproval;
  if (effectiveVerifyApproval(request.approval, request, docxStat.sha256, templateInddSha256, expectedOutputScope, approvedPdfExportPreset, composedIdmlSha256) !== true) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }

  const fingerprint = request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint;
  await verifyAdmissionClaimBinding(request.admissionClaim, request.options?.admissionClaimVerifier, {
    jobId: request.jobId,
    actorId: request.approval.actorId,
    operationId: request.approval.operationId,
    sourceDocxSha256: docxStat.sha256,
    templateInddSha256,
    ...(composedIdmlSha256 !== null ? { composedIdmlSha256 } : {}),
    documentFingerprint: fingerprint,
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    outputScope: expectedOutputScope,
  }, request.approval);

  // R07: Refuse execution before creating directories, claiming invocation, or dispatching
  // to the host when mandatory durable job lifecycle hooks are absent or incomplete.
  assertValidJobLifecycleHooks(request.options?.jobLifecycleHooks);
  const jobLifecycleHooks = request.options.jobLifecycleHooks;

  const docxBuffer = await readFile(docxStat.canonicalPath);

  const approvedSet = new Set(request.semanticContext.approvedOperationIds);
  // This ID is admitted only after the signed, exact-scope approval passed
  // verification at pipeline entry above.
  approvedSet.add(request.approval.operationId);

  let composedPreDispatch: ComposedIdmlPreDispatchResult | null = null;
  if (composedIdmlStatBefore) {
    const composedIdmlBuffer = await readFile(composedIdmlStatBefore.canonicalPath);
    const actualComposedSha = createHash('sha256').update(composedIdmlBuffer).digest('hex');
    if (actualComposedSha !== composedIdmlStatBefore.sha256) {
      throw new Error('COMPOSED_IDML_READ_HASH_MISMATCH: composed IDML changed during read.');
    }
    const preDispatchContext: SemanticDocumentContext = {
      ...request.semanticContext,
      approvedOperationIds: approvedSet,
    };
    composedPreDispatch = await runComposedIdmlPreDispatchGate({
      request,
      docxBuffer,
      docxStat,
      composedIdmlBuffer,
      composedIdmlStat: composedIdmlStatBefore,
      fingerprint,
      effectiveContext: preDispatchContext,
    });
  } else if (request.overflowLayout !== undefined) {
    // R10-04: Enforce fail-closed overflow validation in direct DOCX mode BEFORE
    // directory creation, host lock acquisition, onBeforeDispatch, or fixture creation.
    const contentLedger: DocxContentLedger = await buildDocxContentLedger(docxBuffer, {
      articleId: `art-${request.targetStoryId}`,
      sourceFileId: `file-${docxStat.sha256.slice(0, 12)}`,
    });
    const unsupportedBlocks = contentLedger.blocks.filter((b) => b.classification === 'unsupported');
    if (
      unsupportedBlocks.length > 0 ||
      contentLedger.accounting.unsupportedBlocks > 0 ||
      contentLedger.accounting.unsupportedConstructCount > 0 ||
      contentLedger.unsupportedConstructs.length > 0
    ) {
      throw new DocxPlacementError(
        'DESTEKLENMEYEN_ICERIK',
        'DOCX contains unsupported block(s) or constructs. Cannot place silently without content loss.',
      );
    }
    const paragraphBlocks = contentLedger.blocks.filter((b) => b.kind === 'paragraph');
    if (paragraphBlocks.length === 0) {
      throw new DocxPlacementError('BOS_METIN', 'DOCX contains zero text blocks to place.');
    }
    if (paragraphBlocks.length !== contentLedger.blocks.length) {
      throw new DocxPlacementError(
        'ICERIK_KAYBI',
        `DOCX content loss detected: parsed ${contentLedger.blocks.length} block(s), but only ${paragraphBlocks.length} could be placed. Silent loss is forbidden.`,
      );
    }
    const expectedSourceTextHash = computeOverflowSourceTextHash(
      paragraphBlocks.map((b) => ({
        sourceBlockId: b.id,
        orderIndex: b.sourceOrder,
        text: b.text,
      })),
    );
    const expectedOverflowPlanRevision = request.expectedOverflowPlanRevision ?? request.currentPlanVersion;
    const preflight = validateOverflowLayoutBeforePlacement(request.overflowLayout, {
      ...(request.targetStoryId !== 'auto' ? { expectedStoryId: request.targetStoryId } : {}),
      expectedBlockCount: paragraphBlocks.length,
      expectedSourceDocumentSha256: docxStat.sha256,
      expectedSourceTextHash,
      expectedPlanRevision: expectedOverflowPlanRevision,
      ...(request.expectedOverflowFrameAssignmentsHash !== undefined
        ? { expectedFrameAssignmentsHash: request.expectedOverflowFrameAssignmentsHash }
        : {}),
      requireZeroOverset: true,
    });
    if (!preflight.ok) {
      throw new DocxPlacementError(
        'OVERFLOW_YERLESIM_REDDEDILDI',
        `Pre-flight overflow layout validation refused placement: ${preflight.reasons.join(' | ')}`,
      );
    }
  }

  const runDir = await ensureSafePublishingDirectory(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );
  const plannedWorkingInddPath = path.join(runDir, request.templateInddPath ? `template-working-${runId}.indd` : `fixture-${runId}.indd`);
  const plannedWorkingIdmlPath = path.join(runDir, `composed-working-${runId}.idml`);
  const plannedDerivativeInddPath = path.join(runDir, `derivative-${runId}.indd`);
  const plannedProofPdfPath = path.join(runDir, `proof-${runId}.pdf`);

  const hostRuntimeJsxPath = path.resolve(request.options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const runnerAppName = request.options?.durableLockOptions?.hostIdentity;
  const runner = request.options?.runner ?? createOsascriptAppleEventRunner({
    hostRuntimeJsxPath,
    ...(runnerAppName ? { appName: runnerAppName } : {}),
    ...(assertDispatchFresh ? { beforeSpawn: createFirstDocumentSpawnFence(assertDispatchFresh) } : {}),
  });

  const recoveryStore = request.options?.recoveryStore ?? new DurableRecoveryStore(workspaceRoot);
  if (await recoveryStore.getJobRecord(request.jobId)) {
    throw new Error('NATIVE_JOB_REPLAY_REFUSED: this job ID already has a durable recovery record');
  }
  const invocationDigest = createHash('sha256').update(canonicalizeUtf8NfcJson({
    jobId: request.jobId,
    actorId: request.approval.actorId,
    operationId: request.approval.operationId,
    operation: request.approval.operation,
    sourceDocxSha256: docxStat.sha256,
    templateInddSha256,
    templateInddPath: request.templateInddPath ?? null,
    ...(composedIdmlSha256 !== null ? { composedIdmlSha256 } : {}),
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    documentFingerprint: request.approval.documentFingerprint,
    outputScope: expectedOutputScope,
    expiresAt: request.approval.expiresAt,
    approvalSignature: request.approval.signature,
    claimId: request.admissionClaim!.claimId,
  }), 'utf8').digest('hex');
  // Coordinated executions are uniquely claimed by the transactional authority.
  // Legacy filesystem claims would strand an operation if retirement wins before intent.
  if (!commitDispatchIntent) await claimDurableNativeInvocation(request.jobId, request.approval.operationId, invocationDigest);
  await recoveryStore.recordTransition(request.jobId, 'PENDING', {
    runId,
    runDir,
    workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
    destinationInddPath: plannedDerivativeInddPath,
    destinationPdfPath: plannedProofPdfPath,
    targetStoryId: request.targetStoryId,
    docxSha256: docxStat.sha256,
    expectedVersion: request.expectedVersion,
    details: {
      requestDigest: invocationDigest,
      operationId: request.approval.operationId,
      claimId: request.admissionClaim!.claimId,
    },
  });

  // Persist the intended lock identity before creating its file. If acquisition
  // is interrupted, only the explicit stopped-owner recovery path may retire it.
  const reservedLockId = commitDispatchIntent ? randomUUID() : undefined;
  if (commitDispatchIntent) {
    if (!prepareHostLock || !reservedLockId) throw new Error('ERR_NATIVE_HOST_PREBIND_REQUIRED');
    prepareHostLock({ jobId: request.jobId, hostLockId: reservedLockId, runDir });
  }
  // 2. Wrap execution inside durable cross-process host lock
  return await withDurableHostLock(
    request.jobId,
    async (lock) => {
      await recoveryStore.recordTransition(request.jobId, 'ACQUIRED', {
        runId,
        hostLockId: lock.payload.lockId,
      });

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

      const recordPostDispatchBarrier = async (params: {
        readonly primaryError: unknown;
        readonly reason: string;
        readonly stage: string;
        readonly recordMetadata?: Parameters<DurableRecoveryStore['recordTransition']>[2];
      }): Promise<PostDispatchBarrierDiagnostics> => {
        let recoveryBarrierPersisted = false;
        let recoveryBarrierError: string | undefined;
        try {
          await recoveryStore.recordTransition(request.jobId, 'UNKNOWN_RECOVERY_BARRIER', params.recordMetadata);
          recoveryBarrierPersisted = true;
        } catch (storeErr) {
          recoveryBarrierError = storeErr instanceof Error ? storeErr.message : String(storeErr);
        }

        let unknownOutcomeNotified = false;
        let unknownOutcomeHookError: string | undefined;
        if (jobLifecycleHooks?.onUnknownOutcome) {
          try {
            await jobLifecycleHooks.onUnknownOutcome({
              jobId: request.jobId,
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

      // A read-only host event can still outlive its caller. Keep the
      // machine-wide lease if its outcome is unknown, just as for a mutation.
      const observeHost = async (stepName: 'preflight-idle-check' | 'preflight-dispatch-check') => {
        const trackedRunner: AppleEventScriptRunner = async input => {
          await lock.transitionState('dispatched', { step: stepName, operation: 'preflight-host' });
          const response = await runner(input);
          await lock.transitionState('response-received', { step: stepName });
          return response;
        };
        return await assertHostIdleAndClean(trackedRunner, { runDir, timeoutMs: 10_000, stepName });
      };
      const recordObservationFailure = async (error: unknown, stage: string) => {
        if (lock.state === 'dispatched') {
          await recordPostDispatchBarrier({
            primaryError: error,
            reason: String(error),
            stage,
            recordMetadata: {
              details: { dispatchEvidence: 'host-preflight-outcome-unknown', hostIdentity: lock.payload.hostIdentity, step: stage, error: String(error) },
            },
          });
        } else {
          await recoveryStore.recordTransition(request.jobId, 'FAILED', {
            details: { dispatchEvidence: 'no-native-document-command-dispatched', step: stage, error: String(error) },
          });
          await jobLifecycleHooks.onFailed({ jobId: request.jobId, error: String(error), stage });
          if (lock.state === 'response-received' || lock.state === 'reserved') {
            try {
              await lock.release('pre-dispatch-refused');
            } catch {
              // Preserve primary pre-dispatch refusal error; fail closed if lock release fails.
            }
          }
        }
      };

      // The coordinator commits its durable intent synchronously while the
      // canonical machine-wide lock is held, before even a read-only host event.
      let coordinatedReceipt: NativeJobDispatchTransitionReceipt | undefined;
      if (commitDispatchIntent) {
        try {
          coordinatedReceipt = assertValidDispatchTransitionReceipt(
            commitDispatchIntent({ jobId: request.jobId, hostLockId: lock.payload.lockId, runDir }),
            request.jobId, lock.payload.lockId,
          );
        } catch (error) {
          await recoveryStore.recordTransition(request.jobId, 'FAILED', {
            details: { dispatchEvidence: 'no-native-command-dispatched', step: 'commit-dispatch-intent', error: String(error) },
          });
          throw error;
        }
      }

      // Step A: Host Preflight (verify idle, responsive, modalState === false, documentCount === 0)
      const startPreflight = performance.now();
      let hostCheck: Awaited<ReturnType<typeof assertHostIdleAndClean>>;
      try {
        hostCheck = await observeHost('preflight-idle-check');
      } catch (error) {
        await recordObservationFailure(error, 'host-preflight');
        throw error;
      }
      const preflightMs = Math.round((performance.now() - startPreflight) * 100) / 100;
      const hostInfo = {
        name: hostCheck.hostName,
        version: hostCheck.hostVersion,
        modalState: hostCheck.modalState,
        documentCount: hostCheck.openDocCount,
      };

      // R07: Transition durable job state (queued -> running) inside the host lock BEFORE first dispatch
      // and strictly validate the returned durable transition receipt.
      let jobDispatchReceipt: NativeJobDispatchTransitionReceipt;
      try {
        const rawDispatchReceipt = coordinatedReceipt ?? await jobLifecycleHooks.onBeforeDispatch({
          jobId: request.jobId,
          hostLockId: lock.payload.lockId,
          runDir,
        });
        jobDispatchReceipt = assertValidDispatchTransitionReceipt(
          rawDispatchReceipt,
          request.jobId,
          lock.payload.lockId,
        );
      } catch (error) {
        await recoveryStore.recordTransition(request.jobId, 'FAILED', {
          details: { dispatchEvidence: 'no-native-command-dispatched', step: 'before-dispatch-hook', error: String(error) },
        });
        if (lock.state === 'response-received' || lock.state === 'reserved') {
          try {
            await lock.release('pre-dispatch-refused');
          } catch {
            // Preserve primary pre-dispatch error; fail closed if lock release fails.
          }
        }
        throw error;
      }

      // Hooks may take time. Re-observe under the held host lock immediately
      // before dispatch, and preserve a pre-dispatch failure as such.
      try {
        const fresh = await observeHost('preflight-dispatch-check');
        if (fresh.hostName !== hostCheck.hostName || fresh.hostVersion !== hostCheck.hostVersion) {
          throw new Error('HOST_IDENTITY_CHANGED: host changed before dispatch');
        }
      } catch (error) {
        await recordObservationFailure(error, 'dispatch-preflight');
        throw error;
      }

      // Transition lock state to dispatched and record EXECUTING state
      const initialStepLabel = composedIdmlStatBefore ? 'opening-composed-idml' : 'creating-fixture';
      await lock.transitionState('dispatched', { runId, step: initialStepLabel });
      await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
        runId,
        workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
        destinationInddPath: plannedDerivativeInddPath,
        destinationPdfPath: plannedProofPdfPath,
        details: { step: initialStepLabel, host: hostInfo },
      });

      // Step B: Create isolated working fixture in runDir (or copy template / composed IDML and open copy)
      const startFixture = performance.now();
      let nativeDocId: number;
      let workingInddPath: string | null = null;
      let workingIdmlCopyStat: FileDigestAndStat | null = null;
      let effectiveStoryId = request.targetStoryId;

      try {
        if (composedIdmlStatBefore) {
          await copyFile(composedIdmlStatBefore.canonicalPath, plannedWorkingIdmlPath);
          workingIdmlCopyStat = await verifyAndHashRegularFile(plannedWorkingIdmlPath);
          if (workingIdmlCopyStat.sha256 !== composedIdmlStatBefore.sha256) {
            throw new Error(
              `COMPOSED_IDML_COPY_MISMATCH: working copy SHA-256 (${workingIdmlCopyStat.sha256}) does not match source (${composedIdmlStatBefore.sha256}).`,
            );
          }
          const openDispatch = await runner({
            runDir,
            stepName: '02-open-composed-idml',
            params: {
              operation: 'open-target-document',
              filePath: workingIdmlCopyStat.canonicalPath,
              allowedFolder: runDir,
              allowUnsaved: true,
            },
            timeoutMs: request.options?.timeoutMs ?? 15_000,
          });
          if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
            throw new Error(`Composed IDML opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
          }
          nativeDocId = Number(openDispatch.parsedResult.documentId);
          if (!Number.isFinite(nativeDocId)) {
            throw new Error('Composed IDML opening failed: host did not return a valid numeric documentId.');
          }
          workingInddPath = null;
        } else if (request.templateInddPath && templateStatBefore) {
          // Source Immutability: template was hashed before approval verification; copy to runDir so source template is never opened for write
          const templateWorkingCopy = plannedWorkingInddPath;
          await copyFile(templateStatBefore.canonicalPath, templateWorkingCopy);

          // Open isolated working copy
          const openDispatch = await runner({
            runDir,
            stepName: '02-open-template-copy',
            params: {
              operation: 'open-target-document',
              filePath: templateWorkingCopy,
              allowedFolder: runDir,
            },
            timeoutMs: request.options?.timeoutMs ?? 15_000,
          });
          if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
            throw new Error(`Template opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
          }
          nativeDocId = Number(openDispatch.parsedResult.documentId);
          workingInddPath = String(openDispatch.parsedResult.filePath);
        } else {
          // Create disposable synthetic fixture
          const fixturePath = plannedWorkingInddPath;
          const createDispatch = await runner({
            runDir,
            stepName: '02-create-fixture',
            params: {
              operation: 'create-synthetic-fixture',
              expectedOutputDir: runDir,
              expectedOutputPath: fixturePath,
            },
            timeoutMs: request.options?.timeoutMs ?? 15_000,
          });
          if (!createDispatch.parsedResult.ok) {
            throw new Error(`Synthetic fixture creation failed: ${String(createDispatch.parsedResult.error ?? 'unknown')}`);
          }
          const createReceipt = createDispatch.parsedResult.receipt as { documentId?: string; fullName?: string; storyId?: string } | undefined;
          nativeDocId = Number(createReceipt?.documentId ?? createDispatch.parsedResult.documentId);
          workingInddPath = String(createReceipt?.fullName ?? createDispatch.parsedResult.savedPath);

          if (createReceipt?.storyId && request.targetStoryId === 'auto') {
            effectiveStoryId = createReceipt.storyId;
          }
        }
      } catch (fixtureError) {
        // Dispatch may have created/opened a document before returning an
        // error or losing its response. Persist the barrier before unwinding.
        await recordPostDispatchBarrier({
          primaryError: fixtureError,
          reason: String(fixtureError),
          stage: 'fixture-dispatch-outcome-ambiguous',
          recordMetadata: {
            workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
            destinationInddPath: plannedDerivativeInddPath,
            destinationPdfPath: plannedProofPdfPath,
            details: { error: String(fixtureError), step: 'fixture-dispatch-outcome-ambiguous' },
          },
        });
        throw fixtureError;
      }
      const fixtureMs = Math.round((performance.now() - startFixture) * 100) / 100;

      await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
        nativeDocId,
        workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
        details: { step: composedIdmlStatBefore ? 'composed-idml-ready' : 'fixture-ready' },
      });

      const activeStories = request.targetStoryId === 'auto'
        ? new Set([...request.semanticContext.activeStoryIds, effectiveStoryId])
        : request.semanticContext.activeStoryIds;

      const effectiveContext: SemanticDocumentContext = {
        ...request.semanticContext,
        activeStoryIds: activeStories,
        approvedOperationIds: approvedSet,
      };

      await lock.heartbeat({ step: composedIdmlStatBefore ? 'inspecting-composed-pre-save' : 'placing-docx' });

      let placementReceipt: NativeDocxPlacementReceipt | null = null;
      let derivativeReceipt: InddDerivativeReceipt | null = null;
      let pdfReceipt: NativePdfProofReceipt | null = null;
      let preSaveMapping: IdmlToNativeIdentityMapping | null = null;
      let postReopenMapping: IdmlToNativeIdentityMapping | null = null;
      let preSaveTextFidelity: NativeStoryTextFidelityResult | null = null;
      let postReopenTextFidelity: NativeStoryTextFidelityResult | null = null;
      let preSaveTypography: ComposedNativeTypographyVerificationResult | null = null;
      let postReopenTypography: ComposedNativeTypographyVerificationResult | null = null;
      const reopenedHandleRef: { current: { nativeDocumentId: number; filePath: string } | null } = { current: null };
      let placementMs = 0;
      let derivativeSaveMs = 0;
      let pdfExportMs = 0;
      let postCloseCount = 0;
      let closeMs = 0;

      const verifyReopen = composedIdmlStatBefore ? true : (request.options?.verifyReopen ?? true);
      const derivativeRunner: AppleEventScriptRunner = async (input) => {
        const result = await runner(input);
        if (input.stepName === 'reopen-indd-derivative' && result.parsedResult?.ok) {
          const docId = Number(result.parsedResult.documentId);
          if (Number.isFinite(docId)) {
            reopenedHandleRef.current = {
              nativeDocumentId: docId,
              filePath: String(result.parsedResult.filePath ?? plannedDerivativeInddPath),
            };
          }
        }
        return result;
      };

      let pipelineThrew = false;
      try {
        if (composedIdmlStatBefore && composedPreDispatch) {
          // Step C (composed-IDML mode): Pre-save inspection & verification (NEVER call placeDocxIntoNativeStory)
          const startPreSaveInspect = performance.now();
          const preSaveReport = await inspectComposedNativeDocument({
            runDir,
            stepName: '03-inspect-composed-pre-save',
            targetDocument: {
              nativeDocumentId: nativeDocId,
              filePath: null,
            },
            allowUnsaved: true,
            includeStoryContents: true,
            runner,
            timeoutMs: request.options?.timeoutMs,
          });
          if (preSaveReport.document.pageCount < 2) {
            throw new ComposedIdmlVerificationError(
              'NATIVE_COMPOSED_INSPECTION_FAILED',
              `Pre-save native document must have >= 2 pages, got ${preSaveReport.document.pageCount}.`,
            );
          }
          preSaveMapping = buildAndVerifyIdmlToNativeIdentityMapping({
            idmlReport: composedPreDispatch.composedReport,
            nativeReport: preSaveReport,
            expectedStoryId: effectiveStoryId,
            expectedOrderedFrameIds: composedPreDispatch.expectedOrderedFrameIds,
            expectedBlocks: composedPreDispatch.expectedBlocks,
            stage: 'pre-save',
          });
          const preSaveNativeStory = preSaveReport.stories.find((s) => s.id === preSaveMapping!.nativeStoryId);
          preSaveTextFidelity = verifyNativeStoryTextFidelity({
            expectedBlocks: composedPreDispatch.expectedBlocks,
            nativeStoryContents: preSaveNativeStory?.contents ?? null,
          });
          preSaveTypography = verifyComposedNativeTypographyAndFonts({
            nativeReport: preSaveReport,
            targetNativeStoryId: preSaveMapping.nativeStoryId,
            mappedNativeFrameIds: preSaveMapping.frameMappings.map((m) => m.nativeFrameId),
            expectedBlocks: composedPreDispatch.expectedBlocks,
            expectedFontFamilies: composedPreDispatch.effectiveExpectedFontFamilies,
            expectedStyleMetrics: composedPreDispatch.effectiveExpectedStyleMetrics,
          });
          placementMs = Math.round((performance.now() - startPreSaveInspect) * 100) / 100;

          await lock.heartbeat({ step: 'saving-derivative-indd' });

          // Step D: Save + close + reopen derivative INDD, then post-reopen inspection & verification
          const startDerivative = performance.now();
          derivativeReceipt = await produceEditableInddDerivative({
            runDir,
            targetDocument: {
              nativeDocumentId: nativeDocId,
              filePath: null,
            },
            allowUnsavedTarget: true,
            destinationInddPath: plannedDerivativeInddPath,
            allowedFolder: runDir,
            sourceFilesToProtect: [docxStat.canonicalPath, composedIdmlStatBefore.canonicalPath],
            runner: derivativeRunner,
            timeoutMs: request.options?.timeoutMs,
            verifyReopen: true,
          });
          const activeDocHandle = {
            nativeDocumentId: derivativeReceipt.reopenedNativeDocumentId ?? nativeDocId,
            filePath: derivativeReceipt.derivativeInddPath,
          };
          reopenedHandleRef.current = activeDocHandle;

          await lock.heartbeat({ step: 'inspecting-composed-post-reopen' });

          const postReopenReport = await inspectComposedNativeDocument({
            runDir,
            stepName: '06-inspect-composed-post-reopen',
            targetDocument: activeDocHandle,
            allowUnsaved: false,
            includeStoryContents: true,
            runner,
            timeoutMs: request.options?.timeoutMs,
          });
          if (postReopenReport.document.pageCount < 2) {
            throw new ComposedIdmlVerificationError(
              'NATIVE_COMPOSED_INSPECTION_FAILED',
              `Post-reopen native document must have >= 2 pages, got ${postReopenReport.document.pageCount}.`,
            );
          }
          postReopenMapping = buildAndVerifyIdmlToNativeIdentityMapping({
            idmlReport: composedPreDispatch.composedReport,
            nativeReport: postReopenReport,
            expectedStoryId: effectiveStoryId,
            expectedOrderedFrameIds: composedPreDispatch.expectedOrderedFrameIds,
            expectedBlocks: composedPreDispatch.expectedBlocks,
            stage: 'post-reopen',
          });
          const postReopenNativeStory = postReopenReport.stories.find((s) => s.id === postReopenMapping!.nativeStoryId);
          postReopenTextFidelity = verifyNativeStoryTextFidelity({
            expectedBlocks: composedPreDispatch.expectedBlocks,
            nativeStoryContents: postReopenNativeStory?.contents ?? null,
          });
          postReopenTypography = verifyComposedNativeTypographyAndFonts({
            nativeReport: postReopenReport,
            targetNativeStoryId: postReopenMapping.nativeStoryId,
            mappedNativeFrameIds: postReopenMapping.frameMappings.map((m) => m.nativeFrameId),
            expectedBlocks: composedPreDispatch.expectedBlocks,
            expectedFontFamilies: composedPreDispatch.effectiveExpectedFontFamilies,
            expectedStyleMetrics: composedPreDispatch.effectiveExpectedStyleMetrics,
          });
          derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

          await lock.heartbeat({ step: 'exporting-pdf-proof' });

          // Step E: Export & inspect multi-page PDF proof
          const startPdf = performance.now();
          const expectedParagraphs = composedPreDispatch.expectedBlocks.map((b) => b.text);
          if (composedMode === 'live-qualification') {
            pdfReceipt = await exportNativePdfProof({
              runDir,
              targetDocument: activeDocHandle,
              destinationPdfPath: plannedProofPdfPath,
              allowedFolder: runDir,
              pdfExportPreset: approvedPdfExportPreset,
              jobId: request.jobId,
              sourceSha256: docxStat.sha256,
              derivativeSha256: derivativeReceipt.derivativeSha256,
              hostVersion: `${hostInfo.name} ${hostInfo.version}`,
              runner,
              timeoutMs: request.options?.timeoutMs,
              minPageCount: 2,
              expectedTextParagraphs: expectedParagraphs,
              prohibitCustomInspector: true,
              allowDiagnosticFallback: false,
              requireFullCapabilityExtractor: true,
              rejectUnexpectedText: true,
            });
            assertLivePdfQualificationAcceptance(pdfReceipt, expectedParagraphs);
          } else {
            pdfReceipt = await exportNativePdfProof({
              runDir,
              targetDocument: activeDocHandle,
              destinationPdfPath: plannedProofPdfPath,
              allowedFolder: runDir,
              pdfExportPreset: approvedPdfExportPreset,
              jobId: request.jobId,
              sourceSha256: docxStat.sha256,
              derivativeSha256: derivativeReceipt.derivativeSha256,
              hostVersion: `${hostInfo.name} ${hostInfo.version}`,
              runner,
              timeoutMs: request.options?.timeoutMs,
              minPageCount: 2,
              expectedTextParagraphs: expectedParagraphs,
              prohibitCustomInspector: false,
              allowDiagnosticFallback: Boolean(request.options?.allowDiagnosticFallback),
              requireFullCapabilityExtractor: false,
              rejectUnexpectedText: true,
              pdfInspector: request.options?.pdfInspector,
              ...(request.options?.popplerSearchDirs !== undefined
                ? { popplerSearchDirs: request.options.popplerSearchDirs }
                : {}),
            });
          }
          pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
        } else {
          // Step C: Roadmap Task #06 — Native DOCX placement into authorized Story
          const startPlacement = performance.now();
          placementReceipt = await placeDocxIntoNativeStory({
            runDir,
            docxBuffer,
            docxSha256: docxStat.sha256,
            targetDocument: {
              nativeDocumentId: nativeDocId,
              filePath: workingInddPath!,
            },
            targetStoryId: effectiveStoryId,
            semanticContext: effectiveContext,
            expectedVersion: request.expectedVersion,
            currentPlanVersion: request.currentPlanVersion,
            expectedDocumentFingerprint: request.expectedDocumentFingerprint,
            operationId: request.approvedOperationId,
            ...(request.overflowLayout !== undefined
              ? {
                  overflowLayout: request.overflowLayout,
                  expectedOverflowPlanRevision: request.expectedOverflowPlanRevision ?? request.currentPlanVersion,
                  ...(request.expectedOverflowFrameAssignmentsHash !== undefined
                    ? { expectedOverflowFrameAssignmentsHash: request.expectedOverflowFrameAssignmentsHash }
                    : {}),
                }
              : {}),
            runner,
            timeoutMs: request.options?.timeoutMs,
          });
          placementMs = Math.round((performance.now() - startPlacement) * 100) / 100;

          await lock.heartbeat({ step: 'saving-derivative-indd' });

          // Step D: Roadmap Task #07 — Editable INDD derivative production
          const startDerivative = performance.now();
          const destinationInddPath = plannedDerivativeInddPath;
          derivativeReceipt = await produceEditableInddDerivative({
            runDir,
            targetDocument: {
              nativeDocumentId: nativeDocId,
              filePath: workingInddPath!,
            },
            destinationInddPath,
            allowedFolder: runDir,
            sourceFilesToProtect: request.templateInddPath
              ? [docxStat.canonicalPath, request.templateInddPath]
              : [docxStat.canonicalPath],
            runner: derivativeRunner,
            timeoutMs: request.options?.timeoutMs,
            verifyReopen,
          });
          derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

          await lock.heartbeat({ step: 'exporting-pdf-proof' });

          // Step E: Roadmap Task #08 — Native PDF proof export
          const startPdf = performance.now();
          const destinationPdfPath = plannedProofPdfPath;
          const activeDocHandle = {
            nativeDocumentId: derivativeReceipt.reopenedNativeDocumentId ?? nativeDocId,
            filePath: derivativeReceipt.derivativeInddPath,
          };
          pdfReceipt = await exportNativePdfProof({
            runDir,
            targetDocument: activeDocHandle,
            destinationPdfPath,
            allowedFolder: runDir,
            pdfExportPreset: approvedPdfExportPreset,
            jobId: request.jobId,
            sourceSha256: docxStat.sha256,
            derivativeSha256: derivativeReceipt.derivativeSha256,
            hostVersion: `${hostInfo.name} ${hostInfo.version}`,
            runner,
            timeoutMs: request.options?.timeoutMs,
          });
          pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
        }
      } catch (pipelineErr) {
        pipelineThrew = true;
        // Record recovery barrier on pipeline error
        await recordPostDispatchBarrier({
          primaryError: pipelineErr,
          reason: String(pipelineErr),
          stage: 'publishing-pipeline',
          recordMetadata: {
            workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
            destinationInddPath: derivativeReceipt?.derivativeInddPath ?? plannedDerivativeInddPath,
            destinationPdfPath: pdfReceipt?.pdfPath ?? plannedProofPdfPath,
            details: { error: String(pipelineErr) },
          },
        });
        throw pipelineErr;
      } finally {
        await lock.heartbeat({ step: 'closing-host-document' }).catch(() => undefined);
        // Step F: Safe Target Document Close
        const startClose = performance.now();
        let closeError: unknown = null;
        try {
          const closeTarget = reopenedHandleRef.current
            ? {
                nativeDocumentId: reopenedHandleRef.current.nativeDocumentId,
                expectedPath: reopenedHandleRef.current.filePath,
                allowUnsaved: false,
              }
            : derivativeReceipt
            ? {
                nativeDocumentId: nativeDocId,
                expectedPath: derivativeReceipt.derivativeInddPath,
                allowUnsaved: false,
              }
            : composedIdmlStatBefore
            ? {
                nativeDocumentId: nativeDocId,
                expectedPath: undefined,
                allowUnsaved: true,
              }
            : {
                nativeDocumentId: nativeDocId,
                expectedPath: workingInddPath ?? undefined,
                allowUnsaved: false,
              };
          const closeReceipt = await safeCloseTargetDocument({
            runDir,
            stepName: 'safe-close-target-document',
            runner,
            expectedNativeDocumentId: closeTarget.nativeDocumentId,
            expectedPath: closeTarget.expectedPath,
            allowUnsaved: closeTarget.allowUnsaved,
            timeoutMs: 10_000,
          });
          postCloseCount = closeReceipt.remainingDocumentCount;
        } catch (closeErr) {
          closeError = closeErr;
        }
        closeMs = Math.round((performance.now() - startClose) * 100) / 100;
        if (closeError) {
          await recordPostDispatchBarrier({
            primaryError: closeError,
            reason: String(closeError),
            stage: 'target-cleanup-outcome-ambiguous',
            recordMetadata: {
              nativeDocId,
              workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: { error: String(closeError), step: 'target-cleanup-outcome-ambiguous' },
            },
          });
        }
        if (closeError && !pipelineThrew) {
          throw closeError;
        }
      }

      // Verify original template / composed IDML / source DOCX bytes after close
      if (templateStatBefore && request.templateInddPath) {
        let templateStatAfter: FileDigestAndStat;
        try {
          templateStatAfter = await verifyAndHashRegularFile(request.templateInddPath);
        } catch (verifyErr) {
          await recordPostDispatchBarrier({
            primaryError: verifyErr,
            reason: `Post-close template integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: workingInddPath ?? plannedWorkingInddPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: String(verifyErr),
                step: 'source-immutability-check',
                target: 'template-indd',
                beforeSha256: templateStatBefore.sha256,
              },
            },
          });
          throw verifyErr;
        }
        if (templateStatAfter.sha256 !== templateStatBefore.sha256) {
          const primaryError = new Error(
            `TEMPLATE MUTATION DETECTED: Source template ${request.templateInddPath} was modified!`,
          );
          await recordPostDispatchBarrier({
            primaryError,
            reason: 'Source template mutated during run.',
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: workingInddPath ?? plannedWorkingInddPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: 'Source template mutated during run.',
                step: 'source-immutability-check',
                beforeSha256: templateStatBefore.sha256,
                afterSha256: templateStatAfter.sha256,
              },
            },
          });
          throw primaryError;
        }
      }

      let docxStatAfter: FileDigestAndStat | null = null;
      let composedStatAfter: FileDigestAndStat | null = null;
      if (composedIdmlStatBefore && request.composedIdmlPath) {
        try {
          docxStatAfter = await verifyAndHashRegularFile(request.docxPath);
        } catch (verifyErr) {
          await recordPostDispatchBarrier({
            primaryError: verifyErr,
            reason: `Post-close source DOCX integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: String(verifyErr),
                step: 'source-immutability-check',
                target: 'source-docx',
                beforeSha256: docxStat.sha256,
              },
            },
          });
          throw verifyErr;
        }
        if (docxStatAfter.sha256 !== docxStat.sha256) {
          const primaryError = new Error(
            `SOURCE MUTATION DETECTED: Source DOCX ${request.docxPath} was modified! (before=${docxStat.sha256}, after=${docxStatAfter.sha256})`,
          );
          await recordPostDispatchBarrier({
            primaryError,
            reason: 'Source DOCX mutated during composed IDML run.',
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              details: { error: 'Source DOCX mutated during composed IDML run.', step: 'source-immutability-check' },
            },
          });
          throw primaryError;
        }
        try {
          composedStatAfter = await verifyAndHashRegularFile(request.composedIdmlPath);
        } catch (verifyErr) {
          await recordPostDispatchBarrier({
            primaryError: verifyErr,
            reason: `Post-close composed IDML integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: String(verifyErr),
                step: 'source-immutability-check',
                target: 'composed-idml',
                beforeSha256: composedIdmlStatBefore.sha256,
              },
            },
          });
          throw verifyErr;
        }
        if (composedStatAfter.sha256 !== composedIdmlStatBefore.sha256) {
          const primaryError = new Error(
            `SOURCE MUTATION DETECTED: Composed IDML ${request.composedIdmlPath} was modified! (before=${composedIdmlStatBefore.sha256}, after=${composedStatAfter.sha256})`,
          );
          await recordPostDispatchBarrier({
            primaryError,
            reason: 'Composed IDML mutated during run.',
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              details: { error: 'Composed IDML mutated during run.', step: 'source-immutability-check' },
            },
          });
          throw primaryError;
        }
      }

      if (postCloseCount !== 0) {
        const primaryError = new Error(`Host cleanup failed: ${postCloseCount} document(s) remained open after close.`);
        await recordPostDispatchBarrier({
          primaryError,
          reason: `${postCloseCount} document(s) remained open after close.`,
          stage: 'target-cleanup-incomplete',
          recordMetadata: {
            nativeDocId,
            workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
            details: { error: `${postCloseCount} document(s) remained open after close.`, step: 'target-cleanup-incomplete' },
          },
        });
        throw primaryError;
      }

      const composedReady =
        composedIdmlStatBefore !== null &&
        composedPreDispatch !== null &&
        workingIdmlCopyStat !== null &&
        preSaveMapping !== null &&
        postReopenMapping !== null &&
        preSaveTextFidelity !== null &&
        postReopenTextFidelity !== null &&
        preSaveTypography !== null &&
        postReopenTypography !== null &&
        docxStatAfter !== null &&
        composedStatAfter !== null;

      if ((!composedIdmlStatBefore && !placementReceipt) || (composedIdmlStatBefore && !composedReady) || !derivativeReceipt || !pdfReceipt) {
        throw new Error('Publishing pipeline did not complete all stages.');
      }

      const totalMs = Math.round((performance.now() - startTotalMs) * 100) / 100;
      const now = new Date().toISOString();

      // Cryptographic provenance digest
      const provenancePayload = {
        jobId: request.jobId,
        runId,
        host: { name: hostInfo.name, version: hostInfo.version },
        sourceDocxSha256: docxStat.sha256,
        ...(composedIdmlStatBefore ? { composedIdmlSha256: composedIdmlStatBefore.sha256 } : {}),
        targetStoryId: effectiveStoryId,
        derivativeSha256: derivativeReceipt.derivativeSha256,
        pdfSha256: pdfReceipt.pdfSha256,
        proofClassification: pdfReceipt.proofClassification,
        timestamp: now,
      };
      const provenanceDigest = createHash('sha256')
        .update(JSON.stringify(provenancePayload), 'utf8')
        .digest('hex');

      const composedIdmlQualification: ComposedIdmlQualificationSummary | undefined = composedReady
        ? {
            qualificationEvidenceMode:
              composedMode === 'live-qualification'
                ? 'live-poppler-verified'
                : 'synthetic-harness-non-qualification',
            liveQualificationAccepted: composedMode === 'live-qualification',
            composedIdmlPath: composedIdmlStatBefore!.canonicalPath,
            composedIdmlSha256Before: composedIdmlStatBefore!.sha256,
            composedIdmlSha256After: composedStatAfter!.sha256,
            sourceDocxSha256Before: docxStat.sha256,
            sourceDocxSha256After: docxStatAfter!.sha256,
            workingCopyPath: workingIdmlCopyStat!.canonicalPath,
            workingCopySha256: workingIdmlCopyStat!.sha256,
            storyOverwriteBypassed: true,
            preSaveMapping: preSaveMapping!,
            postReopenMapping: postReopenMapping!,
            preSaveTextFidelity: preSaveTextFidelity!,
            postReopenTextFidelity: postReopenTextFidelity!,
            preSaveTypography: preSaveTypography!,
            postReopenTypography: postReopenTypography!,
            pdfPageCount: pdfReceipt.pageCount ?? pdfReceipt.pdfInspection?.pageCount ?? 0,
            pdfTextStatus: pdfReceipt.pdfTextStatus,
            ...(pdfReceipt.extractorTrust !== undefined ? { extractorTrust: pdfReceipt.extractorTrust } : {}),
            ...(pdfReceipt.pdfInspection !== undefined ? { pdfInspection: pdfReceipt.pdfInspection } : {}),
          }
        : undefined;

      const receipt: NativePublishingEngineReceipt = {
        ok: true,
        jobId: request.jobId,
        runId,
        runDir,
        host: {
          name: hostInfo.name,
          version: hostInfo.version,
          preflightDocumentCount: hostInfo.documentCount,
          postCloseDocumentCount: postCloseCount,
        },
        sourceDocx: {
          path: docxStat.canonicalPath,
          sha256: docxStat.sha256,
          sizeBytes: docxStat.sizeBytes,
        },
        placement: composedReady
          ? {
              targetStoryId: effectiveStoryId,
              placedBlockCount: composedPreDispatch!.expectedBlocks.length,
              placedCharacterCount: postReopenTextFidelity!.characterCount,
              placedParagraphCount: postReopenTextFidelity!.paragraphCount,
              textMatchVerified: true,
              overflows: false,
            }
          : {
              targetStoryId: placementReceipt!.targetStoryId,
              placedBlockCount: placementReceipt!.placedBlockCount,
              placedCharacterCount: placementReceipt!.placedCharacterCount,
              placedParagraphCount: placementReceipt!.placedParagraphCount,
              textMatchVerified: placementReceipt!.textMatchVerified,
              overflows: placementReceipt!.overflows,
            },
        derivativeIndd: {
          path: derivativeReceipt.derivativeInddPath,
          sha256: derivativeReceipt.derivativeSha256,
          sizeBytes: derivativeReceipt.derivativeSizeBytes,
          saved: derivativeReceipt.savedStateVerified,
          reopenVerified: derivativeReceipt.reopenVerified,
        },
        pdfProof: {
          path: pdfReceipt.pdfPath,
          sha256: pdfReceipt.pdfSha256,
          sizeBytes: pdfReceipt.pdfSizeBytes,
          classification: pdfReceipt.proofClassification,
          exportPreset: pdfReceipt.pdfExportPreset,
          ...(pdfReceipt.pageCount !== undefined ? { pageCount: pdfReceipt.pageCount } : {}),
          ...(composedReady ? { pdfTextStatus: pdfReceipt.pdfTextStatus } : {}),
          ...(composedReady && pdfReceipt.extractorTrust !== undefined ? { extractorTrust: pdfReceipt.extractorTrust } : {}),
          ...(pdfReceipt.pdfInspection !== undefined ? { pdfInspection: pdfReceipt.pdfInspection } : {}),
          preflightSummary: pdfReceipt.preflightSummary,
        },
        ...(composedIdmlQualification ? { composedIdmlQualification } : {}),
        provenanceDigest,
        jobDispatchReceipt,
        timingsMs: {
          preflightMs,
          fixtureMs,
          placementMs,
          derivativeSaveMs,
          pdfExportMs,
          closeMs,
          totalMs,
        },
        capturedAt: now,
      };

      const manifestPath = path.join(runDir, 'manifest.json');
      await writeFile(
        manifestPath,
        JSON.stringify({ status: 'native-publishing-complete', receipt }, null, 2),
        'utf8',
      );

      // Persist terminal evidence only after the completion manifest exists.
      // A crash before this transition leaves EXECUTING + the dispatched lock,
      // which recovery treats as uncertain until the manifest or operator proof is checked.
      await recoveryStore.recordTransition(request.jobId, 'COMPLETED', {
        workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
        destinationInddPath: derivativeReceipt.derivativeInddPath,
        destinationPdfPath: pdfReceipt.pdfPath,
        expectedInddSha256: derivativeReceipt.derivativeSha256,
        expectedPdfSha256: pdfReceipt.pdfSha256,
        details: { status: 'complete', runId },
      });
      await lock.transitionState('response-received', { runId, status: 'complete' });
      await jobLifecycleHooks?.onSucceeded?.({
        jobId: request.jobId,
        hostLockId: lock.payload.lockId,
        runDir,
      });

      return receipt;
    },
    {
      ...request.options?.durableLockOptions,
      workspaceRoot,
      lockFilePath: commitDispatchIntent ? COORDINATED_HOST_LOCK_PATH : resolveMachineWideLockFilePath(),
    },
    reservedLockId,
  );
}

// =============================================================================
// FW-1.5.1: Fail-Closed Synthetic End-to-End Native Publishing Pilot
// NEVER launches, attaches to, sends AppleEvents to, or mutates Adobe InDesign.
// =============================================================================

export type SyntheticPilotErrorCode =
  | 'ERR_APPROVAL_NOT_ACTIVE'
  | 'ERR_ACTOR_MISMATCH'
  | 'ERR_SCOPE_MISMATCH'
  | 'ERR_HOST_IDENTITY_NOT_ALLOWLISTED'
  | 'ERR_HOST_LOCK_UNAVAILABLE'
  | 'ERR_AUTO_RETRY_FORBIDDEN'
  | 'ERR_SYNTHETIC_WORKER_UNKNOWN_OUTCOME'
  | 'ERR_SOURCE_TAMPERED'
  | 'ERR_UNAUTHENTICATED_HOST_CLAIM_PROMOTION';

export class SyntheticPilotError extends Error {
  readonly code: SyntheticPilotErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: SyntheticPilotErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'SyntheticPilotError';
    this.code = code;
    this.details = details;
  }
}

export interface SyntheticPilotApprovalRecord {
  readonly approvalId: string;
  readonly status: 'approved' | 'pending' | 'revoked' | 'expired';
  readonly actorId: string;
  readonly expiresAt: string;
  readonly projectId: string;
  readonly documentId: string;
  readonly targetStoryId: string;
  readonly expectedVersion: number;
  readonly documentFingerprint: string;
}

export interface SyntheticHostObservationClaim {
  readonly trust: 'synthetic-mock' | 'host-observed' | 'authenticated-worker-verified';
  readonly requestedProofClassification?: string;
  readonly authenticatedWorkerVerified?: boolean;
  readonly hostReportedName?: string;
  readonly hostReportedVersion?: string;
}

export interface SyntheticPilotClaimHooks {
  readonly claimId: string;
  readonly onAdmitted?: () => void | Promise<void>;
  readonly onDispatched?: () => void | Promise<void>;
  readonly onUnknownOutcome?: (reason: string) => void | Promise<void>;
  readonly onCompleted?: (evidenceDigest: string) => void | Promise<void>;
}

export interface SyntheticNativePublishingPilotInput {
  readonly jobId: string;
  readonly runId?: string;
  readonly workspaceRoot: string;
  readonly materializationPath: string;
  readonly materializationId: string;
  readonly sourceDocxPath?: string;
  readonly projectId: string;
  readonly documentId: string;
  readonly targetStoryId: string;
  readonly issuePlanId: string;
  readonly issuePlanVersion: number;
  readonly documentFingerprint: string;
  readonly actorId: string;
  readonly hostIdentity: string;
  readonly allowedHostIdentities?: readonly string[];
  readonly approval: SyntheticPilotApprovalRecord;
  readonly hostLockPath: string;
  readonly workerLockPath: string;
  readonly recoveryStore?: DurableRecoveryStore;
  readonly claimHooks?: SyntheticPilotClaimHooks;
  readonly hostClaim?: SyntheticHostObservationClaim;
  readonly deadlineMs?: number;
  readonly workerOptions?: Pick<SyntheticWorkerOptions, 'spawn' | 'timeoutMs' | 'signal' | 'onLifecycle' | 'sessionId' | 'nonce' | 'now'>;
  /** Optional seam invoked after worker returns and before final hash check (for tamper tests). */
  readonly afterWorkerHook?: () => void | Promise<void>;
  readonly now?: () => number;
}

export interface SyntheticNativePublishingPilotEvidence {
  readonly ok: true;
  readonly jobId: string;
  readonly runId: string;
  readonly claimId: string | null;
  readonly evidenceMode: 'synthetic-pilot-only';
  readonly proofClassification: 'synthetic-mock-receipt';
  readonly nativeMutationEnabled: false;
  readonly nativeCommandDispatches: 0;
  readonly nativeLayoutVerified: false;
  readonly hostContacted: false;
  readonly hostIdentity: string;
  readonly actorId: string;
  readonly approvalId: string;
  readonly targetStoryId: string;
  readonly materialization: {
    readonly path: string;
    readonly sha256Before: string;
    readonly sha256After: string;
    readonly integrityVerified: true;
    readonly sizeBytes: number;
  };
  readonly sourceDocx: {
    readonly path: string;
    readonly sha256Before: string;
    readonly sha256After: string;
    readonly integrityVerified: true;
    readonly sizeBytes: number;
  } | null;
  readonly workerReceipt: SyntheticReadinessReceipt;
  readonly lifecycleEvents: readonly SyntheticLifecycleEvent[];
  readonly evidenceDigest: string;
  readonly capturedAt: string;
}

/**
 * Runs a fail-closed synthetic end-to-end publishing pilot:
 * approval -> claim admission -> host allowlist -> recovery barrier check ->
 * durable host lock -> isolated synthetic readiness worker -> byte integrity check ->
 * honestly labeled non-native evidence.
 *
 * Strictly guarantees `nativeMutationEnabled: false`, `nativeCommandDispatches: 0`,
 * `hostContacted: false`, and `nativeLayoutVerified: false`.
 */
export async function runSyntheticNativePublishingPilot(
  input: SyntheticNativePublishingPilotInput,
): Promise<SyntheticNativePublishingPilotEvidence> {
  const nowMs = (input.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const runId = input.runId ?? `syn-pilot-${nowMs.toString(16)}-${randomUUID().slice(0, 8)}`;

  // 1. Refuse any attempt to promote unauthenticated/host-observed claims to native-app-verified.
  if (input.hostClaim) {
    const wantsNativeVerified = input.hostClaim.requestedProofClassification === 'native-app-verified';
    const isUnauthenticatedHostObserved =
      input.hostClaim.trust === 'host-observed' && input.hostClaim.authenticatedWorkerVerified !== true;
    if (wantsNativeVerified || isUnauthenticatedHostObserved) {
      throw new SyntheticPilotError(
        'ERR_UNAUTHENTICATED_HOST_CLAIM_PROMOTION',
        'Unauthenticated or synthetic host-observed claims cannot be promoted to native-app-verified.',
        {
          trust: input.hostClaim.trust,
          requestedProofClassification: input.hostClaim.requestedProofClassification ?? null,
          authenticatedWorkerVerified: Boolean(input.hostClaim.authenticatedWorkerVerified),
        },
      );
    }
  }

  // 2. Validate approval status, expiration, actor, and scope (fail closed).
  const { approval } = input;
  if (!approval || approval.status !== 'approved') {
    throw new SyntheticPilotError(
      'ERR_APPROVAL_NOT_ACTIVE',
      `Approval is not active (status=${String(approval?.status ?? 'missing')}).`,
    );
  }
  const expiresAtMs = Date.parse(approval.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new SyntheticPilotError(
      'ERR_APPROVAL_NOT_ACTIVE',
      `Approval expired or has invalid expiry (${approval.expiresAt}).`,
    );
  }
  if (!input.actorId || approval.actorId !== input.actorId) {
    throw new SyntheticPilotError(
      'ERR_ACTOR_MISMATCH',
      `Actor mismatch: approval bound to "${approval.actorId}", caller supplied "${input.actorId}".`,
    );
  }
  if (
    approval.projectId !== input.projectId ||
    approval.documentId !== input.documentId ||
    approval.targetStoryId !== input.targetStoryId ||
    approval.expectedVersion !== input.issuePlanVersion ||
    approval.documentFingerprint !== input.documentFingerprint
  ) {
    throw new SyntheticPilotError(
      'ERR_SCOPE_MISMATCH',
      'Approval scope does not match the requested project, document, story, version, or fingerprint.',
    );
  }

  // 3. Validate host identity against approved allowlist (when provided).
  let validatedHostIdentity: string;
  try {
    validatedHostIdentity = validateHostIdentity(input.hostIdentity, input.allowedHostIdentities);
  } catch (err) {
    throw new SyntheticPilotError(
      'ERR_HOST_IDENTITY_NOT_ALLOWLISTED',
      err instanceof Error ? err.message : String(err),
    );
  }

  // 4. Refuse blind retry if a prior recovery barrier exists for this job.
  const recoveryStore = input.recoveryStore ?? new DurableRecoveryStore(input.workspaceRoot);
  const existingRecord = await recoveryStore.getJobRecord(input.jobId);
  try {
    assertNoAutoRetryAllowed(existingRecord);
  } catch (err) {
    throw new SyntheticPilotError(
      'ERR_AUTO_RETRY_FORBIDDEN',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (existingRecord) {
    throw new SyntheticPilotError(
      'ERR_AUTO_RETRY_FORBIDDEN',
      `Job ${input.jobId} already has a durable recovery record in state ${existingRecord.state}; replay is forbidden.`,
    );
  }

  // 5. Verify and hash materialization (and optional source DOCX) BEFORE acquiring lock / dispatching.
  const materializationBefore = await verifyAndHashRegularFile(input.materializationPath);
  const sourceDocxBefore = input.sourceDocxPath
    ? await verifyAndHashRegularFile(input.sourceDocxPath)
    : null;
  const workspaceRealRoot = await realpath(path.resolve(input.workspaceRoot));

  const catalogRequestDigest = createHash('sha256')
    .update(JSON.stringify({
      jobId: input.jobId,
      runId,
      approvalId: approval.approvalId,
      actorId: input.actorId,
      projectId: input.projectId,
      documentId: input.documentId,
      targetStoryId: input.targetStoryId,
      issuePlanId: input.issuePlanId,
      issuePlanVersion: input.issuePlanVersion,
      materializationSha256: materializationBefore.sha256,
      sourceDocxSha256: sourceDocxBefore?.sha256 ?? null,
    }), 'utf8')
    .digest('hex');

  // 6. Acquire durable host lock (fails closed on contention, symlink, multi-link, corrupt, or dead-PID barrier).
  let lock: Awaited<ReturnType<typeof acquireDurableHostLock>>;
  try {
    lock = await acquireDurableHostLock(input.jobId, {
      workspaceRoot: workspaceRealRoot,
      lockFilePath: input.hostLockPath,
      hostIdentity: validatedHostIdentity,
      allowedHostIdentities: input.allowedHostIdentities,
      heartbeatIntervalMs: 0,
    });
  } catch (err) {
    throw new SyntheticPilotError(
      'ERR_HOST_LOCK_UNAVAILABLE',
      err instanceof Error ? err.message : String(err),
    );
  }

  let preserveLock = false;
  const lifecycleEvents: SyntheticLifecycleEvent[] = [];

  try {
    await input.claimHooks?.onAdmitted?.();
    await recoveryStore.recordTransition(input.jobId, 'PENDING', {
      runId,
      runDir: workspaceRealRoot,
      targetStoryId: input.targetStoryId,
      docxSha256: sourceDocxBefore?.sha256 ?? materializationBefore.sha256,
      expectedVersion: input.issuePlanVersion,
      details: { mode: 'synthetic-pilot-only', hostIdentity: validatedHostIdentity },
    });
    await recoveryStore.recordTransition(input.jobId, 'ACQUIRED', {
      runId,
      hostLockId: lock.payload.lockId,
    });

    await lock.transitionState('dispatched', {
      runId,
      mode: 'synthetic-pilot-only',
      nativeCommandDispatches: 0,
    });
    await recoveryStore.recordTransition(input.jobId, 'EXECUTING', {
      runId,
      details: {
        mode: 'synthetic-pilot-only',
        host: { name: validatedHostIdentity, version: 'synthetic-only' },
        nativeCommandDispatches: 0,
      },
    });
    await input.claimHooks?.onDispatched?.();

    const recordSyntheticBarrier = async (params: {
      readonly primaryError: unknown;
      readonly reason: string;
      readonly stage: string;
      readonly extraRecordDetails?: Record<string, unknown>;
    }): Promise<PostDispatchBarrierDiagnostics> => {
      preserveLock = true;
      let recoveryBarrierPersisted = false;
      let recoveryBarrierError: string | undefined;
      try {
        await recoveryStore.recordTransition(input.jobId, 'UNKNOWN_RECOVERY_BARRIER', {
          details: {
            error: params.reason,
            step: params.stage,
            ...params.extraRecordDetails,
          },
        });
        recoveryBarrierPersisted = true;
      } catch (storeErr) {
        recoveryBarrierError = storeErr instanceof Error ? storeErr.message : String(storeErr);
      }

      let unknownOutcomeNotified = false;
      let unknownOutcomeHookError: string | undefined;
      if (input.claimHooks?.onUnknownOutcome) {
        try {
          await input.claimHooks.onUnknownOutcome(params.reason);
          unknownOutcomeNotified = true;
        } catch (hookErr) {
          unknownOutcomeHookError = hookErr instanceof Error ? hookErr.message : String(hookErr);
        }
      }

      let hostLockEscalated = false;
      let hostLockEscalationError: string | undefined;
      try {
        const lockDetails: Record<string, unknown> = {
          error: params.reason,
          step: params.stage,
          recoveryBarrierPersisted,
          ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
          ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
        };
        if (lock.state === 'dispatched' || lock.state === 'response-received') {
          await lock.transitionState('unknown-outcome', lockDetails);
        }
        if (lock.state === 'unknown-outcome') {
          await lock.transitionState('reconciliation-required', lockDetails);
        }
        hostLockEscalated = lock.state === 'reconciliation-required';
      } catch (escErr) {
        hostLockEscalationError = escErr instanceof Error ? escErr.message : String(escErr);
      }

      const diagnostics: PostDispatchBarrierDiagnostics = {
        stage: params.stage,
        recoveryBarrierPersisted,
        ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
        unknownOutcomeNotified,
        ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
        hostLockEscalated,
        hostLockStateAfter: lock.state,
        ...(hostLockEscalationError ? { hostLockEscalationError } : {}),
      };
      attachBarrierDiagnostics(params.primaryError, diagnostics);
      return diagnostics;
    };

    // 7. Run isolated synthetic readiness worker (hostContacted: false).
    let workerReceipt: SyntheticReadinessReceipt;
    try {
      workerReceipt = await runSyntheticReadinessWorker(
        {
          jobId: input.jobId,
          scope: {
            projectId: input.projectId,
            documentId: input.documentId,
            sourceArtifactId: sourceDocxBefore ? `src-${input.jobId}` : `mat-${input.jobId}`,
            sourceSha256: sourceDocxBefore?.sha256 ?? materializationBefore.sha256,
            derivativeArtifactId: input.materializationId,
            issuePlanId: input.issuePlanId,
            issuePlanVersion: input.issuePlanVersion,
            catalogRequestDigest,
          },
          materialization: {
            materializationId: input.materializationId,
            fileName: path.basename(materializationBefore.canonicalPath),
            sha256: materializationBefore.sha256,
            sizeBytes: materializationBefore.sizeBytes,
            device: materializationBefore.device,
            inode: materializationBefore.inode,
            linkCount: 1,
            workspaceRoot: workspaceRealRoot,
            absolutePath: materializationBefore.canonicalPath,
          },
          deadlineMs: input.deadlineMs ?? 10_000,
        },
        {
          lockPath: input.workerLockPath,
          spawn: input.workerOptions?.spawn,
          timeoutMs: input.workerOptions?.timeoutMs,
          signal: input.workerOptions?.signal,
          sessionId: input.workerOptions?.sessionId,
          nonce: input.workerOptions?.nonce,
          now: input.workerOptions?.now,
          onLifecycle: async (ev) => {
            lifecycleEvents.push(ev);
            await input.workerOptions?.onLifecycle?.(ev);
          },
        },
      );
    } catch (workerErr) {
      const reason = workerErr instanceof Error ? workerErr.message : String(workerErr);
      const diagnostics = await recordSyntheticBarrier({
        primaryError: workerErr,
        reason,
        stage: 'synthetic-worker-unknown-outcome',
        extraRecordDetails: { nativeCommandDispatches: 0 },
      });
      const barrierPhrase = diagnostics.recoveryBarrierPersisted
        ? 'lock preserved and recovery barrier recorded'
        : 'lock preserved (recovery barrier persistence failed; see diagnostics)';
      const pilotErr = new SyntheticPilotError(
        'ERR_SYNTHETIC_WORKER_UNKNOWN_OUTCOME',
        `Synthetic worker failed or timed out after dispatch; ${barrierPhrase} (no auto-retry): ${reason}`,
        { jobId: input.jobId, runId, barrierDiagnostics: diagnostics },
      );
      attachBarrierDiagnostics(pilotErr, diagnostics);
      throw pilotErr;
    }

    try {
      await input.afterWorkerHook?.();
    } catch (hookErr) {
      await recordSyntheticBarrier({
        primaryError: hookErr,
        reason: hookErr instanceof Error ? hookErr.message : String(hookErr),
        stage: 'post-worker-verification',
      });
      throw hookErr;
    }

    // 8. Re-verify source/materialization byte immutability (sha256_before === sha256_after).
    let materializationAfter: FileDigestAndStat;
    try {
      materializationAfter = await verifyAndHashRegularFile(input.materializationPath);
    } catch (verifyErr) {
      await recordSyntheticBarrier({
        primaryError: verifyErr,
        reason: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
        stage: 'source-integrity-check-failed',
      });
      throw verifyErr;
    }
    if (materializationAfter.sha256 !== materializationBefore.sha256) {
      const reason = `Materialization byte tampering detected: before=${materializationBefore.sha256}, after=${materializationAfter.sha256}`;
      const pilotErr = new SyntheticPilotError('ERR_SOURCE_TAMPERED', reason, {
        sha256Before: materializationBefore.sha256,
        sha256After: materializationAfter.sha256,
      });
      await recordSyntheticBarrier({
        primaryError: pilotErr,
        reason,
        stage: 'source-integrity-check-failed',
      });
      throw pilotErr;
    }

    let sourceDocxAfter: FileDigestAndStat | null = null;
    if (input.sourceDocxPath) {
      try {
        sourceDocxAfter = await verifyAndHashRegularFile(input.sourceDocxPath);
      } catch (verifyErr) {
        await recordSyntheticBarrier({
          primaryError: verifyErr,
          reason: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
          stage: 'source-docx-integrity-check-failed',
        });
        throw verifyErr;
      }
    }
    if (sourceDocxBefore && sourceDocxAfter && sourceDocxAfter.sha256 !== sourceDocxBefore.sha256) {
      const reason = `Source DOCX byte tampering detected: before=${sourceDocxBefore.sha256}, after=${sourceDocxAfter.sha256}`;
      const pilotErr = new SyntheticPilotError('ERR_SOURCE_TAMPERED', reason, {
        sha256Before: sourceDocxBefore.sha256,
        sha256After: sourceDocxAfter.sha256,
      });
      await recordSyntheticBarrier({
        primaryError: pilotErr,
        reason,
        stage: 'source-docx-integrity-check-failed',
      });
      throw pilotErr;
    }

    // 9. Build honestly labeled, deterministic synthetic evidence.
    const capturedAt = new Date((input.now ?? Date.now)()).toISOString();
    const digestPayload = {
      jobId: input.jobId,
      runId,
      claimId: input.claimHooks?.claimId ?? null,
      evidenceMode: 'synthetic-pilot-only',
      proofClassification: 'synthetic-mock-receipt',
      nativeMutationEnabled: false,
      nativeCommandDispatches: 0,
      nativeLayoutVerified: false,
      hostContacted: false,
      hostIdentity: validatedHostIdentity,
      actorId: input.actorId,
      approvalId: approval.approvalId,
      targetStoryId: input.targetStoryId,
      materializationSha256: materializationBefore.sha256,
      sourceDocxSha256: sourceDocxBefore?.sha256 ?? null,
      workerRequestDigest: workerReceipt.requestDigest,
    };
    const evidenceDigest = createHash('sha256')
      .update(JSON.stringify(digestPayload), 'utf8')
      .digest('hex');

    await recoveryStore.recordTransition(input.jobId, 'COMPLETED', {
      details: {
        status: 'synthetic-pilot-complete',
        evidenceMode: 'synthetic-pilot-only',
        nativeLayoutVerified: false,
        nativeCommandDispatches: 0,
        evidenceDigest,
      },
    });
    await lock.transitionState('response-received', {
      runId,
      status: 'synthetic-pilot-complete',
      evidenceDigest,
    });
    await input.claimHooks?.onCompleted?.(evidenceDigest);

    return Object.freeze({
      ok: true as const,
      jobId: input.jobId,
      runId,
      claimId: input.claimHooks?.claimId ?? null,
      evidenceMode: 'synthetic-pilot-only' as const,
      proofClassification: 'synthetic-mock-receipt' as const,
      nativeMutationEnabled: false as const,
      nativeCommandDispatches: 0 as const,
      nativeLayoutVerified: false as const,
      hostContacted: false as const,
      hostIdentity: validatedHostIdentity,
      actorId: input.actorId,
      approvalId: approval.approvalId,
      targetStoryId: input.targetStoryId,
      materialization: Object.freeze({
        path: materializationBefore.canonicalPath,
        sha256Before: materializationBefore.sha256,
        sha256After: materializationAfter.sha256,
        integrityVerified: true as const,
        sizeBytes: materializationBefore.sizeBytes,
      }),
      sourceDocx: sourceDocxBefore && sourceDocxAfter
        ? Object.freeze({
            path: sourceDocxBefore.canonicalPath,
            sha256Before: sourceDocxBefore.sha256,
            sha256After: sourceDocxAfter.sha256,
            integrityVerified: true as const,
            sizeBytes: sourceDocxBefore.sizeBytes,
          })
        : null,
      workerReceipt,
      lifecycleEvents: Object.freeze([...lifecycleEvents]),
      evidenceDigest,
      capturedAt,
    });
  } finally {
    if (!preserveLock && lock.state !== 'dispatched' && lock.state !== 'unknown-outcome' && lock.state !== 'reconciliation-required') {
      await lock.release('synthetic-pilot-complete');
    }
  }
}
