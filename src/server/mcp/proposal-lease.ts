import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, unlinkSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const PROPOSAL_LEASE_DIR = 'proposal-lease-v1';
export const DEFAULT_PROPOSAL_LEASE_TTL_MS = 5 * 60_000;
export const MAX_PROPOSAL_LEASE_TTL_MS = 15 * 60_000;
const CLOCK_SKEW_TOLERANCE_MS = 5_000;
const MAX_LEASE_FILE_BYTES = 4096;
const LEASE_KEY_HEX_LENGTH = 64;

export type ProposalLeaseErrorCode =
  | 'PROPOSAL_LEASE_REQUIRED'
  | 'PROPOSAL_LEASE_EXPIRED'
  | 'PROPOSAL_LEASE_INVALID';

export type ProposalLeaseVerificationResult =
  | { readonly ok: true; readonly expiresAt: number }
  | { readonly ok: false; readonly code: ProposalLeaseErrorCode };

export type ProposalLeaseVerifier = () => Promise<ProposalLeaseVerificationResult>;

const ProposalSessionLeaseSchema = z
  .object({
    version: z.literal(1),
    leaseId: z.string().uuid(),
    workspaceHash: z.string().regex(/^[a-f0-9]{64}$/),
    hostPid: z.number().int().positive(),
    issuedAt: z.number().int().positive(),
    expiresAt: z.number().int().positive(),
    capabilities: z.tuple([z.literal('proposals')]),
    mac: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

type ProposalSessionLeaseRecord = z.infer<typeof ProposalSessionLeaseSchema>;

function hashWorkspace(canonicalRoot: string): string {
  return createHash('sha256').update(canonicalRoot, 'utf8').digest('hex');
}

function isOwnedPrivateStat(stat: Stats): boolean {
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) return false;
  return (stat.mode & 0o077) === 0;
}

function isSafePrivateFileStat(stat: Stats, maxBytes: number): boolean {
  return stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= maxBytes && isOwnedPrivateStat(stat);
}

function computeLeaseMac(keyHex: string, payload: Omit<ProposalSessionLeaseRecord, 'mac'>): Buffer {
  const body = JSON.stringify([
    'fw-proposal-lease-v1',
    payload.version,
    payload.leaseId,
    payload.workspaceHash,
    payload.hostPid,
    payload.issuedAt,
    payload.expiresAt,
    payload.capabilities,
  ]);
  return createHmac('sha256', Buffer.from(keyHex, 'hex')).update(body, 'utf8').digest();
}

function isHostPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function ensurePrivateLeaseDir(root: string): Promise<{ canonicalRoot: string; dir: string }> {
  const canonicalRoot = await realpath(root);
  const dir = path.join(canonicalRoot, PROPOSAL_LEASE_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  const stat = await lstat(dir);
  const resolved = await realpath(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || resolved !== dir || !isOwnedPrivateStat(stat)) {
    throw new Error('PROPOSAL_LEASE_DIR_UNSAFE');
  }
  return { canonicalRoot, dir };
}

async function writePrivateFileAtomically(dir: string, name: string, content: string): Promise<void> {
  const tmp = path.join(dir, `.tmp-${randomUUID()}`);
  const target = path.join(dir, name);
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(content, 'utf8');
      await fd.sync();
    } finally {
      await fd.close();
    }
    await rename(tmp, target);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function readPrivateFile(filePath: string, maxBytes: number): Promise<string | null> {
  let fd: Awaited<ReturnType<typeof open>>;
  try {
    fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await fd.stat();
    if (!isSafePrivateFileStat(stat, maxBytes)) throw new Error('UNSAFE_LEASE_FILE');
    return await fd.readFile('utf8');
  } finally {
    await fd.close();
  }
}

function safeUnlinkSync(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    /* ignore if already removed */
  }
}

export interface HostProposalLeaseOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly hostPid?: number;
}

/**
 * Host-managed short-lived HMAC-signed proposal session lease.
 * Active only when the paired local host enables agent proposals.
 */
export class HostProposalLeaseManager {
  private readonly root: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly hostPid: number;
  private readonly signingKeyHex: string;
  private leaseDir: string | null = null;
  private renewalTimer: ReturnType<typeof setInterval> | null = null;
  private revoked = false;
  private currentExpiresAt: number | null = null;

  constructor(root: string, options: HostProposalLeaseOptions = {}) {
    this.root = root;
    const requestedTtl = options.ttlMs ?? DEFAULT_PROPOSAL_LEASE_TTL_MS;
    this.ttlMs = Math.max(1_000, Math.min(requestedTtl, MAX_PROPOSAL_LEASE_TTL_MS));
    this.now = options.now ?? Date.now;
    this.hostPid = options.hostPid ?? process.pid;
    this.signingKeyHex = randomBytes(32).toString('hex');
  }

  get isActive(): boolean {
    return !this.revoked && this.currentExpiresAt !== null && this.currentExpiresAt > this.now();
  }

  get expiresAt(): number | null {
    return this.revoked ? null : this.currentExpiresAt;
  }

  async issue(): Promise<{ expiresAt: number }> {
    if (this.revoked) throw new Error('PROPOSAL_LEASE_REVOKED');
    const { canonicalRoot, dir } = await ensurePrivateLeaseDir(this.root);
    this.leaseDir = dir;
    const issuedAt = this.now();
    const expiresAt = issuedAt + this.ttlMs;
    const unsigned = {
      version: 1 as const,
      leaseId: randomUUID(),
      workspaceHash: hashWorkspace(canonicalRoot),
      hostPid: this.hostPid,
      issuedAt,
      expiresAt,
      capabilities: ['proposals'] as ['proposals'],
    };
    const mac = computeLeaseMac(this.signingKeyHex, unsigned).toString('hex');
    const record: ProposalSessionLeaseRecord = { ...unsigned, mac };
    await writePrivateFileAtomically(dir, 'lease.key', this.signingKeyHex);
    await writePrivateFileAtomically(dir, 'lease.json', JSON.stringify(record));
    this.currentExpiresAt = expiresAt;
    this.scheduleRenewal();
    return { expiresAt };
  }

  revoke(): void {
    this.revoked = true;
    this.currentExpiresAt = null;
    if (this.renewalTimer) {
      clearInterval(this.renewalTimer);
      this.renewalTimer = null;
    }
    const dir = this.leaseDir ?? path.join(this.root, PROPOSAL_LEASE_DIR);
    safeUnlinkSync(path.join(dir, 'lease.json'));
    safeUnlinkSync(path.join(dir, 'lease.key'));
  }

  private scheduleRenewal(): void {
    if (this.renewalTimer || this.revoked) return;
    const intervalMs = Math.max(1_000, Math.floor(this.ttlMs / 2));
    this.renewalTimer = setInterval(() => {
      if (this.revoked) return;
      void this.issue().catch(() => {});
    }, intervalMs);
    this.renewalTimer.unref();
  }
}

function validateLeaseTimingAndSignature(
  lease: ProposalSessionLeaseRecord,
  keyHex: string,
  expectedWorkspaceHash: string,
  nowMs: number,
  checkHostPid: boolean,
): ProposalLeaseVerificationResult {
  if (lease.workspaceHash !== expectedWorkspaceHash) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  const ttl = lease.expiresAt - lease.issuedAt;
  if (ttl <= 0 || ttl > MAX_PROPOSAL_LEASE_TTL_MS || lease.issuedAt > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  const expectedMac = computeLeaseMac(keyHex, {
    version: lease.version,
    leaseId: lease.leaseId,
    workspaceHash: lease.workspaceHash,
    hostPid: lease.hostPid,
    issuedAt: lease.issuedAt,
    expiresAt: lease.expiresAt,
    capabilities: lease.capabilities,
  });
  const providedMac = Buffer.from(lease.mac, 'hex');
  if (providedMac.length !== expectedMac.length || !timingSafeEqual(expectedMac, providedMac)) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  if (lease.expiresAt <= nowMs) {
    return { ok: false, code: 'PROPOSAL_LEASE_EXPIRED' };
  }
  if (checkHostPid && !isHostPidAlive(lease.hostPid)) {
    return { ok: false, code: 'PROPOSAL_LEASE_EXPIRED' };
  }
  return { ok: true, expiresAt: lease.expiresAt };
}

export async function verifyProposalSessionLease(
  root: string,
  options: { readonly now?: () => number; readonly checkHostPid?: boolean } = {},
): Promise<ProposalLeaseVerificationResult> {
  const nowMs = (options.now ?? Date.now)();
  const checkHostPid = options.checkHostPid ?? true;
  try {
    const canonicalRoot = await realpath(root);
    const dir = path.join(canonicalRoot, PROPOSAL_LEASE_DIR);
    let dirStat: Stats;
    try {
      dirStat = await lstat(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, code: 'PROPOSAL_LEASE_REQUIRED' };
      }
      return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
    }
    const resolvedDir = await realpath(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || resolvedDir !== dir || !isOwnedPrivateStat(dirStat)) {
      return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
    }
    const [rawLease, rawKey] = await Promise.all([
      readPrivateFile(path.join(dir, 'lease.json'), MAX_LEASE_FILE_BYTES),
      readPrivateFile(path.join(dir, 'lease.key'), LEASE_KEY_HEX_LENGTH + 2),
    ]);
    if (rawLease === null || rawKey === null) {
      return { ok: false, code: 'PROPOSAL_LEASE_REQUIRED' };
    }
    const keyHex = rawKey.trim();
    if (!/^[a-f0-9]{64}$/.test(keyHex)) {
      return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
    }
    const parsed = ProposalSessionLeaseSchema.safeParse(JSON.parse(rawLease));
    if (!parsed.success) {
      return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
    }
    return validateLeaseTimingAndSignature(
      parsed.data,
      keyHex,
      hashWorkspace(canonicalRoot),
      nowMs,
      checkHostPid,
    );
  } catch {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
}
