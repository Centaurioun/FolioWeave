import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ApprovalClaimJournal } from '../approval-claim-journal.ts';
import { validateStagedExecutionAuthority } from '../execution-authority-store.ts';
import { computeApprovalKeyFingerprint } from '../native-approval-key.ts';
import { DurableRecoveryStore, type DurableJobRecord } from '../../../packages/native-bridge/src/recovery-engine.ts';
import { DEFAULT_MAX_BYTES, MAX_MANIFEST_BYTES } from './backup-contracts.ts';
import { exists, ownedByCurrentUser, readPrivateFile, requirePrivateDirectory } from './backup-fs.ts';

const TERMINAL_CLAIM_STATES = new Set(['reconciled_completed', 'reconciled_aborted', 'rejected_before_consume']);
const TERMINAL_DURABLE_RECOVERY_STATES = new Set(['COMPLETED', 'RECONCILED', 'FAILED']);

export async function assertNoDurableRecoveryBarriers(rootDir: string): Promise<void> {
  const recoveryStore = new DurableRecoveryStore(rootDir);
  const recoveryDir = recoveryStore.storeDirectory;
  if (!(await exists(recoveryDir))) return;
  const dirStat = await lstat(recoveryDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || !ownedByCurrentUser(dirStat.uid)) {
    throw new Error(`Unsafe DurableRecoveryStore directory at ${recoveryDir}`);
  }
  const activeBarrier = await recoveryStore.getActiveBarrier();
  if (activeBarrier) {
    throw new Error(
      `Backup refused: active DurableRecoveryStore barrier for job ${activeBarrier.jobId} (state=${activeBarrier.state}); reconcile before backup`,
    );
  }
  for (const name of (await readdir(recoveryDir)).sort()) {
    if (!name.startsWith('job-') || !name.endsWith('.json')) continue;
    const recordPath = join(recoveryDir, name);
    const bytes = await readPrivateFile(recordPath, MAX_MANIFEST_BYTES, `recovery record ${name}`);
    let record: DurableJobRecord;
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      record = parsed as DurableJobRecord;
    } catch {
      throw new Error(`Backup refused: corrupt DurableRecoveryStore record ${name}`);
    }
    if (record.barrierActive || !TERMINAL_DURABLE_RECOVERY_STATES.has(record.state)) {
      throw new Error(
        `Backup refused: unresolved DurableRecoveryStore record for job ${record.jobId ?? name} (state=${String(record.state)})`,
      );
    }
  }
}

export async function assertRecoveryReceiptsQuiescent(receiptsDir: string): Promise<void> {
  if (!(await exists(receiptsDir))) return;
  await requirePrivateDirectory(receiptsDir, 'recovery-receipts directory');
  const entries = (await readdir(receiptsDir)).sort();
  const prepared = new Set<string>();
  const released = new Set<string>();
  for (const name of entries) {
    if (name.endsWith('.in-progress')) {
      throw new Error(`Backup refused: coordinated recovery is in progress (${name})`);
    }
    if (name.endsWith('.prepared')) {
      prepared.add(name.slice(0, -'.prepared'.length));
    } else if (name.endsWith('.released')) {
      released.add(name.slice(0, -'.released'.length));
    }
  }
  for (const digestId of prepared) {
    if (!released.has(digestId)) {
      throw new Error(`Backup refused: uncompleted coordinated recovery receipt (${digestId}.prepared)`);
    }
  }
}

export async function assertApprovalClaimsQuiescent(claimsRoot: string, maxBytes: number): Promise<void> {
  if (await exists(join(claimsRoot, 'claims.writer-lock'))) {
    throw new Error('Backup refused: approval-claims-v1 has an active claims.writer-lock');
  }
  const journalPath = join(claimsRoot, 'approval-claims.journal');
  if (await exists(journalPath)) {
    const bytes = await readPrivateFile(journalPath, maxBytes, 'approval-claims-v1/approval-claims.journal');
    if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
      throw new Error('Backup refused: approval-claims-v1 journal has an uncommitted torn tail; reconcile before backup');
    }
  }
  const journal = new ApprovalClaimJournal(claimsRoot);
  await journal.load();
  for (const claim of await journal.listClaims()) {
    if (!TERMINAL_CLAIM_STATES.has(claim.state)) {
      throw new Error(`Backup refused: approval-claims-v1 contains active non-terminal claim ${claim.claimId} (state=${claim.state})`);
    }
  }
}

export async function collectFencedApprovalKeyFingerprints(dataRoot: string): Promise<string[]> {
  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  if (!(await exists(keyPath))) return [];
  const bytes = await readPrivateFile(keyPath, 1024, 'native-approval-hmac.key');
  const trimmed = bytes.toString('utf8').trim();
  if (!trimmed) return [];
  return [computeApprovalKeyFingerprint(trimmed)];
}

export async function validateOptionalApplicationStores(payload: string, maxBytes = DEFAULT_MAX_BYTES): Promise<void> {
  const authorityRoot = join(payload, 'execution-authority-v1');
  if (await exists(authorityRoot)) {
    await requirePrivateDirectory(authorityRoot, 'restored execution-authority-v1 store');
    validateStagedExecutionAuthority(join(authorityRoot, 'execution-authority-v1.sqlite'));
  }

  const claimsRoot = join(payload, 'approval-claims-v1');
  if (await exists(claimsRoot)) {
    await requirePrivateDirectory(claimsRoot, 'restored approval-claims-v1 store');
    await assertApprovalClaimsQuiescent(claimsRoot, maxBytes);
  }
}
