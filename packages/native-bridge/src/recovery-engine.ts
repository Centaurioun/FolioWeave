import {type ArtifactObservation,assertExplicitRecoveryLockFilePath,sealReconciliationDetails,validReconciliationDigest,observeArtifact} from './recovery-observation.ts';
import { validateModalObservation } from './modal-observation.ts';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_WORKSPACE_ROOT,
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
} from './appleevent-runner.ts';
import { safeCloseTargetDocument } from './cleanup.ts';
import {
  isProcessRunning,
  probeProcessState,
  withCoordinatedHostLockMutation,
  type HostLockPayload,
} from './durable-host-lock.ts';

export type DurableJobState =
  | 'PENDING'
  | 'ACQUIRED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'UNKNOWN_RECOVERY_BARRIER'
  | 'RECONCILED'
  | 'FAILED';

export interface JobStateTransition {
  readonly state: DurableJobState;
  readonly timestamp: string;
  readonly details?: Record<string, unknown>;
}

export interface DurableJobRecord {
  readonly jobId: string;
  readonly runId: string;
  readonly state: DurableJobState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly targetStoryId: string;
  readonly docxSha256: string;
  readonly expectedVersion: number;
  readonly runDir: string;
  readonly hostLockId?: string;
  readonly nativeDocId?: number;
  readonly workingInddPath?: string;
  readonly destinationInddPath?: string;
  readonly destinationPdfPath?: string;
  readonly expectedInddSha256?: string;
  readonly expectedPdfSha256?: string;
  readonly barrierActive: boolean;
  readonly barrierReason?: string;
  readonly transitions: readonly JobStateTransition[];
  readonly reconciliationOutcome?: {
    readonly outcome: 'success-confirmed' | 'failure-cleaned' | 'manual-intervention-required';
    readonly reconciledAt: string;
    readonly details: Record<string, unknown>;
  };
}

export interface ReconciliationOptions {
  readonly runner?: AppleEventScriptRunner;
  readonly recoveryStore?: DurableRecoveryStore;
  readonly runDir?: string;
  /** Explicit host lock file path; production entrypoints pass COORDINATED_HOST_LOCK_PATH. */
  readonly lockFilePath: string;
  /** Explicit local-operator attestation that the old InDesign session was manually quit and relaunched. */
  readonly operatorQuiescence?: {
    readonly jobId: string;
    readonly lockId: string;
    readonly operatorId: string;
    readonly method: 'manual-quit-and-relaunch';
    readonly confirmedAt: string;
    readonly hostName: string;
    readonly hostVersion: string;
    /** Required for an interrupted read-only preflight before EXECUTING. */
    readonly hostIdentity?: string;
  };
}

export interface ReconciliationOutcome {
  readonly jobId: string;
  readonly status: 'reconciled-success' | 'reconciled-failure-cleaned' | 'reconciliation-blocked';
  readonly canReclaimLock: boolean;
  readonly details: Record<string, unknown>;
}

function isMatchingStoppedLockPayload(payload: HostLockPayload | null | undefined, jobId: string, lockId: string): payload is HostLockPayload {
  return payload !== null &&
    payload !== undefined &&
    typeof payload === 'object' &&
    Number.isSafeInteger(payload.pid) && payload.pid > 0 &&
    typeof payload.hostIdentity === 'string' && payload.hostIdentity.trim().length > 0 &&
    !/[\u0000-\u001f\u007f]/.test(payload.hostIdentity) &&
    payload.jobId === jobId && payload.lockId === lockId &&
    Number.isFinite(Date.parse(payload.acquiredAt)) && Number.isFinite(Date.parse(payload.heartbeatAt));
}

async function readMatchingStoppedLock(lockFilePath: string, jobId: string, lockId: string): Promise<HostLockPayload> {
  const before = await lstat(lockFilePath).catch(() => null);
  if (!before?.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new Error('HOST_LOCK_IDENTITY_MISMATCH: expected regular single-link host lock is missing or unsafe');
  }
  const handle = await open(lockFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let payload: HostLockPayload;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1) {
      throw new Error('HOST_LOCK_IDENTITY_MISMATCH: lock file changed while being read');
    }
    payload = JSON.parse(await handle.readFile('utf8')) as HostLockPayload;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('HOST_LOCK_EVIDENCE_CORRUPT: lock payload is not valid JSON');
    throw error;
  } finally {
    await handle.close();
  }
  if (!isMatchingStoppedLockPayload(payload, jobId, lockId)) {
    throw new Error('HOST_LOCK_IDENTITY_MISMATCH: lock payload does not match the requested job and lock');
  }
  const pidProbe = probeProcessState(payload.pid);
  if (pidProbe !== 'dead') {
    throw new Error(
      `HOST_LOCK_OWNER_STILL_RUNNING: original lock owner is active, restricted, or unverifiable (probe=${pidProbe})`,
    );
  }
  return payload;
}

function isRecoveryBarrierActive(record: DurableJobRecord): boolean {
  return record.barrierActive || record.state === 'UNKNOWN_RECOVERY_BARRIER';
}

function isAutoRetryTargetState(state: DurableJobState): boolean {
  return state === 'PENDING' || state === 'ACQUIRED' || state === 'EXECUTING';
}

/**
 * Guarantees that jobs in an uncertain or active recovery-barrier state
 * NEVER auto-retry a potentially completed mutation.
 */
export function assertNoAutoRetryAllowed(record: DurableJobRecord | null | undefined): void {
  if (!record) return;
  if (isRecoveryBarrierActive(record)) {
    throw new Error(
      `AUTO_RETRY_FORBIDDEN_RECOVERY_BARRIER: job ${record.jobId} is in ${record.state} (barrierActive=${record.barrierActive}); explicit reconciliation is required before any new attempt.`,
    );
  }
}

export class DurableRecoveryStore {
  private readonly storeDir: string;

  constructor(workspaceRoot?: string) {
    const root = path.resolve(workspaceRoot ?? DEFAULT_WORKSPACE_ROOT);
    this.storeDir = path.join(root, '.local', 'artifacts', 'recovery');
  }

  get storeDirectory(): string {
    return this.storeDir;
  }

  private getJobFilePath(jobId: string): string {
    return path.join(this.storeDir, `job-${jobId}.json`);
  }

  async recordTransition(
    jobId: string,
    state: DurableJobState,
    metadata?: Partial<DurableJobRecord> & { details?: Record<string, unknown> },
  ): Promise<DurableJobRecord> {
    await mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    const filePath = this.getJobFilePath(jobId);
    const existingRecord = await this.getJobRecord(jobId);
    const creatingRecord = existingRecord === null;
    if (state === 'PENDING' && existingRecord) {
      throw new Error('NATIVE_JOB_REPLAY_REFUSED: a durable job record already exists for this job ID');
    }
    if (existingRecord && isRecoveryBarrierActive(existingRecord) && isAutoRetryTargetState(state)) {
      throw new Error(
        `AUTO_RETRY_FORBIDDEN_RECOVERY_BARRIER: cannot transition job ${jobId} from ${existingRecord.state} back to ${state} without explicit reconciliation.`,
      );
    }
    const now = new Date().toISOString();
    if (state === 'RECONCILED' && metadata?.details) {
      const { evidenceDigest: _oldDigest, ...detailsWithoutDigest } = metadata.details;
      metadata = { ...metadata, details: sealReconciliationDetails({ ...detailsWithoutDigest, reconciledAt: now }) };
    }

    const transition: JobStateTransition = {
      state,
      timestamp: now,
      details: metadata?.details,
    };
    const isBarrier = state === 'UNKNOWN_RECOVERY_BARRIER';
    const isReconciled = state === 'RECONCILED';
    const barrierReason = String(metadata?.details?.error ?? 'Operation timed out, crashed, or had ambiguous outcome');
    const nextOutcome = buildReconciliationOutcome(isReconciled, metadata?.details, now);

    const record: DurableJobRecord = !existingRecord
      ? {
          jobId,
          runId: metadata?.runId ?? `run-${jobId}`,
          state,
          createdAt: now,
          updatedAt: now,
          targetStoryId: metadata?.targetStoryId ?? '',
          docxSha256: metadata?.docxSha256 ?? '',
          expectedVersion: metadata?.expectedVersion ?? 1,
          runDir: metadata?.runDir ?? '',
          hostLockId: metadata?.hostLockId,
          nativeDocId: metadata?.nativeDocId,
          workingInddPath: metadata?.workingInddPath,
          destinationInddPath: metadata?.destinationInddPath,
          destinationPdfPath: metadata?.destinationPdfPath,
          expectedInddSha256: metadata?.expectedInddSha256,
          expectedPdfSha256: metadata?.expectedPdfSha256,
          barrierActive: isBarrier,
          barrierReason: isBarrier ? barrierReason : undefined,
          transitions: [transition],
          reconciliationOutcome: nextOutcome,
        }
      : {
          ...existingRecord,
          ...metadata,
          state,
          updatedAt: now,
          reconciliationOutcome: nextOutcome ?? existingRecord.reconciliationOutcome,
          barrierActive: isBarrier ? true : isReconciled ? false : existingRecord.barrierActive,
          barrierReason: isBarrier ? barrierReason : (isReconciled ? undefined : existingRecord.barrierReason),
          transitions: [...existingRecord.transitions, transition],
        };

    await persistJobRecordAtomically(filePath, this.storeDir, record, creatingRecord);
    return record;
  }

  async getJobRecord(jobId: string): Promise<DurableJobRecord | null> {
    const filePath = this.getJobFilePath(jobId);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw new Error(`CORRUPT_RECOVERY_RECORD: unable to read recovery record for job ${jobId}: ${String(error)}`);
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('recovery record is not a JSON object');
      }
      return parsed as DurableJobRecord;
    } catch (error) {
      throw new Error(`CORRUPT_RECOVERY_RECORD: invalid recovery record for job ${jobId}: ${String(error)}`);
    }
  }

  async getActiveBarrier(jobId?: string): Promise<DurableJobRecord | null> {
    if (jobId) {
      const rec = await this.getJobRecord(jobId);
      return rec?.barrierActive ? rec : null;
    }
    let files: string[];
    try {
      files = await readdir(this.storeDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw new Error(`CORRUPT_RECOVERY_STORE: unable to scan recovery store: ${String(error)}`);
    }
    for (const file of files) {
      if (!file.startsWith('job-') || !file.endsWith('.json')) continue;
      const raw = await readFile(path.join(this.storeDir, file), 'utf8');
      let rec: DurableJobRecord;
      try {
        rec = JSON.parse(raw) as DurableJobRecord;
      } catch (error) {
        throw new Error(`CORRUPT_RECOVERY_RECORD: invalid JSON in ${file}: ${String(error)}`);
      }
      if (rec.barrierActive) {
        return rec;
      }
    }
    return null;
  }
}

/**
 * Reconciles an unknown or crashed job outcome by inspecting on-disk artifacts
 * and InDesign host document state.
 * 
 * Invariants:
 * 1. A dead PID or expired heartbeat alone NEVER authorizes lock reclamation or command replay.
 * 2. Never close unrelated user documents.
 * 3. Never terminate InDesign automatically.
 * 4. Only marks reconciled and authorizes lock reclamation when outcome is proven.
 */
const RECONCILABLE_JOB_STATES: readonly DurableJobState[] = [
  'PENDING', 'ACQUIRED', 'EXECUTING', 'COMPLETED', 'UNKNOWN_RECOVERY_BARRIER',
];
const DISPATCHED_LOCK_STATES: readonly HostLockPayload['state'][] = [
  'dispatched', 'unknown-outcome', 'reconciliation-required', 'response-received', 'reconciled', 'released',
];
const RECONCILIATION_FRESHNESS_WINDOW_MS = 5 * 60_000;

function buildReconciliationOutcome(
  isReconciled: boolean,
  details: Record<string, unknown> | undefined,
  now: string,
): DurableJobRecord['reconciliationOutcome'] {
  if (!isReconciled || !details?.outcome) return undefined;
  return {
    outcome: details.outcome as 'success-confirmed' | 'failure-cleaned' | 'manual-intervention-required',
    reconciledAt: now,
    details,
  };
}

async function persistJobRecordAtomically(
  filePath: string,
  storeDir: string,
  record: DurableJobRecord,
  creatingRecord: boolean,
): Promise<void> {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(
    tempPath,
    fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_EXCL,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (creatingRecord) {
    try {
      await link(tempPath, filePath);
      await unlink(tempPath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new Error('NATIVE_JOB_REPLAY_REFUSED: another durable record already claimed this job ID');
      }
      throw error;
    }
  } else {
    await rename(tempPath, filePath);
  }
  const directory = await open(storeDir, fsConstants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}

function blockedReconciliation(jobId: string, details: Record<string, unknown>): ReconciliationOutcome {
  return { jobId, status: 'reconciliation-blocked', canReclaimLock: false, details };
}

function isPreflightOutcomeUnknown(
  jobRecord: DurableJobRecord,
  lockPayload: HostLockPayload,
  dispatchStarted: boolean,
): boolean {
  if (dispatchStarted || jobRecord.state !== 'UNKNOWN_RECOVERY_BARRIER' || !jobRecord.barrierActive) return false;
  const lastDetails = jobRecord.transitions.at(-1)?.details;
  if (lastDetails?.dispatchEvidence !== 'host-preflight-outcome-unknown') return false;
  if (lastDetails.hostIdentity !== lockPayload.hostIdentity) return false;
  if (lockPayload.details?.operation !== 'preflight-host') return false;
  return (lastDetails.step === 'host-preflight' && lockPayload.details?.step === 'preflight-idle-check') ||
    (lastDetails.step === 'dispatch-preflight' && lockPayload.details?.step === 'preflight-dispatch-check');
}

async function observeUniqueJobOutputs(paths: readonly (string | undefined)[]): Promise<ArtifactObservation[]> {
  const uniquePaths = paths
    .filter((value): value is string => Boolean(value))
    .filter((value, index, values) => values.indexOf(value) === index);
  const observations: ArtifactObservation[] = [];
  for (const outputPath of uniquePaths) {
    observations.push(await observeArtifact(outputPath));
  }
  return observations;
}

async function inspectCompletionArtifacts(
  jobRecord: DurableJobRecord,
  effectiveRunDir: string | undefined,
  manifestPath: string | undefined,
): Promise<{ inddValid: boolean; pdfValid: boolean; manifestValid: boolean; artifactDetails: Record<string, unknown> }> {
  let inddValid = false;
  let pdfValid = false;
  let manifestValid = false;
  const artifactDetails: Record<string, unknown> = {};
  let manifestInddSha256: string | undefined;
  let manifestPdfSha256: string | undefined;

  if (effectiveRunDir) {
    try {
      const manifestFile = await verifyAndHashRegularFile(manifestPath!);
      const raw = await readFile(manifestFile.canonicalPath, 'utf8');
      const parsed = JSON.parse(raw);
      const receipt = parsed?.receipt;
      manifestInddSha256 = receipt?.derivativeIndd?.sha256;
      manifestPdfSha256 = receipt?.pdfProof?.sha256;
      manifestValid = parsed?.status === 'native-publishing-complete' && receipt?.jobId === jobRecord.jobId &&
        receipt?.runId === jobRecord.runId && receipt?.sourceDocx?.sha256 === jobRecord.docxSha256 &&
        /^[a-f0-9]{64}$/i.test(manifestInddSha256 ?? '') && /^[a-f0-9]{64}$/i.test(manifestPdfSha256 ?? '') &&
        (!jobRecord.expectedInddSha256 || manifestInddSha256 === jobRecord.expectedInddSha256) &&
        (!jobRecord.expectedPdfSha256 || manifestPdfSha256 === jobRecord.expectedPdfSha256) &&
        /^[a-f0-9]{64}$/i.test(receipt?.provenanceDigest ?? '');
      artifactDetails.manifestStatus = parsed?.status;
      artifactDetails.manifestSha256 = manifestFile.sha256;
      artifactDetails.manifestJobId = receipt?.jobId;
      artifactDetails.manifestRunId = receipt?.runId;
      artifactDetails.manifestSourceSha256 = receipt?.sourceDocx?.sha256;
      artifactDetails.manifestInddSha256 = manifestInddSha256;
      artifactDetails.manifestPdfSha256 = manifestPdfSha256;
    } catch {
      manifestValid = false;
    }
  }

  const expectedInddSha256 = jobRecord.expectedInddSha256 ?? manifestInddSha256;
  const expectedPdfSha256 = jobRecord.expectedPdfSha256 ?? manifestPdfSha256;
  if (jobRecord.destinationInddPath) {
    try {
      const inddStat = await verifyAndHashRegularFile(jobRecord.destinationInddPath);
      inddValid = inddStat.sizeBytes > 0 && Boolean(expectedInddSha256) && inddStat.sha256 === expectedInddSha256;
      artifactDetails.inddSha256 = inddStat.sha256;
      artifactDetails.inddSizeBytes = inddStat.sizeBytes;
    } catch {
      inddValid = false;
    }
  }

  if (jobRecord.destinationPdfPath) {
    try {
      const pdfStat = await verifyAndHashRegularFile(jobRecord.destinationPdfPath);
      pdfValid = pdfStat.sizeBytes > 0 && Boolean(expectedPdfSha256) && pdfStat.sha256 === expectedPdfSha256;
      artifactDetails.pdfSha256 = pdfStat.sha256;
      artifactDetails.pdfSizeBytes = pdfStat.sizeBytes;
    } catch {
      pdfValid = false;
    }
  }

  return { inddValid, pdfValid, manifestValid, artifactDetails };
}

async function inspectHostForReconciliation(
  runner: AppleEventScriptRunner,
  effectiveRunDir: string | undefined,
  storeDirectory: string,
  jobRecord: DurableJobRecord,
  successEvidenceAvailable: boolean,
  artifactDetails: Record<string, unknown>,
): Promise<{ hostClean: boolean; foreignDocsPresent: boolean; hostObservation?: Record<string, unknown> }> {
  try {
    const preflight = await runner({
      runDir: effectiveRunDir ?? path.join(storeDirectory, 'temp'),
      stepName: `reconcile-preflight-${randomUUID()}`,
      params: { operation: 'preflight-host' },
      timeoutMs: 10_000,
    });
    if (validateModalObservation(preflight.parsedResult).state !== 'clear' || !preflight.parsedResult?.host) {
      throw new Error('Host preflight response is missing or ambiguous');
    }
    const host = preflight.parsedResult.host as { documentCount?: number; modalState?: boolean; name?: string; version?: string };
    if (!Number.isInteger(host.documentCount) || host.documentCount! < 0 || host.modalState !== false ||
        typeof host.name !== 'string' || !host.name || typeof host.version !== 'string' || !host.version) {
      throw new Error('Host identity, modal state, or document count is missing or invalid');
    }
    const count = host.documentCount!;

    if (count === 0) {
      return {
        hostClean: true,
        foreignDocsPresent: false,
        hostObservation: {
          name: host.name, version: host.version, modalState: false,
          modalObservation: { state: 'clear', source: 'indesign-dom-modal-state', capturedAt: preflight.parsedResult.capturedAt },
          initialDocumentCount: 0, finalDocumentCount: 0, clean: true,
        },
      };
    }
    if (!successEvidenceAvailable || !jobRecord.nativeDocId || count !== 1) {
      return { hostClean: false, foreignDocsPresent: true };
    }

    // Exactly one document open: attempt safe close if it matches our target
    try {
      const closeReceipt = await safeCloseTargetDocument({
        runDir: effectiveRunDir ?? storeDirectory,
        runner,
        expectedNativeDocumentId: jobRecord.nativeDocId,
        expectedPath: jobRecord.workingInddPath,
        stepName: `reconcile-close-target-${randomUUID()}`,
      });
      if (closeReceipt.remainingDocumentCount !== 0) throw new Error('Host still has open documents');
      const terminal = await runner({
        runDir: effectiveRunDir ?? path.join(storeDirectory, 'temp'),
        stepName: `reconcile-terminal-preflight-${randomUUID()}`,
        params: { operation: 'preflight-host' },
        timeoutMs: 10_000,
      });
      const terminalHost = terminal.parsedResult?.host;
      const hostClean = validateModalObservation(terminal.parsedResult).state === 'clear' &&
        terminalHost?.documentCount === 0 && terminalHost.name === host.name && terminalHost.version === host.version;
      artifactDetails.closedJobDocument = true;
      return {
        hostClean,
        foreignDocsPresent: false,
        hostObservation: {
          name: host.name, version: host.version, modalState: hostClean ? false : null,
          modalObservation: hostClean
            ? { state: 'clear', source: 'indesign-dom-modal-state', capturedAt: terminal.parsedResult.capturedAt }
            : { state: 'unknown' },
          initialDocumentCount: count, finalDocumentCount: closeReceipt.remainingDocumentCount,
          clean: hostClean,
        },
      };
    } catch {
      return { hostClean: false, foreignDocsPresent: true };
    }
  } catch {
    // Runner failed or host unreachable
    return { hostClean: false, foreignDocsPresent: false };
  }
}

function isMatchingOperatorQuiescenceProof(
  operatorProof: ReconciliationOptions['operatorQuiescence'],
  jobId: string,
  hostLockId: string,
): operatorProof is NonNullable<ReconciliationOptions['operatorQuiescence']> {
  if (!operatorProof) return false;
  const confirmationTime = Date.parse(operatorProof.confirmedAt ?? '');
  const nowMs = Date.now();
  return operatorProof.jobId === jobId &&
    operatorProof.lockId === hostLockId &&
    typeof operatorProof.operatorId === 'string' && Boolean(operatorProof.operatorId.trim()) &&
    operatorProof.method === 'manual-quit-and-relaunch' &&
    typeof operatorProof.hostName === 'string' && Boolean(operatorProof.hostName) &&
    typeof operatorProof.hostVersion === 'string' && Boolean(operatorProof.hostVersion) &&
    Number.isFinite(confirmationTime) &&
    confirmationTime <= nowMs && nowMs - confirmationTime <= RECONCILIATION_FRESHNESS_WINDOW_MS;
}

export async function reconcileJob(
  jobId: string,
  options: ReconciliationOptions,
): Promise<ReconciliationOutcome> {
  const lockFilePath = assertExplicitRecoveryLockFilePath(options?.lockFilePath, 'reconcileJob');
  const store = options.recoveryStore ?? new DurableRecoveryStore();
  const jobRecord = await store.getJobRecord(jobId);
  if (!jobRecord?.hostLockId || !RECONCILABLE_JOB_STATES.includes(jobRecord.state)) {
    return blockedReconciliation(jobId, {
      reason: 'No supported durable job state bound to an original host lock identity exists.',
    });
  }

  let lockPayload: HostLockPayload;
  try {
    lockPayload = await readMatchingStoppedLock(lockFilePath, jobId, jobRecord.hostLockId);
  } catch (error) {
    return blockedReconciliation(jobId, { reason: String(error) });
  }
  const dispatchStarted = jobRecord.transitions.some((transition) => transition.state === 'EXECUTING');
  const preflightOutcomeUnknown = isPreflightOutcomeUnknown(jobRecord, lockPayload, dispatchStarted);
  const preDispatch = !dispatchStarted && ['PENDING', 'ACQUIRED'].includes(jobRecord.state) && lockPayload.state === 'reserved';

  if (preDispatch) {
    let artifactObservations: ArtifactObservation[];
    try {
      artifactObservations = await observeUniqueJobOutputs([
        jobRecord.workingInddPath,
        jobRecord.destinationInddPath,
        jobRecord.destinationPdfPath,
        jobRecord.runDir ? path.join(jobRecord.runDir, 'manifest.json') : undefined,
      ]);
    } catch (error) {
      return blockedReconciliation(jobId, {
        reason: `Pre-dispatch output evidence is unsafe or unreadable: ${String(error)}`,
      });
    }
    const details = {
      outcome: 'failure-cleaned', lockId: jobRecord.hostLockId,
      dispatchEvidence: 'durable-state-before-EXECUTING-and-reserved-lock',
      artifactObservations,
    };
    await store.recordTransition(jobId, 'RECONCILED', { details: sealReconciliationDetails(details) });
    return { jobId, status: 'reconciled-failure-cleaned', canReclaimLock: true, details };
  }

  if ((!dispatchStarted && !preflightOutcomeUnknown) || !DISPATCHED_LOCK_STATES.includes(lockPayload.state) ||
      (jobRecord.state === 'UNKNOWN_RECOVERY_BARRIER' && !jobRecord.barrierActive) ||
      (!jobRecord.barrierActive && !['EXECUTING', 'COMPLETED'].includes(jobRecord.state))) {
    return blockedReconciliation(jobId, {
      reason: 'Dispatch or an active recovery barrier is not durably established.',
    });
  }

  // 1. Inspect on-disk artifacts
  const effectiveRunDir = jobRecord?.runDir ?? options?.runDir;
  const manifestPath = effectiveRunDir ? path.join(effectiveRunDir, 'manifest.json') : undefined;
  const { inddValid, pdfValid, manifestValid, artifactDetails } = await inspectCompletionArtifacts(
    jobRecord,
    effectiveRunDir,
    manifestPath,
  );

  // 2. Inspect InDesign host state if runner provided
  const successEvidenceAvailable = inddValid && pdfValid && manifestValid;
  const { hostClean, foreignDocsPresent, hostObservation } = options?.runner
    ? await inspectHostForReconciliation(
        options.runner,
        effectiveRunDir,
        store.storeDirectory,
        jobRecord,
        successEvidenceAvailable,
        artifactDetails,
      )
    : { hostClean: false, foreignDocsPresent: false, hostObservation: undefined };

  if (foreignDocsPresent) {
    return blockedReconciliation(jobId, {
      reason: 'InDesign host has open documents that do not match the target document; foreign user documents cannot be touched automatically.',
      artifactDetails,
    });
  }

  if (!options?.runner || !hostClean) {
    return blockedReconciliation(jobId, {
      reason: !options?.runner ? 'InDesign host was not observed; recovery cannot clear a post-dispatch barrier.'
        : 'InDesign host state could not be verified cleanly.',
      artifactDetails,
    });
  }

  // Determine outcome
  const successConfirmed = !preflightOutcomeUnknown && inddValid && pdfValid && manifestValid && hostClean;
  if (successConfirmed) {
    const reconciliationEvidence = {
      outcome: 'success-confirmed',
      lockId: jobRecord.hostLockId,
      hostObservation,
      artifactDetails,
    };
    const sealedEvidence = sealReconciliationDetails(reconciliationEvidence);
    await store.recordTransition(jobId, 'RECONCILED', { details: sealedEvidence });
    return { jobId, status: 'reconciled-success', canReclaimLock: true, details: sealedEvidence };
  }

  const operatorProof = options?.operatorQuiescence;
  const matchingOperatorProof = isMatchingOperatorQuiescenceProof(operatorProof, jobId, jobRecord.hostLockId);
  const executingTransition = jobRecord.transitions.find((transition) => transition.state === 'EXECUTING');
  const originalHost = (preflightOutcomeUnknown && operatorProof?.hostIdentity === lockPayload.hostIdentity
    ? { name: operatorProof.hostName, version: operatorProof.hostVersion }
    : executingTransition?.details?.host ?? {}) as { name?: string; version?: string };
  if (matchingOperatorProof && hostClean && hostObservation?.initialDocumentCount === 0 &&
      !foreignDocsPresent && !successConfirmed && originalHost.name === operatorProof.hostName &&
      originalHost.version === operatorProof.hostVersion && hostObservation.name === operatorProof.hostName &&
      hostObservation.version === operatorProof.hostVersion) {
    let artifactObservations: ArtifactObservation[];
    try {
      artifactObservations = await observeUniqueJobOutputs([
        jobRecord.workingInddPath,
        jobRecord.destinationInddPath,
        jobRecord.destinationPdfPath,
        manifestPath,
      ]);
    } catch (error) {
      return blockedReconciliation(jobId, {
        reason: `Output evidence is unsafe or unreadable: ${String(error)}`,
        artifactDetails,
      });
    }
    const details = {
      outcome: 'failure-cleaned', lockId: jobRecord.hostLockId, hostObservation,
      ...(preflightOutcomeUnknown ? { dispatchEvidence: 'host-preflight-outcome-unknown' } : {}),
      operatorQuiescence: { ...operatorProof }, artifactObservations,
      artifactDetails,
    };
    await store.recordTransition(jobId, 'RECONCILED', { details: sealReconciliationDetails(details) });
    return { jobId, status: 'reconciled-failure-cleaned', canReclaimLock: true, details };
  }

  return blockedReconciliation(jobId, {
    reason: 'Completion manifest or artifact state did not prove a safe terminal outcome.',
    quiescenceRejected: matchingOperatorProof ? { hostObservation, originalHost } : 'operator attestation is absent, stale or mismatched',
    artifactDetails,
  });
}

export interface ReconciledLockReleaseOptions {
  readonly workspaceRoot?: string;
  readonly recoveryStore?: DurableRecoveryStore;
  readonly runner?: AppleEventScriptRunner;
  /** Explicit host lock file path; production entrypoints pass COORDINATED_HOST_LOCK_PATH. */
  readonly lockFilePath: string;
}

interface ValidatedReleaseProof {
  readonly record: DurableJobRecord;
  readonly terminalOutcome: 'success-confirmed' | 'failure-cleaned';
  readonly details: Record<string, any>;
  readonly artifactDetails: Record<string, unknown> | undefined;
  readonly hostObservation: Record<string, unknown> | undefined;
}

function hasValidCommonReconciliationProof(
  record: DurableJobRecord | null,
  jobId: string,
  expectedLockId: string,
): boolean {
  const proof = record?.reconciliationOutcome;
  const details = proof?.details as Record<string, any> | undefined;
  const terminalOutcome = proof?.outcome;
  if (
    record?.jobId !== jobId ||
    record.state !== 'RECONCILED' ||
    record.barrierActive ||
    record.hostLockId !== expectedLockId ||
    (terminalOutcome !== 'success-confirmed' && terminalOutcome !== 'failure-cleaned')
  ) {
    return false;
  }
  if (
    details?.outcome !== terminalOutcome ||
    details?.lockId !== expectedLockId ||
    details?.reconciledAt !== proof?.reconciledAt ||
    !validReconciliationDigest(details)
  ) {
    return false;
  }
  const lastTransition = record.transitions.at(-1);
  if (lastTransition?.state !== 'RECONCILED' || lastTransition?.timestamp !== proof?.reconciledAt) {
    return false;
  }
  const proofTime = Date.parse(proof?.reconciledAt ?? '');
  const nowMs = Date.now();
  return Number.isFinite(proofTime) && proofTime <= nowMs && nowMs - proofTime <= RECONCILIATION_FRESHNESS_WINDOW_MS;
}

function isHostCleanlyObserved(hostObservation: Record<string, unknown> | undefined): boolean {
  return (
    hostObservation?.clean === true &&
    hostObservation.modalState === false &&
    hostObservation.finalDocumentCount === 0
  );
}

function hasValidSuccessReconciliationProof(
  record: DurableJobRecord,
  jobId: string,
  artifactDetails: Record<string, unknown> | undefined,
  hostObservation: Record<string, unknown> | undefined,
): boolean {
  if (!isHostCleanlyObserved(hostObservation)) return false;
  if (
    artifactDetails?.manifestStatus !== 'native-publishing-complete' ||
    artifactDetails.manifestJobId !== jobId ||
    artifactDetails.manifestRunId !== record.runId ||
    artifactDetails.manifestSourceSha256 !== record.docxSha256
  ) {
    return false;
  }
  return (
    artifactDetails.manifestInddSha256 === artifactDetails.inddSha256 &&
    artifactDetails.manifestPdfSha256 === artifactDetails.pdfSha256 &&
    (!record.expectedInddSha256 || artifactDetails.inddSha256 === record.expectedInddSha256) &&
    (!record.expectedPdfSha256 || artifactDetails.pdfSha256 === record.expectedPdfSha256)
  );
}

function hasValidFailureReconciliationProof(
  details: Record<string, any> | undefined,
  hostObservation: Record<string, unknown> | undefined,
): boolean {
  return (
    details?.dispatchEvidence === 'durable-state-before-EXECUTING-and-reserved-lock' ||
    (Boolean(details?.operatorQuiescence) && isHostCleanlyObserved(hostObservation))
  );
}

function assertValidReconciliationProofForRelease(
  record: DurableJobRecord | null,
  jobId: string,
  expectedLockId: string,
): ValidatedReleaseProof {
  const proof = record?.reconciliationOutcome;
  const details = proof?.details as Record<string, any> | undefined;
  const artifactDetails = details?.artifactDetails as Record<string, unknown> | undefined;
  const hostObservation = details?.hostObservation as Record<string, unknown> | undefined;
  const terminalOutcome = proof?.outcome;
  const commonValid = hasValidCommonReconciliationProof(record, jobId, expectedLockId);
  const outcomeValid =
    commonValid &&
    (terminalOutcome === 'success-confirmed'
      ? hasValidSuccessReconciliationProof(record!, jobId, artifactDetails, hostObservation)
      : hasValidFailureReconciliationProof(details, hostObservation));
  if (!outcomeValid) {
    throw new Error('RECONCILIATION_PROOF_MISMATCH: no current verified terminal proof matches this job and lock identity');
  }
  return {
    record: record!,
    terminalOutcome: terminalOutcome as 'success-confirmed' | 'failure-cleaned',
    details: details!,
    artifactDetails,
    hostObservation,
  };
}

async function verifyLiveHostForOperatorRelease(
  runner: AppleEventScriptRunner | undefined,
  runDir: string,
  hostObservation: Record<string, unknown> | undefined,
): Promise<void> {
  if (!runner) throw new Error('HOST_EVIDENCE_REQUIRED: operator release requires a fresh live InDesign preflight');
  const hostCheck = await runner({
    runDir,
    stepName: `operator-release-preflight-${randomUUID()}`,
    params: { operation: 'preflight-host' },
    timeoutMs: 10_000,
  });
  const currentHost = hostCheck.parsedResult?.host as { name?: string; version?: string; modalState?: boolean; documentCount?: number } | undefined;
  if (validateModalObservation(hostCheck.parsedResult).state !== 'clear' || !currentHost ||
      currentHost.documentCount !== 0 || currentHost.name !== hostObservation?.name ||
      currentHost.version !== hostObservation?.version) {
    throw new Error('HOST_EVIDENCE_MISMATCH: InDesign is unreachable, dirty, modal, or differs from reconciled host identity');
  }
}

async function verifyPersistedArtifactsForOperatorRelease(
  record: DurableJobRecord,
  terminalOutcome: 'success-confirmed' | 'failure-cleaned',
  details: Record<string, any>,
  artifactDetails: Record<string, unknown> | undefined,
): Promise<void> {
  if (terminalOutcome === 'success-confirmed') {
    const currentIndd = record.destinationInddPath ? await verifyAndHashRegularFile(record.destinationInddPath).catch(() => null) : null;
    const currentPdf = record.destinationPdfPath ? await verifyAndHashRegularFile(record.destinationPdfPath).catch(() => null) : null;
    const manifestRaw = record.runDir ? await readFile(path.join(record.runDir, 'manifest.json'), 'utf8').catch(() => '') : '';
    const currentManifest = record.runDir ? await verifyAndHashRegularFile(path.join(record.runDir, 'manifest.json')).catch(() => null) : null;
    let currentManifestStatus = '';
    try { currentManifestStatus = JSON.parse(manifestRaw)?.status ?? ''; } catch { /* fail closed below */ }
    if (!currentIndd || !currentPdf || currentIndd.sha256 !== artifactDetails?.inddSha256 ||
        currentPdf.sha256 !== artifactDetails?.pdfSha256 || currentIndd.sha256 !== artifactDetails?.manifestInddSha256 ||
        currentPdf.sha256 !== artifactDetails?.pdfSha256 || currentManifestStatus !== 'native-publishing-complete' ||
        currentManifest?.sha256 !== artifactDetails?.manifestSha256) {
      throw new Error('ARTIFACT_EVIDENCE_MISMATCH: artifact bytes or completion manifest changed after reconciliation');
    }
    return;
  }

  const observations = details.artifactObservations as ArtifactObservation[] | undefined;
  if (!observations) throw new Error('ARTIFACT_EVIDENCE_MISMATCH: failure reconciliation has no persisted output observations');
  for (const expected of observations) {
    const current = await observeArtifact(expected.path).catch(() => null);
    if (!current || current.present !== expected.present || current.sha256 !== expected.sha256 || current.sizeBytes !== expected.sizeBytes) {
      throw new Error('ARTIFACT_EVIDENCE_MISMATCH: failed-run output changed after reconciliation');
    }
  }
}

function isMatchingLockFileStat(
  stat: Awaited<ReturnType<typeof lstat>> | null,
  expectedIdentity: { dev: number; ino: number },
): boolean {
  return Boolean(stat) && stat!.isFile() && !stat!.isSymbolicLink() &&
    stat!.dev === expectedIdentity.dev && stat!.ino === expectedIdentity.ino && stat!.nlink === 1;
}

function isMatchingReleaseLockPayload(
  payload: HostLockPayload,
  jobId: string,
  expectedLockId: string,
  allowedStates: readonly HostLockPayload['state'][],
): boolean {
  return Number.isSafeInteger(payload.pid) && payload.pid > 0 &&
    Number.isFinite(Date.parse(payload.acquiredAt)) &&
    Number.isFinite(Date.parse(payload.heartbeatAt)) &&
    payload.jobId === jobId &&
    payload.lockId === expectedLockId &&
    allowedStates.includes(payload.state);
}

/** Explicit operator step: re-read durable reconciliation evidence, transition the exact original lock, then unlink it. */
export async function releaseReconciledHostLock(
  jobId: string,
  expectedLockId: string,
  options: ReconciledLockReleaseOptions,
): Promise<{ readonly jobId: string; readonly lockId: string; readonly released: true }> {
  if (!jobId || !expectedLockId) throw new Error('HOST_LOCK_IDENTITY_MISMATCH: job and lock identities are required');
  const lockFilePath = assertExplicitRecoveryLockFilePath(options?.lockFilePath, 'releaseReconciledHostLock');
  const store = options.recoveryStore ?? new DurableRecoveryStore(options.workspaceRoot);
  const { record, terminalOutcome, details, artifactDetails, hostObservation } =
    assertValidReconciliationProofForRelease(await store.getJobRecord(jobId), jobId, expectedLockId);

  if (terminalOutcome === 'success-confirmed' || details.operatorQuiescence) {
    await verifyLiveHostForOperatorRelease(options?.runner, record.runDir, hostObservation);
  }
  await verifyPersistedArtifactsForOperatorRelease(record, terminalOutcome, details, artifactDetails);

  return withCoordinatedHostLockMutation(lockFilePath, async () => {
    const lockDir = path.dirname(lockFilePath);
    const before = await lstat(lockFilePath).catch(() => null);
    if (!before?.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
      throw new Error('HOST_LOCK_IDENTITY_MISMATCH: expected regular single-link host lock is missing or unsafe');
    }
    const file = await open(lockFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const opened = await file.stat();
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1) {
        throw new Error('HOST_LOCK_IDENTITY_MISMATCH: lock file identity changed during reconciliation release');
      }
      let currentIdentity = { dev: opened.dev, ino: opened.ino };
      const payload = JSON.parse(await file.readFile('utf8')) as HostLockPayload;
      const isPreDispatchFailure = terminalOutcome === 'failure-cleaned' &&
        details.dispatchEvidence === 'durable-state-before-EXECUTING-and-reserved-lock' && !details.operatorQuiescence;
      const allowedStates: readonly HostLockPayload['state'][] = isPreDispatchFailure ? ['reserved'] : DISPATCHED_LOCK_STATES;
      if (!isMatchingReleaseLockPayload(payload, jobId, expectedLockId, allowedStates)) {
        throw new Error('HOST_LOCK_IDENTITY_MISMATCH: on-disk host lock does not match reconciled job and lock identity');
      }
      if (isProcessRunning(payload.pid)) {
        throw new Error('HOST_LOCK_OWNER_STILL_RUNNING: stop the original lock owner before operator release');
      }

      const syncLockDirectory = async () => {
        const lockDirectory = await open(lockDir, fsConstants.O_RDONLY);
        try { await lockDirectory.sync(); } finally { await lockDirectory.close(); }
      };

      const writeState = async (state: HostLockPayload['state']) => {
        const updated: HostLockPayload = {
          ...payload,
          state,
          heartbeatAt: new Date().toISOString(),
          details: { ...payload.details, reconciliationJobId: jobId, reconciliationLockId: expectedLockId },
        };
        const serialized = `${JSON.stringify(updated, null, 2)}\n`;
        const tempPath = path.join(lockDir, `.${path.basename(lockFilePath)}.tmp-${process.pid}-${randomUUID()}`);
        let renamed = false;
        try {
          const tempHandle = await open(
            tempPath,
            fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
            0o600,
          );
          let nextIdentity: { dev: number; ino: number };
          try {
            const tempStat = await tempHandle.stat();
            if (!tempStat.isFile() || tempStat.nlink !== 1) {
              throw new Error('HOST_LOCK_IDENTITY_MISMATCH: temporary lock file is not a regular single-link file');
            }
            nextIdentity = { dev: tempStat.dev, ino: tempStat.ino };
            await tempHandle.writeFile(serialized, { encoding: 'utf8' });
            await tempHandle.sync();
          } finally {
            await tempHandle.close();
          }

          const currentBeforeRename = await lstat(lockFilePath).catch(() => null);
          if (!isMatchingLockFileStat(currentBeforeRename, currentIdentity)) {
            throw new Error('HOST_LOCK_IDENTITY_MISMATCH: lock path was replaced before state update');
          }
          await rename(tempPath, lockFilePath);
          renamed = true;
          currentIdentity = nextIdentity;
          await syncLockDirectory();
        } catch (err) {
          if (!renamed) {
            await unlink(tempPath).catch(() => undefined);
          }
          throw err;
        }
      };
      if (payload.state !== 'reconciled' && payload.state !== 'released') await writeState('reconciled');
      if (payload.state !== 'released') await writeState('released');

      const current = await lstat(lockFilePath).catch(() => null);
      if (!isMatchingLockFileStat(current, currentIdentity)) {
        throw new Error('HOST_LOCK_IDENTITY_MISMATCH: lock path was replaced before release');
      }
      await unlink(lockFilePath);
      await syncLockDirectory();
      return { jobId, lockId: expectedLockId, released: true };
    } finally {
      await file.close();
    }
  });
}
