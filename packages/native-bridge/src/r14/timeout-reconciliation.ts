import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectIdmlBuffer } from '../../../idml-core/src/index.ts';
import { verifyAndHashRegularFile } from '../r04/param-validation.ts';
import { MAX_IPC_RESULT_BYTES, type FileDigestAndStat } from '../r04/runner-types.ts';
import { inspectExportedPdfFile } from '../r05/pdf-inspector.ts';

export interface ReconcileTimedOutStepInput {
  readonly runDir: string;
  readonly stepName: string;
  readonly expectedOutputPaths?: readonly string[];
  readonly expectedJournalPath?: string;
}

export interface ReconciledOutputObservation {
  readonly path: string;
  readonly exists: boolean;
  readonly validStructure: boolean;
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly error?: string;
}

export interface TimedOutStepReconciliationResult {
  readonly stepName: string;
  readonly status:
    | 'completed-on-disk'
    | 'partial-artifacts-require-cleanup'
    | 'no-output-written'
    | 'reconciliation-required';
  readonly shouldRetryBlindly: false;
  readonly heartbeat: {
    readonly present: boolean;
    readonly stage?: string;
    readonly timestamp?: string;
  };
  readonly ipcResult: {
    readonly status: 'complete-valid' | 'empty-or-missing' | 'partial-or-corrupt';
    readonly ok?: boolean;
    readonly parsedResult?: Record<string, unknown>;
    readonly sha256?: string;
  };
  readonly outputs: readonly ReconciledOutputObservation[];
  readonly journalPresent: boolean;
  readonly journalSha256?: string;
}

async function readOptionalHeartbeat(heartbeatPath: string): Promise<TimedOutStepReconciliationResult['heartbeat']> {
  try {
    const stat = await verifyAndHashRegularFile(heartbeatPath);
    if (stat.sizeBytes === 0 || stat.sizeBytes > MAX_IPC_RESULT_BYTES) {
      return { present: false };
    }
    const parsed = JSON.parse(await readFile(stat.canonicalPath, 'utf8')) as Record<string, unknown>;
    return {
      present: true,
      ...(typeof parsed.stage === 'string' ? { stage: parsed.stage } : {}),
      ...(typeof parsed.timestamp === 'string' ? { timestamp: parsed.timestamp } : {}),
    };
  } catch {
    return { present: false };
  }
}

async function readOptionalIpcResult(resultPath: string): Promise<TimedOutStepReconciliationResult['ipcResult']> {
  let stat: FileDigestAndStat;
  try {
    stat = await verifyAndHashRegularFile(resultPath);
  } catch {
    return { status: 'empty-or-missing' };
  }
  if (stat.sizeBytes === 0) return { status: 'empty-or-missing' };
  if (stat.sizeBytes > MAX_IPC_RESULT_BYTES) return { status: 'partial-or-corrupt', sha256: stat.sha256 };

  try {
    const parsed = JSON.parse(await readFile(stat.canonicalPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'partial-or-corrupt', sha256: stat.sha256 };
    }
    const record = parsed as Record<string, unknown>;
    return {
      status: 'complete-valid',
      ok: record.ok === true,
      parsedResult: record,
      sha256: stat.sha256,
    };
  } catch {
    return { status: 'partial-or-corrupt', sha256: stat.sha256 };
  }
}

async function verifyExpectedOutputPath(outputPath: string): Promise<ReconciledOutputObservation> {
  let stat: FileDigestAndStat;
  try {
    stat = await verifyAndHashRegularFile(outputPath);
  } catch (error) {
    return {
      path: outputPath,
      exists: false,
      validStructure: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (stat.sizeBytes === 0) {
    return { path: outputPath, exists: true, validStructure: false, sizeBytes: 0, sha256: stat.sha256 };
  }
  const ext = path.extname(outputPath).toLowerCase();
  if (ext === '.pdf') {
    try {
      const pdf = await inspectExportedPdfFile(stat.canonicalPath, { allowDiagnosticFallback: true });
      return {
        path: stat.canonicalPath,
        exists: true,
        validStructure: pdf.pageCount > 0,
        sizeBytes: stat.sizeBytes,
        sha256: stat.sha256,
      };
    } catch (error) {
      return {
        path: stat.canonicalPath,
        exists: true,
        validStructure: false,
        sizeBytes: stat.sizeBytes,
        sha256: stat.sha256,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (ext === '.idml') {
    try {
      const bytes = await readFile(stat.canonicalPath);
      await inspectIdmlBuffer(bytes, { fileId: 'reconcile-idml', fileName: path.basename(stat.canonicalPath) });
      return { path: stat.canonicalPath, exists: true, validStructure: true, sizeBytes: stat.sizeBytes, sha256: stat.sha256 };
    } catch (error) {
      return {
        path: stat.canonicalPath,
        exists: true,
        validStructure: false,
        sizeBytes: stat.sizeBytes,
        sha256: stat.sha256,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { path: stat.canonicalPath, exists: true, validStructure: true, sizeBytes: stat.sizeBytes, sha256: stat.sha256 };
}

function classifyReconciledTimeout(params: {
  readonly ipcResult: TimedOutStepReconciliationResult['ipcResult'];
  readonly heartbeat: TimedOutStepReconciliationResult['heartbeat'];
  readonly outputs: readonly ReconciledOutputObservation[];
}): TimedOutStepReconciliationResult['status'] {
  const { ipcResult, heartbeat, outputs } = params;
  const allOutputsValid = outputs.length > 0 && outputs.every((o) => o.exists && o.validStructure);
  const anyOutputExists = outputs.some((o) => o.exists);

  if (ipcResult.status === 'complete-valid' && ipcResult.ok === true && (outputs.length === 0 || allOutputsValid)) {
    return 'completed-on-disk';
  }
  if (ipcResult.status === 'partial-or-corrupt' || (anyOutputExists && !allOutputsValid)) {
    return 'partial-artifacts-require-cleanup';
  }
  if (ipcResult.status === 'empty-or-missing' && !anyOutputExists && !heartbeat.present) {
    return 'no-output-written';
  }
  return 'reconciliation-required';
}

export async function reconcileTimedOutStepArtifacts(
  input: ReconcileTimedOutStepInput,
): Promise<TimedOutStepReconciliationResult> {
  const slug = input.stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const resultPath = path.join(input.runDir, `${slug}-result.json`);
  const heartbeatPath = path.join(input.runDir, `${slug}-heartbeat.json`);

  const [heartbeat, ipcResult, outputs] = await Promise.all([
    readOptionalHeartbeat(heartbeatPath),
    readOptionalIpcResult(resultPath),
    Promise.all((input.expectedOutputPaths ?? []).map((p) => verifyExpectedOutputPath(p))),
  ]);

  let journalPresent = false;
  let journalSha256: string | undefined;
  if (input.expectedJournalPath) {
    const jStat = await verifyAndHashRegularFile(input.expectedJournalPath).catch(() => null);
    if (jStat) {
      journalPresent = true;
      journalSha256 = jStat.sha256;
    }
  }

  return {
    stepName: input.stepName,
    status: classifyReconciledTimeout({ ipcResult, heartbeat, outputs }),
    shouldRetryBlindly: false,
    heartbeat,
    ipcResult,
    outputs,
    journalPresent,
    ...(journalSha256 ? { journalSha256 } : {}),
  };
}
