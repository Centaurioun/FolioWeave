import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  DesignProfileSchema,
  IdmlInspectionReportSchema,
  IssueCompositionRecordSchema,
  IssuePlanTransitionAuditRecordSchema,
  NativeArtifactMetadataSchema,
  ProjectRecordSchema,
  StructuredArticleSchema,
  UploadedFileRecordSchema,
  VersionedIssuePlanSchema,
  type IssuePlanTransitionAuditRecord,
  type NativeArtifactMetadata,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../../../packages/contracts/src/index.ts';
import {
  PersistedProjectDesignDnaStateSchema,
  validatePersistedProjectDesignDnaState,
  type PersistedProjectDesignDnaState,
} from '../design-dna-state.ts';
import {
  PROJECT_SOURCE_FILE_ID,
  isSourceBlobRequired,
} from '../project-store-contract.ts';
import { exists } from './backup-fs.ts';
import type {
  RepositoryDryRunResult,
  VerifiedFileDigest,
  VerifyProjectStoreOptions,
  VerifyProjectStoreResult,
} from '../backup-verifier.ts';

const WORKSPACE = 'workspace-v1.json';
const WORKSPACE_DB = 'workspace-v1.sqlite';
const EMBEDDED_ARTIFACTS = 'artifacts-v1';
const ARTIFACT_MANIFEST = 'artifact-manifest-v1.json';
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;
const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  return kind === 'source' || kind === 'derivative' || kind === 'report';
}

export interface SqliteProjectVerifierDeps {
  maxManifestBytes: number;
  ownedByCurrentUser: (uid: number) => boolean;
  pathExists: (filePath: string) => Promise<boolean>;
  requirePrivateDirectory: (directory: string, label: string) => Promise<string>;
  readPrivateManifestFile: (filePath: string, maxBytes: number, label: string) => Promise<Buffer>;
  streamHashPrivateFile: (filePath: string, maxFileBytes: number, label: string) => Promise<VerifiedFileDigest>;
  verifyPrivateBlobDigest: (params: {
    blobPath: string;
    expectedSizeBytes: number;
    expectedSha256: string;
    digestKey: string;
    verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
    maxFileBytes: number;
    label: string;
    onFileHashed?: (relativePath: string) => void;
  }) => Promise<boolean>;
  runReadOnlyRepositoryDryRun: (params: {
    projectRoot: string;
    totalBlobBytes: number;
    enabled: boolean;
    sourceBytesDirectoryAvailable: boolean;
    maxDryRunBlobBytes?: number;
    onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
  }) => Promise<RepositoryDryRunResult>;
}

export async function executeRepositoryDryRun(projectRoot: string): Promise<void> {
  const { ProjectRepository } = await import('../repository.ts');
  const hasSqlite = await exists(join(projectRoot, WORKSPACE_DB));
  if (!hasSqlite && (await exists(join(projectRoot, WORKSPACE)))) {
    ProjectRepository.verifyLegacyWorkspaceDryRun(projectRoot);
    return;
  }
  const dryRunRepository = new ProjectRepository(projectRoot, undefined, { accessMode: 'read-only' });
  try {
    await dryRunRepository.ensureInitialized();
  } finally {
    dryRunRepository.close();
  }
}

export function assertExternalArtifactRefsMatch(
  refs: readonly { file: UploadedFileRecord; artifactId: string }[],
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>,
): void {
  for (const ref of refs) {
    const source = sourceArtifacts.get(ref.artifactId);
    const sameProject = source !== undefined && source.projectId === ref.file.projectId;
    const sameDigest = source !== undefined && source.sizeBytes === ref.file.sizeBytes && source.sha256 === ref.file.sha256;
    if (!sameProject || !sameDigest) {
      throw new Error(`Persisted source integrity check failed: ${ref.file.fileId}`);
    }
  }
}

async function verifyEmbeddedArtifactStore(
  artifactRoot: string,
  digestPrefix: string,
  options: {
    verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
    maxFileBytes: number;
    onFileHashed?: (relativePath: string) => void;
  },
  deps: SqliteProjectVerifierDeps,
): Promise<Map<string, NativeArtifactMetadata>> {
  const root = await deps.requirePrivateDirectory(artifactRoot, 'project artifacts directory');
  const manifestPath = join(root, ARTIFACT_MANIFEST);
  const manifestBytes = await deps.readPrivateManifestFile(manifestPath, deps.maxManifestBytes, 'project artifact manifest');
  const manifestKey = `${digestPrefix}${ARTIFACT_MANIFEST}`;
  const preVerifiedManifest = options.verifiedDigests?.get(manifestKey);
  if (preVerifiedManifest !== undefined) {
    const actualSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    options.onFileHashed?.(manifestKey);
    if (manifestBytes.length !== preVerifiedManifest.sizeBytes || actualSha256 !== preVerifiedManifest.sha256) {
      throw new Error('Artifact backup manifest integrity check failed');
    }
  } else {
    options.onFileHashed?.(manifestKey);
  }

  let artifactRecords: NativeArtifactMetadata[];
  try {
    const raw = JSON.parse(manifestBytes.toString('utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
    const record = raw as Record<string, unknown>;
    const keys = Object.keys(record);
    if (record.schemaVersion !== 1 || !Array.isArray(record.artifacts) || keys.some((key) => key !== 'schemaVersion' && key !== 'artifacts')) {
      throw new Error();
    }
    artifactRecords = record.artifacts.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error();
      return NativeArtifactMetadataSchema.parse(item);
    });
  } catch {
    throw new Error('Artifact backup manifest is invalid');
  }

  const artifactsById = new Map<string, NativeArtifactMetadata>();
  const artifactsByKind = new Map<ArtifactKind, Map<string, NativeArtifactMetadata>>([
    ['source', new Map()],
    ['derivative', new Map()],
    ['report', new Map()],
  ]);
  for (const entry of artifactRecords) {
    if (!SAFE_ARTIFACT_ID.test(entry.artifactId) || !isSupportedArtifactKind(entry.kind) || artifactsById.has(entry.artifactId)) {
      throw new Error('Artifact backup manifest is invalid');
    }
    artifactsById.set(entry.artifactId, entry);
    artifactsByKind.get(entry.kind)!.set(entry.artifactId, entry);
  }

  const objectsRoot = join(root, 'objects');
  if (await deps.pathExists(objectsRoot)) {
    await deps.requirePrivateDirectory(objectsRoot, 'project artifact objects directory');
    for (const kind of ARTIFACT_KINDS) {
      const kindDir = join(objectsRoot, kind);
      const expected = artifactsByKind.get(kind)!;
      if (!(await deps.pathExists(kindDir))) {
        if (expected.size > 0) {
          throw new Error('Project backup is incomplete or contains untracked source bytes');
        }
        continue;
      }
      await deps.requirePrivateDirectory(kindDir, `project artifact ${kind} directory`);
      const names = await readdir(kindDir);
      if (names.length !== expected.size) {
        throw new Error('Project backup is incomplete or contains untracked source bytes');
      }
      for (const name of names) {
        const match = ARTIFACT_BLOB_NAME.exec(name);
        if (!match || !expected.has(match[1]!)) {
          throw new Error('Project backup is incomplete or contains untracked source bytes');
        }
      }
    }
  } else if (artifactsById.size > 0) {
    throw new Error('Project backup is incomplete or contains untracked source bytes');
  }

  for (const artifact of artifactsById.values()) {
    const relPath = `${digestPrefix}objects/${artifact.kind}/${artifact.artifactId}.blob`;
    const blobPath = join(objectsRoot, artifact.kind, `${artifact.artifactId}.blob`);
    let valid: boolean;
    try {
      valid = await deps.verifyPrivateBlobDigest({
        blobPath,
        expectedSizeBytes: artifact.sizeBytes,
        expectedSha256: artifact.sha256,
        digestKey: relPath,
        verifiedDigests: options.verifiedDigests,
        maxFileBytes: options.maxFileBytes,
        label: relPath,
        onFileHashed: options.onFileHashed,
      });
    } catch {
      throw new Error(`Persisted source integrity check failed: ${artifact.artifactId}`);
    }
    if (!valid) {
      throw new Error(`Persisted source integrity check failed: ${artifact.artifactId}`);
    }
  }

  return artifactsById;
}

export async function verifySqliteProjectStore(
  root: string,
  dbPath: string,
  options: VerifyProjectStoreOptions,
  deps: SqliteProjectVerifierDeps,
): Promise<VerifyProjectStoreResult> {
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024 * 1024;
  const digestPrefix = options.digestKeyPrefix ?? '';
  const dbDigestKey = `${digestPrefix}${WORKSPACE_DB}`;

  const actualDb = await deps.streamHashPrivateFile(dbPath, maxFileBytes, 'workspace database');
  const preVerifiedDb = options.verifiedDigests?.get(dbDigestKey);
  if (preVerifiedDb !== undefined) {
    if (actualDb.sizeBytes !== preVerifiedDb.sizeBytes || actualDb.sha256 !== preVerifiedDb.sha256) {
      throw new Error('Persisted workspace manifest integrity check failed');
    }
  }

  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const walExists = await deps.pathExists(walPath);
  const shmExists = await deps.pathExists(shmPath);
  if (options.verifiedDigests !== undefined && (walExists || shmExists)) {
    throw new Error('Persisted workspace database contains unexpected SQLite WAL sidecar files');
  }

  let hasNonEmptyWal = false;
  if (walExists) {
    const walStat = await lstat(walPath);
    if (!walStat.isFile() || walStat.isSymbolicLink() || (walStat.mode & 0o077) !== 0 || !deps.ownedByCurrentUser(walStat.uid)) {
      throw new Error('Unsafe persisted project database');
    }
    hasNonEmptyWal = walStat.size > 0;
  }

  const dbTarget = hasNonEmptyWal ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbTarget, { readOnly: true });
  } catch {
    throw new Error('Invalid project workspace manifest');
  }

  const projectIds = new Set<string>();
  const projectsById = new Map<string, ProjectRecord>();
  const filesById = new Map<string, UploadedFileRecord>();
  const fileArtifactIds = new Map<string, string | null>();
  const idmlReports: Array<[string, ReturnType<typeof IdmlInspectionReportSchema.parse>]> = [];
  const articlesById = new Map<string, StructuredArticle>();
  const issuePlans: Array<[string, ReturnType<typeof VersionedIssuePlanSchema.parse>]> = [];
  const designProfiles: Array<[string, ReturnType<typeof DesignProfileSchema.parse>]> = [];
  const issueCompositions: Array<[string, ReturnType<typeof IssueCompositionRecordSchema.parse>]> = [];
  const issuePlanTransitions: IssuePlanTransitionAuditRecord[] = [];
  const designDnaStates: Array<[string, PersistedProjectDesignDnaState]> = [];

  try {
    let schemaRow: Record<string, unknown> | undefined;
    try {
      schemaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as Record<string, unknown> | undefined;
    } catch {
      throw new Error('Invalid project workspace manifest');
    }
    if (!schemaRow || schemaRow.value !== '1') {
      throw new Error('Invalid project workspace manifest');
    }

    const projectRows = db.prepare('SELECT project_id, record_json FROM projects').all() as Array<Record<string, unknown>>;
    for (const row of projectRows) {
      let project: ProjectRecord;
      try {
        project = ProjectRecordSchema.parse(JSON.parse(String(row.record_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      if (project.projectId !== row.project_id || projectIds.has(project.projectId)) {
        throw new Error('Persisted project manifest contains duplicate project IDs');
      }
      projectIds.add(project.projectId);
      projectsById.set(project.projectId, project);
    }

    const fileRows = db.prepare('SELECT file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json FROM files').all() as Array<Record<string, unknown>>;
    for (const row of fileRows) {
      let file: UploadedFileRecord;
      try {
        file = UploadedFileRecordSchema.parse(JSON.parse(String(row.record_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      const artifactId = row.artifact_id === null || row.artifact_id === undefined ? null : String(row.artifact_id);
      const blobRequired = isSourceBlobRequired(file.status);
      if (
        !PROJECT_SOURCE_FILE_ID.test(file.fileId) ||
        (artifactId !== null ? !SAFE_ARTIFACT_ID.test(artifactId) : blobRequired) ||
        file.fileId !== row.file_id ||
        file.projectId !== row.project_id ||
        file.sha256 !== row.sha256 ||
        file.sizeBytes !== row.size_bytes ||
        file.kind !== row.kind ||
        !projectIds.has(file.projectId) ||
        filesById.has(file.fileId)
      ) {
        throw new Error('Persisted source file identity or project reference is invalid');
      }
      filesById.set(file.fileId, file);
      fileArtifactIds.set(file.fileId, artifactId);
    }

    const reportRows = db.prepare('SELECT file_id, sha256, report_json FROM idml_reports').all() as Array<Record<string, unknown>>;
    for (const row of reportRows) {
      let report: ReturnType<typeof IdmlInspectionReportSchema.parse>;
      try {
        report = IdmlInspectionReportSchema.parse(JSON.parse(String(row.report_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      idmlReports.push([String(row.file_id), report]);
    }

    const articleRows = db.prepare('SELECT article_id, source_file_id, source_sha256, article_json FROM articles').all() as Array<Record<string, unknown>>;
    for (const row of articleRows) {
      let article: StructuredArticle;
      try {
        article = StructuredArticleSchema.parse(JSON.parse(String(row.article_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      const source = filesById.get(article.sourceFileId);
      if (
        String(row.article_id) !== article.articleId ||
        String(row.source_file_id) !== article.sourceFileId ||
        String(row.source_sha256) !== article.sourceSha256 ||
        source?.kind !== 'docx' ||
        source.sha256 !== article.sourceSha256
      ) {
        throw new Error('Persisted DOCX article reference is invalid');
      }
      articlesById.set(article.articleId, article);
    }

    const planRows = db.prepare('SELECT plan_id, project_id, version, plan_json FROM issue_plans').all() as Array<Record<string, unknown>>;
    for (const row of planRows) {
      let plan: ReturnType<typeof VersionedIssuePlanSchema.parse>;
      try {
        plan = VersionedIssuePlanSchema.parse(JSON.parse(String(row.plan_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      issuePlans.push([String(row.plan_id), plan]);
    }

    const profileRows = db.prepare('SELECT project_id, profile_json FROM design_profiles').all() as Array<Record<string, unknown>>;
    for (const row of profileRows) {
      let profile: ReturnType<typeof DesignProfileSchema.parse>;
      try {
        profile = DesignProfileSchema.parse(JSON.parse(String(row.profile_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      designProfiles.push([String(row.project_id), profile]);
    }

    const compRows = db.prepare('SELECT composition_id, project_id, record_json FROM issue_compositions').all() as Array<Record<string, unknown>>;
    for (const row of compRows) {
      let comp: ReturnType<typeof IssueCompositionRecordSchema.parse>;
      try {
        comp = IssueCompositionRecordSchema.parse(JSON.parse(String(row.record_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      issueCompositions.push([String(row.composition_id), comp]);
    }

    const hasTransitionsTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'issue_plan_transitions'").get(),
    );
    if (hasTransitionsTable) {
      const transitionRows = db.prepare('SELECT transition_id, plan_id, project_id, record_json FROM issue_plan_transitions').all() as Array<Record<string, unknown>>;
      for (const row of transitionRows) {
        let transition: IssuePlanTransitionAuditRecord;
        try {
          transition = IssuePlanTransitionAuditRecordSchema.parse(JSON.parse(String(row.record_json)));
        } catch {
          throw new Error('Invalid project workspace manifest');
        }
        if (
          transition.transitionId !== String(row.transition_id) ||
          transition.planId !== String(row.plan_id) ||
          transition.projectId !== String(row.project_id)
        ) {
          throw new Error('Persisted issue plan transition reference is invalid');
        }
        issuePlanTransitions.push(transition);
      }
    }

    const hasDesignDnaTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'design_dna_states'").get(),
    );
    if (hasDesignDnaTable) {
      const dnaRows = db.prepare('SELECT project_id, state_json FROM design_dna_states').all() as Array<Record<string, unknown>>;
      for (const row of dnaRows) {
        let state: PersistedProjectDesignDnaState;
        try {
          state = PersistedProjectDesignDnaStateSchema.parse(JSON.parse(String(row.state_json)));
        } catch {
          throw new Error('Invalid project workspace manifest');
        }
        designDnaStates.push([String(row.project_id), state]);
      }
    }
  } finally {
    db.close();
  }
  options.onFileHashed?.(dbDigestKey);

  for (const [id, value] of idmlReports) {
    const source = filesById.get(id);
    if (id !== value.fileId || source?.kind !== 'idml' || source.sha256 !== value.sha256) {
      throw new Error('Persisted IDML report reference is invalid');
    }
  }

  const issuePlansById = new Map<string, ReturnType<typeof VersionedIssuePlanSchema.parse>>();
  for (const [id, value] of issuePlans) {
    if (id !== value.planId || !projectIds.has(value.projectId)) {
      throw new Error('Persisted issue plan reference is invalid');
    }
    for (const item of value.articles) {
      const article = articlesById.get(item.articleId);
      if (!article || filesById.get(article.sourceFileId)?.projectId !== value.projectId) {
        throw new Error('Persisted issue plan contains a foreign or missing article');
      }
      if (item.targetIssueFileId && filesById.get(item.targetIssueFileId)?.projectId !== value.projectId) {
        throw new Error('Persisted issue plan contains a foreign layout target');
      }
    }
    issuePlansById.set(id, value);
  }

  for (const [id, value] of designProfiles) {
    if (!projectIds.has(id) || value.profileId.length === 0) {
      throw new Error('Persisted design profile reference is invalid');
    }
  }

  for (const [id, value] of issueCompositions) {
    if (id !== value.compositionId || !projectIds.has(value.projectId)) {
      throw new Error('Persisted composition reference is invalid');
    }
  }

  for (const transition of issuePlanTransitions) {
    const plan = issuePlansById.get(transition.planId);
    if (!projectIds.has(transition.projectId) || !plan || plan.projectId !== transition.projectId) {
      throw new Error('Persisted issue plan transition reference is invalid');
    }
  }

  const seenDesignDnaProjectIds = new Set<string>();
  for (const [id, value] of designDnaStates) {
    if (seenDesignDnaProjectIds.has(id)) {
      throw new Error(`Persisted Design DNA state contains duplicate project key: ${id}`);
    }
    const ownerProject = projectsById.get(id);
    if (!ownerProject) {
      throw new Error('Persisted Design DNA state project reference is invalid');
    }
    seenDesignDnaProjectIds.add(id);
    const ownedIdmlReports = idmlReports
      .map(([, report]) => report)
      .filter((report) => filesById.get(report.fileId)?.projectId === id);
    validatePersistedProjectDesignDnaState({
      projectId: ownerProject.projectId,
      publicationName: ownerProject.publicationTitle,
      isSampleData: ownerProject.isSampleData,
      ownedIdmlReports,
      state: value,
    });
  }

  const embeddedArtifactsRoot = join(root, EMBEDDED_ARTIFACTS);
  const embeddedArtifacts = (await deps.pathExists(embeddedArtifactsRoot))
    ? await verifyEmbeddedArtifactStore(embeddedArtifactsRoot, `${digestPrefix}${EMBEDDED_ARTIFACTS}/`, {
        verifiedDigests: options.verifiedDigests,
        maxFileBytes,
        onFileHashed: options.onFileHashed,
      }, deps)
    : new Map<string, NativeArtifactMetadata>();

  const externalArtifactRefs: Array<{ file: UploadedFileRecord; artifactId: string }> = [];
  let verifiedBlobTotalBytes = 0;
  for (const [fileId, file] of filesById) {
    const artifactId = fileArtifactIds.get(fileId) ?? null;
    if (artifactId === null) {
      continue;
    }
    const embedded = embeddedArtifacts.get(artifactId);
    if (embedded) {
      if (embedded.kind !== 'source' || embedded.projectId !== file.projectId || embedded.sizeBytes !== file.sizeBytes || embedded.sha256 !== file.sha256) {
        throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
      }
      verifiedBlobTotalBytes += file.sizeBytes;
    } else if (options.allowExternalArtifacts) {
      externalArtifactRefs.push({ file, artifactId });
      verifiedBlobTotalBytes += file.sizeBytes;
    } else {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
  }

  const dryRun = await deps.runReadOnlyRepositoryDryRun({
    projectRoot: root,
    totalBlobBytes: verifiedBlobTotalBytes,
    enabled: options.dryRunRepositoryLoad ?? false,
    sourceBytesDirectoryAvailable: true,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });

  return { projectIds, filesById, externalArtifactRefs, verifiedBlobTotalBytes, dryRun };
}
