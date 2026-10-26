import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, readdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_WORKSPACE_ROOT,
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
} from './appleevent-runner.ts';
import { safeCloseTargetDocument } from './cleanup.ts';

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
}

export interface ReconciliationOutcome {
  readonly jobId: string;
  readonly status: 'reconciled-success' | 'reconciled-failure-cleaned' | 'reconciliation-blocked';
  readonly canReclaimLock: boolean;
  readonly details: Record<string, unknown>;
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
    const now = new Date().toISOString();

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
      };
    } else {
      record = {
        ...record,
        ...metadata,
        state,
        updatedAt: now,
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
    await rename(tempPath, filePath);
    return record;
  }

  async getJobRecord(jobId: string): Promise<DurableJobRecord | null> {
    const filePath = this.getJobFilePath(jobId);
    try {
      const raw = await readFile(filePath, 'utf8');
      return JSON.parse(raw) as DurableJobRecord;
    } catch {
      return null;
    }
  }

  async getActiveBarrier(jobId?: string): Promise<DurableJobRecord | null> {
    if (jobId) {
      const rec = await this.getJobRecord(jobId);
      return rec?.barrierActive ? rec : null;
    }
    try {
      const files = await readdir(this.storeDir);
      for (const file of files) {
        if (!file.startsWith('job-') || !file.endsWith('.json')) continue;
        const raw = await readFile(path.join(this.storeDir, file), 'utf8');
        const rec = JSON.parse(raw) as DurableJobRecord;
        if (rec.barrierActive) {
          return rec;
        }
      }
    } catch {
      // dir might not exist yet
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
  options?: ReconciliationOptions,
): Promise<ReconciliationOutcome> {
  const store = options?.recoveryStore ?? new DurableRecoveryStore();
  const jobRecord = await store.getJobRecord(jobId);

  // 1. Inspect on-disk artifacts
  let inddValid = false;
  let pdfValid = false;
  let manifestValid = false;
  const artifactDetails: Record<string, unknown> = {};

  if (jobRecord?.destinationInddPath) {
    try {
      const inddStat = await verifyAndHashRegularFile(jobRecord.destinationInddPath);
      inddValid = inddStat.sizeBytes > 0 && !!jobRecord?.expectedInddSha256 && inddStat.sha256 === jobRecord.expectedInddSha256;
      artifactDetails.inddSha256 = inddStat.sha256;
      artifactDetails.inddSizeBytes = inddStat.sizeBytes;
    } catch {
      inddValid = false;
    }
  }

  if (jobRecord?.destinationPdfPath) {
    try {
      const pdfStat = await verifyAndHashRegularFile(jobRecord.destinationPdfPath);
      pdfValid = pdfStat.sizeBytes > 0 && !!jobRecord?.expectedPdfSha256 && pdfStat.sha256 === jobRecord.expectedPdfSha256;
      artifactDetails.pdfSha256 = pdfStat.sha256;
      artifactDetails.pdfSizeBytes = pdfStat.sizeBytes;
    } catch {
      pdfValid = false;
    }
  }

  const effectiveRunDir = jobRecord?.runDir ?? options?.runDir;
  if (effectiveRunDir) {
    const manifestPath = path.join(effectiveRunDir, 'manifest.json');
    try {
      const raw = await readFile(manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      manifestValid = parsed?.status === 'native-publishing-complete';
      artifactDetails.manifestStatus = parsed?.status;
    } catch {
      manifestValid = false;
    }
  }

  // 2. Inspect InDesign host state if runner provided
  let hostClean = false;
  let foreignDocsPresent = false;
  if (options?.runner) {
    try {
      const preflight = await options.runner({
        runDir: effectiveRunDir ?? path.join(store.storeDirectory, 'temp'),
        stepName: 'reconcile-preflight',
        params: { operation: 'preflight-host' },
        timeoutMs: 10_000,
      });

      if (preflight.parsedResult?.ok !== true || !preflight.parsedResult?.host) {
        throw new Error('Host preflight response is missing or ambiguous');
      }
      const host = preflight.parsedResult.host as { documentCount?: number };
      if (!Number.isInteger(host.documentCount) || host.documentCount! < 0) {
        throw new Error('Host document count is missing or invalid');
      }
      const count = host.documentCount!;

      if (count === 0) {
        hostClean = true;
      } else if (jobRecord?.nativeDocId && count === 1) {
        // Exactly one document open: attempt safe close if it matches our target
        try {
          const closeReceipt = await safeCloseTargetDocument({
            runDir: effectiveRunDir ?? store.storeDirectory,
            runner: options.runner,
            expectedNativeDocumentId: jobRecord.nativeDocId,
            expectedPath: jobRecord.workingInddPath,
          });
          hostClean = closeReceipt.remainingDocumentCount === 0;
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

  if (!options?.runner || !hostClean || !jobRecord?.expectedInddSha256 || !jobRecord.expectedPdfSha256 || !inddValid || !pdfValid) {
    return {
      jobId,
      status: 'reconciliation-blocked',
      canReclaimLock: false,
      details: {
        reason: !options?.runner ? 'InDesign host was not observed; offline assessment cannot release the recovery barrier.'
          : !hostClean ? 'InDesign host state could not be verified cleanly.'
            : 'Expected artifact digests are absent or do not match observed artifact bytes.',
        artifactDetails,
      },
    };
  }

  // Determine outcome
  const successConfirmed = inddValid && pdfValid && manifestValid && hostClean;

  if (successConfirmed) {
    await store.recordTransition(jobId, 'RECONCILED', {
      details: {
        outcome: 'success-confirmed',
        artifactDetails,
      },
    });

    return {
      jobId,
      status: 'reconciled-success',
      canReclaimLock: true,
      details: {
        outcome: 'success-confirmed',
        artifactDetails,
      },
    };
  }

  return {
    jobId,
    status: 'reconciliation-blocked',
    canReclaimLock: false,
    details: {
      reason: 'Completion manifest or artifact state did not prove a safe terminal outcome.',
      artifactDetails,
    },
  };
}
