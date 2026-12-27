/**
 * Explicit local operator action only. This may contact InDesign and release
 * the exact host lock after reconciliation. Never invoke without separate
 * authorization for that native recovery. No automatic retry is performed.
 * A failed or interrupted attempt may leave a durable in-progress marker.
 */
import os from 'node:os';
import path from 'node:path';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { releaseStoppedPreIntentHostLock } from '../../packages/native-bridge/src/durable-host-lock.js';
import { DurableRecoveryStore } from '../../packages/native-bridge/src/recovery-engine.js';
import { createRecoveryOsascriptAppleEventRunner } from '../../packages/native-bridge/src/appleevent-runner.js';
import { loadNativeApprovalKey } from '../../src/server/native-approval-key.js';
import { openExecutionAuthority } from '../../src/server/execution-authority-store.js';
import { createCoordinatedRecoveryReceipts } from '../../src/server/coordinated-recovery-verifier.js';
import { NativeJobStore } from '../../src/server/native-job-store.js';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, preIntentBindingDigest, type RecoveryBinding } from '../../src/server/execution-authority-reconciliation.js';
import { postCoordinatorRequest, readCoordinatorCookie, validateCoordinatorOrigin } from './execution-coordinator-client.js';
import { projectIdFromRecoveryScope, reconcileCoordinatedExecution, synchronizeVerifiedNativeJob } from './reconcile-coordinated-execution.js';
import { isDirectEntrypoint } from '../../src/server/direct-entrypoint.js';

const bindingSchema = z.strictObject({
  generation: z.string().min(1), runId: z.string().min(1), actorId: z.string().min(1),
  admissionId: z.string().min(1), reservationId: z.string().min(1),
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/), jobId: z.string().min(1),
  hostLockId: z.string().min(1), runDir: z.string().min(1), lockPath: z.literal(COORDINATED_HOST_LOCK_PATH),
});

const preIntentSchema = bindingSchema.extend({ ownerPid: z.number().int().positive() });

const attestationSchema = z.strictObject({
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  jobId: z.string().min(1), lockId: z.string().min(1), operatorId: z.string().min(1),
  method: z.literal('manual-quit-and-relaunch'), confirmedAt: z.string().min(1),
  hostName: z.string().min(1), hostVersion: z.string().min(1), hostIdentity: z.string().min(1).optional(),
});

/** Read only an explicitly supplied private local attestation. The operator
 * must create it after actually performing the manual host procedure. */
export async function readQuiescenceAttestation(file: string, binding: RecoveryBinding) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 4096 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      throw new Error('Unsafe operator attestation file.');
    }
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) throw new Error('Operator attestation too large.');
    const { bindingDigest, ...proof } = attestationSchema.parse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
    if (bindingDigest !== recoveryBindingDigest(binding)) throw new Error('Operator attestation binding mismatch.');
    return proof;
  } finally { await fd.close(); }
}

export async function runCoordinatedRecovery(args: string[]): Promise<unknown> {
  if (![9, 11].includes(args.length) || args[0] !== '--origin' || args[2] !== '--session-file' ||
      args[4] !== '--run-id' || args[6] !== '--reservation-id' ||
      !['--confirm-native-reconciliation', '--complete-authenticated-recovery', '--confirm-pre-intent-retirement', '--complete-pre-intent-recovery'].includes(args[8]) ||
      (args.length === 11 && (args[8] !== '--confirm-native-reconciliation' || args[9] !== '--quiescence-file' || !args[10]))) {
    throw new Error('Explicit native reconciliation confirmation and exact identifiers are required.');
  }
  const [, origin, , sessionFile, , runId, , reservationId] = args;
  validateCoordinatorOrigin(origin!);
  const cookie = await readCoordinatorCookie(sessionFile!);
  const dataRoot = path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
  const root = path.join(dataRoot, 'execution-authority-v1');
  const key = await loadNativeApprovalKey({ dataRoot });
  if (!key) throw new Error('Existing approval key is required.');
  const preIntent = args[8] === '--confirm-pre-intent-retirement' || args[8] === '--complete-pre-intent-recovery';
  const fetchBinding = async (): Promise<RecoveryBinding> => bindingSchema.parse(
    await postCoordinatorRequest(origin!, 'recovery-binding', cookie, { runId: runId!, reservationId: reservationId! }, dataRoot),
  );
  // The authenticated route fences dispatch before returning a pre-intent binding.
  const preBinding = preIntent ? preIntentSchema.parse(await postCoordinatorRequest(
    origin!, 'pre-intent-recovery', cookie, { runId: runId!, reservationId: reservationId! }, dataRoot,
  )) : undefined;
  const binding = preBinding ?? await fetchBinding();
  const receipts = createCoordinatedRecoveryReceipts({ directory: path.join(root, 'recovery-receipts'), key: Buffer.from(key, 'utf8') });
  const authority = openExecutionAuthority({ dataRoot: root, recoveryVerifier: receipts.verifier, preIntentVerifier: receipts.preIntentVerifier });
  try {
    if (preBinding) {
      const identity = { runId: runId!, actorId: preBinding.actorId, reservationId: reservationId! };
      const local = await authority.beginPreIntentRecovery(identity);
      if (preIntentBindingDigest(local) !== preIntentBindingDigest(preBinding)) throw new Error('Authority identity mismatch.');
      if (args[8] === '--confirm-pre-intent-retirement') {
        const release = await releaseStoppedPreIntentHostLock(preBinding);
        if (release.ownerPid !== preBinding.ownerPid || release.hostLockId !== preBinding.hostLockId ||
            release.lockPath !== preBinding.lockPath) throw new Error('Pre-intent release mismatch.');
        await receipts.operatorWriter.preIntentReleased(preBinding);
      }
      return await authority.completePreIntentRecovery(identity);
    }
    const localBinding = authority.getRecoveryBinding({ runId: runId!, actorId: binding.actorId, reservationId: reservationId! });
    if (recoveryBindingDigest(localBinding) !== recoveryBindingDigest(binding)) throw new Error('Authority identity mismatch.');
    if (args[8] === '--complete-authenticated-recovery') {
      // No native runner or new evidence is created in this path. The store
      // verifies signed prepared/released receipts and the fixed lock absence.
      const completed = await authority.completeRecovery({ runId: binding.runId, actorId: binding.actorId, reservationId: binding.reservationId });
      const run = authority.getRun(binding.runId, binding.actorId);
      const admission = authority.getAdmission(binding.runId, binding.actorId, binding.admissionId);
      const projectId = projectIdFromRecoveryScope(run.scope);
      if (!projectId || run.scopeDigest !== binding.scopeDigest || admission.jobId !== binding.jobId ||
          run.state !== completed.outcome || admission.state !== completed.outcome) {
        throw new Error('COORDINATED_RECOVERY_AUTHORITY_MISMATCH');
      }
      try {
        const jobStore = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
        await jobStore.load();
        await synchronizeVerifiedNativeJob(jobStore, binding, projectId, completed.outcome);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('COORDINATED_RECOVERY_JOB_')) throw error;
        throw new Error('COORDINATED_RECOVERY_JOB_SYNC_FAILED', { cause: error });
      }
      return { ...completed, nativeJobSynchronized: true };
    }
    const operatorQuiescence = args[9] === '--quiescence-file'
      ? await readQuiescenceAttestation(args[10]!, binding) : undefined;
    const jobStore = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
    await jobStore.load();
    return await reconcileCoordinatedExecution({
      binding, authority, receipts, operatorQuiescence, recoveryStore: new DurableRecoveryStore(root), jobStore,
      runner: createRecoveryOsascriptAppleEventRunner({ recoveryBinding: binding }),
      authorizeOperator: async expected => {
        const current = await fetchBinding();
        return recoveryBindingDigest(current) === recoveryBindingDigest(expected)
          ? { operatorId: current.actorId, bindingDigest: recoveryBindingDigest(current) } : null;
      },
    });
  } finally { authority.close(); }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  try {
    const result = await runCoordinatedRecovery(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    if (error instanceof Error && error.message === 'COORDINATED_RECOVERY_JOB_SYNC_FAILED') {
      process.stderr.write('Verified recovery remains durable, but the native job record could not be synchronized. Repair or reopen the job store and rerun reconciliation; do not repeat native execution.\n');
    } else {
      process.stderr.write('Coordinated recovery refused or remains uncertain. Inspect durable evidence before any further action.\n');
    }
    process.exitCode = 1;
  }
}
