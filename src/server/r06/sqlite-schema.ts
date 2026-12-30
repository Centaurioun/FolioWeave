import crypto from 'node:crypto';
import {
  constants as fsConstants,
  chmodSync,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { type DatabaseSync, type StatementSync } from 'node:sqlite';
import { type IssueCompositionRecordV2Schema } from '../../../packages/contracts/src/index.ts';

export const WORKSPACE_DB_FILENAME = 'workspace-v1.sqlite';
export const LEGACY_MANIFEST_FILENAME = 'workspace-v1.json';
export const LEGACY_SOURCES_DIR = 'source-bytes';
export const SOURCE_FILE_ID = /^file-[a-f0-9]{8}$/;
export const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
export const SHA256_HEX = /^[a-f0-9]{64}$/;
export const MAX_WORKSPACE_MANIFEST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_WORKSPACE_STORED_FILES = 256;
export const DEFAULT_MAX_WORKSPACE_STORED_BYTES = 256 * 1024 * 1024;
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
export const WORKSPACE_SCHEMA_VERSION = '1';

export const WORKSPACE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  file_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  artifact_id TEXT,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  kind TEXT NOT NULL,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_project_id ON files(project_id);
CREATE TABLE IF NOT EXISTS idml_reports (
  file_id TEXT PRIMARY KEY REFERENCES files(file_id),
  sha256 TEXT NOT NULL,
  report_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS articles (
  article_id TEXT PRIMARY KEY,
  source_file_id TEXT NOT NULL REFERENCES files(file_id),
  source_sha256 TEXT NOT NULL,
  article_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_articles_source_file_id ON articles(source_file_id);
CREATE TABLE IF NOT EXISTS issue_plans (
  plan_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  version INTEGER NOT NULL,
  plan_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_issue_plans_project_id ON issue_plans(project_id);
CREATE TABLE IF NOT EXISTS design_profiles (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  profile_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_compositions (
  composition_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  job_id TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  record_json TEXT NOT NULL,
  UNIQUE(project_id, request_digest)
);
CREATE INDEX IF NOT EXISTS idx_issue_compositions_project_id ON issue_compositions(project_id);
CREATE TABLE IF NOT EXISTS design_dna_states (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  state_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_plan_transitions (
  transition_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES issue_plans(plan_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_issue_plan_transitions_plan_id ON issue_plan_transitions(plan_id);
`;

export interface PreparedStatements {
  listProjects: StatementSync;
  getProject: StatementSync;
  insertProject: StatementSync;
  listFilesByProject: StatementSync;
  getFile: StatementSync;
  countFilesByProject: StatementSync;
  insertFile: StatementSync;
  getIdmlReport: StatementSync;
  listIdmlReportsByProject: StatementSync;
  countIdmlReportsByProject: StatementSync;
  insertIdmlReport: StatementSync;
  getArticle: StatementSync;
  getArticleByFileId: StatementSync;
  listArticlesByProject: StatementSync;
  countArticlesByProject: StatementSync;
  insertArticle: StatementSync;
  getIssuePlan: StatementSync;
  listIssuePlansByProject: StatementSync;
  countIssuePlansByProject: StatementSync;
  upsertIssuePlan: StatementSync;
  listIssuePlanTransitionsByPlan: StatementSync;
  insertIssuePlanTransition: StatementSync;
  getDesignProfile: StatementSync;
  upsertDesignProfile: StatementSync;
  getDesignDnaState: StatementSync;
  upsertDesignDnaState: StatementSync;
  getIssueComposition: StatementSync;
  listIssueCompositionsByProject: StatementSync;
  countIssueCompositionsByProject: StatementSync;
  findCompositionByRequestDigest: StatementSync;
  findCompositionByJobId: StatementSync;
  upsertIssueComposition: StatementSync;
  listAllFiles: StatementSync;
  getPersistedMetadataBytes: StatementSync;
}

export type DbRow = Record<string, string | number | null>;

export function prepareStatements(db: DatabaseSync): PreparedStatements {
  const hasDesignDnaTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'design_dna_states'").get(),
  );
  const hasIssuePlanTransitionsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'issue_plan_transitions'").get(),
  );
  return {
    listProjects: db.prepare('SELECT project_id, record_json FROM projects ORDER BY rowid ASC'),
    getProject: db.prepare('SELECT record_json FROM projects WHERE project_id = ?'),
    insertProject: db.prepare('INSERT INTO projects(project_id, created_at, record_json) VALUES (?, ?, ?)'),
    listFilesByProject: db.prepare('SELECT record_json FROM files WHERE project_id = ? ORDER BY rowid ASC'),
    getFile: db.prepare('SELECT file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json FROM files WHERE file_id = ?'),
    countFilesByProject: db.prepare('SELECT COUNT(*) AS count FROM files WHERE project_id = ?'),
    insertFile: db.prepare(
      'INSERT INTO files(file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    getIdmlReport: db.prepare('SELECT report_json FROM idml_reports WHERE file_id = ?'),
    listIdmlReportsByProject: db.prepare(
      'SELECT r.file_id, r.report_json FROM idml_reports r INNER JOIN files f ON r.file_id = f.file_id WHERE f.project_id = ?',
    ),
    countIdmlReportsByProject: db.prepare(
      'SELECT COUNT(*) AS count FROM idml_reports r INNER JOIN files f ON r.file_id = f.file_id WHERE f.project_id = ?',
    ),
    insertIdmlReport: db.prepare('INSERT INTO idml_reports(file_id, sha256, report_json) VALUES (?, ?, ?)'),
    getArticle: db.prepare('SELECT article_json FROM articles WHERE article_id = ?'),
    getArticleByFileId: db.prepare('SELECT article_json FROM articles WHERE source_file_id = ? LIMIT 1'),
    listArticlesByProject: db.prepare(
      'SELECT a.article_json FROM articles a INNER JOIN files f ON a.source_file_id = f.file_id WHERE f.project_id = ? ORDER BY a.rowid ASC',
    ),
    countArticlesByProject: db.prepare(
      'SELECT COUNT(*) AS count FROM articles a INNER JOIN files f ON a.source_file_id = f.file_id WHERE f.project_id = ?',
    ),
    insertArticle: db.prepare(
      'INSERT INTO articles(article_id, source_file_id, source_sha256, article_json) VALUES (?, ?, ?, ?)',
    ),
    getIssuePlan: db.prepare('SELECT plan_json FROM issue_plans WHERE plan_id = ?'),
    listIssuePlansByProject: db.prepare('SELECT plan_json FROM issue_plans WHERE project_id = ? ORDER BY rowid ASC'),
    countIssuePlansByProject: db.prepare('SELECT COUNT(*) AS count FROM issue_plans WHERE project_id = ?'),
    upsertIssuePlan: db.prepare(
      `INSERT INTO issue_plans(plan_id, project_id, version, plan_json) VALUES (?, ?, ?, ?)
       ON CONFLICT(plan_id) DO UPDATE SET project_id = excluded.project_id, version = excluded.version, plan_json = excluded.plan_json`,
    ),
    listIssuePlanTransitionsByPlan: hasIssuePlanTransitionsTable
      ? db.prepare('SELECT record_json FROM issue_plan_transitions WHERE plan_id = ? ORDER BY rowid ASC')
      : db.prepare('SELECT NULL AS record_json WHERE 0'),
    insertIssuePlanTransition: hasIssuePlanTransitionsTable
      ? db.prepare(
          'INSERT INTO issue_plan_transitions(transition_id, plan_id, project_id, record_json) VALUES (?, ?, ?, ?)',
        )
      : db.prepare('SELECT NULL WHERE 0'),
    getDesignProfile: db.prepare('SELECT profile_json FROM design_profiles WHERE project_id = ?'),
    upsertDesignProfile: db.prepare(
      `INSERT INTO design_profiles(project_id, profile_json) VALUES (?, ?)
       ON CONFLICT(project_id) DO UPDATE SET profile_json = excluded.profile_json`,
    ),
    getDesignDnaState: hasDesignDnaTable
      ? db.prepare('SELECT state_json FROM design_dna_states WHERE project_id = ?')
      : db.prepare('SELECT NULL AS state_json WHERE 0'),
    upsertDesignDnaState: hasDesignDnaTable
      ? db.prepare(
          `INSERT INTO design_dna_states(project_id, state_json) VALUES (?, ?)
           ON CONFLICT(project_id) DO UPDATE SET state_json = excluded.state_json`,
        )
      : db.prepare('SELECT NULL WHERE 0'),
    getIssueComposition: db.prepare('SELECT record_json FROM issue_compositions WHERE composition_id = ?'),
    listIssueCompositionsByProject: db.prepare(
      'SELECT record_json FROM issue_compositions WHERE project_id = ? ORDER BY rowid ASC',
    ),
    countIssueCompositionsByProject: db.prepare(
      'SELECT COUNT(*) AS count FROM issue_compositions WHERE project_id = ?',
    ),
    findCompositionByRequestDigest: db.prepare(
      'SELECT record_json FROM issue_compositions WHERE project_id = ? AND request_digest = ? LIMIT 1',
    ),
    findCompositionByJobId: db.prepare('SELECT record_json FROM issue_compositions WHERE job_id = ? LIMIT 1'),
    upsertIssueComposition: db.prepare(
      `INSERT INTO issue_compositions(composition_id, project_id, job_id, request_digest, record_json) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(composition_id) DO UPDATE SET record_json = excluded.record_json`,
    ),
    listAllFiles: db.prepare('SELECT file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json FROM files ORDER BY rowid ASC'),
    getPersistedMetadataBytes: db.prepare(`
      SELECT
        (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM projects) +
        (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM files) +
        (SELECT COALESCE(SUM(LENGTH(CAST(report_json AS BLOB))), 0) FROM idml_reports) +
        (SELECT COALESCE(SUM(LENGTH(CAST(article_json AS BLOB))), 0) FROM articles) +
        (SELECT COALESCE(SUM(LENGTH(CAST(plan_json AS BLOB))), 0) FROM issue_plans) +
        (SELECT COALESCE(SUM(LENGTH(CAST(profile_json AS BLOB))), 0) FROM design_profiles) +
        (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM issue_compositions)${
          hasDesignDnaTable
            ? ' +\n          (SELECT COALESCE(SUM(LENGTH(CAST(state_json AS BLOB))), 0) FROM design_dna_states)'
            : ''
        }${
          hasIssuePlanTransitionsTable
            ? ' +\n          (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM issue_plan_transitions)'
            : ''
        } AS total_bytes
    `),
  };
}

export function ensurePrivateMode(filePath: string): void {
  try {
    const stat = lstatSync(filePath);
    if (stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) !== 0) {
      chmodSync(filePath, 0o600);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function validatePrivateDatabaseFile(dbPath: string): void {
  const stat = lstatSync(dbPath);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  ) {
    throw new Error('Unsafe persisted project database');
  }
}

export function fsyncDirectorySync(dirPath: string): void {
  const dirFd = openSync(dirPath, fsConstants.O_RDONLY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

export function sniffFilePrefixFromFile(filePath: string, expected: Buffer): boolean {
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe source upload file');
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(expected.length);
    const bytesRead = readSync(fd, header, 0, expected.length, 0);
    return bytesRead === expected.length && header.equals(expected);
  } finally {
    closeSync(fd);
  }
}

export function sniffPdfHeaderFromFile(filePath: string): boolean {
  return sniffFilePrefixFromFile(filePath, Buffer.from('%PDF-', 'ascii'));
}

export function sniffPngHeaderFromFile(filePath: string): boolean {
  return sniffFilePrefixFromFile(filePath, PNG_MAGIC);
}

export function sniffJpegHeaderFromFile(filePath: string): boolean {
  return sniffFilePrefixFromFile(filePath, JPEG_MAGIC);
}

export function hashPrivateSourceFileSync(filePath: string): { sha256: string; sizeBytes: number } {
  const before = lstatSync(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error('Unsafe source upload file');
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('Source upload file changed during read');
    }
    const hasher = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let sizeBytes = 0;
    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hasher.update(chunk.subarray(0, bytesRead));
      sizeBytes += bytesRead;
    }
    return { sha256: hasher.digest('hex'), sizeBytes };
  } finally {
    closeSync(fd);
  }
}

export function readPrivateSourceFileSync(filePath: string): Buffer {
  const before = lstatSync(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error('Unsafe source upload file');
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('Source upload file changed during read');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export type CompositionV2 = ReturnType<typeof IssueCompositionRecordV2Schema.parse>;

export function sameCompositionIdentity(a: CompositionV2, b: CompositionV2): boolean {
  return (
    a.compositionId === b.compositionId &&
    a.jobId === b.jobId &&
    a.projectId === b.projectId &&
    a.planId === b.planId &&
    a.planVersion === b.planVersion &&
    a.idmlSourceFileId === b.idmlSourceFileId &&
    a.idmlSourceSha256 === b.idmlSourceSha256 &&
    JSON.stringify(a.articles) === JSON.stringify(b.articles) &&
    a.requestDigest === b.requestDigest
  );
}

export function canAdvanceComposition(
  from: CompositionV2['lifecycleStatus'],
  to: CompositionV2['lifecycleStatus'],
): boolean {
  if (from === to) return true;
  const transitions: Record<CompositionV2['lifecycleStatus'], readonly CompositionV2['lifecycleStatus'][]> = {
    queued: ['running', 'reconciliation-required', 'failed'],
    running: ['artifacts-published', 'reconciliation-required', 'failed'],
    'artifacts-published': ['completed', 'reconciliation-required'],
    'reconciliation-required': ['artifacts-published', 'completed', 'failed'],
    completed: [],
    failed: [],
  };
  return transitions[from].includes(to);
}
