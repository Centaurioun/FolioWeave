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
} from 'node:fs';
import {
  DesignProfile,
  ProjectRecord,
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

export function validateIncomingSourceFile(
  originalName: string,
  buffer: Buffer,
): { sanitizedName: string; lower: string } {
  const sanitizedName = sanitizeFilename(originalName);
  const lower = sanitizedName.toLowerCase();
  if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
    );
  }
  if (lower.endsWith('.pdf') && (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-')) {
    throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
  }
  if (lower.endsWith('.png') && (buffer.length < PNG_MAGIC.length || !buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC))) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
  }
  if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && (buffer.length < JPEG_MAGIC.length || !buffer.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC))) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
  }
  return { sanitizedName, lower };
}

export function requireExistingPrivateDirectory(directory: string, label: string): void {
  let metadata;
  try {
    metadata = lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkspaceNotInitializedError(
        `WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (${label} is missing); start the application once before launching MCP.`,
      );
    }
    throw error;
  }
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

export function loadPersistedWorkspaceFromDisk(
  blobsDir: string,
  manifestPath: string,
  maxManifestBytes: number,
  validateBlobsDirBeforeReading?: () => void,
): { validated: ValidatedPersistedWorkspace; loadedBuffers: Map<string, Buffer> } {
  const manifestStat = lstatSync(manifestPath);
  if (
    !manifestStat.isFile() ||
    manifestStat.isSymbolicLink() ||
    manifestStat.nlink !== 1 ||
    (manifestStat.mode & 0o077) !== 0
  ) {
    throw new Error('Unsafe persisted project manifest');
  }
  if (manifestStat.size > maxManifestBytes) {
    throw new Error('Persisted project manifest exceeds the supported size limit');
  }
  const manifestFd = openSync(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let manifestBytes: string;
  try {
    manifestBytes = readFileSync(manifestFd, 'utf8');
  } finally {
    closeSync(manifestFd);
  }
  const validated = parseAndValidatePersistedWorkspace(manifestBytes);
  validateBlobsDirBeforeReading?.();
  const loadedBuffers = new Map<string, Buffer>();
  for (const file of validated.workspace.files) {
    if (!isSourceBlobRequired(file.status)) {
      continue;
    }
    const blobPath = path.join(blobsDir, projectSourceBlobFileName(file.fileId));
    const blobFd = openSync(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try {
      const st = fstatSync(blobFd);
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
        throw new Error('Unsafe persisted source file');
      }
      bytes = readFileSync(blobFd);
    } finally {
      closeSync(blobFd);
    }
    if (
      bytes.length !== file.sizeBytes ||
      crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256
    ) {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
    loadedBuffers.set(file.fileId, bytes);
  }
  return { validated, loadedBuffers };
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

  let activeBytes = 0;
  let retainedLegacyBytes = 0;
  let retainedLegacyBlobCount = 0;
  let unreferencedBytes = 0;
  let unreferencedBlobCount = 0;
  let unreliableReason: SourceStorageAccountingUnreliableReason | null = null;
  const recordUnreliable = (reason: SourceStorageAccountingUnreliableReason) => {
    if (unreliableReason === null) unreliableReason = reason;
  };

  const seenActiveIds = new Set<string>();
  const seenInodes = new Set<string>();

  for (const entryName of entries) {
    const entryPath = path.join(blobsDir, entryName);
    let st;
    try {
      st = lstatSync(entryPath);
    } catch {
      recordUnreliable('SOURCE_STORAGE_ENTRY_STAT_FAILED');
      continue;
    }

    if (st.isSymbolicLink()) {
      recordUnreliable('UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE');
      continue;
    }
    if (!st.isFile()) {
      recordUnreliable('UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE');
      continue;
    }
    if (!entryName.endsWith('.blob')) {
      recordUnreliable('UNEXPECTED_NON_BLOB_ENTRY_IN_SOURCE_STORAGE');
      continue;
    }
    if (st.nlink !== 1) {
      recordUnreliable('HARD_LINKED_SOURCE_BLOB_DETECTED');
      continue;
    }
    if (!Number.isSafeInteger(st.size) || st.size < 0) {
      recordUnreliable('INVALID_SOURCE_BLOB_SIZE_METADATA');
      continue;
    }
    if (st.ino !== 0) {
      const inodeKey = `${st.dev}:${st.ino}`;
      if (seenInodes.has(inodeKey)) {
        recordUnreliable('DUPLICATE_INODE_SOURCE_BLOB_DETECTED');
        continue;
      }
      seenInodes.add(inodeKey);
    }

    const stem = entryName.slice(0, -'.blob'.length);
    const activeBuffer = fileBuffers.get(stem);
    if (activeBuffer !== undefined) {
      const manifestRecord = files.get(stem);
      if (
        st.size !== activeBuffer.byteLength ||
        (manifestRecord !== undefined && st.size !== manifestRecord.sizeBytes)
      ) {
        recordUnreliable('ACTIVE_BLOB_METADATA_INCONSISTENCY');
      }
      activeBytes += st.size;
      seenActiveIds.add(stem);
      continue;
    }

    const manifestRecord = files.get(stem);
    if (manifestRecord !== undefined) {
      if (!isSourceBlobRequired(manifestRecord.status)) {
        retainedLegacyBytes += st.size;
        retainedLegacyBlobCount += 1;
        if (st.size !== manifestRecord.sizeBytes) {
          recordUnreliable('RETAINED_LEGACY_BLOB_SIZE_MISMATCH');
        }
      } else {
        unreferencedBytes += st.size;
        unreferencedBlobCount += 1;
        recordUnreliable('MANIFEST_ACTIVE_BLOB_STATE_MISMATCH');
      }
      continue;
    }

    unreferencedBytes += st.size;
    unreferencedBlobCount += 1;
  }

  if (seenActiveIds.size !== fileBuffers.size) {
    recordUnreliable('ACTIVE_BLOB_MISSING_ON_DISK');
  }

  const total = activeBytes + retainedLegacyBytes + unreferencedBytes;
  if (
    !Number.isSafeInteger(activeBytes) ||
    !Number.isSafeInteger(retainedLegacyBytes) ||
    !Number.isSafeInteger(unreferencedBytes) ||
    !Number.isSafeInteger(total)
  ) {
    recordUnreliable('STORAGE_ACCOUNTING_OVERFLOW');
  }

  return {
    activeBlobBytes: activeBytes,
    retainedLegacyBlobBytes: retainedLegacyBytes,
    retainedLegacyBlobCount,
    unreferencedBlobBytes: unreferencedBytes,
    unreferencedBlobCount,
    accountingReliable: unreliableReason === null,
    accountingUnreliableReason: unreliableReason,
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
  const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
  const initialPlanId = `plan-${projectId}-01`;
  const now = new Date().toISOString();
  const record: ProjectRecord = {
    projectId,
    name: input.name.trim(),
    publicationTitle: input.publicationTitle.trim(),
    issnOrCode: input.issnOrCode?.trim() || undefined,
    createdAt: now,
    isSampleData: false,
    activeIssuePlanId: initialPlanId,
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
    issueTitle: `${record.publicationTitle} — Yeni Sayı Taslağı`,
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
