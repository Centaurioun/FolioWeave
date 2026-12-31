import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { fencedAtomicReplaceFile } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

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
  /** Optional server-owned LocalArtifactStore source artifact identity (required at atomic admission). */
  sourceArtifactId?: string;
  /** Optional admission-time resolved target projection digest (required at atomic admission). */
  resolvedTargetDigest?: string;
  /** Explicitly records that the paired operator authorized native publishing as part of this operation. */
  nativePublish?: boolean;
  nativeCompositionId?: string;
  nativeSourceDocxSha256?: string;
  nativeComposedIdmlSha256?: string;
  nativeProducerBindingSha256?: string;
  nativeRunId?: string;
  nativePdfExportPreset?: string;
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
const SOURCE_ARTIFACT_ID_KEY = 'sourceArtifactId';
const RESOLVED_TARGET_DIGEST_KEY = 'resolvedTargetDigest';
const NATIVE_PUBLISH_SCOPE_KEY = 'nativePublish';
const NATIVE_SCOPE_KEYS = ['nativeCompositionId', 'nativeSourceDocxSha256', 'nativeComposedIdmlSha256', 'nativeProducerBindingSha256', 'nativeRunId', 'nativePdfExportPreset'] as const;
const OPTIONAL_SCOPE_KEYS = [LINEAGE_SCOPE_KEY, SOURCE_ARTIFACT_ID_KEY, RESOLVED_TARGET_DIGEST_KEY, NATIVE_PUBLISH_SCOPE_KEY, ...NATIVE_SCOPE_KEYS] as const;
const BIND_SERVER_WRITER_FENCE = Symbol('bind server writer fence');

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function requireNonEmpty(value: unknown, name: string): asserts value is string {
  if (!isNonEmptyString(value)) throw new Error(`INVALID_APPROVAL_${name.toUpperCase()}`);
}

function requireTimestamp(value: unknown, name: string): asserts value is string {
  if (!isValidTimestamp(value)) {
    throw new Error(`INVALID_APPROVAL_${name.toUpperCase()}`);
  }
}

function requireSha256(value: unknown, errorCode: string): asserts value is string {
  if (typeof value !== 'string' || !HEX_SHA256.test(value)) {
    throw new Error(errorCode);
  }
}

function exactKeys(value: Record<string, unknown>, keys: string[], name: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    throw new Error(`INVALID_APPROVAL_${name}_FIELDS`);
  }
}

function validateCapabilities(capabilities: unknown): string[] {
  if (!Array.isArray(capabilities) || capabilities.length === 0 ||
      capabilities.some((capability) => typeof capability !== 'string' || !capability.trim()) ||
      new Set(capabilities).size !== capabilities.length) {
    throw new Error('INVALID_APPROVAL_CAPABILITIES');
  }
  return capabilities as string[];
}

function validateNativePublishScope(
  value: Record<string, unknown>,
  keys: string[],
  capabilities: readonly string[],
  hasNativePublish: boolean,
): void {
  if (hasNativePublish) {
    if (value[NATIVE_PUBLISH_SCOPE_KEY] !== true || !capabilities.includes('native-publish')) {
      throw new Error('INVALID_APPROVAL_NATIVE_PUBLISH_SCOPE');
    }
    for (const key of ['nativeCompositionId', 'nativeRunId', 'nativePdfExportPreset']) {
      requireNonEmpty(value[key], key);
    }
    for (const key of ['nativeSourceDocxSha256', 'nativeComposedIdmlSha256']) {
      requireSha256(value[key], `INVALID_APPROVAL_${key.toUpperCase()}`);
    }
    if (value.nativeProducerBindingSha256 !== undefined) {
      requireSha256(value.nativeProducerBindingSha256, 'INVALID_APPROVAL_NATIVE_PRODUCER_BINDING_SHA256');
    }
    return;
  }
  if (NATIVE_SCOPE_KEYS.some((key) => keys.includes(key)) || capabilities.includes('native-publish')) {
    throw new Error('INVALID_APPROVAL_NATIVE_PUBLISH_SCOPE');
  }
}

function validateScope(input: unknown): ApprovalScope {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_APPROVAL_SCOPE');
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  const optionalPresent = OPTIONAL_SCOPE_KEYS.filter((optionalKey) => keys.includes(optionalKey));
  const hasLineageDigest = optionalPresent.includes(LINEAGE_SCOPE_KEY);
  const hasSourceArtifactId = optionalPresent.includes(SOURCE_ARTIFACT_ID_KEY);
  const hasResolvedTargetDigest = optionalPresent.includes(RESOLVED_TARGET_DIGEST_KEY);
  const hasNativePublish = optionalPresent.includes(NATIVE_PUBLISH_SCOPE_KEY);

  exactKeys(value, [...SCOPE_KEYS, ...optionalPresent], 'SCOPE');
  for (const key of ['projectId', 'documentId', 'documentFingerprint', 'planId']) {
    requireNonEmpty(value[key], key);
  }
  for (const key of ['sourceSha256', 'operationDigest']) {
    requireSha256(value[key], `INVALID_APPROVAL_${key.toUpperCase()}`);
  }
  if (!Number.isSafeInteger(value.planVersion) || (value.planVersion as number) < 1) {
    throw new Error('INVALID_APPROVAL_PLAN_VERSION');
  }
  const capabilities = validateCapabilities(value.capabilities);
  if (hasLineageDigest) {
    requireSha256(value[LINEAGE_SCOPE_KEY], 'INVALID_APPROVAL_IDML_INDD_LINEAGE_SCOPE_DIGEST');
  }
  if (hasSourceArtifactId) {
    requireNonEmpty(value[SOURCE_ARTIFACT_ID_KEY], 'source_artifact_id');
  }
  validateNativePublishScope(value, keys, capabilities, hasNativePublish);
  if (hasResolvedTargetDigest) {
    requireSha256(value[RESOLVED_TARGET_DIGEST_KEY], 'INVALID_APPROVAL_RESOLVED_TARGET_DIGEST');
  }

  return {
    projectId: value.projectId as string,
    documentId: value.documentId as string,
    sourceSha256: (value.sourceSha256 as string).toLowerCase(),
    documentFingerprint: value.documentFingerprint as string,
    operationDigest: (value.operationDigest as string).toLowerCase(),
    planId: value.planId as string,
    planVersion: value.planVersion as number,
    capabilities: [...capabilities],
    ...(hasLineageDigest ? { idmlInddLineageScopeDigest: (value[LINEAGE_SCOPE_KEY] as string).toLowerCase() } : {}),
    ...(hasSourceArtifactId ? { sourceArtifactId: value[SOURCE_ARTIFACT_ID_KEY] as string } : {}),
    ...(hasResolvedTargetDigest ? { resolvedTargetDigest: (value[RESOLVED_TARGET_DIGEST_KEY] as string).toLowerCase() } : {}),
    ...(hasNativePublish ? { nativePublish: true } : {}),
    ...(hasNativePublish ? Object.fromEntries(NATIVE_SCOPE_KEYS.map((key) => [key, value[key]])) : {}),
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

function sameCapabilities(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((capability, index) => capability === b[index]);
}

function sameNativeScope(a: ApprovalScope, b: ApprovalScope): boolean {
  return a.nativePublish === b.nativePublish &&
    a.nativeCompositionId === b.nativeCompositionId &&
    a.nativeSourceDocxSha256 === b.nativeSourceDocxSha256 &&
    a.nativeComposedIdmlSha256 === b.nativeComposedIdmlSha256 &&
    a.nativeProducerBindingSha256 === b.nativeProducerBindingSha256 &&
    a.nativeRunId === b.nativeRunId &&
    a.nativePdfExportPreset === b.nativePdfExportPreset;
}

function sameScope(a: ApprovalScope, b: ApprovalScope): boolean {
  return a.projectId === b.projectId &&
    a.documentId === b.documentId &&
    a.sourceSha256 === b.sourceSha256 &&
    a.documentFingerprint === b.documentFingerprint &&
    a.operationDigest === b.operationDigest &&
    a.planId === b.planId &&
    a.planVersion === b.planVersion &&
    sameCapabilities(a.capabilities, b.capabilities) &&
    a.idmlInddLineageScopeDigest === b.idmlInddLineageScopeDigest &&
    a.sourceArtifactId === b.sourceArtifactId &&
    a.resolvedTargetDigest === b.resolvedTargetDigest &&
    sameNativeScope(a, b);
}


function assertRevocable(record: ApprovalRecord, actorId: string): void {
  if (record.actorId !== actorId) throw new Error('APPROVAL_ACTOR_MISMATCH');
  if (record.revokedAt) throw new Error('APPROVAL_ALREADY_REVOKED');
  if (record.consumedAt) throw new Error('APPROVAL_ALREADY_CONSUMED');
}

function assertConsumable(
  record: ApprovalRecord,
  expectedScope: ApprovalScope,
  actorId: string,
  now: () => number,
): void {
  if (record.actorId !== actorId) throw new Error('APPROVAL_ACTOR_MISMATCH');
  if (!sameScope(record.scope, expectedScope)) throw new Error('APPROVAL_SCOPE_MISMATCH');
  if (Date.parse(record.expiresAt) <= now()) throw new Error('APPROVAL_EXPIRED');
  if (record.revokedAt) throw new Error('APPROVAL_REVOKED');
  if (record.consumedAt) throw new Error('APPROVAL_ALREADY_CONSUMED');
}

function hasValidConsumedLineageFields(expected: ConsumedLineageApprovalExpectation): boolean {
  return isNonEmptyString(expected.approvalId) &&
    isNonEmptyString(expected.actorId) &&
    isValidTimestamp(expected.approvedAt) &&
    isValidTimestamp(expected.expiresAt) &&
    isValidTimestamp(expected.consumedAt);
}

function matchesConsumedLineageRecord(
  record: ApprovalRecord,
  expected: ConsumedLineageApprovalExpectation,
  now: () => number,
): boolean {
  if (record.actorId !== expected.actorId ||
      record.revokedAt !== null ||
      !record.consumedAt ||
      record.createdAt !== expected.approvedAt ||
      record.expiresAt !== expected.expiresAt ||
      record.consumedAt !== expected.consumedAt) {
    return false;
  }
  const consumedAt = Date.parse(record.consumedAt);
  return consumedAt >= Date.parse(record.createdAt) &&
    consumedAt < Date.parse(record.expiresAt) &&
    consumedAt <= now();
}

interface PublishedWriterLock {
  readonly handle: FileHandle;
  readonly dev: number;
  readonly ino: number;
}

type InspectedPidLock =
  | { readonly status: 'missing' }
  | { readonly status: 'unsafe' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'present'; readonly rawText: string; readonly dev: number; readonly ino: number };

async function publishPidLockFile(lockPath: string): Promise<PublishedWriterLock> {
  const tempPath = path.join(path.dirname(lockPath), `.${path.basename(lockPath)}.tmp.${process.pid}.${crypto.randomUUID()}`);
  let handle: FileHandle | undefined;
  let published = false;
  try {
    handle = await open(
      tempPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new Error('APPROVAL_WRITER_LOCK_UNSAFE');
    }
    await handle.writeFile(`${process.pid}\n`);
    await handle.sync();
    await link(tempPath, lockPath);
    published = true;
    return { handle, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (!published && handle) {
      await handle.close().catch(() => undefined);
    }
    throw error;
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

async function inspectPidLockFile(lockPath: string): Promise<InspectedPidLock> {
  let handle: FileHandle;
  try {
    handle = await open(
      lockPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'ELOOP') return { status: 'unsafe' };
    return { status: 'unreadable' };
  }
  try {
    const stat = await handle.stat();
    if (stat.nlink === 0) return { status: 'missing' };
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.nlink > 2) {
      return { status: 'unsafe' };
    }
    const rawText = await handle.readFile('utf8');
    return { status: 'present', rawText, dev: stat.dev, ino: stat.ino };
  } catch {
    return { status: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function unlinkLockIfSameInode(
  lockPath: string,
  expected: { readonly dev: number; readonly ino: number },
): Promise<boolean> {
  let current;
  try {
    current = await lstat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== expected.dev || current.ino !== expected.ino) {
    return false;
  }
  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function parseLockOwnerPid(rawPid: string): number {
  const trimmed = rawPid.trim();
  if (trimmed.length === 0) return 0;
  const ownerPid = Number(trimmed);
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error('APPROVAL_WRITER_LOCK_INVALID');
  }
  return ownerPid;
}

function isLockOwnerAlive(ownerPid: number): boolean {
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (probeError) {
    if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    throw new Error('APPROVAL_WRITER_LOCK_UNVERIFIABLE');
  }
}

type PersistenceHook = (commitSnapshot: () => Promise<void>) => Promise<void>;
type AfterRenameHook = () => Promise<void>;
type SnapshotStat =
  | { exists: false }
  | { exists: true; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint };

/**
 * Stores approval events; this class does not authenticate actors. Callers must pass
 * an actorId established by a separately verified local pairing flow. A persisted
 * actorId is audit data, never evidence that a caller is currently authenticated.
 * Mutations serialize both in-process (`writeQueue`) and across local processes via
 * `O_CREAT | O_EXCL | O_NOFOLLOW` lock fencing (`approval.writer-lock`), reloading
 * authoritative disk state when changed before applying any state transition.
 */
export class LocalApprovalStore {
  private records: ApprovalRecord[] = [];
  private recordsById = new Map<string, ApprovalRecord>();
  private snapshotStat: SnapshotStat | null = null;
  private loaded = false;
  private poisoned = false;
  private loadPromise?: Promise<{ rows: ApprovalRecord[]; stat: SnapshotStat }>;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly persistenceHook?: PersistenceHook;
  private readonly beforeRenameHook?: () => void | Promise<void>;
  private readonly afterRenameHook?: AfterRenameHook;
  private fenceToken?: WriterFenceToken;
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;

  [BIND_SERVER_WRITER_FENCE](token: WriterFenceToken, bind = true): void {
    if (this.fenceToken && this.fenceToken !== token) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
    assertWriterFenceToken(token);
    if (bind) this.fenceToken = token;
  }

  constructor(
    private readonly storagePath: string,
    options: {
      now?: () => number;
      persistenceHook?: PersistenceHook;
      beforeRenameHook?: () => void | Promise<void>;
      afterRenameHook?: AfterRenameHook;
      fenceToken?: WriterFenceToken;
      lockPath?: string;
      lockTimeoutMs?: number;
    } = {}
  ) {
    if (!path.isAbsolute(storagePath)) throw new Error('APPROVAL_STORE_PATH_MUST_BE_ABSOLUTE');
    this.now = options.now ?? Date.now;
    this.persistenceHook = options.persistenceHook;
    this.beforeRenameHook = options.beforeRenameHook;
    this.afterRenameHook = options.afterRenameHook;
    this.fenceToken = options.fenceToken;
    this.lockPath = options.lockPath ? path.resolve(options.lockPath) : `${this.storagePath}.writer-lock`;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 3000;
  }

  getStoragePath(): string {
    return this.storagePath;
  }

  isPoisoned(): boolean {
    return this.poisoned;
  }

  async load(): Promise<ApprovalRecord[]> {
    if (this.poisoned) throw new Error('APPROVAL_STORE_UNCERTAIN_STATE');
    if (this.loaded) return this.records.map(cloneRecord);
    if (!this.loadPromise) this.loadPromise = this.readStoreWithStat();
    const { rows, stat } = await this.loadPromise;
    this.installRecords(rows, stat);
    this.loaded = true;
    return this.records.map(cloneRecord);
  }

  async reload(): Promise<ApprovalRecord[]> {
    return this.serialized(async () => {
      if (this.poisoned) throw new Error('APPROVAL_STORE_UNCERTAIN_STATE');
      const { rows, stat } = await this.readStoreWithStat();
      this.installRecords(rows, stat);
      this.loaded = true;
      return this.records.map(cloneRecord);
    });
  }

  /**
   * Reloads from disk only if the underlying file's `(dev, ino, size, mtimeNs)` metadata
   * differs from the last verified snapshot. Returns `true` if a disk reload occurred.
   */
  async syncIfChanged(): Promise<boolean> {
    return this.serialized(async () => {
      if (this.poisoned) throw new Error('APPROVAL_STORE_UNCERTAIN_STATE');
      if (await this.isSnapshotCurrent()) return false;
      const { rows, stat } = await this.readStoreWithStat();
      this.installRecords(rows, stat);
      this.loaded = true;
      return true;
    });
  }

  async create(scopeInput: ApprovalScope, actorId: string, expiresAt: string): Promise<ApprovalRecord> {
    return this.serialized(async () => {
      return this.withWriterLock(async () => {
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
        await this.commitSnapshot([...this.records, record]);
        return cloneRecord(record);
      });
    });
  }

  async get(approvalId: string): Promise<ApprovalRecord | null> {
    return this.serialized(async () => {
      const record = this.recordsById.get(approvalId);
      return record ? cloneRecord(record) : null;
    });
  }

  async revoke(approvalId: string, actorId: string): Promise<ApprovalRecord> {
    return this.serialized(async () => {
      return this.withWriterLock(async () => {
        requireNonEmpty(actorId, 'actor_id');
        const record = this.findRecord(approvalId);
        assertRevocable(record, actorId);
        const nextRecord = cloneRecord(record);
        nextRecord.revokedAt = new Date(this.now()).toISOString();
        const nextRecords = this.records.slice();
        const index = nextRecords.indexOf(record);
        nextRecords[index] = nextRecord;
        await this.commitSnapshot(nextRecords);
        return cloneRecord(nextRecord);
      });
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
      if (!isNonEmptyString(actorId)) return false;
      const record = this.recordsById.get(approvalId);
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
          !Object.hasOwn(expected.scope, LINEAGE_SCOPE_KEY)) {
        return false;
      }
      let expectedScope: ApprovalScope;
      try {
        expectedScope = validateScope(expected.scope);
      } catch {
        return false;
      }
      if (!hasValidConsumedLineageFields(expected)) return false;
      const record = this.recordsById.get(expected.approvalId);
      if (!record || !matchesConsumedLineageRecord(record, expected, this.now)) return false;
      return sameScope(record.scope, expectedScope);
    });
  }

  async consume(approvalId: string, expectedScope: ApprovalScope, actorId: string): Promise<ApprovalRecord> {
    return this.serialized(async () => {
      return this.withWriterLock(async () => {
        const scope = validateScope(expectedScope);
        requireNonEmpty(actorId, 'actor_id');
        const record = this.findRecord(approvalId);
        assertConsumable(record, scope, actorId, this.now);
        const nextRecord = cloneRecord(record);
        nextRecord.consumedAt = new Date(this.now()).toISOString();
        const nextRecords = this.records.slice();
        const index = nextRecords.indexOf(record);
        nextRecords[index] = nextRecord;
        await this.commitSnapshot(nextRecords);
        return cloneRecord(nextRecord);
      });
    });
  }

  private async withWriterLock<T>(action: () => Promise<T>): Promise<T> {
    assertWriterFenceToken(this.fenceToken);
    const lock = await this.acquireWriterLock();
    try {
      if (!(await this.isSnapshotCurrent())) {
        const { rows, stat } = await this.readStoreWithStat();
        this.installRecords(rows, stat);
        this.loaded = true;
      }
      return await action();
    } finally {
      try {
        await unlinkLockIfSameInode(this.lockPath, lock).catch(() => false);
      } finally {
        await lock.handle.close().catch(() => undefined);
      }
    }
  }

  private async acquireWriterLock(): Promise<PublishedWriterLock> {
    await mkdir(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + this.lockTimeoutMs;
    while (true) {
      try {
        return await publishPidLockFile(this.lockPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          if (error instanceof Error && error.message.startsWith('APPROVAL_WRITER_LOCK_')) throw error;
          throw new Error('APPROVAL_WRITER_LOCK_UNAVAILABLE');
        }
        const inspected = await inspectPidLockFile(this.lockPath);
        if (inspected.status === 'missing') continue;
        if (inspected.status === 'unsafe') throw new Error('APPROVAL_WRITER_LOCK_UNSAFE');
        if (inspected.status === 'unreadable') throw new Error('APPROVAL_WRITER_LOCK_UNAVAILABLE');
        const ownerPid = parseLockOwnerPid(inspected.rawText);
        if (ownerPid > 0 && ownerPid !== process.pid && !isLockOwnerAlive(ownerPid)) {
          await unlinkLockIfSameInode(this.lockPath, inspected).catch(() => false);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('APPROVAL_WRITER_LOCK_HELD');
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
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
    const record = this.recordsById.get(approvalId);
    if (!record) throw new Error('APPROVAL_NOT_FOUND');
    return record;
  }

  private installRecords(rows: ApprovalRecord[], stat: SnapshotStat | null): void {
    this.records = rows;
    this.recordsById = new Map(rows.map((row) => [row.approvalId, row]));
    this.snapshotStat = stat;
  }

  private async isSnapshotCurrent(): Promise<boolean> {
    if (!this.loaded || !this.snapshotStat) return false;
    try {
      const info = await lstat(this.storagePath, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink() || (Number(info.mode) & 0o077) !== 0) return false;
      return (
        this.snapshotStat.exists &&
        info.dev === this.snapshotStat.dev &&
        info.ino === this.snapshotStat.ino &&
        info.size === this.snapshotStat.size &&
        info.mtimeNs === this.snapshotStat.mtimeNs
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return !this.snapshotStat.exists;
      }
      return false;
    }
  }

  private async readStoreWithStat(): Promise<{ rows: ApprovalRecord[]; stat: SnapshotStat }> {
    try {
      const info = await lstat(this.storagePath, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('APPROVAL_STORE_NOT_REGULAR_FILE');
      if ((Number(info.mode) & 0o077) !== 0) throw new Error('APPROVAL_STORE_PERMISSIONS_TOO_BROAD');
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
      return {
        rows,
        stat: {
          exists: true,
          dev: info.dev,
          ino: info.ino,
          size: info.size,
          mtimeNs: info.mtimeNs,
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { rows: [], stat: { exists: false } };
      }
      throw error;
    }
  }

  private async commitSnapshot(nextRecords: ApprovalRecord[]): Promise<void> {
    const previousStat = this.snapshotStat;
    this.snapshotStat = null;
    try {
      await this.persist(nextRecords);
      this.installRecords(nextRecords, this.snapshotStat);
      this.loaded = true;
    } catch (error) {
      this.snapshotStat = previousStat;
      if (error && typeof error === 'object' && 'approvalStoreStateUncertain' in error) {
        this.installRecords([], null);
        this.loaded = false;
        this.loadPromise = undefined;
        this.poisoned = true;
        throw error;
      }
      // A write can fail after rename (for example, during directory fsync). Re-read
      // the authoritative file so memory follows whichever snapshot actually landed.
      try {
        const { rows, stat } = await this.readStoreWithStat();
        this.installRecords(rows, stat);
        this.loaded = true;
      } catch {
        // If disk state cannot be established, refuse all operations until restart.
        this.installRecords([], null);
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
    assertWriterFenceToken(this.fenceToken);
    const directory = path.dirname(this.storagePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.storagePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const bytes = Buffer.from(`${JSON.stringify({ schemaVersion: SCHEMA_VERSION, records })}\n`);
    await fencedAtomicReplaceFile({
      targetPath: this.storagePath,
      tempPath: temporaryPath,
      content: bytes,
      directoryPath: directory,
      fenceToken: this.fenceToken,
      chmodTarget: true,
      onBeforeRename: () => this.beforeRenameHook?.(),
      onAfterRename: () => this.afterRenameHook?.(),
      onFailure: ({ error, renamed }) => {
        if (renamed) {
          const uncertain = error instanceof Error ? error : new Error('APPROVAL_STORE_COMMIT_STATE_UNCERTAIN');
          Object.assign(uncertain, { approvalStoreStateUncertain: true });
          throw uncertain;
        }
      },
    });
    const info = await lstat(this.storagePath, { bigint: true });
    this.snapshotStat = {
      exists: true,
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeNs: info.mtimeNs,
    };
  }
}

export function bindApprovalStoreWriterFence(store: LocalApprovalStore, token: WriterFenceToken): void {
  if (!(store instanceof LocalApprovalStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, true);
}

export function assertApprovalStoreWriterFenceBinding(store: LocalApprovalStore, token: WriterFenceToken): void {
  if (!(store instanceof LocalApprovalStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, false);
}
