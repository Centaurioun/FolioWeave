import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, type RecoveryBinding,
  preIntentBindingDigest, type PreIntentBinding, type TrustedPreIntentVerifier,
  type TrustedRecoveryVerifier, type VerifiedRecoveryProof, type VerifiedLockRelease } from './execution-authority-reconciliation.ts';

type Prepared = { kind: 'prepared'; bindingDigest: string; outcome: 'succeeded' | 'failed'; reconciledAt: number; sealedProofDigest: string };
type Released = { kind: 'released'; bindingDigest: string; sealedProofDigest: string; releasedAt: number };
type PreIntentReleased = { kind: 'pre-intent-released'; bindingDigest: string };
type Receipt = Prepared | Released | PreIntentReleased;
const fail = (): never => { throw new Error('COORDINATED_RECOVERY_RECEIPT_INVALID'); };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/** The existing approval HMAC key and private directory are trusted server configuration.
 * The operator tool is the only writer. Never expose the signing key or this
 * configuration to request bodies. Missing or torn receipts fail closed.
 */
export function createCoordinatedRecoveryReceipts(config: { directory: string; key: Buffer; now?: () => number }) {
  const { directory } = config;
  if (!Buffer.isBuffer(config.key) || config.key.length < 32 || resolve(directory) !== directory) fail();
  // Derive a purpose-specific key from the already configured approval key.
  // Approval signatures and recovery receipts cannot be replayed across domains.
  const key = createHmac('sha256', config.key)
    .update('FolioWeave/coordinated-recovery-receipts/v1\0', 'utf8').digest();
  const now = () => (config.now ?? Date.now)();
  function checkDirectory() {
    const s = lstatSync(directory);
    if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && s.uid !== process.getuid()) || realpathSync(directory) !== directory) fail();
  }
  const file = (b: RecoveryBinding, kind: string) => {
    if (b.lockPath !== COORDINATED_HOST_LOCK_PATH) return fail();
    return join(directory, recoveryBindingDigest(b) + '.' + kind);
  };
  const mac = (payload: string) => createHmac('sha256', key).update(payload).digest('hex');
  async function syncDirectory() {
    const fd = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await fd.sync(); } finally { await fd.close(); }
  }
  async function writeExclusive(path: string, bytes: string) {
    checkDirectory();
    const fd = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    await syncDirectory();
  }
  async function read(b: RecoveryBinding, kind: 'prepared' | 'released'): Promise<Receipt> {
    checkDirectory();
    const fd = await open(file(b, kind), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const s = await fd.stat();
      if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o077) !== 0 || s.size > 4096 ||
          (typeof process.getuid === 'function' && s.uid !== process.getuid())) return fail();
      const env = JSON.parse(await fd.readFile('utf8')) as { payload?: unknown; mac?: unknown };
      if (typeof env.payload !== 'string' || typeof env.mac !== 'string' || !/^[a-f0-9]{64}$/.test(env.mac) ||
          !timingSafeEqual(Buffer.from(mac(env.payload), 'hex'), Buffer.from(env.mac, 'hex'))) return fail();
      const r = JSON.parse(env.payload) as Receipt;
      if (r.kind !== kind || r.bindingDigest !== recoveryBindingDigest(b)) return fail();
      return r;
    } finally { await fd.close(); }
  }
  async function write(b: RecoveryBinding, r: Receipt) {
    const payload = JSON.stringify(r);
    await writeExclusive(file(b, r.kind), JSON.stringify({ payload, mac: mac(payload) }));
  }
  const verifier: TrustedRecoveryVerifier = {
    async verifyRecovery(b): Promise<VerifiedRecoveryProof> {
      const r = await read(b, 'prepared');
      if (r.kind !== 'prepared' || !['succeeded', 'failed'].includes(r.outcome) ||
          !/^[a-f0-9]{64}$/.test(r.sealedProofDigest)) return fail();
      return { bindingDigest: r.bindingDigest, outcome: r.outcome, reconciledAt: r.reconciledAt, sealedProofDigest: r.sealedProofDigest };
    },
    async verifyReleased(b, proof): Promise<VerifiedLockRelease> {
      const r = await read(b, 'released');
      if (r.kind !== 'released' || r.sealedProofDigest !== proof.sealedProofDigest) return fail();
      // A receipt is evidence of the release performed by the operator tool.
      // A replacement lock, or an unverifiable path, blocks completion.
      try { const fd = await open(COORDINATED_HOST_LOCK_PATH, constants.O_RDONLY | constants.O_NOFOLLOW); await fd.close(); return fail(); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      const at = now();
      if (!Number.isSafeInteger(r.releasedAt) || r.releasedAt > at) return fail();
      return { bindingDigest: r.bindingDigest, sealedProofDigest: r.sealedProofDigest,
        releasedAt: r.releasedAt, releaseReceiptDigest: hash(JSON.stringify(r)) };
    },
  };
  async function assertLockAbsent() {
    try {
      const fd = await open(COORDINATED_HOST_LOCK_PATH, constants.O_RDONLY | constants.O_NOFOLLOW);
      await fd.close();
      return fail();
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  const preIntentFile = (b: PreIntentBinding) => {
    if (b.lockPath !== COORDINATED_HOST_LOCK_PATH || !Number.isSafeInteger(b.ownerPid) || b.ownerPid <= 0) return fail();
    return join(directory, preIntentBindingDigest(b) + '.pre-intent-released');
  };
  const preIntentVerifier: TrustedPreIntentVerifier = {
    async verifyPreIntentReleased(b) {
      checkDirectory();
      const fd = await open(preIntentFile(b), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const s = await fd.stat();
        if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o077) !== 0 || s.size > 4096 ||
            (typeof process.getuid === 'function' && s.uid !== process.getuid())) return fail();
        const env = JSON.parse(await fd.readFile('utf8')) as { payload?: unknown; mac?: unknown };
        if (typeof env.payload !== 'string' || typeof env.mac !== 'string' || !/^[a-f0-9]{64}$/.test(env.mac) ||
            !timingSafeEqual(Buffer.from(mac(env.payload), 'hex'), Buffer.from(env.mac, 'hex'))) return fail();
        const r = JSON.parse(env.payload) as PreIntentReleased;
        if (r.kind !== 'pre-intent-released' || r.bindingDigest !== preIntentBindingDigest(b)) return fail();
        await assertLockAbsent();
        return { bindingDigest: r.bindingDigest, releaseReceiptDigest: hash(env.payload) };
      } finally { await fd.close(); }
    },
  };
  // This writer is for the explicitly invoked local operator tool only.
  return { verifier, preIntentVerifier, operatorWriter: {
    async preIntentReleased(b: PreIntentBinding) {
      const payload = JSON.stringify({ kind: 'pre-intent-released', bindingDigest: preIntentBindingDigest(b) });
      await writeExclusive(preIntentFile(b), JSON.stringify({ payload, mac: mac(payload) }));
    },
    async claim(b: RecoveryBinding) { await writeExclusive(file(b, 'in-progress'), 'operator reconciliation in progress\n'); },
    async prepared(b: RecoveryBinding, proof: Omit<Prepared, 'kind' | 'bindingDigest'>) {
      await write(b, { kind: 'prepared', bindingDigest: recoveryBindingDigest(b), ...proof });
    },
    async released(b: RecoveryBinding, sealedProofDigest: string) {
      await write(b, { kind: 'released', bindingDigest: recoveryBindingDigest(b), sealedProofDigest, releasedAt: now() });
      await unlink(file(b, 'in-progress'));
      await syncDirectory();
    },
  } };
}
