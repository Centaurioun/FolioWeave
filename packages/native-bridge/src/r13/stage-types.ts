import type { FitChange, adjustParagraphFlow } from "../controlled-fit.ts";
import type { SupportedNonFontLinkExtension } from '../../../contracts/src/r14/native-composition-delivery.ts';
import type {
  AppleEventScriptRunner,
  FileDigestAndStat,
} from '../appleevent-runner.ts';
import type { ComposedIdmlPreDispatchResult } from '../composed-idml-pre-dispatch.ts';
import type {
  ComposedNativeTypographyVerificationResult,
  IdmlToNativeIdentityMapping,
  NativeStoryTextFidelityResult,
  measureIssueContinuity,
  reconcileNativeIssue,
} from '../composed-idml-verification.ts';
import type { acquireDurableHostLock } from '../durable-host-lock.ts';
import type { InddDerivativeReceipt } from '../indd-derivative-service.ts';
import type {
  NativeJobDispatchTransitionReceipt,
  NativeJobLifecycleHooks,
} from '../native-publishing-admission.ts';
import type { NativePdfProofReceipt } from '../pdf-proof-service.ts';
import type { ExhaustivePlacementGuardFields } from '../placement-guard-builder.ts';
import type { DurableRecoveryStore } from '../recovery-engine.ts';
import type { NativeDocxPlacementReceipt } from '../story-placement-service.ts';

export type AcquiredDurableHostLock = Awaited<ReturnType<typeof acquireDurableHostLock>>;

export type CommitNativeDispatchIntent = (info: {
  jobId: string; hostLockId: string; runDir: string;
}) => NativeJobDispatchTransitionReceipt;

export type PrepareNativeHostLock = (info: {
  jobId: string; hostLockId: string; runDir: string;
}) => void;

export interface PreparedNativePublishingInvocation {
  readonly composedMode: 'live-qualification' | 'synthetic-harness';
  readonly approvedPdfExportPreset: string;
  readonly startTotalMs: number;
  readonly workspaceRoot: string;
  readonly runId: string;
  readonly runDir: string;
  readonly docxStat: FileDigestAndStat;
  readonly docxBuffer: Buffer;
  readonly templateStatBefore: FileDigestAndStat | null;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly composedPreDispatch: ComposedIdmlPreDispatchResult | null;
  readonly placementGuards: ExhaustivePlacementGuardFields;
  readonly approvedSet: ReadonlySet<string>;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
  readonly effectiveLockFilePath: string;
  readonly createRunner: (lock: AcquiredDurableHostLock) => AppleEventScriptRunner;
  readonly recoveryStore: DurableRecoveryStore;
  readonly jobLifecycleHooks: NativeJobLifecycleHooks;
  readonly reservedLockId: string | undefined;
}

export interface HostPreflightSummary {
  readonly name: string;
  readonly version: string;
  readonly modalState: boolean;
  readonly documentCount: number;
}

export interface HostPreflightAndDispatchResult {
  readonly hostInfo: HostPreflightSummary;
  readonly jobDispatchReceipt: NativeJobDispatchTransitionReceipt;
  readonly preflightMs: number;
}

export interface WorkingDocumentStageResult {
  readonly nativeDocId: number;
  readonly workingInddPath: string | null;
  readonly workingIdmlCopyStat: FileDigestAndStat | null;
  readonly effectiveStoryId: string;
  readonly fixtureMs: number;
}

export interface PublishingStageMutableState {
  issueContinuity?: ReturnType<typeof measureIssueContinuity> & {
    linkRepairs?: import('../staged-link-guard.ts').StagedLinkRepairs;
    flowAdjustments?: Awaited<ReturnType<typeof adjustParagraphFlow>>;
    fitChanges?: FitChange[];
    images?: Array<{ mtimeMs?: number; sha256: string; ext: SupportedNonFontLinkExtension; fit: 'contain' | 'cover'; pageIndex: number; frameRef: string }>;
    articles: ReturnType<typeof reconcileNativeIssue> };
  placementReceipt: NativeDocxPlacementReceipt | null;
  derivativeReceipt: InddDerivativeReceipt | null;
  pdfReceipt: NativePdfProofReceipt | null;
  preSaveMapping: IdmlToNativeIdentityMapping | null;
  postReopenMapping: IdmlToNativeIdentityMapping | null;
  preSaveTextFidelity: NativeStoryTextFidelityResult | null;
  postReopenTextFidelity: NativeStoryTextFidelityResult | null;
  preSaveTypography: ComposedNativeTypographyVerificationResult | null;
  postReopenTypography: ComposedNativeTypographyVerificationResult | null;
  readonly reopenedHandleRef: { current: { nativeDocumentId: number; filePath: string } | null };
  placementMs: number;
  derivativeSaveMs: number;
  pdfExportMs: number;
}

export function createPublishingStageState(): PublishingStageMutableState {
  return {
    placementReceipt: null,
    derivativeReceipt: null,
    pdfReceipt: null,
    preSaveMapping: null,
    postReopenMapping: null,
    preSaveTextFidelity: null,
    postReopenTextFidelity: null,
    preSaveTypography: null,
    postReopenTypography: null,
    reopenedHandleRef: { current: null },
    placementMs: 0,
    derivativeSaveMs: 0,
    pdfExportMs: 0,
  };
}
