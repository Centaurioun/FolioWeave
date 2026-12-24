import { DurableRecoveryStore, reconcileJob, releaseReconciledHostLock } from '../../packages/native-bridge/src/recovery-engine.js';
import type { AppleEventScriptRunner } from '../../packages/native-bridge/src/appleevent-runner.js';
import { createHash } from 'node:crypto';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, type RecoveryBinding } from '../../src/server/execution-authority-reconciliation.js';
import { createCoordinatedRecoveryReceipts } from '../../src/server/coordinated-recovery-verifier.js';
import type { openExecutionAuthority } from '../../src/server/execution-authority-store.js';

type Quiescence = NonNullable<Parameters<typeof reconcileJob>[1]>['operatorQuiescence'];
type Authority = ReturnType<typeof openExecutionAuthority>;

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
  runner: AppleEventScriptRunner;
  /** Must authenticate the operator and independently verify the complete
   * binding against the authority before allowing any native event. */
  authorizeOperator: (binding: RecoveryBinding) => Promise<{ operatorId: string; bindingDigest: string } | null>;
  operatorQuiescence?: Quiescence;
}) {
  const { binding: b, authority, receipts, recoveryStore, runner } = context;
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
  if (run.scopeDigest !== b.scopeDigest || admission.jobId !== b.jobId ||
      !['dispatching', 'unknown'].includes(run.state) || admission.state !== run.state) {
    throw new Error('COORDINATED_RECOVERY_AUTHORITY_MISMATCH');
  }
  const record = await recoveryStore.getJobRecord(b.jobId);
  if (!record || record.jobId !== b.jobId || record.hostLockId !== b.hostLockId || record.runDir !== b.runDir) {
    throw new Error('COORDINATED_RECOVERY_JOB_MISMATCH');
  }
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
  const proof = reconciled?.reconciliationOutcome;
  if (!reconciled || reconciled.state !== 'RECONCILED' || reconciled.barrierActive ||
      reconciled.hostLockId !== b.hostLockId || reconciled.runDir !== b.runDir ||
      !proof || !['success-confirmed', 'failure-cleaned'].includes(proof.outcome)) {
    throw new Error('COORDINATED_RECOVERY_PROOF_MISMATCH');
  }
  const { evidenceDigest, ...body } = proof.details;
  if (typeof evidenceDigest !== 'string' ||
      createHash('sha256').update(JSON.stringify(body)).digest('hex') !== evidenceDigest ||
      body.lockId !== b.hostLockId || body.reconciledAt !== proof.reconciledAt ||
      body.outcome !== proof.outcome || reconciled.transitions.at(-1)?.timestamp !== proof.reconciledAt) {
    throw new Error('COORDINATED_RECOVERY_PROOF_MISMATCH');
  }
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
  return authority.completeRecovery(identity);
}
