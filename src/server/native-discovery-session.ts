import { timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { AuxiliaryFileLockError, createStandaloneAuxiliaryFsFallback, type FencedAuxiliaryFs } from './fenced-auxiliary-fs.ts';
import { parseUniqueJsonObject } from './strict-json-object.ts';
import { isProjectWriterAuthorityError } from './writer-authority.ts';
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

export type DiscoveryAccept = { status: 'accepted-untrusted'; sessionId: string; classification: 'uxp-transport-discovery-untrusted-v1'; nativeInspectionAvailable: false; nativeMutationEnabled: false; nativeProofAllowed: false } | { status: 'refused'; reason: string; nativeInspectionAvailable: false; nativeMutationEnabled: false; nativeProofAllowed: false };

/** Independent Stage 0 authority. The journal never stores bearer credentials or report bodies. */
export class NativeDiscoverySessionStore {
  private journal: Journal = { version: 1, records: [] };
  private ready = false;
  private blocked = false;
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private readonly rate = new Map<string, { start: number; count: number }>();
  private readonly auxiliaryFs: FencedAuxiliaryFs;
  constructor(private readonly journalPath: string, private readonly options: { now?: () => number; enabled?: boolean; fault?: (point: string) => void; auxiliaryFs?: FencedAuxiliaryFs } = {}) {
    if (!path.isAbsolute(journalPath)) throw new Error('Discovery journal path must be absolute');
    this.auxiliaryFs = options.auxiliaryFs ?? createStandaloneAuxiliaryFsFallback();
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
      try {
        let parsed: Journal;
        try {
          const metadata = await lstat(this.journalPath);
          if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0 ||
              (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) throw new Error('journal-permissions-invalid');
          const handle = await open(this.journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          let bytes: Buffer;
          try {
            const opened = await handle.stat();
            if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o077) !== 0 ||
                (typeof process.getuid === 'function' && opened.uid !== process.getuid())) throw new Error('journal-permissions-invalid');
            bytes = await handle.readFile();
          } finally { await handle.close(); }
          if (bytes.length > 256 * 1024) throw new Error('journal-size-invalid');
          const unique = parseUniqueJsonObject(bytes, { maxBytes: 256 * 1024, maxDepth: 16, maxNodes: 50_000 });
          parsed = JSON.parse(JSON.stringify(unique)) as Journal;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          parsed = { version: 1, records: [] };
        }
        if (Object.keys(parsed).sort().join('|') !== 'records|version' || parsed?.version !== 1 || !Array.isArray(parsed.records) || parsed.records.length > MAX_RECORDS) throw new Error('journal-invalid');
        const seen = new Set<string>();
        for (const item of parsed.records) {
          if (!this.validRecord(item) || seen.has(item.sessionId)) throw new Error('journal-invalid');
          seen.add(item.sessionId);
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
  async activate(expectedHostVersion: string, expectedUxpVersion: string): Promise<HostDiscoveryTicket> {
    return this.lock(async () => this.withActivationFileLock(async () => {
      if (!this.enabled) throw new Error('discovery-disabled-or-journal-unavailable');
      await this.reloadJournalForActivation();
      if (this.pruneExpired()) {
        try { await this.persist(); } catch (error) {
          if (isProjectWriterAuthorityError(error)) throw error;
          this.blocked = true; throw new Error('discovery-journal-write-failed');
        }
      }
      if (this.journal.records.some((record) => record.state === 'active' || record.state === 'request-dispatched' || record.state === 'reconciliation-required')) {
        throw new Error('discovery-session-unresolved');
      }
      if (!this.allowRate('activation')) throw new Error('discovery-activation-rate-limited');
      if (this.journal.records.length >= MAX_RECORDS) throw new Error('discovery-capacity-reached');
      const ticket = createHostDiscoveryTicket(expectedHostVersion, expectedUxpVersion, this.now());
      const record: DurableRecord = { protocolVersion: ticket.protocolVersion, sessionId: ticket.sessionId, requestId: ticket.requestId,
        credentialDigest: hostDiscoveryCredentialDigest(ticket.credential), issuedAt: ticket.issuedAt, expiresAt: ticket.expiresAt,
        expectedHostVersion: ticket.expectedHostVersion, expectedUxpVersion: ticket.expectedUxpVersion, state: 'active' };
      this.journal.records.push(record);
      try { await this.persist(); } catch (error) {
        this.journal.records.pop();
        if (isProjectWriterAuthorityError(error)) throw error;
        this.blocked = true; throw new Error('discovery-journal-write-failed');
      }
      return ticket;
    }));
  }
  async accept(credential: unknown, raw: Buffer, rateKey = 'loopback'): Promise<DiscoveryAccept> {
    try { return await this.lock(async () => {
      if (!this.enabled) return refused('discovery-disabled-or-reconciliation-required');
      if (!this.allowRate(rateKey)) return refused('discovery-rate-limited');
      if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return refused('discovery-credential-unavailable');
      const digest = hostDiscoveryCredentialDigest(credential);
      const record = this.journal.records.find((candidate) => constantTimeHex(candidate.credentialDigest, digest));
      if (!record) return refused('discovery-session-unavailable');
      if (record.state !== 'active') return refused(record.state === 'accepted-untrusted' || record.state === 'request-dispatched' || record.state === 'reconciliation-required' ? 'discovery-session-replay-or-uncertain' : 'discovery-session-unavailable');
      if (this.now() >= Date.parse(record.expiresAt)) { record.state = 'expired'; return await this.saveRefusal('discovery-session-expired'); }
      record.state = 'request-dispatched';
      try { await this.persist(); } catch (error) {
        if (isProjectWriterAuthorityError(error)) { record.state = 'active'; throw error; }
        record.state = 'reconciliation-required'; this.blocked = true; return refused('discovery-outcome-uncertain');
      }
      let value: unknown;
      try {
        if (raw.length < 1 || raw.length > MAX_REPORT_BYTES) throw new Error('discovery-report-size-invalid');
        value = parseUniqueObject(raw);
      } catch { record.state = 'refused'; return await this.saveRefusal('discovery-report-invalid'); }
      const ticket: HostDiscoveryTicket = HostDiscoveryTicketSchema.parse({ protocolVersion: record.protocolVersion,
        capability: 'discover-host-runtime', sessionId: record.sessionId, requestId: record.requestId,
        credential, issuedAt: record.issuedAt, expiresAt: record.expiresAt,
        expectedHostVersion: record.expectedHostVersion, expectedUxpVersion: record.expectedUxpVersion });
      const report = validateHostDiscoveryReport(ticket, value, this.now());
      if (!report) { record.state = 'refused'; return await this.saveRefusal('discovery-report-binding-invalid'); }
      record.state = 'accepted-untrusted';
      try { await this.persist(); } catch (error) {
        if (isProjectWriterAuthorityError(error)) throw error;
        record.state = 'reconciliation-required'; this.blocked = true; return refused('discovery-outcome-uncertain');
      }
      return { status: 'accepted-untrusted', sessionId: record.sessionId, classification: 'uxp-transport-discovery-untrusted-v1', nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
    }); } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return refused('discovery-capacity-reached');
    }
  }
  async rejectInput(credential: unknown, uncertain = false, rateKey = 'loopback'): Promise<void> {
    try { await this.lock(async () => {
      if (!this.enabled || !this.allowRate(rateKey) || typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return;
      const digest = hostDiscoveryCredentialDigest(credential);
      const record = this.journal.records.find((candidate) => constantTimeHex(candidate.credentialDigest, digest) && candidate.state === 'active');
      if (!record) return;
      if (this.now() >= Date.parse(record.expiresAt)) record.state = 'expired';
      else record.state = 'request-dispatched';
      try { await this.persist(); } catch (error) {
        if (isProjectWriterAuthorityError(error)) throw error;
        record.state = 'reconciliation-required'; this.blocked = true; return;
      }
      if (record.state !== 'expired') record.state = uncertain ? 'reconciliation-required' : 'refused';
      try { await this.persist(); } catch (error) {
        if (isProjectWriterAuthorityError(error)) throw error;
        record.state = 'reconciliation-required'; this.blocked = true;
      }
    }); } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      /* bounded queue refusal is safe; persistence failures poison the store above */
    }
  }
  async revoke(sessionId: string): Promise<boolean> {
    return this.lock(async () => {
      if (!this.enabled) return false;
      await this.reloadJournalForActivation();
      const record = this.journal.records.find((item) => item.sessionId === sessionId && item.state === 'active');
      if (!record) return false;
      record.state = 'revoked';
      try { await this.persist(); return true; } catch (error) {
        if (isProjectWriterAuthorityError(error)) { record.state = 'active'; throw error; }
        record.state = 'reconciliation-required'; this.blocked = true; return false;
      }
    });
  }
  async status(sessionId: string): Promise<{ sessionId: string; state: DiscoveryState; expiresAt: string } | null> {
    return this.lock(async () => {
      await this.reloadJournalForActivation();
      const record = this.journal.records.find((item) => item.sessionId === sessionId);
      if (!record) return null;
      return { sessionId: record.sessionId, state: this.projectState(record), expiresAt: record.expiresAt };
    });
  }
  /** Safe owner-console recovery view. Never exposes ticket credentials, digests, report data, or version claims. */
  async list(): Promise<Array<{ sessionId: string; state: DiscoveryState; expiresAt: string }>> {
    return this.lock(async () => {
      if (!this.ready || this.blocked) throw new Error('discovery-session-store-unavailable');
      await this.reloadJournalForActivation();
      const cutoff = this.now() - 60_000;
      return this.journal.records
        .map((record) => ({ sessionId: record.sessionId, state: this.projectState(record), expiresAt: record.expiresAt }))
        .filter((record) => record.state === 'reconciliation-required' || Date.parse(record.expiresAt) > cutoff);
    });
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
  private projectState(record: DurableRecord): DiscoveryState {
    if (record.state === 'active' && this.now() >= Date.parse(record.expiresAt)) return 'expired';
    if (record.state === 'request-dispatched' && this.now() >= Date.parse(record.expiresAt)) return 'reconciliation-required';
    return record.state;
  }
  private async saveRefusal(reason: string): Promise<DiscoveryAccept> {
    try { await this.persist(); return refused(reason); } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      this.blocked = true; return refused('discovery-outcome-uncertain');
    }
  }
  private async persist(): Promise<void> {
    await this.auxiliaryFs.atomicReplace(this.journalPath, JSON.stringify(this.journal), {
      mode: 0o600,
      onBeforeRename: () => this.options.fault?.('before-journal-rename'),
      onAfterRename: () => this.options.fault?.('after-journal-rename'),
    });
  }
  private async reloadJournalForActivation(): Promise<void> {
    try {
      const metadata = await lstat(this.journalPath);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0 ||
          (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) throw new Error('discovery-journal-permissions-invalid');
      const handle = await open(this.journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let parsed: Journal;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o077) !== 0 ||
            (typeof process.getuid === 'function' && opened.uid !== process.getuid())) throw new Error('discovery-journal-permissions-invalid');
        const bytes = await handle.readFile();
        const value = JSON.parse(JSON.stringify(parseUniqueJsonObject(bytes, { maxBytes: 256 * 1024, maxDepth: 16, maxNodes: 50_000 }))) as Journal;
        if (Object.keys(value).sort().join('|') !== 'records|version' || value.version !== 1 || !Array.isArray(value.records) || value.records.length > MAX_RECORDS) throw new Error('discovery-journal-invalid');
        const seen = new Set<string>();
        for (const record of value.records) { if (!this.validRecord(record) || seen.has(record.sessionId)) throw new Error('discovery-journal-invalid'); seen.add(record.sessionId); }
        parsed = value;
      } finally { await handle.close(); }
      this.journal = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && this.journal.records.length === 0) return;
      this.blocked = true;
      throw new Error('discovery-journal-unavailable');
    }
  }
  private async withActivationFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.journalPath}.activation-lock`;
    try {
      return await this.auxiliaryFs.withFencedFileLock(lockPath, fn);
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      if (error instanceof AuxiliaryFileLockError) {
        if (error.phase === 'release') this.blocked = true;
        throw new Error('discovery-activation-lock-unavailable');
      }
      throw error;
    }
  }
  private async readOriginalOrEmpty(): Promise<string> {
    try { const handle = await open(this.journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); try { return (await handle.readFile()).toString('utf8'); } finally { await handle.close(); } }
    catch { return JSON.stringify({ version: 1, records: [] }); }
  }
  private validRecord(value: unknown): value is DurableRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = ['protocolVersion','sessionId','requestId','credentialDigest','issuedAt','expiresAt','expectedHostVersion','expectedUxpVersion','state'].sort();
    if (Object.keys(value).sort().join('|') !== keys.join('|')) return false;
    const r = value as DurableRecord;
    return r.protocolVersion === 'folio-native-host-discovery-v1' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(r.sessionId) &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(r.requestId) &&
      /^[a-f0-9]{64}$/.test(r.credentialDigest) && Number.isFinite(Date.parse(r.issuedAt)) && Number.isFinite(Date.parse(r.expiresAt)) &&
      typeof r.expectedHostVersion === 'string' && r.expectedHostVersion.length <= 32 && /^\d+\.\d+(?:\.\d+){0,2}$/.test(r.expectedHostVersion) &&
      UxpRuntimeVersionSchema.safeParse(r.expectedUxpVersion).success &&
      ['active','request-dispatched','accepted-untrusted','refused','revoked','expired','reconciliation-required'].includes(r.state);
  }
  private async lock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.queued >= 16) throw new Error('discovery request queue is full');
    this.queued += 1;
    const prior = this.queue; let release!: () => void; this.queue = new Promise<void>((resolve) => { release = resolve; });
    await prior; this.queued -= 1;
    try { return await fn(); } finally { release(); }
  }
}
function constantTimeHex(a: string, b: string): boolean { return /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); }
function refused(reason: string): DiscoveryAccept { return { status: 'refused', reason, nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false }; }
function parseUniqueObject(raw: Buffer): unknown {
  const source = raw.toString('utf8'); if (!Buffer.from(source, 'utf8').equals(raw)) throw new Error('invalid-utf8');
  // The shared strict parser detects duplicate keys at every nesting level and applies byte/depth/node bounds.
  // Keep the parser import indirect to avoid any Stage 1 type/session reuse.
  return parseUniqueJsonObject(raw, { maxBytes: MAX_REPORT_BYTES, maxDepth: 24, maxNodes: 2048 });
}
