import { DurableRecoveryStore, reconcileJob, releaseReconciledHostLock } from '../../packages/native-bridge/src/recovery-engine.js';
import type { AppleEventScriptRunner } from '../../packages/native-bridge/src/appleevent-runner.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { probeProcessState } from '../../packages/native-bridge/src/durable-host-lock.js';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, type RecoveryBinding } from '../../src/server/execution-authority-reconciliation.js';
import { createCoordinatedRecoveryReceipts } from '../../src/server/coordinated-recovery-verifier.js';
import type { openExecutionAuthority } from '../../src/server/execution-authority-store.js';
import { reloadNativeJobStore, type NativeJobStore } from '../../src/server/native-job-store.js';

type Quiescence = NonNullable<Parameters<typeof reconcileJob>[1]>['operatorQuiescence'];
type Authority = ReturnType<typeof openExecutionAuthority>;

/** Validate the stopped owner and any required human attestation before claiming
 * a durable marker. The engine repeats the lock checks before native work. */
export async function validateRecoveryPreclaim(
  b: RecoveryBinding, record: NonNullable<Awaited<ReturnType<DurableRecoveryStore['getJobRecord']>>>,
  operatorId: string, quiescence: Quiescence | undefined, now = Date.now(),
): Promise<void> {
  const reject = (): never => { throw new Error('COORDINATED_RECOVERY_PRECLAIM_INVALID'); };
  if (record.jobId !== b.jobId || record.hostLockId !== b.hostLockId || record.runDir !== b.runDir ||
      !['PENDING', 'ACQUIRED', 'EXECUTING', 'COMPLETED', 'UNKNOWN_RECOVERY_BARRIER'].includes(record.state)) reject();
  const before = await lstat(b.lockPath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) reject();
  const fd = await open(b.lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let lock;
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino) reject();
    lock = JSON.parse(await fd.readFile('utf8')) as { jobId: string; lockId: string; pid: number; state: string; hostIdentity: string };
  } finally { await fd.close(); }
  if (lock.jobId !== b.jobId || lock.lockId !== b.hostLockId || probeProcessState(lock.pid) !== 'dead') reject();
  validateRecoveryAttestation(b, record, lock, operatorId, quiescence, now);
}

export function validateRecoveryAttestation(
  b: RecoveryBinding, record: Pick<NonNullable<Awaited<ReturnType<DurableRecoveryStore['getJobRecord']>>>, 'transitions' | 'state'>,
  lock: { state: string; hostIdentity: string }, operatorId: string, quiescence: Quiescence | undefined, now: number,
): void {
  const reject = (): never => { throw new Error('COORDINATED_RECOVERY_PRECLAIM_INVALID'); };
  const started = record.transitions.some(t => t.state === 'EXECUTING');
  const preDispatch = !started && ['PENDING', 'ACQUIRED'].includes(record.state) && lock.state === 'reserved';
  if (!preDispatch) {
    const time = Date.parse(quiescence?.confirmedAt ?? '');
    if (!quiescence || quiescence.jobId !== b.jobId || quiescence.lockId !== b.hostLockId ||
        quiescence.operatorId !== operatorId || quiescence.method !== 'manual-quit-and-relaunch' ||
        !quiescence.hostName?.trim() || !quiescence.hostVersion?.trim() ||
        !Number.isFinite(time) || time > now || now - time > 300_000 ||
        (quiescence.hostIdentity !== undefined && quiescence.hostIdentity !== lock.hostIdentity)) reject();
  }
}

function verifiedReconciledProof(
  binding: RecoveryBinding,
  record: NonNullable<Awaited<ReturnType<DurableRecoveryStore['getJobRecord']>>> | null,
) {
  const proof = record?.reconciliationOutcome;
  if (!record || record.jobId !== binding.jobId || record.hostLockId !== binding.hostLockId ||
      record.runDir !== binding.runDir || record.state !== 'RECONCILED' || record.barrierActive ||
      !proof || !['success-confirmed', 'failure-cleaned'].includes(proof.outcome)) {
    throw new Error('COORDINATED_RECOVERY_PROOF_MISMATCH');
  }
  const { evidenceDigest, ...body } = proof.details;
  if (typeof evidenceDigest !== 'string' ||
      createHash('sha256').update(JSON.stringify(body)).digest('hex') !== evidenceDigest ||
      body.lockId !== binding.hostLockId || body.reconciledAt !== proof.reconciledAt ||
      body.outcome !== proof.outcome || record.transitions.at(-1)?.timestamp !== proof.reconciledAt ||
      !Number.isFinite(Date.parse(proof.reconciledAt))) {
    throw new Error('COORDINATED_RECOVERY_PROOF_MISMATCH');
  }
  return proof;
}

export function projectIdFromRecoveryScope(scope: unknown): string | null {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return null;
  const approvalScope = (scope as Record<string, unknown>).approvalScope;
  if (!approvalScope || typeof approvalScope !== 'object' || Array.isArray(approvalScope)) return null;
  const projectId = (approvalScope as Record<string, unknown>).projectId;
  return typeof projectId === 'string' && projectId.length > 0 ? projectId : null;
}

/** Explicit local operator entry point. The trusted host supplies authentication,
 * the real runner, the private receipt configuration and the authority instance.
 * There is deliberately no automatic invocation or command-line key handling.
 * A crash after claiming leaves a marker. Investigate it manually; never retry
 * native operations or infer release from a missing lock.
 */
export async function reconcileCoordinatedExecution(context: {
  binding: RecoveryBinding;
  authority: Authority;
  receipts: ReturnType<typeof createCoordinatedRecoveryReceipts>;
  recoveryStore: DurableRecoveryStore;
  jobStore: NativeJobStore;
  runner: AppleEventScriptRunner;
  /** Must authenticate the operator and independently verify the complete
   * binding against the authority before allowing any native event. */
  authorizeOperator: (binding: RecoveryBinding) => Promise<{ operatorId: string; bindingDigest: string } | null>;
  operatorQuiescence?: Quiescence;
}) {
  const { binding: b, authority, receipts, recoveryStore, jobStore, runner } = context;
  const authorization = await context.authorizeOperator(b);
  if (b.lockPath !== COORDINATED_HOST_LOCK_PATH || !authorization?.operatorId ||
      authorization.bindingDigest !== recoveryBindingDigest(b) ||
      (context.operatorQuiescence && context.operatorQuiescence.operatorId !== authorization.operatorId)) {
    throw new Error('COORDINATED_RECOVERY_OPERATOR_UNAUTHORIZED');
  }
  const identity = { runId: b.runId, actorId: b.actorId, reservationId: b.reservationId };
  const authoritativeBinding = authority.getRecoveryBinding(identity);
  if (recoveryBindingDigest(authoritativeBinding) !== recoveryBindingDigest(b)) {
    throw new Error('COORDINATED_RECOVERY_AUTHORITY_MISMATCH');
  }
  const run = authority.getRun(b.runId, b.actorId);
  const admission = authority.getAdmission(b.runId, b.actorId, b.admissionId);
  const projectId = projectIdFromRecoveryScope(run.scope);
  const terminalRecovery = ['succeeded', 'failed'].includes(run.state) && admission.state === run.state;
  if (!projectId || run.scopeDigest !== b.scopeDigest || admission.jobId !== b.jobId ||
      (!terminalRecovery && (!['dispatching', 'unknown'].includes(run.state) || admission.state !== run.state))) {
    throw new Error('COORDINATED_RECOVERY_AUTHORITY_MISMATCH');
  }
  const record = await recoveryStore.getJobRecord(b.jobId);
  if (!record || record.jobId !== b.jobId || record.hostLockId !== b.hostLockId || record.runDir !== b.runDir) {
    throw new Error('COORDINATED_RECOVERY_JOB_MISMATCH');
  }
  if (terminalRecovery || record.state === 'RECONCILED') {
    const proof = verifiedReconciledProof(b, record);
    const completed = await authority.completeRecovery(identity);
    const expectedOutcome = proof.outcome === 'success-confirmed' ? 'succeeded' : 'failed';
    if (completed.outcome !== expectedOutcome || (terminalRecovery && completed.outcome !== run.state)) {
      throw new Error('COORDINATED_RECOVERY_AUTHORITY_MISMATCH');
    }
    await synchronizeVerifiedNativeJob(jobStore, b, projectId, completed.outcome);
    return { ...completed, nativeJobSynchronized: true };
  }
  await validateRecoveryPreclaim(b, record, authorization.operatorId, context.operatorQuiescence);
  // Claim before any native event. A stale marker requires manual investigation.
  await receipts.operatorWriter.claim(b);
  const result = await reconcileJob(b.jobId, {
    recoveryStore, runner, lockFilePath: COORDINATED_HOST_LOCK_PATH,
    operatorQuiescence: context.operatorQuiescence,
  });
  if (!result.canReclaimLock || result.status === 'reconciliation-blocked') {
    throw new Error('COORDINATED_RECOVERY_RECONCILIATION_BLOCKED');
  }
  const reconciled = await recoveryStore.getJobRecord(b.jobId);
  const proof = verifiedReconciledProof(b, reconciled);
  const evidenceDigest = proof.details.evidenceDigest as string;
  const reconciledAt = Date.parse(proof.reconciledAt);
  if (!Number.isFinite(reconciledAt)) throw new Error('COORDINATED_RECOVERY_PROOF_MISMATCH');
  await receipts.operatorWriter.prepared(b, {
    outcome: proof.outcome === 'success-confirmed' ? 'succeeded' : 'failed',
    reconciledAt, sealedProofDigest: evidenceDigest,
  });
  // This also checks the authoritative binding. No lock is released if it fails.
  const prepared = await authority.prepareRecovery(identity);
  if (prepared.binding.generation !== b.generation ||
      prepared.binding.scopeDigest !== b.scopeDigest || prepared.binding.jobId !== b.jobId ||
      prepared.binding.hostLockId !== b.hostLockId || prepared.binding.runDir !== b.runDir ||
      prepared.binding.admissionId !== b.admissionId || prepared.binding.lockPath !== b.lockPath) {
    throw new Error('COORDINATED_RECOVERY_AUTHORITY_MISMATCH');
  }
  const released = await releaseReconciledHostLock(b.jobId, b.hostLockId, {
    recoveryStore, runner, lockFilePath: COORDINATED_HOST_LOCK_PATH,
  });
  if (!released.released || released.jobId !== b.jobId || released.lockId !== b.hostLockId) {
    throw new Error('COORDINATED_RECOVERY_RELEASE_MISMATCH');
  }
  // A crash between unlink and this durable authenticated receipt remains blocked.
  await receipts.operatorWriter.released(b, evidenceDigest);
  const completed = await authority.completeRecovery(identity);
  if (completed.outcome !== (proof.outcome === 'success-confirmed' ? 'succeeded' : 'failed')) {
    throw new Error('COORDINATED_RECOVERY_AUTHORITY_MISMATCH');
  }
  await synchronizeVerifiedNativeJob(jobStore, b, projectId, completed.outcome);
  return { ...completed, nativeJobSynchronized: true };
}

/** Project an already verified recovery result into the exact existing job.
 * Recovery authority is terminal before this write. If the journal append fails,
 * the signed release receipt and authority result remain durable, so a later
 * reconciliation invocation can retry this projection without another host call.
 */
export async function synchronizeVerifiedNativeJob(
  jobStore: NativeJobStore,
  binding: RecoveryBinding,
  expectedProjectId: string,
  outcome: 'succeeded' | 'failed',
): Promise<{ jobId: string; projectId: string; state: 'succeeded' | 'failed'; jobVersion: number }> {
  try {
    await reloadNativeJobStore(jobStore, 'reconcile');
    const current = await jobStore.get(binding.jobId);
    if (!current || current.jobId !== binding.jobId || current.projectId !== expectedProjectId) {
      throw new Error('COORDINATED_RECOVERY_JOB_MISMATCH');
    }
    if (current.state === outcome) {
      return { jobId: current.jobId, projectId: current.projectId, state: outcome, jobVersion: current.jobVersion };
    }
    if (current.state !== 'running' && current.state !== 'unknown-outcome' && current.state !== 'reconciliation-required') {
      throw new Error('COORDINATED_RECOVERY_JOB_STATE_MISMATCH');
    }
    const projectId = current.projectId;
    let transitioned;
    try {
      transitioned = await jobStore.transition(binding.jobId, outcome);
    } catch (error) {
      // A post-append fault can report an error after the journal committed.
      try {
        await reloadNativeJobStore(jobStore, 'reconcile');
      } catch (diagnostic) {
        throw new Error('COORDINATED_RECOVERY_JOB_SYNC_FAILED', { cause: new AggregateError([error, diagnostic]) });
      }
      const committed = await jobStore.get(binding.jobId);
      if (committed?.jobId === binding.jobId && committed.projectId === projectId && committed.state === outcome) {
        return { jobId: committed.jobId, projectId, state: outcome, jobVersion: committed.jobVersion };
      }
      throw new Error('COORDINATED_RECOVERY_JOB_SYNC_FAILED', { cause: error });
    }
    if (transitioned.jobId !== binding.jobId || transitioned.projectId !== projectId || transitioned.state !== outcome) {
      throw new Error('COORDINATED_RECOVERY_JOB_MISMATCH');
    }
    return { jobId: transitioned.jobId, projectId, state: outcome, jobVersion: transitioned.jobVersion };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('COORDINATED_RECOVERY_')) throw error;
    throw new Error('COORDINATED_RECOVERY_JOB_SYNC_FAILED', { cause: error });
  }
}
