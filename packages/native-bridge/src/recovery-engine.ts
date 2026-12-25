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
  HostLockStateError,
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

interface ArtifactObservation {
  readonly path: string;
  readonly present: boolean;
  readonly sha256?: string;
  readonly sizeBytes?: number;
}

function sealReconciliationDetails(details: Record<string, unknown>): Record<string, unknown> {
  return { ...details, evidenceDigest: createHash('sha256').update(JSON.stringify(details), 'utf8').digest('hex') };
}

function validReconciliationDigest(details: Record<string, unknown>): boolean {
  const { evidenceDigest, ...body } = details;
  return typeof evidenceDigest === 'string' && /^[a-f0-9]{64}$/.test(evidenceDigest) &&
    createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex') === evidenceDigest;
}

async function observeArtifact(filePath: string): Promise<ArtifactObservation> {
  try {
    const digest = await verifyAndHashRegularFile(filePath);
    return { path: digest.canonicalPath, present: true, sha256: digest.sha256, sizeBytes: digest.sizeBytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { path: path.resolve(filePath), present: false };
    }
    throw error;
  }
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
  if (!payload || typeof payload !== 'object' || !Number.isSafeInteger(payload.pid) || payload.pid <= 0 ||
      typeof payload.hostIdentity !== 'string' || payload.hostIdentity.trim().length === 0 ||
      /[\u0000-\u001f\u007f]/.test(payload.hostIdentity) ||
      payload.jobId !== jobId || payload.lockId !== lockId ||
      !Number.isFinite(Date.parse(payload.acquiredAt)) || !Number.isFinite(Date.parse(payload.heartbeatAt))) {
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

/**
 * Guarantees that jobs in an uncertain or active recovery-barrier state
 * NEVER auto-retry a potentially completed mutation.
 */
export function assertNoAutoRetryAllowed(record: DurableJobRecord | null | undefined): void {
  if (!record) return;
  if (record.barrierActive || record.state === 'UNKNOWN_RECOVERY_BARRIER') {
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
    let record: DurableJobRecord | null = await this.getJobRecord(jobId);
    const creatingRecord = record === null;
    if (state === 'PENDING' && record) throw new Error('NATIVE_JOB_REPLAY_REFUSED: a durable job record already exists for this job ID');
    if (record && (record.barrierActive || record.state === 'UNKNOWN_RECOVERY_BARRIER') &&
        (state === 'PENDING' || state === 'ACQUIRED' || state === 'EXECUTING')) {
      throw new Error(
        `AUTO_RETRY_FORBIDDEN_RECOVERY_BARRIER: cannot transition job ${jobId} from ${record.state} back to ${state} without explicit reconciliation.`,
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

    if (!record) {
      record = {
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
        barrierReason: isBarrier
          ? String(metadata?.details?.error ?? 'Operation timed out, crashed, or had ambiguous outcome')
          : undefined,
        transitions: [transition],
        reconciliationOutcome: isReconciled && metadata?.details?.outcome
          ? { outcome: metadata.details.outcome as 'success-confirmed' | 'failure-cleaned' | 'manual-intervention-required', reconciledAt: now, details: metadata.details }
          : undefined,
      };
    } else {
      record = {
        ...record,
        ...metadata,
        state,
        updatedAt: now,
        reconciliationOutcome: isReconciled && metadata?.details?.outcome
          ? { outcome: metadata.details.outcome as 'success-confirmed' | 'failure-cleaned' | 'manual-intervention-required', reconciledAt: now, details: metadata.details }
          : record.reconciliationOutcome,
        barrierActive: isBarrier ? true : isReconciled ? false : record.barrierActive,
        barrierReason: isBarrier
          ? String(metadata?.details?.error ?? 'Operation timed out, crashed, or had ambiguous outcome')
          : (isReconciled ? undefined : record.barrierReason),
        transitions: [...record.transitions, transition],
      };
    }

    // Atomic durable write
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
    const directory = await open(this.storeDir, fsConstants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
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
export async function reconcileJob(
  jobId: string,
  options: ReconciliationOptions,
): Promise<ReconciliationOutcome> {
  const lockFilePath = options?.lockFilePath;
  if (typeof lockFilePath !== 'string' || lockFilePath.length === 0 || /[\u0000-\u001f\u007f]/.test(lockFilePath) || !path.isAbsolute(lockFilePath)) {
    throw new HostLockStateError('Invalid lockFilePath: explicit absolute lockFilePath is required for reconcileJob.');
  }
  const store = options.recoveryStore ?? new DurableRecoveryStore();
  const jobRecord = await store.getJobRecord(jobId);
  if (!jobRecord?.hostLockId || !['PENDING', 'ACQUIRED', 'EXECUTING', 'COMPLETED', 'UNKNOWN_RECOVERY_BARRIER'].includes(jobRecord.state)) {
    return {
      jobId,
      status: 'reconciliation-blocked',
      canReclaimLock: false,
      details: { reason: 'No supported durable job state bound to an original host lock identity exists.' },
    };
  }

  let lockPayload: HostLockPayload;
  try {
    lockPayload = await readMatchingStoppedLock(lockFilePath, jobId, jobRecord.hostLockId);
  } catch (error) {
    return { jobId, status: 'reconciliation-blocked', canReclaimLock: false, details: { reason: String(error) } };
  }
  const dispatchStarted = jobRecord.transitions.some((transition) => transition.state === 'EXECUTING');
  const lastTransition = jobRecord.transitions.at(-1);
  const preflightOutcomeUnknown = !dispatchStarted && jobRecord.state === 'UNKNOWN_RECOVERY_BARRIER' &&
    jobRecord.barrierActive && lastTransition?.details?.dispatchEvidence === 'host-preflight-outcome-unknown' &&
    lastTransition.details.hostIdentity === lockPayload.hostIdentity &&
    lockPayload.details?.operation === 'preflight-host' &&
    ((lastTransition.details.step === 'host-preflight' && lockPayload.details?.step === 'preflight-idle-check') ||
     (lastTransition.details.step === 'dispatch-preflight' && lockPayload.details?.step === 'preflight-dispatch-check'));
  const preDispatch = !dispatchStarted && ['PENDING', 'ACQUIRED'].includes(jobRecord.state) && lockPayload.state === 'reserved';

  if (preDispatch) {
    const artifactObservations: ArtifactObservation[] = [];
    try {
      for (const outputPath of [jobRecord.workingInddPath, jobRecord.destinationInddPath, jobRecord.destinationPdfPath,
        jobRecord.runDir ? path.join(jobRecord.runDir, 'manifest.json') : undefined]
        .filter((value): value is string => !!value).filter((value, index, values) => values.indexOf(value) === index)) {
        artifactObservations.push(await observeArtifact(outputPath));
      }
    } catch (error) {
      return { jobId, status: 'reconciliation-blocked', canReclaimLock: false,
        details: { reason: `Pre-dispatch output evidence is unsafe or unreadable: ${String(error)}` } };
    }
    const details = {
      outcome: 'failure-cleaned', lockId: jobRecord.hostLockId,
      dispatchEvidence: 'durable-state-before-EXECUTING-and-reserved-lock',
      artifactObservations,
    };
    await store.recordTransition(jobId, 'RECONCILED', { details: sealReconciliationDetails(details) });
    return { jobId, status: 'reconciled-failure-cleaned', canReclaimLock: true, details };
  }

  const allowedDispatchedLockStates = ['dispatched', 'unknown-outcome', 'reconciliation-required', 'response-received', 'reconciled', 'released'];
  if ((!dispatchStarted && !preflightOutcomeUnknown) || !allowedDispatchedLockStates.includes(lockPayload.state) ||
      (jobRecord.state === 'UNKNOWN_RECOVERY_BARRIER' && !jobRecord.barrierActive) ||
      (!jobRecord.barrierActive && !['EXECUTING', 'COMPLETED'].includes(jobRecord.state))) {
    return { jobId, status: 'reconciliation-blocked', canReclaimLock: false,
      details: { reason: 'Dispatch or an active recovery barrier is not durably established.' } };
  }

  // 1. Inspect on-disk artifacts
  let inddValid = false;
  let pdfValid = false;
  let manifestValid = false;
  const artifactDetails: Record<string, unknown> = {};
  const effectiveRunDir = jobRecord?.runDir ?? options?.runDir;
  const manifestPath = effectiveRunDir ? path.join(effectiveRunDir, 'manifest.json') : undefined;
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
      inddValid = inddStat.sizeBytes > 0 && !!expectedInddSha256 && inddStat.sha256 === expectedInddSha256;
      artifactDetails.inddSha256 = inddStat.sha256;
      artifactDetails.inddSizeBytes = inddStat.sizeBytes;
    } catch {
      inddValid = false;
    }
  }

  if (jobRecord.destinationPdfPath) {
    try {
      const pdfStat = await verifyAndHashRegularFile(jobRecord.destinationPdfPath);
      pdfValid = pdfStat.sizeBytes > 0 && !!expectedPdfSha256 && pdfStat.sha256 === expectedPdfSha256;
      artifactDetails.pdfSha256 = pdfStat.sha256;
      artifactDetails.pdfSizeBytes = pdfStat.sizeBytes;
    } catch {
      pdfValid = false;
    }
  }

  // 2. Inspect InDesign host state if runner provided
  let hostClean = false;
  let foreignDocsPresent = false;
  let hostObservation: Record<string, unknown> | undefined;
  const successEvidenceAvailable = inddValid && pdfValid && manifestValid;
  if (options?.runner) {
    try {
      const preflight = await options.runner({
        runDir: effectiveRunDir ?? path.join(store.storeDirectory, 'temp'),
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
        hostClean = true;
        hostObservation = {
          name: host.name, version: host.version, modalState: false,
          modalObservation: { state: 'clear', source: 'indesign-dom-modal-state', capturedAt: preflight.parsedResult.capturedAt },
          initialDocumentCount: 0, finalDocumentCount: 0, clean: true,
        };
      } else if (successEvidenceAvailable && jobRecord?.nativeDocId && count === 1) {
        // Exactly one document open: attempt safe close if it matches our target
        try {
          const closeReceipt = await safeCloseTargetDocument({
            runDir: effectiveRunDir ?? store.storeDirectory,
            runner: options.runner,
            expectedNativeDocumentId: jobRecord.nativeDocId,
            expectedPath: jobRecord.workingInddPath,
            stepName: `reconcile-close-target-${randomUUID()}`,
          });
          if (closeReceipt.remainingDocumentCount !== 0) throw new Error('Host still has open documents');
          const terminal = await options.runner({
            runDir: effectiveRunDir ?? path.join(store.storeDirectory, 'temp'),
            stepName: `reconcile-terminal-preflight-${randomUUID()}`,
            params: { operation: 'preflight-host' },
            timeoutMs: 10_000,
          });
          const terminalHost = terminal.parsedResult?.host;
          hostClean = validateModalObservation(terminal.parsedResult).state === 'clear' &&
            terminalHost?.documentCount === 0 && terminalHost.name === host.name && terminalHost.version === host.version;
          hostObservation = {
            name: host.name, version: host.version, modalState: hostClean ? false : null,
            modalObservation: hostClean
              ? { state: 'clear', source: 'indesign-dom-modal-state', capturedAt: terminal.parsedResult.capturedAt }
              : { state: 'unknown' },
            initialDocumentCount: count, finalDocumentCount: closeReceipt.remainingDocumentCount,
            clean: hostClean,
          };
          artifactDetails.closedJobDocument = true;
        } catch {
          foreignDocsPresent = true;
        }
      } else {
        foreignDocsPresent = true;
      }
    } catch {
      // Runner failed or host unreachable
      hostClean = false;
    }
  }

  if (foreignDocsPresent) {
    return {
      jobId,
      status: 'reconciliation-blocked',
      canReclaimLock: false,
      details: {
        reason: 'InDesign host has open documents that do not match the target document; foreign user documents cannot be touched automatically.',
        artifactDetails,
      },
    };
  }

  if (!options?.runner || !hostClean) {
    return {
      jobId,
      status: 'reconciliation-blocked',
      canReclaimLock: false,
      details: {
        reason: !options?.runner ? 'InDesign host was not observed; recovery cannot clear a post-dispatch barrier.'
          : 'InDesign host state could not be verified cleanly.',
        artifactDetails,
      },
    };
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

    return {
      jobId,
      status: 'reconciled-success',
      canReclaimLock: true,
        details: sealedEvidence,
    };
  }

  const operatorProof = options?.operatorQuiescence;
  const confirmationTime = Date.parse(operatorProof?.confirmedAt ?? '');
  const matchingOperatorProof = !!operatorProof && operatorProof.jobId === jobId &&
    operatorProof.lockId === jobRecord.hostLockId && typeof operatorProof.operatorId === 'string' && !!operatorProof.operatorId.trim() &&
    operatorProof.method === 'manual-quit-and-relaunch' && typeof operatorProof.hostName === 'string' && !!operatorProof.hostName &&
    typeof operatorProof.hostVersion === 'string' && !!operatorProof.hostVersion && Number.isFinite(confirmationTime) &&
    confirmationTime <= Date.now() && Date.now() - confirmationTime <= 5 * 60_000;
  const executingTransition = jobRecord.transitions.find((transition) => transition.state === 'EXECUTING');
  const originalHost = (preflightOutcomeUnknown && operatorProof?.hostIdentity === lockPayload.hostIdentity
    ? { name: operatorProof.hostName, version: operatorProof.hostVersion }
    : executingTransition?.details?.host ?? {}) as { name?: string; version?: string };
  if (matchingOperatorProof && hostClean && hostObservation?.initialDocumentCount === 0 &&
      !foreignDocsPresent && !successConfirmed && originalHost.name === operatorProof.hostName &&
      originalHost.version === operatorProof.hostVersion && hostObservation.name === operatorProof.hostName &&
      hostObservation.version === operatorProof.hostVersion) {
    const artifactObservations: ArtifactObservation[] = [];
    try {
      for (const outputPath of [jobRecord.workingInddPath, jobRecord.destinationInddPath, jobRecord.destinationPdfPath, manifestPath]
        .filter((value): value is string => !!value).filter((value, index, values) => values.indexOf(value) === index)) {
        artifactObservations.push(await observeArtifact(outputPath));
      }
    } catch (error) {
      return { jobId, status: 'reconciliation-blocked', canReclaimLock: false,
        details: { reason: `Output evidence is unsafe or unreadable: ${String(error)}`, artifactDetails } };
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

  return {
    jobId,
    status: 'reconciliation-blocked',
    canReclaimLock: false,
    details: {
      reason: 'Completion manifest or artifact state did not prove a safe terminal outcome.',
      quiescenceRejected: matchingOperatorProof ? { hostObservation, originalHost } : 'operator attestation is absent, stale or mismatched',
      artifactDetails,
    },
  };
}

export interface ReconciledLockReleaseOptions {
  readonly workspaceRoot?: string;
  readonly recoveryStore?: DurableRecoveryStore;
  readonly runner?: AppleEventScriptRunner;
  /** Explicit host lock file path; production entrypoints pass COORDINATED_HOST_LOCK_PATH. */
  readonly lockFilePath: string;
}

/** Explicit operator step: re-read durable reconciliation evidence, transition the exact original lock, then unlink it. */
export async function releaseReconciledHostLock(
  jobId: string,
  expectedLockId: string,
  options: ReconciledLockReleaseOptions,
): Promise<{ readonly jobId: string; readonly lockId: string; readonly released: true }> {
  if (!jobId || !expectedLockId) throw new Error('HOST_LOCK_IDENTITY_MISMATCH: job and lock identities are required');
  const lockFilePath = options?.lockFilePath;
  if (typeof lockFilePath !== 'string' || lockFilePath.length === 0 || /[\u0000-\u001f\u007f]/.test(lockFilePath) || !path.isAbsolute(lockFilePath)) {
    throw new HostLockStateError('Invalid lockFilePath: explicit absolute lockFilePath is required for releaseReconciledHostLock.');
  }
  const store = options.recoveryStore ?? new DurableRecoveryStore(options.workspaceRoot);
  const record = await store.getJobRecord(jobId);
  const proof = record?.reconciliationOutcome;
  const details = proof?.details as Record<string, any> | undefined;
  const artifactDetails = details?.artifactDetails as Record<string, unknown> | undefined;
  const hostObservation = details?.hostObservation as Record<string, unknown> | undefined;
  const proofTime = Date.parse(proof?.reconciledAt ?? '');
  const terminalOutcome = proof?.outcome;
  const hasCommonProof = record?.jobId === jobId && record.state === 'RECONCILED' && !record.barrierActive &&
    record.hostLockId === expectedLockId && (terminalOutcome === 'success-confirmed' || terminalOutcome === 'failure-cleaned') &&
    details?.outcome === terminalOutcome && details?.lockId === expectedLockId && details?.reconciledAt === proof?.reconciledAt &&
    validReconciliationDigest(details) &&
    record.transitions.at(-1)?.state === 'RECONCILED' &&
    record.transitions.at(-1)?.timestamp === proof?.reconciledAt &&
    Number.isFinite(proofTime) && proofTime <= Date.now() && Date.now() - proofTime <= 5 * 60_000;
  const successProofValid = terminalOutcome !== 'success-confirmed' || (hostObservation?.clean === true &&
    hostObservation.modalState === false && hostObservation.finalDocumentCount === 0 &&
    artifactDetails?.manifestStatus === 'native-publishing-complete' &&
    artifactDetails.manifestJobId === jobId && artifactDetails.manifestRunId === record?.runId &&
    artifactDetails.manifestSourceSha256 === record?.docxSha256 &&
    artifactDetails.manifestInddSha256 === artifactDetails.inddSha256 &&
    artifactDetails.manifestPdfSha256 === artifactDetails.pdfSha256 &&
    (!record?.expectedInddSha256 || artifactDetails.inddSha256 === record.expectedInddSha256) &&
    (!record?.expectedPdfSha256 || artifactDetails.pdfSha256 === record.expectedPdfSha256));
  const failureProofValid = terminalOutcome !== 'failure-cleaned' || (
    details?.dispatchEvidence === 'durable-state-before-EXECUTING-and-reserved-lock' ||
    (!!details?.operatorQuiescence && hostObservation?.clean === true && hostObservation.modalState === false && hostObservation.finalDocumentCount === 0));
  if (!hasCommonProof || !successProofValid || !failureProofValid) {
    throw new Error('RECONCILIATION_PROOF_MISMATCH: no current verified terminal proof matches this job and lock identity');
  }

  if (terminalOutcome === 'success-confirmed' || details?.operatorQuiescence) {
    if (!options?.runner) throw new Error('HOST_EVIDENCE_REQUIRED: operator release requires a fresh live InDesign preflight');
    const hostCheck = await options.runner({
      runDir: record!.runDir,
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

  if (terminalOutcome === 'success-confirmed') {
    const currentIndd = record!.destinationInddPath ? await verifyAndHashRegularFile(record!.destinationInddPath).catch(() => null) : null;
    const currentPdf = record!.destinationPdfPath ? await verifyAndHashRegularFile(record!.destinationPdfPath).catch(() => null) : null;
    const manifestRaw = record!.runDir ? await readFile(path.join(record!.runDir, 'manifest.json'), 'utf8').catch(() => '') : '';
    const currentManifest = record!.runDir ? await verifyAndHashRegularFile(path.join(record!.runDir, 'manifest.json')).catch(() => null) : null;
    let currentManifestStatus = '';
    try { currentManifestStatus = JSON.parse(manifestRaw)?.status ?? ''; } catch { /* fail closed below */ }
    if (!currentIndd || !currentPdf || currentIndd.sha256 !== artifactDetails?.inddSha256 ||
        currentPdf.sha256 !== artifactDetails?.pdfSha256 || currentIndd.sha256 !== artifactDetails?.manifestInddSha256 ||
        currentPdf.sha256 !== artifactDetails?.pdfSha256 || currentManifestStatus !== 'native-publishing-complete' ||
        currentManifest?.sha256 !== artifactDetails?.manifestSha256) {
      throw new Error('ARTIFACT_EVIDENCE_MISMATCH: artifact bytes or completion manifest changed after reconciliation');
    }
  } else {
    const observations = details?.artifactObservations as ArtifactObservation[] | undefined;
    if (!observations) throw new Error('ARTIFACT_EVIDENCE_MISMATCH: failure reconciliation has no persisted output observations');
    for (const expected of observations) {
      const current = await observeArtifact(expected.path).catch(() => null);
      if (!current || current.present !== expected.present || current.sha256 !== expected.sha256 || current.sizeBytes !== expected.sizeBytes) {
        throw new Error('ARTIFACT_EVIDENCE_MISMATCH: failed-run output changed after reconciliation');
      }
    }
  }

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
        details?.dispatchEvidence === 'durable-state-before-EXECUTING-and-reserved-lock' && !details?.operatorQuiescence;
      const allowedStates = isPreDispatchFailure
        ? ['reserved']
        : ['dispatched', 'unknown-outcome', 'reconciliation-required', 'response-received', 'reconciled', 'released'];
      if (!Number.isSafeInteger(payload.pid) || payload.pid <= 0 || !Number.isFinite(Date.parse(payload.acquiredAt)) ||
          !Number.isFinite(Date.parse(payload.heartbeatAt)) || payload.jobId !== jobId || payload.lockId !== expectedLockId ||
          !allowedStates.includes(payload.state)) {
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
          if (!currentBeforeRename || !currentBeforeRename.isFile() || currentBeforeRename.isSymbolicLink() ||
              currentBeforeRename.dev !== currentIdentity.dev || currentBeforeRename.ino !== currentIdentity.ino ||
              currentBeforeRename.nlink !== 1) {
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
      if (!current || !current.isFile() || current.isSymbolicLink() ||
          current.dev !== currentIdentity.dev || current.ino !== currentIdentity.ino || current.nlink !== 1) {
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
