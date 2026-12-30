import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, unlinkSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const PROPOSAL_LEASE_DIR = 'proposal-lease-v1';
export const DEFAULT_PROPOSAL_LEASE_TTL_MS = 5 * 60_000;
export const MAX_PROPOSAL_LEASE_TTL_MS = 15 * 60_000;
const CLOCK_SKEW_TOLERANCE_MS = 5_000;
const MAX_LEASE_FILE_BYTES = 4096;
const LEASE_KEY_HEX_LENGTH = 64;
const HEX_64_PATTERN = /^[a-f0-9]{64}$/;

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
    workspaceHash: z.string().regex(HEX_64_PATTERN),
    hostPid: z.number().int().positive(),
    issuedAt: z.number().int().positive(),
    expiresAt: z.number().int().positive(),
    capabilities: z.tuple([z.literal('proposals')]),
    mac: z.string().regex(HEX_64_PATTERN),
  })
  .strict();

type ProposalSessionLeaseRecord = z.infer<typeof ProposalSessionLeaseSchema>;
type UnsignedProposalLease = Omit<ProposalSessionLeaseRecord, 'mac'>;

interface LeaseDirLocation {
  readonly canonicalRoot: string;
  readonly dir: string;
}

interface LeaseDirCheck {
  readonly stat: Stats;
  readonly expectedPath: string;
  readonly resolvedPath: string;
}

interface PrivateFileWrite {
  readonly dir: string;
  readonly name: string;
  readonly content: string;
}

interface PrivateFileSpec {
  readonly filePath: string;
  readonly maxBytes: number;
}

interface LeaseMacInput {
  readonly keyHex: string;
  readonly payload: UnsignedProposalLease;
}

interface LeaseValidationContext {
  readonly lease: ProposalSessionLeaseRecord;
  readonly keyHex: string;
  readonly expectedWorkspaceHash: string;
  readonly nowMs: number;
  readonly checkHostPid: boolean;
}

interface LeaseDirResolutionSuccess {
  readonly ok: true;
  readonly location: LeaseDirLocation;
}

interface LeaseFailure {
  readonly ok: false;
  readonly code: ProposalLeaseErrorCode;
}

interface LeaseBundleSuccess {
  readonly ok: true;
  readonly lease: ProposalSessionLeaseRecord;
  readonly keyHex: string;
}

export interface HostProposalLeaseOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly hostPid?: number;
}

export interface HostProposalLeaseStartupConfig {
  readonly enabled: boolean;
  readonly dataRoot: string;
  readonly now?: () => number;
}

function hashWorkspace(canonicalRoot: string): string {
  return createHash('sha256').update(canonicalRoot, 'utf8').digest('hex');
}

function isOwnedPrivateStat(stat: Stats): boolean {
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) return false;
  return (stat.mode & 0o077) === 0;
}

function isSafePrivateFileStat(stat: Stats, maxBytes: number): boolean {
  if (!stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  if (stat.size <= 0) return false;
  if (stat.size > maxBytes) return false;
  return isOwnedPrivateStat(stat);
}

function isSafeLeaseDir(check: LeaseDirCheck): boolean {
  if (!check.stat.isDirectory()) return false;
  if (check.stat.isSymbolicLink()) return false;
  if (check.resolvedPath !== check.expectedPath) return false;
  return isOwnedPrivateStat(check.stat);
}

function computeLeaseMac(input: LeaseMacInput): Buffer {
  const { payload, keyHex } = input;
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

async function ensurePrivateLeaseDir(root: string): Promise<LeaseDirLocation> {
  const canonicalRoot = await realpath(root);
  const dir = path.join(canonicalRoot, PROPOSAL_LEASE_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  const stat = await lstat(dir);
  const resolvedPath = await realpath(dir);
  if (!isSafeLeaseDir({ stat, expectedPath: dir, resolvedPath })) {
    throw new Error('PROPOSAL_LEASE_DIR_UNSAFE');
  }
  return { canonicalRoot, dir };
}

async function writeAndCloseFile(fd: FileHandle, content: string): Promise<void> {
  try {
    await fd.writeFile(content, 'utf8');
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function writePrivateFileAtomically(spec: PrivateFileWrite): Promise<void> {
  const tmp = path.join(spec.dir, `.tmp-${randomUUID()}`);
  const target = path.join(spec.dir, spec.name);
  const fd = await open(tmp, 'wx', 0o600);
  try {
    await writeAndCloseFile(fd, spec.content);
    await rename(tmp, target);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function openPrivateReadOnly(filePath: string): Promise<FileHandle | null> {
  try {
    return await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readPrivateFile(spec: PrivateFileSpec): Promise<string | null> {
  const fd = await openPrivateReadOnly(spec.filePath);
  if (fd === null) return null;
  try {
    const stat = await fd.stat();
    if (!isSafePrivateFileStat(stat, spec.maxBytes)) throw new Error('UNSAFE_LEASE_FILE');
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
    if (this.revoked || this.currentExpiresAt === null) return false;
    return this.currentExpiresAt > this.now();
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
    const unsigned: UnsignedProposalLease = {
      version: 1,
      leaseId: randomUUID(),
      workspaceHash: hashWorkspace(canonicalRoot),
      hostPid: this.hostPid,
      issuedAt,
      expiresAt,
      capabilities: ['proposals'],
    };
    const mac = computeLeaseMac({ keyHex: this.signingKeyHex, payload: unsigned }).toString('hex');
    const record: ProposalSessionLeaseRecord = { ...unsigned, mac };
    await writePrivateFileAtomically({ dir, name: 'lease.key', content: this.signingKeyHex });
    await writePrivateFileAtomically({ dir, name: 'lease.json', content: JSON.stringify(record) });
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

export async function issueHostProposalLeaseIfEnabled(
  config: HostProposalLeaseStartupConfig,
): Promise<HostProposalLeaseManager | undefined> {
  if (!config.enabled) return undefined;
  const manager = new HostProposalLeaseManager(config.dataRoot, { now: config.now });
  await manager.issue();
  return manager;
}

function hasValidLeaseTiming(lease: ProposalSessionLeaseRecord, nowMs: number): boolean {
  const ttl = lease.expiresAt - lease.issuedAt;
  if (ttl <= 0) return false;
  if (ttl > MAX_PROPOSAL_LEASE_TTL_MS) return false;
  return lease.issuedAt <= nowMs + CLOCK_SKEW_TOLERANCE_MS;
}

function hasValidLeaseSignature(lease: ProposalSessionLeaseRecord, keyHex: string): boolean {
  const { mac, ...payload } = lease;
  const expectedMac = computeLeaseMac({ keyHex, payload });
  const providedMac = Buffer.from(mac, 'hex');
  if (providedMac.length !== expectedMac.length) return false;
  return timingSafeEqual(expectedMac, providedMac);
}

function isLeaseExpired(ctx: LeaseValidationContext): boolean {
  if (ctx.lease.expiresAt <= ctx.nowMs) return true;
  if (!ctx.checkHostPid) return false;
  return !isHostPidAlive(ctx.lease.hostPid);
}

function validateLease(ctx: LeaseValidationContext): ProposalLeaseVerificationResult {
  if (ctx.lease.workspaceHash !== ctx.expectedWorkspaceHash) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  if (!hasValidLeaseTiming(ctx.lease, ctx.nowMs)) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  if (!hasValidLeaseSignature(ctx.lease, ctx.keyHex)) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  if (isLeaseExpired(ctx)) {
    return { ok: false, code: 'PROPOSAL_LEASE_EXPIRED' };
  }
  return { ok: true, expiresAt: ctx.lease.expiresAt };
}

async function statExistingDir(dir: string): Promise<Stats | ProposalLeaseErrorCode> {
  try {
    return await lstat(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'PROPOSAL_LEASE_REQUIRED' : 'PROPOSAL_LEASE_INVALID';
  }
}

async function resolveExistingLeaseDir(root: string): Promise<LeaseDirResolutionSuccess | LeaseFailure> {
  const canonicalRoot = await realpath(root);
  const dir = path.join(canonicalRoot, PROPOSAL_LEASE_DIR);
  const dirStat = await statExistingDir(dir);
  if (typeof dirStat === 'string') {
    return { ok: false, code: dirStat };
  }
  const resolvedPath = await realpath(dir);
  if (!isSafeLeaseDir({ stat: dirStat, expectedPath: dir, resolvedPath })) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  return { ok: true, location: { canonicalRoot, dir } };
}

async function loadLeaseBundle(dir: string): Promise<LeaseBundleSuccess | LeaseFailure> {
  const [rawLease, rawKey] = await Promise.all([
    readPrivateFile({ filePath: path.join(dir, 'lease.json'), maxBytes: MAX_LEASE_FILE_BYTES }),
    readPrivateFile({ filePath: path.join(dir, 'lease.key'), maxBytes: LEASE_KEY_HEX_LENGTH + 2 }),
  ]);
  if (rawLease === null || rawKey === null) {
    return { ok: false, code: 'PROPOSAL_LEASE_REQUIRED' };
  }
  const keyHex = rawKey.trim();
  if (!HEX_64_PATTERN.test(keyHex)) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  const parsed = ProposalSessionLeaseSchema.safeParse(JSON.parse(rawLease));
  if (!parsed.success) {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
  return { ok: true, lease: parsed.data, keyHex };
}

export async function verifyProposalSessionLease(
  root: string,
  options: { readonly now?: () => number; readonly checkHostPid?: boolean } = {},
): Promise<ProposalLeaseVerificationResult> {
  const nowMs = (options.now ?? Date.now)();
  const checkHostPid = options.checkHostPid ?? true;
  try {
    const dirResult = await resolveExistingLeaseDir(root);
    if (!dirResult.ok) return dirResult;
    const bundle = await loadLeaseBundle(dirResult.location.dir);
    if (!bundle.ok) return bundle;
    return validateLease({
      lease: bundle.lease,
      keyHex: bundle.keyHex,
      expectedWorkspaceHash: hashWorkspace(dirResult.location.canonicalRoot),
      nowMs,
      checkHostPid,
    });
  } catch {
    return { ok: false, code: 'PROPOSAL_LEASE_INVALID' };
  }
}
