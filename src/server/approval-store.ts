import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface ApprovalScope {
  projectId: string;
  documentId: string;
  sourceSha256: string;
  documentFingerprint: string;
  operationDigest: string;
  planId: string;
  planVersion: number;
  capabilities: string[];
  /** Optional strict binding for a future IDML-to-INDD lineage approval. */
  idmlInddLineageScopeDigest?: string;
}

export interface ApprovalRecord {
  approvalId: string;
  scope: ApprovalScope;
  actorId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  consumedAt: string | null;
}

export interface ConsumedLineageApprovalExpectation {
  approvalId: string;
  actorId: string;
  approvedAt: string;
  expiresAt: string;
  consumedAt: string;
  scope: ApprovalScope;
}

interface ApprovalFile {
  schemaVersion: 1;
  records: ApprovalRecord[];
}

const SCHEMA_VERSION = 1 as const;
const HEX_SHA256 = /^[a-f0-9]{64}$/i;
const RECORD_KEYS = ['approvalId', 'scope', 'actorId', 'createdAt', 'expiresAt', 'revokedAt', 'consumedAt'];
const SCOPE_KEYS = [
  'projectId', 'documentId', 'sourceSha256', 'documentFingerprint',
  'operationDigest', 'planId', 'planVersion', 'capabilities',
];
const LINEAGE_SCOPE_KEY = 'idmlInddLineageScopeDigest';

function requireNonEmpty(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`INVALID_APPROVAL_${name.toUpperCase()}`);
}

function requireTimestamp(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new Error(`INVALID_APPROVAL_${name.toUpperCase()}`);
  }
}

function exactKeys(value: Record<string, unknown>, keys: string[], name: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    throw new Error(`INVALID_APPROVAL_${name}_FIELDS`);
  }
}

function validateScope(input: unknown): ApprovalScope {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_APPROVAL_SCOPE');
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  const hasLineageDigest = keys.includes(LINEAGE_SCOPE_KEY);
  exactKeys(value, hasLineageDigest ? [...SCOPE_KEYS, LINEAGE_SCOPE_KEY] : SCOPE_KEYS, 'SCOPE');
  for (const key of ['projectId', 'documentId', 'documentFingerprint', 'planId']) {
    requireNonEmpty(value[key], key);
  }
  for (const key of ['sourceSha256', 'operationDigest']) {
    if (typeof value[key] !== 'string' || !HEX_SHA256.test(value[key])) {
      throw new Error(`INVALID_APPROVAL_${key.toUpperCase()}`);
    }
  }
  if (!Number.isSafeInteger(value.planVersion) || (value.planVersion as number) < 1) {
    throw new Error('INVALID_APPROVAL_PLAN_VERSION');
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.length === 0 ||
      value.capabilities.some((capability) => typeof capability !== 'string' || !capability.trim()) ||
      new Set(value.capabilities).size !== value.capabilities.length) {
    throw new Error('INVALID_APPROVAL_CAPABILITIES');
  }
  if (hasLineageDigest && (typeof value[LINEAGE_SCOPE_KEY] !== 'string' || !HEX_SHA256.test(value[LINEAGE_SCOPE_KEY] as string))) {
    throw new Error('INVALID_APPROVAL_IDML_INDD_LINEAGE_SCOPE_DIGEST');
  }
  return {
    projectId: value.projectId as string,
    documentId: value.documentId as string,
    sourceSha256: (value.sourceSha256 as string).toLowerCase(),
    documentFingerprint: value.documentFingerprint as string,
    operationDigest: (value.operationDigest as string).toLowerCase(),
    planId: value.planId as string,
    planVersion: value.planVersion as number,
    capabilities: [...value.capabilities] as string[],
    ...(hasLineageDigest ? { idmlInddLineageScopeDigest: (value[LINEAGE_SCOPE_KEY] as string).toLowerCase() } : {}),
  };
}

function validateRecord(input: unknown): ApprovalRecord {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_APPROVAL_RECORD');
  const value = input as Record<string, unknown>;
  exactKeys(value, RECORD_KEYS, 'RECORD');
  requireNonEmpty(value.approvalId, 'approval_id');
  requireNonEmpty(value.actorId, 'actor_id');
  requireTimestamp(value.createdAt, 'created_at');
  requireTimestamp(value.expiresAt, 'expires_at');
  if (Date.parse(value.expiresAt as string) <= Date.parse(value.createdAt as string)) {
    throw new Error('INVALID_APPROVAL_EXPIRY');
  }
  for (const field of ['revokedAt', 'consumedAt']) {
    if (value[field] !== null) requireTimestamp(value[field], field);
  }
  return {
    approvalId: value.approvalId as string,
    scope: validateScope(value.scope),
    actorId: value.actorId as string,
    createdAt: value.createdAt as string,
    expiresAt: value.expiresAt as string,
    revokedAt: value.revokedAt as string | null,
    consumedAt: value.consumedAt as string | null,
  };
}

function cloneRecord(record: ApprovalRecord): ApprovalRecord {
  return { ...record, scope: { ...record.scope, capabilities: [...record.scope.capabilities] } };
}

function sameScope(a: ApprovalScope, b: ApprovalScope): boolean {
  return a.projectId === b.projectId && a.documentId === b.documentId &&
    a.sourceSha256 === b.sourceSha256 && a.documentFingerprint === b.documentFingerprint &&
    a.operationDigest === b.operationDigest && a.planId === b.planId &&
    a.planVersion === b.planVersion && a.capabilities.length === b.capabilities.length &&
    a.capabilities.every((capability, index) => capability === b.capabilities[index]) &&
    a.idmlInddLineageScopeDigest === b.idmlInddLineageScopeDigest;
}

type PersistenceHook = (commitSnapshot: () => Promise<void>) => Promise<void>;
type AfterRenameHook = () => Promise<void>;

/**
 * Stores approval events; this class does not authenticate actors. Callers must pass
 * an actorId established by a separately verified local pairing flow. A persisted
 * actorId is audit data, never evidence that a caller is currently authenticated.
 * Writes are serialized within this instance; multi-process access is unsupported.
 */
export class LocalApprovalStore {
  private records: ApprovalRecord[] = [];
  private loaded = false;
  private poisoned = false;
  private loadPromise?: Promise<ApprovalRecord[]>;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly persistenceHook?: PersistenceHook;
  private readonly afterRenameHook?: AfterRenameHook;

  constructor(
    private readonly storagePath: string,
    options: { now?: () => number; persistenceHook?: PersistenceHook; afterRenameHook?: AfterRenameHook } = {}
  ) {
    if (!path.isAbsolute(storagePath)) throw new Error('APPROVAL_STORE_PATH_MUST_BE_ABSOLUTE');
    this.now = options.now ?? Date.now;
    this.persistenceHook = options.persistenceHook;
    this.afterRenameHook = options.afterRenameHook;
  }

  async load(): Promise<ApprovalRecord[]> {
    if (this.poisoned) throw new Error('APPROVAL_STORE_UNCERTAIN_STATE');
    if (this.loaded) return this.records.map(cloneRecord);
    if (!this.loadPromise) this.loadPromise = this.readStore();
    const rows = await this.loadPromise;
    this.records = rows;
    this.loaded = true;
    return this.records.map(cloneRecord);
  }

  async create(scopeInput: ApprovalScope, actorId: string, expiresAt: string): Promise<ApprovalRecord> {
    return this.serialized(async () => {
      const scope = validateScope(scopeInput);
      requireNonEmpty(actorId, 'actor_id');
      requireTimestamp(expiresAt, 'expires_at');
      const createdAt = new Date(this.now()).toISOString();
      if (Date.parse(expiresAt) <= Date.parse(createdAt)) throw new Error('INVALID_APPROVAL_EXPIRY');
      const record: ApprovalRecord = {
        approvalId: crypto.randomUUID(),
        scope,
        actorId: actorId.trim(),
        createdAt,
        expiresAt: new Date(expiresAt).toISOString(),
        revokedAt: null,
        consumedAt: null,
      };
      await this.commitSnapshot([...this.records.map(cloneRecord), record]);
      return cloneRecord(record);
    });
  }

  async get(approvalId: string): Promise<ApprovalRecord | null> {
    return this.serialized(async () => {
      const record = this.records.find((row) => row.approvalId === approvalId);
      return record ? cloneRecord(record) : null;
    });
  }

  async revoke(approvalId: string, actorId: string): Promise<ApprovalRecord> {
    return this.serialized(async () => {
      requireNonEmpty(actorId, 'actor_id');
      const record = this.findRecord(approvalId);
      if (record.actorId !== actorId) throw new Error('APPROVAL_ACTOR_MISMATCH');
      if (record.revokedAt) throw new Error('APPROVAL_ALREADY_REVOKED');
      if (record.consumedAt) throw new Error('APPROVAL_ALREADY_CONSUMED');
      const nextRecords = this.records.map(cloneRecord);
      const nextRecord = nextRecords.find((row) => row.approvalId === approvalId)!;
      nextRecord.revokedAt = new Date(this.now()).toISOString();
      await this.commitSnapshot(nextRecords);
      return cloneRecord(nextRecord);
    });
  }

  async verify(approvalId: string, expectedScope: ApprovalScope, actorId: string): Promise<boolean> {
    return this.serialized(async () => {
      let scope: ApprovalScope;
      try {
        scope = validateScope(expectedScope);
      } catch {
        return false;
      }
      if (typeof actorId !== 'string' || !actorId.trim()) return false;
      const record = this.records.find((row) => row.approvalId === approvalId);
      if (!record || record.actorId !== actorId || !sameScope(record.scope, scope)) return false;
      if (Date.parse(record.expiresAt) <= this.now()) return false;
      if (record.revokedAt || record.consumedAt) return false;
      return true;
    });
  }

  /** Confirms lineage claims against the persisted, already-consumed approval event. */
  async verifyConsumedLineageApproval(expected: ConsumedLineageApprovalExpectation): Promise<boolean> {
    return this.serialized(async () => {
      if (!expected || typeof expected !== 'object' || !expected.scope || typeof expected.scope !== 'object' ||
          !Object.hasOwn(expected.scope, LINEAGE_SCOPE_KEY)) return false;
      let expectedScope: ApprovalScope;
      try { expectedScope = validateScope(expected.scope); } catch { return false; }
      for (const value of [expected.approvalId, expected.actorId]) {
        if (typeof value !== 'string' || !value.trim()) return false;
      }
      for (const value of [expected.approvedAt, expected.expiresAt, expected.consumedAt]) {
        if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
      }
      const record = this.records.find((row) => row.approvalId === expected.approvalId);
      if (!record || record.actorId !== expected.actorId || record.revokedAt !== null || !record.consumedAt ||
          record.createdAt !== expected.approvedAt || record.expiresAt !== expected.expiresAt || record.consumedAt !== expected.consumedAt) return false;
      const consumedAt = Date.parse(record.consumedAt);
      if (consumedAt < Date.parse(record.createdAt) || consumedAt >= Date.parse(record.expiresAt) || consumedAt > this.now()) return false;
      return sameScope(record.scope, expectedScope);
    });
  }

  async consume(approvalId: string, expectedScope: ApprovalScope, actorId: string): Promise<ApprovalRecord> {
    return this.serialized(async () => {
      const scope = validateScope(expectedScope);
      requireNonEmpty(actorId, 'actor_id');
      const record = this.findRecord(approvalId);
      if (record.actorId !== actorId) throw new Error('APPROVAL_ACTOR_MISMATCH');
      if (!sameScope(record.scope, scope)) throw new Error('APPROVAL_SCOPE_MISMATCH');
      if (Date.parse(record.expiresAt) <= this.now()) throw new Error('APPROVAL_EXPIRED');
      if (record.revokedAt) throw new Error('APPROVAL_REVOKED');
      if (record.consumedAt) throw new Error('APPROVAL_ALREADY_CONSUMED');
      const nextRecords = this.records.map(cloneRecord);
      const nextRecord = nextRecords.find((row) => row.approvalId === approvalId)!;
      nextRecord.consumedAt = new Date(this.now()).toISOString();
      await this.commitSnapshot(nextRecords);
      return cloneRecord(nextRecord);
    });
  }

  private async serialized<T>(action: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(async () => {
      await this.load();
      return action();
    });
    this.writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private findRecord(approvalId: string): ApprovalRecord {
    requireNonEmpty(approvalId, 'approval_id');
    const record = this.records.find((row) => row.approvalId === approvalId);
    if (!record) throw new Error('APPROVAL_NOT_FOUND');
    return record;
  }

  private async readStore(): Promise<ApprovalRecord[]> {
    try {
      const info = await lstat(this.storagePath);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('APPROVAL_STORE_NOT_REGULAR_FILE');
      if ((info.mode & 0o077) !== 0) throw new Error('APPROVAL_STORE_PERMISSIONS_TOO_BROAD');
      const text = await readFile(this.storagePath, 'utf8');
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw new Error('APPROVAL_STORE_CORRUPT_JSON'); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('APPROVAL_STORE_INVALID_SCHEMA');
      const file = parsed as Record<string, unknown>;
      exactKeys(file, ['schemaVersion', 'records'], 'STORE');
      if (file.schemaVersion !== SCHEMA_VERSION || !Array.isArray(file.records)) {
        throw new Error('APPROVAL_STORE_UNSUPPORTED_SCHEMA');
      }
      const rows = file.records.map(validateRecord);
      if (new Set(rows.map((row) => row.approvalId)).size !== rows.length) {
        throw new Error('APPROVAL_STORE_DUPLICATE_ID');
      }
      return rows;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private async commitSnapshot(nextRecords: ApprovalRecord[]): Promise<void> {
    try {
      await this.persist(nextRecords);
      this.records = nextRecords.map(cloneRecord);
      this.loaded = true;
    } catch (error) {
      if (error && typeof error === 'object' && 'approvalStoreStateUncertain' in error) {
        this.records = [];
        this.loaded = false;
        this.loadPromise = undefined;
        this.poisoned = true;
        throw error;
      }
      // A write can fail after rename (for example, during directory fsync). Re-read
      // the authoritative file so memory follows whichever snapshot actually landed.
      try {
        this.records = await this.readStore();
        this.loaded = true;
      } catch {
        // If disk state cannot be established, refuse all operations until restart.
        this.records = [];
        this.loaded = false;
        this.loadPromise = undefined;
        this.poisoned = true;
      }
      throw error;
    }
  }

  private async persist(records: readonly ApprovalRecord[]): Promise<void> {
    const commitSnapshot = async () => this.persistAtomically(records);
    if (this.persistenceHook) {
      await this.persistenceHook(commitSnapshot);
    } else {
      await commitSnapshot();
    }
  }

  private async persistAtomically(records: readonly ApprovalRecord[]): Promise<void> {
    const directory = path.dirname(this.storagePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.storagePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: SCHEMA_VERSION, records }, null, 2) + '\n');
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let renamed = false;
    try {
      handle = await open(temporaryPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, this.storagePath);
      renamed = true;
      await this.afterRenameHook?.();
      await chmod(this.storagePath, 0o600);
      const directoryHandle = await open(directory, fsConstants.O_RDONLY);
      try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      if (renamed) {
        const uncertain = error instanceof Error ? error : new Error('APPROVAL_STORE_COMMIT_STATE_UNCERTAIN');
        Object.assign(uncertain, { approvalStoreStateUncertain: true });
        throw uncertain;
      }
      throw error;
    }
  }
}
