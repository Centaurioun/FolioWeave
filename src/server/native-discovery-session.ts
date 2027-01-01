import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fencedAtomicReplaceFile } from './fenced-persistence.ts';
import { assertWriterFencePolicy, isProjectWriterAuthorityError, type WriterFencePolicy } from './writer-authority.ts';
import { parseUniqueJsonObject } from './strict-json-object.ts';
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

async function acquireActivationLockHandle(lockPath: string): Promise<string> {
  const dir = path.dirname(lockPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(dir);
  if (!isOwnedPrivateEntry(dirStat, 'dir')) throw new Error('discovery-activation-lock-unavailable');
  const nonce = randomBytes(16).toString('hex');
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
    await unlink(lockPath).catch(() => undefined);
    throw new Error('discovery-activation-lock-unavailable');
  }
  await handle.close();
  return nonce;
}

async function releaseOwnedActivationLock(lockPath: string, nonce: string): Promise<void> {
  const read = await open(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let current: { pid?: number; nonce?: string };
  try {
    current = JSON.parse(await read.readFile('utf8')) as { pid?: number; nonce?: string };
  } finally {
    await read.close();
  }
  if (current.pid !== process.pid || current.nonce !== nonce) throw new Error('lock-owner-changed');
  await unlink(lockPath);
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
  constructor(
    private readonly journalPath: string,
    private readonly options: {
      now?: () => number;
      enabled?: boolean;
      fault?: (point: string) => void;
      fencePolicy: WriterFencePolicy;
      readOnly?: boolean;
    },
  ) {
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
      assertWriterFencePolicy(this.options.fencePolicy);
      try {
        const parsed = await this.readInitialJournal();
        for (const item of parsed.records) {
          if (item.state === 'active' || item.state === 'request-dispatched') item.state = 'reconciliation-required';
        }
        this.journal = parsed;
        this.ready = true;
        if (JSON.stringify(parsed) !== await this.readOriginalOrEmpty()) await this.persist();
      } catch {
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
    assertWriterFencePolicy(this.options.fencePolicy);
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
        this.journal.records.pop(); this.blocked = true;
        if (isProjectWriterAuthorityError(error)) throw error;
        throw new Error('discovery-journal-write-failed');
      }
      return ticket;
    }));
  }
  async accept(credential: unknown, raw: Buffer, rateKey = 'loopback'): Promise<DiscoveryAccept> {
    assertWriterFencePolicy(this.options.fencePolicy);
    try {
      return await this.lock(async () => this.acceptLocked(credential, raw, rateKey));
    } catch {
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
    if (this.now() >= Date.parse(record.expiresAt)) { record.state = 'expired'; return await this.saveRefusal('discovery-session-expired'); }
    return this.verifyAndAcceptDispatchedRecord(record, credential, raw);
  }
  private async verifyAndAcceptDispatchedRecord(record: DurableRecord, credential: string, raw: Buffer): Promise<DiscoveryAccept> {
    record.state = 'request-dispatched';
    try { await this.persist(); } catch { record.state = 'reconciliation-required'; this.blocked = true; return refused('discovery-outcome-uncertain'); }
    let value: unknown;
    try {
      if (raw.length < 1 || raw.length > MAX_REPORT_BYTES) throw new Error('discovery-report-size-invalid');
      value = parseUniqueObject(raw);
    } catch { record.state = 'refused'; return await this.saveRefusal('discovery-report-invalid'); }
    const report = validateHostDiscoveryReport(buildTicketFromRecord(record, credential), value, this.now());
    if (!report) { record.state = 'refused'; return await this.saveRefusal('discovery-report-binding-invalid'); }
    record.state = 'accepted-untrusted';
    try { await this.persist(); } catch { record.state = 'reconciliation-required'; this.blocked = true; return refused('discovery-outcome-uncertain'); }
    return { status: 'accepted-untrusted', sessionId: record.sessionId, classification: 'uxp-transport-discovery-untrusted-v1', nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
  }
  async rejectInput(credential: unknown, uncertain = false, rateKey = 'loopback'): Promise<void> {
    assertWriterFencePolicy(this.options.fencePolicy);
    try { await this.lock(() => this.rejectInputLocked(credential, uncertain, rateKey)); }
    catch { /* bounded queue refusal is safe; persistence failures poison the store above */ }
  }
  private async rejectInputLocked(credential: unknown, uncertain: boolean, rateKey: string): Promise<void> {
    if (!this.enabled || !this.allowRate(rateKey)) return;
    const record = this.findMatchingActiveRecord(credential);
    if (!record || record.state !== 'active') return;
    record.state = this.now() >= Date.parse(record.expiresAt) ? 'expired' : 'request-dispatched';
    if (!(await this.tryPersistRecordOrMarkUncertain(record))) return;
    if (record.state !== 'expired') record.state = uncertain ? 'reconciliation-required' : 'refused';
    await this.tryPersistRecordOrMarkUncertain(record);
  }
  async revoke(sessionId: string): Promise<boolean> {
    assertWriterFencePolicy(this.options.fencePolicy);
    return this.lock(async () => {
      if (!this.enabled) return false;
      await this.reloadJournalForActivation();
      const record = this.journal.records.find((item) => item.sessionId === sessionId && item.state === 'active');
      if (!record) return false;
      record.state = 'revoked';
      return this.tryPersistRecordOrMarkUncertain(record);
    });
  }
  async readOnlyStatus(sessionId: string): Promise<{ sessionId: string; state: DiscoveryState; expiresAt: string } | null> {
    return this.lock(async () => {
      const journal = await this.readJournalSnapshotWithoutMutation();
      const record = journal.records.find((item) => item.sessionId === sessionId);
      if (!record) return null;
      const state: DiscoveryState =
        record.state === 'active' && this.now() >= Date.parse(record.expiresAt) ? 'expired' : record.state;
      return { sessionId: record.sessionId, state, expiresAt: record.expiresAt };
    });
  }
  async readOnlyList(): Promise<Array<{ sessionId: string; state: DiscoveryState; expiresAt: string }>> {
    return this.lock(async () => {
      const journal = await this.readJournalSnapshotWithoutMutation();
      const now = this.now();
      return journal.records.map(({ sessionId, state, expiresAt }) => ({
        sessionId,
        state: state === 'active' && now >= Date.parse(expiresAt) ? 'expired' : state,
        expiresAt,
      }));
    });
  }
  async status(
    sessionId: string,
    options: { readOnly?: boolean } = {},
  ): Promise<{ sessionId: string; state: DiscoveryState; expiresAt: string } | null> {
    if (options.readOnly || this.options.readOnly) return this.readOnlyStatus(sessionId);
    return this.lock(async () => {
      await this.reloadJournalForActivation();
      const record = this.journal.records.find((item) => item.sessionId === sessionId);
      if (!record) return null;
      const state: DiscoveryState = record.state === 'active' && this.now() >= Date.parse(record.expiresAt)
        ? 'expired'
        : record.state;
      return { sessionId: record.sessionId, state, expiresAt: record.expiresAt };
    });
  }
  /** Safe owner-console recovery view. Never exposes ticket credentials, digests, report data, or version claims. */
  async list(): Promise<Array<{ sessionId: string; state: DiscoveryState; expiresAt: string }>> {
    if (this.options.readOnly) return this.readOnlyList();
    return this.lock(async () => {
      if (!this.ready || this.blocked) throw new Error('discovery-session-store-unavailable');
      await this.reloadJournalForActivation();
      const now = this.now();
      const cutoff = now - 60_000;
      return this.journal.records
        .map((record) => {
          let state: DiscoveryState = record.state;
          if (state === 'active' && now >= Date.parse(record.expiresAt)) state = 'expired';
          else if (state === 'request-dispatched' && now >= Date.parse(record.expiresAt)) state = 'reconciliation-required';
          return { sessionId: record.sessionId, state, expiresAt: record.expiresAt };
        })
        .filter((record) => record.state === 'reconciliation-required' || Date.parse(record.expiresAt) > cutoff);
    });
  }
  private hasUnresolvedRecords(): boolean {
    return this.journal.records.some((r) => r.state === 'active' || r.state === 'request-dispatched' || r.state === 'reconciliation-required');
  }
  private async persistOrBlock(): Promise<void> {
    try { await this.persist(); } catch (error) {
      this.blocked = true;
      if (isProjectWriterAuthorityError(error)) throw error;
      throw new Error('discovery-journal-write-failed');
    }
  }
  private async tryPersistRecordOrMarkUncertain(record: DurableRecord): Promise<boolean> {
    try { await this.persist(); return true; }
    catch { record.state = 'reconciliation-required'; this.blocked = true; return false; }
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private allowRate(key: string): boolean {
    const now = this.now(); const item = this.rate.get(key);
    if (!item || now - item.start >= MAX_RATE_WINDOW_MS) { this.rate.set(key, { start: now, count: 1 }); return true; }
    if (item.count >= MAX_ISSUES_PER_WINDOW) return false;
    item.count += 1; return true;
  }
  private pruneExpired(): boolean {
    const before = JSON.stringify(this.journal.records);
    const cutoff = this.now() - 60_000;
    for (const record of this.journal.records) {
      if (record.state === 'active' && this.now() >= Date.parse(record.expiresAt)) record.state = 'expired';
      if (record.state === 'request-dispatched' && this.now() >= Date.parse(record.expiresAt)) record.state = 'reconciliation-required';
    }
    this.journal.records = this.journal.records.filter((record) => record.state === 'reconciliation-required' || Date.parse(record.expiresAt) > cutoff);
    return before !== JSON.stringify(this.journal.records);
  }
  private async saveRefusal(reason: string): Promise<DiscoveryAccept> {
    try { await this.persist(); return refused(reason); } catch { this.blocked = true; return refused('discovery-outcome-uncertain'); }
  }
  private async persist(): Promise<void> {
    assertWriterFencePolicy(this.options.fencePolicy);
    const dir = path.dirname(this.journalPath); await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(dir);
    if (!isOwnedPrivateEntry(dirStat, 'dir')) throw new Error('journal-directory-permissions-invalid');
    const temp = `${this.journalPath}.${randomUUID()}.tmp`;
    await fencedAtomicReplaceFile({
      targetPath: this.journalPath,
      tempPath: temp,
      content: JSON.stringify(this.journal),
      directoryPath: dir,
      fencePolicy: this.options.fencePolicy,
      onBeforeRename: () => { this.options.fault?.('before-journal-rename'); },
      onAfterRename: () => { this.options.fault?.('after-journal-rename'); },
    });
  }
  private async readJournalSnapshotWithoutMutation(): Promise<Journal> {
    try {
      const bytes = await readDiscoveryJournalBytes(this.journalPath, 'discovery-journal-permissions-invalid');
      return parseValidatedDiscoveryJournal(bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, records: [] };
      throw new Error('discovery-journal-unavailable');
    }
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
  private async withActivationFileLock<T>(fn: () => Promise<T>): Promise<T> {
    assertWriterFencePolicy(this.options.fencePolicy);
    const lockPath = `${this.journalPath}.activation-lock`;
    const nonce = await acquireActivationLockHandle(lockPath);
    try {
      return await fn();
    } finally {
      try { await releaseOwnedActivationLock(lockPath, nonce); }
      catch { this.blocked = true; throw new Error('discovery-activation-lock-unavailable'); }
    }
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
