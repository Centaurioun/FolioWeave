import path from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { z } from 'zod';
import {
  COORDINATED_HOST_LOCK_PATH, DurableHostLockHandle, probeProcessState,
} from '../../../../packages/native-bridge/src/durable-host-lock.ts';
import { createOsascriptAppleEventRunner, verifyAndHashRegularFile } from '../../../../packages/native-bridge/src/appleevent-runner.ts';
import { assertHostIdleAndClean } from '../../../../packages/native-bridge/src/preflight.ts';
import { isAppProcessRunning } from '../../../../packages/native-bridge/src/live-bridge-status.ts';
import { createMacOSHostInventorySource, inspectLocalInDesignHost } from '../../../../packages/native-bridge/src/pilot-preflight.ts';
import { ProposalHash } from '../../../../packages/contracts/src/agent-proposals.ts';
import { isExplicitAutoLocalMode } from '../../mcp/standalone-auto-writer.ts';
import { inspectAuthorityStorage } from '../../execution-authority-files.ts';
import { loadNativeApprovalKey } from '../../native-approval-key.ts';
import { ProjectRepository } from '../../repository.ts';
import { tryAcquireProjectWriterLease } from '../../writer-authority.ts';
import { IssueError } from '../issue.ts';
import { verifyStageRecordJobScope } from './native-stage-authority.ts';
import { resolveNativeRun } from './native-stage-executor.ts';
import { type NativeStageRecord } from './native-run-stages.ts';
import { NATIVE_RUN_STEPS, readValidatedPrivateJsonFile, type RunSelectionData } from './run-storage.ts';

const ipcFailure = 'RunnerSandboxError: RUNNER_PROCESS_FAILED: Host runtime reported an IPC error.';
const invalidImagePayload = 'RunnerSandboxError: RUNNER_INVALID_INPUT: Dispatch params contain unsupported value type: undefined';
const coverageFailure = /^PdfProofExportError: PDF_TEXT_COVERAGE_FAILED: [^\r\n]{1,8192}$/;
const openTimeout = /^RunnerSandboxError: RUNNER_TIMEOUT_UNKNOWN_OUTCOME: Runner timed out after (30000|60000)ms; outcome unknown\.$/;
const stoppedLock = z.object({
  lockId: z.uuid(), pid: z.number().int().positive(), sessionId: z.uuid(),
  jobId: z.string().min(1), hostIdentity: z.string().min(1), worktreePath: z.string().min(1),
  acquiredAt: z.iso.datetime(), heartbeatAt: z.iso.datetime(),
  state: z.literal('reconciliation-required'), barrier: z.literal(false).optional(),
  details: z.object({
    stage: z.enum(NATIVE_RUN_STEPS), digest: ProposalHash,
    step: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
    error: z.union([z.literal(ipcFailure), z.literal(invalidImagePayload), z.string().regex(coverageFailure), z.string().regex(openTimeout)]),
  }),
});
const rejectedCommand = z.object({
  ok: z.literal(false), capturedAt: z.iso.datetime(), error: z.string().min(1),
});

interface RecoveryRequest {
  executionRunId: string;
  expectedDigest: string;
}

interface LockRecovery extends RecoveryRequest {
  runDir: string;
  lockPath: string;
  record: NativeStageRecord;
  selectedAppName: () => Promise<string | undefined>;
  isRunning: typeof isAppProcessRunning;
  checkIdle: (hostIdentity: string) => Promise<void>;
}

type StoppedLock = z.infer<typeof stoppedLock>;
function assertScope(matches: boolean) {
  if (!matches) throw new IssueError('NATIVE_RECOVERY_SCOPE_CHANGED');
}

function checkAttempt({ record, executionRunId, expectedDigest }: LockRecovery, lock: StoppedLock) {
  assertScope(record.status === 'reconciliation-required');
  if (lock.details.error === invalidImagePayload) {
    assertScope(record.stage === 'native_compose' && lock.details.step === '02b-place-images');
    assertScope(record.errorCode === 'RUNNER_INVALID_INPUT' && record.reason === invalidImagePayload.slice('RunnerSandboxError: '.length));
  } else if (coverageFailure.test(lock.details.error)) {
    assertScope(record.stage === 'native_proof_render' && lock.details.step === 'export-pdf-proof');
    assertScope(record.errorCode === 'PDF_TEXT_COVERAGE_FAILED' && record.reason === lock.details.error.slice('PdfProofExportError: '.length));
  } else if (lock.details.error === ipcFailure) {
    assertScope(record.errorCode === 'RUNNER_PROCESS_FAILED');
  } else {
    assertScope(record.errorCode === 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME');
    assertScope(record.stage === 'native_compose' && lock.details.step === 'open-composed-idml');
  }
  assertScope(record.stage === lock.details.stage && record.hostIdentity === lock.hostIdentity && record.jobId === lock.jobId);
  assertScope(record.executionRunId === lock.lockId && record.digest === lock.details.digest);
  assertScope(executionRunId === lock.lockId && expectedDigest === record.digest);
  if (probeProcessState(lock.pid) !== 'dead') throw new IssueError('NATIVE_HOST_BUSY');
}

async function requirePrivateRunDir(runDir: string) {
  const dir = await lstat(runDir);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.()) throw new IssueError('RUN_DIR_NOT_PRIVATE');
  if ((dir.mode & 0o077) !== 0 || await realpath(runDir) !== runDir) throw new IssueError('RUN_DIR_NOT_PRIVATE');
}

const openRequest = z.object({
  operation: z.literal('open-target-document'), filePath: z.string(), allowedFolder: z.string(), allowUnsaved: z.literal(true),
}).strict();
const lateOpen = z.object({
  ok: z.literal(true), operation: z.literal('open-target-document'), capturedAt: z.iso.datetime(),
  name: z.string().regex(/^composed-[a-f0-9]{12}$/), documentId: z.string().regex(/^[1-9][0-9]*$/),
  saved: z.literal(false), filePath: z.null(), pageCount: z.number().int().positive(),
});

// An open-only conversion can finish after osascript exits. A complete reply
// for that exact derivative plus an idle host proves the unsaved draft is gone.
async function verifyLateOpen(runDir: string, lock: StoppedLock) {
  const prefix = path.join(runDir, 'open-composed-idml-');
  const request = await readValidatedPrivateJsonFile(prefix + 'params.json', openRequest);
  const reply = await readValidatedPrivateJsonFile(prefix + 'result.json', lateOpen);
  assertScope(request.allowedFolder === runDir && request.filePath === path.join(runDir, reply.name + '.idml'));
  const working = await verifyAndHashRegularFile(request.filePath);
  assertScope(working.canonicalPath === request.filePath && reply.name === 'composed-' + working.sha256.slice(0, 12));
  const captured = Date.parse(reply.capturedAt);
  assertScope(captured >= Date.parse(lock.acquiredAt) && captured <= Date.now());
  return { ...reply, workingSha256: working.sha256 };
}

const hostReply = z.object({ ok: z.literal(true), capturedAt: z.iso.datetime(), documentId: z.string().regex(/^[1-9][0-9]*$/) });
const savedDocument = hostReply.extend({ saved: z.literal(true), modified: z.literal(false) });
const pdfRequest = z.object({
  operation: z.literal('export-pdf-proof'), expectedNativeDocumentId: z.number().int().positive(),
  expectedPath: z.string(), destinationPath: z.string(), allowedFolder: z.string(), pdfExportPreset: z.string().min(1),
});

async function proofReceipts(runDir: string) {
  const read = <T>(file: string, schema: z.ZodType<T>) => readValidatedPrivateJsonFile(path.join(runDir, file), schema);
  const save = await read('save-indd-derivative-result.json', savedDocument.extend({
    operation: z.literal('save-indd-derivative'), savedPath: z.string(),
  }));
  const reopen = await read('reopen-indd-derivative-result.json', savedDocument.extend({
    operation: z.literal('open-target-document'), filePath: z.string(), pageCount: z.number().int().positive(),
  }));
  const request = await read('export-pdf-proof-params.json', pdfRequest);
  const reply = await read('export-pdf-proof-result.json', hostReply.extend({
    operation: z.literal('export-pdf-proof'), outputPath: z.string(), pdfExportPreset: z.string(), pageCount: z.number().int().positive(),
  }));
  return { save, reopen, request, reply };
}

// Only a completed host export followed by a local coverage rejection is
// recoverable here. Never resume this run or promote the rejected proof.
async function verifyRejectedProof({ runDir, record }: LockRecovery, lock: StoppedLock) {
  const receipts = await proofReceipts(runDir);
  const { save, reopen, request, reply } = receipts;
  const stem = /^derivative-([a-f0-9]{12}-[a-f0-9-]{36})\.indd$/.exec(path.basename(save.savedPath))?.[1];
  assertScope(!!stem && save.documentId === record.documentId && request.allowedFolder === runDir);
  assertScope(save.savedPath === path.join(runDir, 'derivative-' + stem + '.indd'));
  assertScope(save.savedPath === reopen.filePath && save.savedPath === request.expectedPath);
  assertScope(reopen.documentId === String(request.expectedNativeDocumentId) && reopen.documentId === reply.documentId);
  assertScope(reply.outputPath === request.destinationPath && reply.outputPath === path.join(runDir, 'proof-' + stem + '.pdf'));
  assertScope(request.pdfExportPreset === reply.pdfExportPreset && reopen.pageCount === reply.pageCount);
  const times = [lock.acquiredAt, save.capturedAt, reopen.capturedAt, reply.capturedAt, record.updatedAt, lock.heartbeatAt].map(Date.parse);
  assertScope(times.every((time, i) => i === 0 || time >= times[i - 1]!));
  const indd = await verifyAndHashRegularFile(save.savedPath);
  const pdf = await verifyAndHashRegularFile(reply.outputPath);
  assertScope(indd.canonicalPath === save.savedPath && pdf.canonicalPath === reply.outputPath);
  return { capturedAt: reply.capturedAt, receipts, inddSha256: indd.sha256, pdfSha256: pdf.sha256 };
}

async function failedCommandReceipt(input: LockRecovery, lock: StoppedLock) {
  await requirePrivateRunDir(input.runDir);
  if (coverageFailure.test(lock.details.error)) return verifyRejectedProof(input, lock);
  if (lock.details.error === invalidImagePayload) {
    // The runner rejected this specific request before writing its first IPC
    // file. Only a successful conversion and unmodified staging may exist.
    const opened = await verifyLateOpen(input.runDir, lock);
    const allowed = new Set(['Links', opened.name + '.idml', 'open-composed-idml-params.json',
      'open-composed-idml-bootstrap.jsx', 'open-composed-idml-result.json']);
    assertScope((await readdir(input.runDir)).every(name => allowed.has(name)));
    const recorded = Date.parse(input.record.updatedAt);
    assertScope(Date.parse(opened.capturedAt) <= recorded && recorded <= Date.parse(lock.heartbeatAt));
    return opened;
  }
  if (lock.details.error !== ipcFailure) return verifyLateOpen(input.runDir, lock);
  const receipt = await readValidatedPrivateJsonFile(path.join(input.runDir, lock.details.step + '-result.json'), rejectedCommand);
  const captured = Date.parse(receipt.capturedAt);
  const recorded = Date.parse(input.record.updatedAt);
  if (!(Date.parse(lock.acquiredAt) <= captured && captured <= recorded && recorded <= Date.parse(lock.heartbeatAt))) {
    throw new IssueError('NATIVE_RECOVERY_RECEIPT_STALE');
  }
  return receipt;
}

// No retries. Missing replies and ambiguous host state remain blocked.
export async function releaseStoppedDraftLock(input: LockRecovery) {
  const identity = await lstat(input.lockPath);
  const lock = await readValidatedPrivateJsonFile(input.lockPath, stoppedLock);
  checkAttempt(input, lock);
  const receipt = await failedCommandReceipt(input, lock);
  if (await input.selectedAppName() !== lock.hostIdentity) throw new IssueError('NATIVE_HOST_IDENTITY_CHANGED');
  // The idle AppleEvent can launch a closed application. Recovery must never start it.
  if (!await input.isRunning(lock.hostIdentity)) throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  await input.checkIdle(lock.hostIdentity);
  const after = await readValidatedPrivateJsonFile(input.lockPath, stoppedLock);
  if (JSON.stringify(after) !== JSON.stringify(lock) ||
      JSON.stringify(await failedCommandReceipt(input, lock)) !== JSON.stringify(receipt)) {
    throw new IssueError('NATIVE_RECOVERY_SCOPE_CHANGED');
  }
  checkAttempt(input, after);
  const handle = new DurableHostLockHandle(lock, input.lockPath, 0, identity);
  await handle.transitionState('reconciled', { outcome: 'draft-failed', capturedAt: receipt.capturedAt });
  await handle.release('confirmed-failed-draft-host-idle');
  return { released: true, executionRunId: lock.lockId, stage: lock.details.stage, publicationApproved: false,
    printReady: false, resumable: false, next: 'start_issue_run' } as const;
}

async function selectedAppName() {
  const host = await inspectLocalInDesignHost(createMacOSHostInventorySource());
  return host.installation === 'installed' ? host.selectedAppName : undefined;
}

async function checkDraftHost(appName: string) {
  await assertHostIdleAndClean(createOsascriptAppleEventRunner({ appName }))
    .catch(() => { throw new IssueError('NATIVE_HOST_NOT_IDLE'); });
}

async function authorizeRecovery(root: string, env: NodeJS.ProcessEnv) {
  if (!isExplicitAutoLocalMode(env) || inspectAuthorityStorage(path.join(root, 'execution-authority-v1')) !== 'present' ||
      !await loadNativeApprovalKey({ dataRoot: root })) throw new IssueError('NATIVE_HOST_UNAVAILABLE');
}

async function readFailedStage(root: string, selection: RunSelectionData) {
  const repo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await repo.ensureInitialized();
  const { ledger, plan, composition } = await resolveNativeRun(root, repo, selection);
  const records = Object.values(ledger?.stages ?? {}).filter(r => r.status === 'reconciliation-required' || r.status === 'running');
  const record = records[0];
  if (!record || !composition) throw new IssueError('NATIVE_RECOVERY_SCOPE_CHANGED');
  const jobOk = await verifyStageRecordJobScope({
    canonicalRoot: await realpath(root),
    runRef: selection.runRef,
    record,
    projectId: selection.projectId,
    plan,
    composition,
  });
  assertScope(records.length === 1 && jobOk);
  return record;
}

export async function reconcileFailedNativeDraft(root: string, selection: RunSelectionData, input: RecoveryRequest, env: NodeJS.ProcessEnv) {
  await authorizeRecovery(root, env);
  const lease = await tryAcquireProjectWriterLease(root, { createRoot: false });
  if (!lease.acquired) throw new IssueError('WORKSPACE_WRITER_BUSY');
  try {
    const record = await readFailedStage(root, selection);
    const runDir = path.join(await realpath(root), '.local', 'artifacts', 'publishing', 'run-' + selection.runRef.slice(0, 16));
    return await releaseStoppedDraftLock({
      ...input, record, runDir, lockPath: COORDINATED_HOST_LOCK_PATH,
      selectedAppName, isRunning: isAppProcessRunning, checkIdle: checkDraftHost,
    }).catch(error => {
      if (error instanceof IssueError) throw error;
      throw new IssueError('NATIVE_RECOVERY_EVIDENCE_UNAVAILABLE');
    });
  } finally {
    await lease.lease.release();
  }
}
