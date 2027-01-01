import {printImageType,validPrintSignature} from '../print-images.ts';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  type Stats,
} from 'node:fs';
import {
  DesignProfile,
  ISSUE_TITLE_MAX_LENGTH,
  normalizeBoundedDisplayText,
  PROJECT_NAME_MAX_LENGTH,
  ProjectRecord,
  PUBLICATION_TITLE_MAX_LENGTH,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import { estimateHeuristicPageRange } from '../../../packages/issue-planner/src/index.ts';
import { getSampleArchetypes } from '../../../packages/fixtures/src/index.ts';
import {
  isSourceBlobRequired,
  parseAndValidatePersistedWorkspace,
  projectSourceBlobFileName,
  type ValidatedPersistedWorkspace,
} from '../project-store-contract.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');

interface MagicSignatureRule {
  readonly extensions: readonly string[];
  readonly magic: Buffer;
  readonly errorMessage: string;
}

const MAGIC_SIGNATURE_RULES: readonly MagicSignatureRule[] = [
  {
    extensions: ['.pdf'],
    magic: PDF_MAGIC,
    errorMessage: 'GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.',
  },
  {
    extensions: ['.png'],
    magic: PNG_MAGIC,
    errorMessage: 'GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.',
  },
  {
    extensions: ['.jpg', '.jpeg'],
    magic: JPEG_MAGIC,
    errorMessage: 'GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.',
  },
];

export function sanitizeFilename(rawName: string): string {
  const base = rawName.split(/[/\\]/).pop() || 'unnamed-file';
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

export class WorkspaceNotInitializedError extends Error {
  readonly code = 'WORKSPACE_NOT_INITIALIZED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNotInitializedError';
  }
}

export type ProjectRepositoryFaultStage =
  | 'manifest-write'
  | 'manifest-rename'
  | 'manifest-directory-fsync'
  | 'blob-cleanup';

export type SourceStorageAccountingUnreliableReason =
  | 'REPOSITORY_NOT_INITIALIZED'
  | 'PERSISTENCE_STATE_UNCERTAIN'
  | 'SOURCE_STORAGE_DIRECTORY_UNREADABLE'
  | 'SOURCE_STORAGE_ENTRY_STAT_FAILED'
  | 'UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE'
  | 'UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE'
  | 'UNEXPECTED_NON_BLOB_ENTRY_IN_SOURCE_STORAGE'
  | 'HARD_LINKED_SOURCE_BLOB_DETECTED'
  | 'DUPLICATE_INODE_SOURCE_BLOB_DETECTED'
  | 'INVALID_SOURCE_BLOB_SIZE_METADATA'
  | 'ACTIVE_BLOB_METADATA_INCONSISTENCY'
  | 'ACTIVE_BLOB_MISSING_ON_DISK'
  | 'RETAINED_LEGACY_BLOB_SIZE_MISMATCH'
  | 'MANIFEST_ACTIVE_BLOB_STATE_MISMATCH'
  | 'STORAGE_ACCOUNTING_OVERFLOW';

export interface SourceStorageAccountingSnapshot {
  /** Regular .blob bytes belonging to active, accessible manifest records in fileBuffers. */
  activeBytes: number;
  /** Regular .blob bytes belonging to manifest-linked rejected/unsupported legacy records. */
  retainedLegacyBytes: number;
  /** Regular .blob bytes not linked to any manifest record (orphans, failed cleanup, uncertain durability). */
  unreferencedBytes: number;
  /** Sum of all accounted physical regular .blob file lengths contributing to maxStoredBytes admission. */
  totalAccountedBytes: number;
  /** Logical count of active accessible stored source files (governs maxStoredFiles). */
  activeFileCount: number;
  /** Count of manifest-linked retained legacy .blob files on disk. */
  retainedLegacyBlobCount: number;
  /** Count of unreferenced or uncertain-outcome .blob files accounted on disk. */
  unreferencedBlobCount: number;
  maxStoredFiles: number;
  maxStoredBytes: number;
  reliable: boolean;
  unreliableReason: SourceStorageAccountingUnreliableReason | null;
  /**
   * Supported writer concurrency model: single-process, single-ProjectRepository-instance writer
   * ownership per projectsRoot. No cross-process writer lock is implemented or claimed; concurrent
   * calls within the same ProjectRepository instance serialize across synchronous admission/commit
   * critical sections and the shared initialization promise.
   */
  writerConcurrencyModel: 'single-process-single-repository-instance';
}

export interface SourceStorageReconciliationResult {
  activeBlobBytes: number;
  retainedLegacyBlobBytes: number;
  retainedLegacyBlobCount: number;
  unreferencedBlobBytes: number;
  unreferencedBlobCount: number;
  accountingReliable: boolean;
  accountingUnreliableReason: SourceStorageAccountingUnreliableReason | null;
}

function hasMagicPrefix(buffer: Buffer, magic: Buffer): boolean {
  return buffer.length >= magic.length && buffer.subarray(0, magic.length).equals(magic);
}

function assertValidMagicSignature(file: { lower: string; buffer: Buffer }): void {
  for (const rule of MAGIC_SIGNATURE_RULES) {
    if (rule.extensions.some((ext) => file.lower.endsWith(ext)) && !hasMagicPrefix(file.buffer, rule.magic)) {
      throw new Error(rule.errorMessage);
    }
  }
}

export function validateIncomingSourceFile(
  originalName: string,
  buffer: Buffer,
): { sanitizedName: string; lower: string } {
  const sanitizedName = sanitizeFilename(originalName);
  const lower = sanitizedName.toLowerCase();
  if (!/\.(idml|zip|docx|pdf|png|jpe?g|tiff?|psd|ai|eps|indt|indd)$/.test(lower)) {
    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
    );
  }
  const printMime=printImageType(lower);
  if(printMime && !validPrintSignature(printMime,buffer)) throw Error('INVALID_PRINT_IMAGE_SIGNATURE');
  assertValidMagicSignature({ lower, buffer });
  return { sanitizedName, lower };
}

function isEnoentError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return 'code' in error && error.code === 'ENOENT';
}

function statExistingDirectory(target: { directory: string; label: string }): Stats {
  try {
    return lstatSync(target.directory);
  } catch (error) {
    if (isEnoentError(error)) {
      throw new WorkspaceNotInitializedError(
        `WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (${target.label} is missing); start the application once before launching MCP.`,
      );
    }
    throw error;
  }
}

export function requireExistingPrivateDirectory(directory: string, label: string): void {
  const metadata = statExistingDirectory({ directory, label });
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`Unsafe ${label}`);
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error(`Unsafe ${label} permissions (read-only initialization will not repair permissions)`);
  }
}

export function ensureWritablePrivateDirectory(directory: string, label: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Unsafe ${label}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    chmodSync(directory, 0o700);
  }
}

function isSafePrivateRegularFile(stat: Stats): boolean {
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  return stat.nlink === 1 && (stat.mode & 0o077) === 0;
}

function readVerifiedManifestText(request: { manifestPath: string; maxManifestBytes: number }): string {
  const manifestStat = lstatSync(request.manifestPath);
  if (!isSafePrivateRegularFile(manifestStat)) {
    throw new Error('Unsafe persisted project manifest');
  }
  if (manifestStat.size > request.maxManifestBytes) {
    throw new Error('Persisted project manifest exceeds the supported size limit');
  }
  const manifestFd = openSync(request.manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    return readFileSync(manifestFd, 'utf8');
  } finally {
    closeSync(manifestFd);
  }
}

function readVerifiedSourceBlob(request: { blobsDir: string; file: UploadedFileRecord }): Buffer {
  const { blobsDir, file } = request;
  const blobPath = path.join(blobsDir, projectSourceBlobFileName(file.fileId));
  const blobFd = openSync(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const st = fstatSync(blobFd);
    if (!isSafePrivateRegularFile(st)) {
      throw new Error('Unsafe persisted source file');
    }
    bytes = readFileSync(blobFd);
  } finally {
    closeSync(blobFd);
  }
  const hashMatches = crypto.createHash('sha256').update(bytes).digest('hex') === file.sha256;
  if (bytes.length !== file.sizeBytes || !hashMatches) {
    throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
  }
  return bytes;
}

export function loadPersistedWorkspaceFromDisk(
  blobsDir: string,
  manifestPath: string,
  maxManifestBytes: number,
  validateBlobsDirBeforeReading?: () => void,
): { validated: ValidatedPersistedWorkspace; loadedBuffers: Map<string, Buffer> } {
  const manifestBytes = readVerifiedManifestText({ manifestPath, maxManifestBytes });
  const validated = parseAndValidatePersistedWorkspace(manifestBytes);
  validateBlobsDirBeforeReading?.();
  const loadedBuffers = new Map<string, Buffer>();
  for (const file of validated.workspace.files) {
    if (!isSourceBlobRequired(file.status)) continue;
    loadedBuffers.set(file.fileId, readVerifiedSourceBlob({ blobsDir, file }));
  }
  return { validated, loadedBuffers };
}

interface ReconciliationTracker {
  activeBytes: number;
  retainedLegacyBytes: number;
  retainedLegacyBlobCount: number;
  unreferencedBytes: number;
  unreferencedBlobCount: number;
  unreliableReason: SourceStorageAccountingUnreliableReason | null;
  readonly seenActiveIds: Set<string>;
  readonly seenInodes: Set<string>;
}

function noteUnreliable(tracker: ReconciliationTracker, reason: SourceStorageAccountingUnreliableReason): void {
  if (tracker.unreliableReason === null) tracker.unreliableReason = reason;
}

function isValidBlobSize(size: number): boolean {
  return Number.isSafeInteger(size) && size >= 0;
}

function checkDuplicateBlobInode(
  st: Stats,
  seenInodes: Set<string>,
): SourceStorageAccountingUnreliableReason | null {
  if (st.ino === 0) return null;
  const inodeKey = `${st.dev}:${st.ino}`;
  if (seenInodes.has(inodeKey)) return 'DUPLICATE_INODE_SOURCE_BLOB_DETECTED';
  seenInodes.add(inodeKey);
  return null;
}

function validateBlobEntryStat(context: {
  entryName: string;
  st: Stats;
  seenInodes: Set<string>;
}): SourceStorageAccountingUnreliableReason | null {
  const { entryName, st, seenInodes } = context;
  if (st.isSymbolicLink()) return 'UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE';
  if (!st.isFile()) return 'UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE';
  if (!entryName.endsWith('.blob')) return 'UNEXPECTED_NON_BLOB_ENTRY_IN_SOURCE_STORAGE';
  if (st.nlink !== 1) return 'HARD_LINKED_SOURCE_BLOB_DETECTED';
  if (!isValidBlobSize(st.size)) return 'INVALID_SOURCE_BLOB_SIZE_METADATA';
  return checkDuplicateBlobInode(st, seenInodes);
}

function recordActiveBlobEntry(context: {
  stem: string;
  size: number;
  activeBuffer: Buffer;
  manifestRecord: UploadedFileRecord | undefined;
  tracker: ReconciliationTracker;
}): void {
  const { stem, size, activeBuffer, manifestRecord, tracker } = context;
  const manifestSizeMismatch = manifestRecord !== undefined && size !== manifestRecord.sizeBytes;
  if (size !== activeBuffer.byteLength || manifestSizeMismatch) {
    noteUnreliable(tracker, 'ACTIVE_BLOB_METADATA_INCONSISTENCY');
  }
  tracker.activeBytes += size;
  tracker.seenActiveIds.add(stem);
}

function recordRetainedLegacyBlobEntry(context: {
  size: number;
  manifestRecord: UploadedFileRecord;
  tracker: ReconciliationTracker;
}): void {
  const { size, manifestRecord, tracker } = context;
  tracker.retainedLegacyBytes += size;
  tracker.retainedLegacyBlobCount += 1;
  if (size !== manifestRecord.sizeBytes) noteUnreliable(tracker, 'RETAINED_LEGACY_BLOB_SIZE_MISMATCH');
}

function recordUnreferencedBlobEntry(context: {
  size: number;
  manifestRecord: UploadedFileRecord | undefined;
  tracker: ReconciliationTracker;
}): void {
  const { size, manifestRecord, tracker } = context;
  tracker.unreferencedBytes += size;
  tracker.unreferencedBlobCount += 1;
  if (manifestRecord !== undefined) noteUnreliable(tracker, 'MANIFEST_ACTIVE_BLOB_STATE_MISMATCH');
}

function accountValidatedBlobEntry(context: {
  entry: { stem: string; size: number };
  files: ReadonlyMap<string, UploadedFileRecord>;
  fileBuffers: ReadonlyMap<string, Buffer>;
  tracker: ReconciliationTracker;
}): void {
  const { entry, files, fileBuffers, tracker } = context;
  const activeBuffer = fileBuffers.get(entry.stem);
  const manifestRecord = files.get(entry.stem);
  if (activeBuffer !== undefined) {
    recordActiveBlobEntry({ stem: entry.stem, size: entry.size, activeBuffer, manifestRecord, tracker });
    return;
  }
  if (manifestRecord !== undefined && !isSourceBlobRequired(manifestRecord.status)) {
    recordRetainedLegacyBlobEntry({ size: entry.size, manifestRecord, tracker });
    return;
  }
  recordUnreferencedBlobEntry({ size: entry.size, manifestRecord, tracker });
}

function hasAccountingOverflow(tracker: ReconciliationTracker): boolean {
  const total = tracker.activeBytes + tracker.retainedLegacyBytes + tracker.unreferencedBytes;
  return (
    !Number.isSafeInteger(tracker.activeBytes) ||
    !Number.isSafeInteger(tracker.retainedLegacyBytes) ||
    !Number.isSafeInteger(tracker.unreferencedBytes) ||
    !Number.isSafeInteger(total)
  );
}

export function reconcileSourceStorageDirectoryState(
  blobsDir: string,
  files: ReadonlyMap<string, UploadedFileRecord>,
  fileBuffers: ReadonlyMap<string, Buffer>,
): SourceStorageReconciliationResult | null {
  let entries: string[];
  try {
    entries = readdirSync(blobsDir);
  } catch {
    return null;
  }

  const tracker: ReconciliationTracker = {
    activeBytes: 0,
    retainedLegacyBytes: 0,
    retainedLegacyBlobCount: 0,
    unreferencedBytes: 0,
    unreferencedBlobCount: 0,
    unreliableReason: null,
    seenActiveIds: new Set<string>(),
    seenInodes: new Set<string>(),
  };

  for (const entryName of entries) {
    let st: Stats;
    try {
      st = lstatSync(path.join(blobsDir, entryName));
    } catch {
      noteUnreliable(tracker, 'SOURCE_STORAGE_ENTRY_STAT_FAILED');
      continue;
    }
    const statError = validateBlobEntryStat({ entryName, st, seenInodes: tracker.seenInodes });
    if (statError !== null) {
      noteUnreliable(tracker, statError);
      continue;
    }
    const stem = entryName.slice(0, -'.blob'.length);
    accountValidatedBlobEntry({ entry: { stem, size: st.size }, files, fileBuffers, tracker });
  }

  if (tracker.seenActiveIds.size !== fileBuffers.size) noteUnreliable(tracker, 'ACTIVE_BLOB_MISSING_ON_DISK');
  if (hasAccountingOverflow(tracker)) noteUnreliable(tracker, 'STORAGE_ACCOUNTING_OVERFLOW');

  return {
    activeBlobBytes: tracker.activeBytes,
    retainedLegacyBlobBytes: tracker.retainedLegacyBytes,
    retainedLegacyBlobCount: tracker.retainedLegacyBlobCount,
    unreferencedBlobBytes: tracker.unreferencedBytes,
    unreferencedBlobCount: tracker.unreferencedBlobCount,
    accountingReliable: tracker.unreliableReason === null,
    accountingUnreliableReason: tracker.unreliableReason,
  };
}

export function buildCleanProjectRecords(input: {
  name: string;
  publicationTitle: string;
  issnOrCode?: string;
}): {
  record: ProjectRecord;
  emptyCleanProfile: DesignProfile;
  initialPlan: VersionedIssuePlan;
} {
  const trimmedName = typeof input.name === 'string' ? input.name.trim() : '';
  if (!trimmedName) {
    throw new Error('Proje adı (name) zorunludur.');
  }
  if (trimmedName.length > PROJECT_NAME_MAX_LENGTH) {
    throw new Error(`Proje adı (name) en fazla ${PROJECT_NAME_MAX_LENGTH} karakter olabilir.`);
  }
  const trimmedPublicationTitle = typeof input.publicationTitle === 'string' ? input.publicationTitle.trim() : '';
  if (!trimmedPublicationTitle) {
    throw new Error('Yayın/dergi adı (publicationTitle) zorunludur.');
  }
  if (trimmedPublicationTitle.length > PUBLICATION_TITLE_MAX_LENGTH) {
    throw new Error(`Yayın/dergi adı (publicationTitle) en fazla ${PUBLICATION_TITLE_MAX_LENGTH} karakter olabilir.`);
  }
  const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const record: ProjectRecord = {
    projectId,
    name: trimmedName,
    publicationTitle: trimmedPublicationTitle,
    issnOrCode: input.issnOrCode?.trim() || undefined,
    createdAt: now,
    isSampleData: false,
  };

  // Initialize genuinely empty design profile for clean user projects (zero sample-data contamination)
  const emptyCleanProfile: DesignProfile = {
    schemaVersion: SCHEMA_VERSION,
    profileId: `profile-${projectId}`,
    version: '0.0.0-empty',
    publicationName: record.publicationTitle,
    issueLineageCount: 0,
    pageDimensionsMm: null,
    globalTokens: {
      fontFamilies: [],
      primaryBodySizePt: null,
      primaryLeadingPt: null,
      swatches: [],
      columnGrid:
        'Henüz ölçülmedi — gerçek .idml arşivi içe aktarıldığında ve Faz B Tasarım DNA analizi çalıştırıldığında oluşturulur.',
    },
    rules: [],
    archetypes: [],
    isSampleData: false,
  };

  const initialPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: `plan-${projectId}-01`,
    projectId,
    publicationId: `pub-${projectId}`,
    issueTitle: normalizeBoundedDisplayText(`${record.publicationTitle} — Yeni Sayı Taslağı`, ISSUE_TITLE_MAX_LENGTH),
    issueNumber: '1',
    version: 1,
    updatedAt: now,
    status: 'proposed',
    targetPageBudget: 48,
    articles: [],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
  };

  return { record, emptyCleanProfile, initialPlan };
}

export function buildDemoSeedPlan(
  demoProjectId: string,
  now: string,
  art1: StructuredArticle,
  art2: StructuredArticle,
  idmlFile1: UploadedFileRecord | undefined,
): VersionedIssuePlan {
  const archetypes = getSampleArchetypes();
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-demo-01',
    projectId: demoProjectId,
    publicationId: 'pub-demo-mizan',
    issueTitle: 'Sayı 49 — Kıyı, Beton ve Tipografik Bellek (ÖRNEK VERİ)',
    issueNumber: '49',
    version: 1,
    updatedAt: now,
    status: 'proposed',
    targetPageBudget: 64,
    articles: [
      {
        articleId: art1.articleId,
        position: 1,
        sectionLabel: 'Mimari Dosya',
        archetypeCandidates: ['sample-essay-two-col'],
        estimatedPages: estimateHeuristicPageRange(art1, archetypes[1]),
        targetIssueFileId: idmlFile1?.fileId ?? null,
        targetStoryId: 'u320',
        bindingStatus: 'inferred',
        locked: false,
        reviewRequired: true,
        notes: 'Örnek veri — u320 aktif gövde öyküsüne aday eşleştirme.',
      },
      {
        articleId: art2.articleId,
        position: 2,
        sectionLabel: 'Matbaa Tarihi Söyleşisi',
        archetypeCandidates: ['sample-interview-opener', 'sample-dossier-table-spread'],
        estimatedPages: estimateHeuristicPageRange(art2, archetypes[0]),
        targetIssueFileId: idmlFile1?.fileId ?? null,
        targetStoryId: 'u310',
        bindingStatus: 'inferred',
        locked: false,
        reviewRequired: true,
        notes: 'Tablo ve dipnot içerdiği için tasarımcı incelemesi zorunludur.',
      },
    ],
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    isSampleData: true,
  };
}
