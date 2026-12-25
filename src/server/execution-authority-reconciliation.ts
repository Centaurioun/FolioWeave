import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';

import { COORDINATED_HOST_LOCK_PATH } from '../../packages/native-bridge/src/durable-host-lock.ts';
export { COORDINATED_HOST_LOCK_PATH };

export interface DispatchHostBinding {
  readonly jobId: string;
  readonly hostLockId: string;
  readonly runDir: string;
}

export interface RecoveryBinding extends DispatchHostBinding {
  readonly generation: string;
  readonly runId: string;
  readonly actorId: string;
  readonly admissionId: string;
  readonly reservationId: string;
  readonly scopeDigest: string;
  readonly lockPath: typeof COORDINATED_HOST_LOCK_PATH;
}

export interface VerifiedRecoveryProof {
  readonly bindingDigest: string;
  readonly outcome: 'succeeded' | 'failed';
  readonly reconciledAt: number;
  readonly sealedProofDigest: string;
}

export interface VerifiedLockRelease {
  readonly bindingDigest: string;
  readonly sealedProofDigest: string;
  readonly releasedAt: number;
  readonly releaseReceiptDigest: string;
}

/** Server-owned trust boundary. Implementations must independently authenticate the
 * durable recovery seal and observe the exact fixed lock's release. Neither method
 * may infer release from a missing file alone. Recovery must establish that the
 * original owner is stopped, authenticate the job/lock/run and artifact/host
 * evidence, and reject unknown or live native work. Release verification must
 * authenticate a durable release receipt for this exact fixed lock and freshly
 * observe that release. No adapter is installed by default.
 */
export interface TrustedRecoveryVerifier {
  verifyRecovery(binding: Readonly<RecoveryBinding>): Promise<VerifiedRecoveryProof>;
  verifyReleased(binding: Readonly<RecoveryBinding>, proof: Readonly<VerifiedRecoveryProof>): Promise<VerifiedLockRelease>;
}

const fail = (): never => { throw new Error('EXECUTION_AUTHORITY_RECOVERY_PROOF_INVALID'); };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const validId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/.test(v);

export function validateDispatchHostBinding(value: DispatchHostBinding): Readonly<DispatchHostBinding> {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).sort().join(',') !== 'hostLockId,jobId,runDir' ||
      !validId(value.jobId) || !validId(value.hostLockId) ||
      typeof value.runDir !== 'string' || !isAbsolute(value.runDir) ||
      resolve(value.runDir) !== value.runDir || value.runDir.includes('\0')) return fail();
  return Object.freeze({ jobId: value.jobId, hostLockId: value.hostLockId, runDir: value.runDir });
}

export function recoveryBindingDigest(b: RecoveryBinding): string {
  return hash(JSON.stringify([b.generation, b.runId, b.actorId, b.admissionId, b.reservationId,
    b.scopeDigest, b.jobId, b.hostLockId, b.runDir, b.lockPath]));
}

export function validateRecoveryProof(b: RecoveryBinding, p: VerifiedRecoveryProof, now: number): Readonly<VerifiedRecoveryProof> {
  if (!p || p.bindingDigest !== recoveryBindingDigest(b) || !['succeeded', 'failed'].includes(p.outcome) ||
      !hex(p.sealedProofDigest) || !Number.isSafeInteger(p.reconciledAt) ||
      p.reconciledAt < 0 || p.reconciledAt > now || now - p.reconciledAt > 300_000) return fail();
  return Object.freeze({ bindingDigest: p.bindingDigest, outcome: p.outcome,
    reconciledAt: p.reconciledAt, sealedProofDigest: p.sealedProofDigest });
}

export function validateLockRelease(b: RecoveryBinding, p: VerifiedRecoveryProof, r: VerifiedLockRelease, now: number): Readonly<VerifiedLockRelease> {
  if (!r || r.bindingDigest !== recoveryBindingDigest(b) || r.sealedProofDigest !== p.sealedProofDigest ||
      !hex(r.releaseReceiptDigest) || !Number.isSafeInteger(r.releasedAt) ||
      r.releasedAt < p.reconciledAt || r.releasedAt > now || now - r.releasedAt > 300_000) return fail();
  return Object.freeze({ bindingDigest: r.bindingDigest, sealedProofDigest: r.sealedProofDigest,
    releasedAt: r.releasedAt, releaseReceiptDigest: r.releaseReceiptDigest });
}

/** Binding committed before host lock acquisition. Retirement fences dispatch
 * before an operator checks the original owner and releases a reserved lock. */
export interface PreIntentBinding extends RecoveryBinding {
  readonly ownerPid: number;
}

export interface VerifiedPreIntentRelease {
  readonly bindingDigest: string;
  readonly releaseReceiptDigest: string;
}

export interface TrustedPreIntentVerifier {
  verifyPreIntentReleased(binding: Readonly<PreIntentBinding>): Promise<VerifiedPreIntentRelease>;
}

export function preIntentBindingDigest(b: PreIntentBinding): string {
  return hash(JSON.stringify(['FolioWeave/pre-intent/v1', recoveryBindingDigest(b), b.ownerPid]));
}
