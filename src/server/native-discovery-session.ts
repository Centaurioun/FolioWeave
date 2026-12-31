import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fencedAtomicReplaceFile } from './fenced-persistence.ts';
import { parseUniqueJsonObject } from './strict-json-object.ts';
import { assertWriterFenceToken, isProjectWriterAuthorityError, type WriterFenceToken } from './writer-authority.ts';
import { createHostDiscoveryTicket, HostDiscoveryTicketSchema, hostDiscoveryCredentialDigest, UxpRuntimeVersionSchema, validateHostDiscoveryReport, type HostDiscoveryTicket } from '../../packages/native-bridge/src/host-discovery-protocol.ts';

type DiscoveryState = 'active' | 'request-dispatched' | 'accepted-untrusted' | 'refused' | 'revoked' | 'expired' | 'reconciliation-required';
interface DurableRecord {
  protocolVersion: 'folio-native-host-discovery-v1'; sessionId: string; requestId: string; credentialDigest: string;
  issuedAt: string; expiresAt: string; expectedHostVersion: string; expectedUxpVersion: string; state: DiscoveryState;
}
interface Journal { version: 1; records: DurableRecord[]; }
const MAX_RECORDS = 256;
const MAX_REPORT_BYTES = 8 * 1024;
const MAX_RATE_WINDOW_MS = 60_000;
const MAX_ISSUES_PER_WINDOW = 5;
const RECORD_KEYS_JOINED = [
  'protocolVersion', 'sessionId', 'requestId', 'credentialDigest',
  'issuedAt', 'expiresAt', 'expectedHostVersion', 'expectedUxpVersion', 'state',
].sort().join('|');
const VALID_DISCOVERY_STATES: ReadonlySet<string> = new Set([
  'active', 'request-dispatched', 'accepted-untrusted', 'refused', 'revoked', 'expired', 'reconciliation-required',
]);

export type DiscoveryAccept = { status: 'accepted-untrusted'; sessionId: string; classification: 'uxp-transport-discovery-untrusted-v1'; nativeInspectionAvailable: false; nativeMutationEnabled: false; nativeProofAllowed: false } | { status: 'refused'; reason: string; nativeInspectionAvailable: false; nativeMutationEnabled: false; nativeProofAllowed: false };

export interface NativeDiscoverySessionStoreOptions {
  now?: () => number;
  enabled?: boolean;
  fenceToken?: WriterFenceToken;
  fault?: (point: string) => void | Promise<void>;
}

function isOwnedPrivateEntry(st: Stats, kind: 'file' | 'dir'): boolean {
  const uidMatches = typeof process.getuid !== 'function' || st.uid === process.getuid();
  const modePrivate = (st.mode & 0o077) === 0 && !st.isSymbolicLink() && uidMatches;
  if (!modePrivate) return false;
  return kind === 'dir' ? st.isDirectory() : st.isFile() && st.nlink === 1;
}

function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isValidHostAndUxpVersions(record: DurableRecord): boolean {
  const hostValid = typeof record.expectedHostVersion === 'string' &&
    record.expectedHostVersion.length <= 32 &&
    /^\d+\.\d+(?:\.\d+){0,2}$/.test(record.expectedHostVersion);
  return hostValid && UxpRuntimeVersionSchema.safeParse(record.expectedUxpVersion).success;
}

function hasMatchingKeys(value: object): boolean {
  return Object.keys(value).sort().join('|') === RECORD_KEYS_JOINED;
}

function hasValidTimestampsAndDigest(r: DurableRecord): boolean {
  const digestOk = /^[a-f0-9]{64}$/.test(r.credentialDigest);
  return digestOk && Number.isFinite(Date.parse(r.issuedAt)) && Number.isFinite(Date.parse(r.expiresAt));
}

function isValidDiscoveryRecord(value: unknown): value is DurableRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !hasMatchingKeys(value)) return false;
  const r = value as DurableRecord;
  const idsOk = r.protocolVersion === 'folio-native-host-discovery-v1' && isUuidV4(r.sessionId) && isUuidV4(r.requestId);
  return idsOk && hasValidTimestampsAndDigest(r) && isValidHostAndUxpVersions(r) && VALID_DISCOVERY_STATES.has(r.state);
}

function hasValidJournalEnvelope(parsed: Journal): boolean {
  const validShape = Object.keys(parsed).sort().join('|') === 'records|version' && parsed.version === 1;
  return validShape && Array.isArray(parsed.records) && parsed.records.length <= MAX_RECORDS;
}

function validateJournalStructure(parsed: Journal): void {
  if (!hasValidJournalEnvelope(parsed)) throw new Error('journal-invalid');
  const seen = new Set<string>();
  for (const item of parsed.records) {
    if (!isValidDiscoveryRecord(item) || seen.has(item.sessionId)) throw new Error('journal-invalid');
    seen.add(item.sessionId);
  }
}

async function readDiscoveryJournalBytes(journalPath: string, errorLabel: string): Promise<Buffer> {
  const metadata = await lstat(journalPath);
  if (!isOwnedPrivateEntry(metadata, 'file')) throw new Error(errorLabel);
  const handle = await open(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!isOwnedPrivateEntry(opened, 'file')) throw new Error(errorLabel);
    const bytes = await handle.readFile();
    if (bytes.length > 256 * 1024) throw new Error('journal-size-invalid');
    return bytes;
  } finally {
    await handle.close();
  }
}

function parseValidatedDiscoveryJournal(bytes: Buffer): Journal {
  const unique = parseUniqueJsonObject(bytes, { maxBytes: 256 * 1024, maxDepth: 16, maxNodes: 50_000 });
  const parsed = JSON.parse(JSON.stringify(unique)) as Journal;
  validateJournalStructure(parsed);
  return parsed;
}

function buildTicketFromRecord(record: DurableRecord, credential: string): HostDiscoveryTicket {
  return HostDiscoveryTicketSchema.parse({
    protocolVersion: record.protocolVersion,
    capability: 'discover-host-runtime',
    sessionId: record.sessionId,
    requestId: record.requestId,
    credential,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    expectedHostVersion: record.expectedHostVersion,
    expectedUxpVersion: record.expectedUxpVersion,
  });
}

/** Independent Stage 0 authority. The journal never stores bearer credentials or report bodies. */
export class NativeDiscoverySessionStore {
  private journal: Journal = { version: 1, records: [] };
  private ready = false;
  private blocked = false;
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private readonly rate = new Map<string, { start: number; count: number }>();
  constructor(private readonly journalPath: string, private readonly options: NativeDiscoverySessionStoreOptions = {}) {
    if (!path.isAbsolute(journalPath)) throw new Error('Discovery journal path must be absolute');
  }
  get enabled(): boolean { return this.options.enabled === true && this.ready && !this.blocked; }
  async activationReady(): Promise<boolean> {
    if (!this.enabled) return false;
    try { await lstat(`${this.journalPath}.activation-lock`); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  }
  async load(): Promise<void> {
    await this.lock(async () => {
      if (this.ready) return;
      assertWriterFenceToken(this.options.fenceToken);
      try {
        const parsed = await this.readInitialJournal();
        for (const item of parsed.records) {
          if (item.state === 'active' || item.state === 'request-dispatched') item.state = 'reconciliation-required';
        }
        this.journal = parsed;
        this.ready = true;
        if (JSON.stringify(parsed) !== await this.readOriginalOrEmpty()) await this.persist();
      } catch (error) {
        if (isProjectWriterAuthorityError(error)) throw error;
        this.blocked = true;
        this.ready = true;
      }
    });
  }
  private async readInitialJournal(): Promise<Journal> {
    try {
      const bytes = await readDiscoveryJournalBytes(this.journalPath, 'journal-permissions-invalid');
      return parseValidatedDiscoveryJournal(bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, records: [] };
      throw error;
    }
  }
  async activate(expectedHostVersion: string, expectedUxpVersion: string): Promise<HostDiscoveryTicket> {
    assertWriterFenceToken(this.options.fenceToken);
    return this.lock(async () => this.withActivationFileLock(async () => {
      if (!this.enabled) throw new Error('discovery-disabled-or-journal-unavailable');
      await this.reloadJournalForActivation();
      if (this.pruneExpired()) await this.persistOrBlock();
      if (this.hasUnresolvedRecords()) throw new Error('discovery-session-unresolved');
      if (!this.allowRate('activation')) throw new Error('discovery-activation-rate-limited');
      if (this.journal.records.length >= MAX_RECORDS) throw new Error('discovery-capacity-reached');
      const ticket = createHostDiscoveryTicket(expectedHostVersion, expectedUxpVersion, this.now());
      this.journal.records.push({
        protocolVersion: ticket.protocolVersion, sessionId: ticket.sessionId, requestId: ticket.requestId,
        credentialDigest: hostDiscoveryCredentialDigest(ticket.credential), issuedAt: ticket.issuedAt, expiresAt: ticket.expiresAt,
        expectedHostVersion: ticket.expectedHostVersion, expectedUxpVersion: ticket.expectedUxpVersion, state: 'active',
      });
      try { await this.persist(); } catch (error) {
        this.journal.records.pop();
        if (isProjectWriterAuthorityError(error)) throw error;
        this.blocked = true; throw new Error('discovery-journal-write-failed');
      }
      return ticket;
    }));
  }
  async accept(credential: unknown, raw: Buffer, rateKey = 'loopback'): Promise<DiscoveryAccept> {
    assertWriterFenceToken(this.options.fenceToken);
    try {
      return await this.lock(async () => this.acceptLocked(credential, raw, rateKey));
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return refused('discovery-capacity-reached');
    }
  }
  private findMatchingActiveRecord(credential: unknown): DurableRecord | null {
    if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return null;
    const digest = hostDiscoveryCredentialDigest(credential);
    return this.journal.records.find((candidate) => constantTimeHex(candidate.credentialDigest, digest)) ?? null;
  }
  private async acceptLocked(credential: unknown, raw: Buffer, rateKey: string): Promise<DiscoveryAccept> {
    if (!this.enabled) return refused('discovery-disabled-or-reconciliation-required');
    if (!this.allowRate(rateKey)) return refused('discovery-rate-limited');
    if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return refused('discovery-credential-unavailable');
    const record = this.findMatchingActiveRecord(credential);
    if (!record) return refused('discovery-session-unavailable');
    if (record.state !== 'active') return refused(nonActiveRefusalReason(record.state));
    if (this.now() >= Date.parse(record.expiresAt)) {
      record.state = 'expired';
      return await this.saveRefusal('discovery-session-expired', record, 'active');
    }
    return this.verifyAndAcceptDispatchedRecord(record, credential, raw);
  }
  private async verifyAndAcceptDispatchedRecord(record: DurableRecord, credential: string, raw: Buffer): Promise<DiscoveryAccept> {
    record.state = 'request-dispatched';
    if (!await this.persistTransition(record, 'active')) return refused('discovery-outcome-uncertain');
    let value: unknown;
    try {
      if (raw.length < 1 || raw.length > MAX_REPORT_BYTES) throw new Error('discovery-report-size-invalid');
      value = parseUniqueObject(raw);
    } catch {
      record.state = 'refused';
      return await this.saveRefusal('discovery-report-invalid', record, 'request-dispatched');
    }
    const report = validateHostDiscoveryReport(buildTicketFromRecord(record, credential), value, this.now());
    if (!report) {
      record.state = 'refused';
      return await this.saveRefusal('discovery-report-binding-invalid', record, 'request-dispatched');
    }
    record.state = 'accepted-untrusted';
    if (!await this.persistTransition(record, 'request-dispatched')) return refused('discovery-outcome-uncertain');
    return { status: 'accepted-untrusted', sessionId: record.sessionId, classification: 'uxp-transport-discovery-untrusted-v1', nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
  }
  async rejectInput(credential: unknown, uncertain = false, rateKey = 'loopback'): Promise<void> {
    assertWriterFenceToken(this.options.fenceToken);
    try { await this.lock(() => this.rejectInputLocked(credential, uncertain, rateKey)); }
    catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      /* bounded queue refusal is safe; persistence failures poison the store above */
    }
  }
  private async rejectInputLocked(credential: unknown, uncertain: boolean, rateKey: string): Promise<void> {
    if (!this.enabled || !this.allowRate(rateKey)) return;
    const record = this.findMatchingActiveRecord(credential);
    if (!record || record.state !== 'active') return;
    record.state = this.now() >= Date.parse(record.expiresAt) ? 'expired' : 'request-dispatched';
    if (!(await this.persistTransition(record, 'active'))) return;
    if (record.state !== 'expired') {
      const prevState = record.state;
      record.state = uncertain ? 'reconciliation-required' : 'refused';
      await this.persistTransition(record, prevState);
    }
  }
  async revoke(sessionId: string): Promise<boolean> {
    assertWriterFenceToken(this.options.fenceToken);
    return this.lock(async () => {
      if (!this.enabled) return false;
      await this.reloadJournalForActivation();
      const record = this.journal.records.find((item) => item.sessionId === sessionId && item.state === 'active');
      if (!record) return false;
      record.state = 'revoked';
      return this.persistTransition(record, 'active');
    });
  }
  async status(sessionId: string): Promise<{ sessionId: string; state: DiscoveryState; expiresAt: string } | null> {
    return this.lock(async () => {
      await this.reloadJournalForActivation();
      const record = this.journal.records.find((item) => item.sessionId === sessionId);
      if (!record) return null;
      return { sessionId: record.sessionId, state: this.projectState(record, this.now()), expiresAt: record.expiresAt };
    });
  }
  /** Safe owner-console recovery view. Never exposes ticket credentials, digests, report data, or version claims. */
  async list(): Promise<Array<{ sessionId: string; state: DiscoveryState; expiresAt: string }>> {
    return this.lock(async () => {
      if (!this.ready || this.blocked) throw new Error('discovery-session-store-unavailable');
      await this.reloadJournalForActivation();
      const now = this.now();
      const cutoff = now - 60_000;
      return this.journal.records
        .map((record) => ({
          sessionId: record.sessionId,
          state: this.projectState(record, now),
          expiresAt: record.expiresAt,
        }))
        .filter((record) => record.state === 'reconciliation-required' || Date.parse(record.expiresAt) > cutoff);
    });
  }
  private hasUnresolvedRecords(): boolean {
    return this.journal.records.some((r) => r.state === 'active' || r.state === 'request-dispatched' || r.state === 'reconciliation-required');
  }
  private async persistOrBlock(): Promise<void> {
    try { await this.persist(); } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      this.blocked = true;
      throw new Error('discovery-journal-write-failed');
    }
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private projectState(record: DurableRecord, now: number): DiscoveryState {
    if (record.state === 'active' && now >= Date.parse(record.expiresAt)) return 'expired';
    if (record.state === 'request-dispatched' && now >= Date.parse(record.expiresAt)) return 'reconciliation-required';
    return record.state;
  }
  private allowRate(key: string): boolean {
    const now = this.now(); const item = this.rate.get(key);
    if (!item || now - item.start >= MAX_RATE_WINDOW_MS) { this.rate.set(key, { start: now, count: 1 }); return true; }
    if (item.count >= MAX_ISSUES_PER_WINDOW) return false;
    item.count += 1; return true;
  }
  private pruneExpired(): boolean {
    const before = JSON.stringify(this.journal.records);
    const now = this.now();
    const cutoff = now - 60_000;
    for (const record of this.journal.records) {
      record.state = this.projectState(record, now);
    }
    this.journal.records = this.journal.records.filter((record) => record.state === 'reconciliation-required' || Date.parse(record.expiresAt) > cutoff);
    return before !== JSON.stringify(this.journal.records);
  }
  private async persistTransition(record: DurableRecord, previousState: DiscoveryState): Promise<boolean> {
    try {
      await this.persist();
      return true;
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) {
        record.state = previousState;
        throw error;
      }
      record.state = 'reconciliation-required';
      this.blocked = true;
      return false;
    }
  }
  private async saveRefusal(reason: string, record: DurableRecord, previousState: DiscoveryState): Promise<DiscoveryAccept> {
    try { await this.persist(); return refused(reason); } catch (error) {
      if (isProjectWriterAuthorityError(error)) { record.state = previousState; throw error; }
      this.blocked = true; return refused('discovery-outcome-uncertain');
    }
  }
  private async persist(): Promise<void> {
    assertWriterFenceToken(this.options.fenceToken);
    const dir = path.dirname(this.journalPath); await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(dir);
    if (!isOwnedPrivateEntry(dirStat, 'dir')) throw new Error('journal-directory-permissions-invalid');
    const temp = `${this.journalPath}.${randomUUID()}.tmp`;
    await fencedAtomicReplaceFile({
      targetPath: this.journalPath,
      tempPath: temp,
      content: JSON.stringify(this.journal),
      directoryPath: dir,
      fenceToken: this.options.fenceToken,
      mode: 0o600,
      onBeforeRename: () => this.options.fault?.('before-journal-rename'),
      onAfterRename: () => this.options.fault?.('after-journal-rename'),
    });
  }
  private async reloadJournalForActivation(): Promise<void> {
    try {
      const bytes = await readDiscoveryJournalBytes(this.journalPath, 'discovery-journal-permissions-invalid');
      this.journal = parseValidatedDiscoveryJournal(bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && this.journal.records.length === 0) return;
      this.blocked = true;
      throw new Error('discovery-journal-unavailable');
    }
  }
  private async ensureActivationLockDirectory(lockPath: string): Promise<void> {
    await this.options.fault?.('before-activation-lock-create');
    assertWriterFenceToken(this.options.fenceToken);
    const lockDir = path.dirname(lockPath);
    await mkdir(lockDir, { recursive: true, mode: 0o700 });
    const meta = await lstat(lockDir);
    if (!isOwnedPrivateEntry(meta, 'dir')) throw new Error('discovery-activation-lock-unavailable');
  }
  private async cleanupFailedActivationLock(lockPath: string): Promise<void> {
    try {
      assertWriterFenceToken(this.options.fenceToken);
      await unlink(lockPath).catch(() => undefined);
    } catch { /* do not unlink after losing writer authority */ }
  }
  private async acquireActivationLockFile(lockPath: string, nonce: string): Promise<void> {
    await this.options.fault?.('before-activation-lock-open');
    assertWriterFenceToken(this.options.fenceToken);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    } catch {
      throw new Error('discovery-activation-lock-unavailable');
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }));
      await handle.sync();
    } catch {
      await handle.close().catch(() => undefined);
      await this.cleanupFailedActivationLock(lockPath);
      throw new Error('discovery-activation-lock-unavailable');
    }
    await handle.close();
  }
  private async verifyAndUnlinkActivationLock(lockPath: string, nonce: string): Promise<void> {
    const read = await open(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let current: { pid?: number; nonce?: string };
    try { current = JSON.parse(await read.readFile('utf8')) as { pid?: number; nonce?: string }; } finally { await read.close(); }
    if (current.pid !== process.pid || current.nonce !== nonce) throw new Error('lock-owner-changed');
    await this.options.fault?.('before-activation-lock-unlink');
    assertWriterFenceToken(this.options.fenceToken);
    await unlink(lockPath);
  }
  private async releaseActivationLockFile(lockPath: string, nonce: string, hasFnError: boolean): Promise<void> {
    try {
      await this.verifyAndUnlinkActivationLock(lockPath, nonce);
    } catch (cleanupError) {
      if (!isProjectWriterAuthorityError(cleanupError)) {
        this.blocked = true;
        throw new Error('discovery-activation-lock-unavailable');
      }
      if (!hasFnError) throw cleanupError;
    }
  }
  private async withActivationFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.journalPath}.activation-lock`;
    await this.ensureActivationLockDirectory(lockPath);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const nonce = randomBytes(16).toString('hex');
      await this.acquireActivationLockFile(lockPath, nonce);
      let hasFnError = false;
      try {
        return await fn();
      } catch (error) {
        hasFnError = true;
        throw error;
      } finally {
        await this.releaseActivationLockFile(lockPath, nonce, hasFnError);
      }
    }
    throw new Error('discovery-activation-lock-unavailable');
  }
  private async readOriginalOrEmpty(): Promise<string> {
    try { const handle = await open(this.journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); try { return (await handle.readFile()).toString('utf8'); } finally { await handle.close(); } }
    catch { return JSON.stringify({ version: 1, records: [] }); }
  }
  private async lock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.queued >= 16) throw new Error('discovery request queue is full');
    this.queued += 1;
    const prior = this.queue; let release!: () => void; this.queue = new Promise<void>((resolve) => { release = resolve; });
    await prior; this.queued -= 1;
    try { return await fn(); } finally { release(); }
  }
}
function nonActiveRefusalReason(state: DiscoveryState): string {
  const replay = state === 'accepted-untrusted' || state === 'request-dispatched' || state === 'reconciliation-required';
  return replay ? 'discovery-session-replay-or-uncertain' : 'discovery-session-unavailable';
}
function constantTimeHex(a: string, b: string): boolean { return /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); }
function refused(reason: string): DiscoveryAccept { return { status: 'refused', reason, nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false }; }
function parseUniqueObject(raw: Buffer): unknown {
  const source = raw.toString('utf8'); if (!Buffer.from(source, 'utf8').equals(raw)) throw new Error('invalid-utf8');
  return parseUniqueJsonObject(raw, { maxBytes: MAX_REPORT_BYTES, maxDepth: 24, maxNodes: 2048 });
}
