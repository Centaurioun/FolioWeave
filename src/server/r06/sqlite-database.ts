import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  constants as fsConstants,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
} from 'node:fs';
import {
  WORKSPACE_SCHEMA_SQL,
  WORKSPACE_SCHEMA_VERSION,
  ensurePrivateMode,
  fsyncDirectorySync,
  prepareStatements,
  validatePrivateDatabaseFile,
  type DbRow,
  type PreparedStatements,
} from './sqlite-schema.ts';

export interface SqliteDatabaseHandle {
  db: DatabaseSync;
  stmts: PreparedStatements;
}

export interface SqliteWriteTransactionContext {
  db: DatabaseSync;
  stmts: PreparedStatements | null;
  dbPath: string;
  maxManifestBytes: number;
  getPersistedMetadataBytes: () => number;
  fault?: (stage: 'manifest-write' | 'manifest-rename' | 'manifest-directory-fsync' | 'blob-cleanup') => void;
  markPersistenceUncertain: () => void;
  clearDerivedCache: () => void;
}

export function ensureWalPrivateModes(dbPath: string): void {
  ensurePrivateMode(dbPath);
  ensurePrivateMode(`${dbPath}-wal`);
  ensurePrivateMode(`${dbPath}-shm`);
}

export function ensureWritableDataRoot(dataRoot: string): void {
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const rootStat = lstatSync(dataRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Unsafe project persistence root');
  }
  if ((rootStat.mode & 0o077) !== 0) {
    chmodSync(dataRoot, 0o700);
  }
}

function statExistingDirectory(
  directory: string,
  label: string,
  createMissingError: (message: string) => Error,
) {
  try {
    return lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw createMissingError(
        `WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (${label} is missing); start the application once before launching MCP.`,
      );
    }
    throw error;
  }
}

export function requireExistingPrivateDirectory(
  directory: string,
  label: string,
  createMissingError: (message: string) => Error,
): void {
  const metadata = statExistingDirectory(directory, label, createMissingError);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`Unsafe ${label}`);
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error(`Unsafe ${label} permissions (read-only initialization will not repair permissions)`);
  }
}

export function probePrivateDatabaseExists(dbPath: string): boolean {
  try {
    validatePrivateDatabaseFile(dbPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export function probeFileExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export function throwReadOnlyMissingWorkspaceError(
  legacyExists: boolean,
  legacyFilename: string,
  dbFilename: string,
  createNotInitializedError: (message: string) => Error,
): never {
  if (legacyExists) {
    throw new Error(
      `Legacy project workspace manifest (${legacyFilename}) cannot be migrated or read during read-only initialization; start the application once first.`,
    );
  }
  throw createNotInitializedError(
    `WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (${dbFilename} database is missing); start the application once before launching MCP.`,
  );
}

function openSqliteConnection(dbPath: string, readOnly: boolean): DatabaseSync {
  if (!readOnly) {
    return new DatabaseSync(dbPath);
  }
  if (existsSync(`${dbPath}-wal`)) {
    return new DatabaseSync(dbPath, { readOnly: true });
  }
  return new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true });
}

function configureOpenedDatabase(db: DatabaseSync, dbPath: string, readOnly: boolean): void {
  if (readOnly) {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    return;
  }
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
  const modeRow = db.prepare('PRAGMA journal_mode').get() as DbRow | undefined;
  if (String(modeRow?.journal_mode ?? '').toLowerCase() !== 'wal') {
    db.exec('PRAGMA journal_mode = WAL;');
    ensureWalPrivateModes(dbPath);
  }
}

function ensureExtensionTables(db: DatabaseSync): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS design_dna_states (project_id TEXT PRIMARY KEY REFERENCES projects(project_id), state_json TEXT NOT NULL);',
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS issue_plan_transitions (transition_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES issue_plans(plan_id), project_id TEXT NOT NULL REFERENCES projects(project_id), record_json TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_issue_plan_transitions_plan_id ON issue_plan_transitions(plan_id);',
  );
}

export function openExistingSqliteDatabase(dbPath: string, readOnly = false): SqliteDatabaseHandle {
  validatePrivateDatabaseFile(dbPath);
  const db = openSqliteConnection(dbPath, readOnly);
  try {
    configureOpenedDatabase(db, dbPath, readOnly);
    const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as DbRow | undefined;
    if (!versionRow || String(versionRow.value) !== WORKSPACE_SCHEMA_VERSION) {
      throw new Error('Invalid project workspace database schema version');
    }
    if (!readOnly) {
      ensureExtensionTables(db);
    }
    return { db, stmts: prepareStatements(db) };
  } catch (error) {
    try { db.close(); } catch { /* ignore close error */ }
    throw error;
  }
}

function initializeFreshSchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(WORKSPACE_SCHEMA_SQL);
    db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(WORKSPACE_SCHEMA_VERSION);
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw error;
  }
}

function cleanupFailedFreshDatabase(db: DatabaseSync, dbPath: string): void {
  try { db.close(); } catch { /* ignore */ }
  try { if (existsSync(dbPath)) unlinkSync(dbPath); } catch { /* ignore */ }
}

export function createFreshSqliteDatabase(dbPath: string, dataRoot: string): SqliteDatabaseHandle {
  const fd = openSync(
    dbPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  closeSync(fd);
  chmodSync(dbPath, 0o600);

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA journal_mode = WAL;');
    initializeFreshSchema(db);
    ensureWalPrivateModes(dbPath);
    fsyncDirectorySync(dataRoot);
    return { db, stmts: prepareStatements(db) };
  } catch (error) {
    cleanupFailedFreshDatabase(db, dbPath);
    throw error;
  }
}

function runPostCommitSync(
  ctx: SqliteWriteTransactionContext,
  onPostCommitUncertain?: () => void,
): void {
  try {
    ctx.fault?.('manifest-directory-fsync');
  } catch (error) {
    ctx.markPersistenceUncertain();
    onPostCommitUncertain?.();
    throw error;
  }
  ensureWalPrivateModes(ctx.dbPath);
  // Advance SQLite WAL-index read mark as part of the write so subsequent
  // read-only projections never mutate the -shm file on disk.
  ctx.stmts?.listProjects.get();
}

function rollbackIfUncommitted(ctx: SqliteWriteTransactionContext, committed: boolean): void {
  if (committed) return;
  try {
    ctx.db.exec('ROLLBACK;');
  } catch {
    ctx.markPersistenceUncertain();
  }
}

export function runSqliteWriteTransaction<T>(
  ctx: SqliteWriteTransactionContext,
  fn: () => T,
  onPostCommitUncertain?: () => void,
): T {
  ctx.db.exec('BEGIN IMMEDIATE;');
  let committed = false;
  try {
    ctx.fault?.('manifest-write');
    const result = fn();
    const metadataBytes = ctx.getPersistedMetadataBytes();
    if (metadataBytes > ctx.maxManifestBytes) {
      throw new Error(
        `CALISMA_ALANI_MANIFEST_LIMITI_ASILDI: Çalışma alanı manifest boyutu (${metadataBytes} bayt) desteklenen sınırı (${ctx.maxManifestBytes} bayt) aşıyor.`,
      );
    }
    ctx.fault?.('manifest-rename');
    ctx.db.exec('COMMIT;');
    committed = true;
    runPostCommitSync(ctx, onPostCommitUncertain);
    return result;
  } catch (error) {
    rollbackIfUncommitted(ctx, committed);
    ctx.clearDerivedCache();
    throw error;
  }
}
