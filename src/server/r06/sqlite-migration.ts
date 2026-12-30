import crypto from 'node:crypto';
import path from 'node:path';
import {
  constants as fsConstants,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  IssuePlanTransitionAuditRecordSchema,
  ProjectRecordSchema,
  SCHEMA_VERSION,
  UploadedFileRecordSchema,
  VersionedIssuePlanSchema,
  type IdmlInspectionReport,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import { estimateHeuristicPageRange } from '../../../packages/issue-planner/src/index.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  getSampleArchetypes,
  getSampleDesignProfile,
} from '../../../packages/fixtures/src/index.ts';
import { type LocalArtifactStore } from '../artifact-store.ts';
import {
  PersistedProjectDesignDnaStateSchema,
  validatePersistedProjectDesignDnaState,
} from '../design-dna-state.ts';
import {
  isSourceBlobRequired,
  parseAndValidatePersistedWorkspace,
  projectSourceBlobFileName,
  type PersistedWorkspace,
} from '../project-store-contract.ts';
import {
  LEGACY_MANIFEST_FILENAME,
  LEGACY_SOURCES_DIR,
  MAX_WORKSPACE_MANIFEST_BYTES,
  SAFE_ARTIFACT_ID,
  SHA256_HEX,
  SOURCE_FILE_ID,
  WORKSPACE_SCHEMA_SQL,
  WORKSPACE_SCHEMA_VERSION,
  fsyncDirectorySync,
  type DbRow,
  type PreparedStatements,
} from './sqlite-schema.ts';

export function validatePersistedMetadataOnStartup(
  db: DatabaseSync,
  stmts: PreparedStatements,
  maxManifestBytes: number,
  getPersistedMetadataBytes: () => number,
): void {
  const projectRows = stmts.listProjects.all() as DbRow[];
  const projectIds = new Set<string>();
  const projectsById = new Map<string, ProjectRecord>();
  for (const row of projectRows) {
    const project = ProjectRecordSchema.parse(JSON.parse(String(row.record_json)));
    if (project.projectId !== String(row.project_id)) {
      throw new Error('Persisted project identity mismatch');
    }
    projectIds.add(project.projectId);
    projectsById.set(project.projectId, project);
  }

  if (getPersistedMetadataBytes() > maxManifestBytes) {
    throw new Error('Persisted project manifest exceeds the supported size limit');
  }

  const fileRows = stmts.listAllFiles.all() as DbRow[];
  const fileProjectById = new Map<string, string>();
  for (const row of fileRows) {
    const fileId = String(row.file_id);
    const projectId = String(row.project_id);
    const artifactId = row.artifact_id === null || row.artifact_id === undefined ? null : String(row.artifact_id);
    const sha256 = String(row.sha256);
    const sizeBytes = Number(row.size_bytes);
    const parsed = UploadedFileRecordSchema.parse(JSON.parse(String(row.record_json)));
    const isInactive = parsed.status === 'rejected' || parsed.status === 'unsupported';
    if (
      !SOURCE_FILE_ID.test(fileId) ||
      !projectIds.has(projectId) ||
      (artifactId !== null ? !SAFE_ARTIFACT_ID.test(artifactId) : !isInactive) ||
      !SHA256_HEX.test(sha256) ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0
    ) {
      throw new Error('Persisted source file identity or project reference is invalid');
    }
    if (
      parsed.fileId !== fileId ||
      parsed.projectId !== projectId ||
      parsed.sha256 !== sha256 ||
      parsed.sizeBytes !== sizeBytes
    ) {
      throw new Error('Persisted source file metadata mismatch');
    }
    fileProjectById.set(fileId, projectId);
  }

  const articleRows = db.prepare('SELECT article_id, source_file_id FROM articles').all() as DbRow[];
  const articleProjectById = new Map<string, string>();
  for (const row of articleRows) {
    const sourceProject = fileProjectById.get(String(row.source_file_id));
    if (!sourceProject) {
      throw new Error('Persisted DOCX article reference is invalid');
    }
    articleProjectById.set(String(row.article_id), sourceProject);
  }

  const planRows = db.prepare('SELECT plan_id, project_id, plan_json FROM issue_plans').all() as DbRow[];
  const planProjectById = new Map<string, string>();
  for (const row of planRows) {
    const plan = VersionedIssuePlanSchema.parse(JSON.parse(String(row.plan_json)));
    if (plan.planId !== String(row.plan_id) || plan.projectId !== String(row.project_id) || !projectIds.has(plan.projectId)) {
      throw new Error('Persisted issue plan reference is invalid');
    }
    planProjectById.set(plan.planId, plan.projectId);
    for (const item of plan.articles) {
      if (articleProjectById.get(item.articleId) !== plan.projectId) {
        throw new Error('Persisted issue plan contains a foreign or missing article');
      }
      if (item.targetIssueFileId && fileProjectById.get(item.targetIssueFileId) !== plan.projectId) {
        throw new Error('Persisted issue plan contains a foreign layout target');
      }
    }
  }

  const hasIssuePlanTransitionsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'issue_plan_transitions'").get(),
  );
  if (hasIssuePlanTransitionsTable) {
    const transitionRows = db.prepare(
      'SELECT transition_id, plan_id, project_id, record_json FROM issue_plan_transitions',
    ).all() as DbRow[];
    for (const row of transitionRows) {
      const transition = IssuePlanTransitionAuditRecordSchema.parse(JSON.parse(String(row.record_json)));
      if (
        transition.transitionId !== String(row.transition_id) ||
        transition.planId !== String(row.plan_id) ||
        transition.projectId !== String(row.project_id) ||
        !projectIds.has(transition.projectId) ||
        planProjectById.get(transition.planId) !== transition.projectId
      ) {
        throw new Error('Persisted issue plan transition reference is invalid');
      }
    }
  }

  const hasDesignDnaTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'design_dna_states'").get(),
  );
  if (hasDesignDnaTable) {
    const designDnaRows = db.prepare('SELECT project_id, state_json FROM design_dna_states').all() as DbRow[];
    const seenDesignDnaProjectIds = new Set<string>();
    for (const row of designDnaRows) {
      const id = String(row.project_id);
      if (seenDesignDnaProjectIds.has(id)) {
        throw new Error(`Persisted Design DNA state contains duplicate project key: ${id}`);
      }
      const ownerProject = projectsById.get(id);
      if (!ownerProject) {
        throw new Error('Persisted Design DNA state project reference is invalid');
      }
      seenDesignDnaProjectIds.add(id);
      const state = PersistedProjectDesignDnaStateSchema.parse(JSON.parse(String(row.state_json)));
      const ownedIdmlReports = (stmts.listIdmlReportsByProject.all(id) as DbRow[]).map(
        (reportRow) => JSON.parse(String(reportRow.report_json)) as IdmlInspectionReport,
      );
      validatePersistedProjectDesignDnaState({
        projectId: ownerProject.projectId,
        publicationName: ownerProject.publicationTitle,
        isSampleData: ownerProject.isSampleData,
        ownedIdmlReports,
        state,
      });
    }
  }
}

export function populateDatabaseFromLegacyWorkspace(
  db: DatabaseSync,
  parsed: PersistedWorkspace,
  artifactIdsByFileId: ReadonlyMap<string, string | null>,
): void {
  db.exec(WORKSPACE_SCHEMA_SQL);
  db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(WORKSPACE_SCHEMA_VERSION);
  const insertProject = db.prepare('INSERT INTO projects(project_id, created_at, record_json) VALUES (?, ?, ?)');
  for (const project of parsed.projects) {
    insertProject.run(project.projectId, project.createdAt, JSON.stringify(project));
  }
  const insertFile = db.prepare(
    'INSERT INTO files(file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const file of parsed.files) {
    insertFile.run(
      file.fileId,
      file.projectId,
      artifactIdsByFileId.get(file.fileId) ?? null,
      file.sha256,
      file.sizeBytes,
      file.kind,
      JSON.stringify(file),
    );
  }
  const insertReport = db.prepare('INSERT INTO idml_reports(file_id, sha256, report_json) VALUES (?, ?, ?)');
  for (const [id, report] of parsed.idmlReports) {
    insertReport.run(id, report.sha256, JSON.stringify(report));
  }
  const insertArticle = db.prepare(
    'INSERT INTO articles(article_id, source_file_id, source_sha256, article_json) VALUES (?, ?, ?, ?)',
  );
  for (const [id, article] of parsed.articles) {
    insertArticle.run(id, article.sourceFileId, article.sourceSha256, JSON.stringify(article));
  }
  const insertPlan = db.prepare(
    'INSERT INTO issue_plans(plan_id, project_id, version, plan_json) VALUES (?, ?, ?, ?)',
  );
  for (const [id, plan] of parsed.issuePlans) {
    insertPlan.run(id, plan.projectId, plan.version, JSON.stringify(plan));
  }
  const insertPlanTransition = db.prepare(
    'INSERT INTO issue_plan_transitions(transition_id, plan_id, project_id, record_json) VALUES (?, ?, ?, ?)',
  );
  for (const transition of parsed.issuePlanTransitions ?? []) {
    insertPlanTransition.run(
      transition.transitionId,
      transition.planId,
      transition.projectId,
      JSON.stringify(transition),
    );
  }
  const insertProfile = db.prepare('INSERT INTO design_profiles(project_id, profile_json) VALUES (?, ?)');
  for (const [id, profile] of parsed.designProfiles) {
    insertProfile.run(id, JSON.stringify(profile));
  }
  const insertComposition = db.prepare(
    'INSERT INTO issue_compositions(composition_id, project_id, job_id, request_digest, record_json) VALUES (?, ?, ?, ?, ?)',
  );
  for (const [id, composition] of parsed.issueCompositions) {
    insertComposition.run(id, composition.projectId, composition.jobId, composition.requestDigest, JSON.stringify(composition));
  }
  const insertDesignDna = db.prepare(
    'INSERT INTO design_dna_states(project_id, state_json) VALUES (?, ?)',
  );
  for (const [id, state] of parsed.designDnaStates ?? []) {
    insertDesignDna.run(id, JSON.stringify(state));
  }
}

export function verifyLegacyWorkspaceDryRun(projectRoot: string, maxManifestBytes = MAX_WORKSPACE_MANIFEST_BYTES): void {
  const legacyManifestPath = path.join(projectRoot, LEGACY_MANIFEST_FILENAME);
  const manifestStat = lstatSync(legacyManifestPath);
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
  const manifestFd = openSync(legacyManifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let manifestBytes: string;
  try {
    manifestBytes = readFileSync(manifestFd, 'utf8');
  } finally {
    closeSync(manifestFd);
  }
  const validated = parseAndValidatePersistedWorkspace(manifestBytes);
  const parsed: PersistedWorkspace = validated.workspace;

  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    populateDatabaseFromLegacyWorkspace(db, parsed, new Map());
  } finally {
    db.close();
  }
}

export async function migrateLegacyWorkspace(options: {
  dataRoot: string;
  legacyManifestPath: string;
  dbPath: string;
  maxManifestBytes: number;
  ensureArtifactStoreLoaded: () => Promise<LocalArtifactStore>;
}): Promise<void> {
  const { dataRoot, legacyManifestPath, dbPath, maxManifestBytes, ensureArtifactStoreLoaded } = options;
  const manifestStat = lstatSync(legacyManifestPath);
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
  const manifestFd = openSync(legacyManifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let manifestBytes: string;
  try {
    manifestBytes = readFileSync(manifestFd, 'utf8');
  } finally {
    closeSync(manifestFd);
  }
  const validated = parseAndValidatePersistedWorkspace(manifestBytes);
  const parsed: PersistedWorkspace = validated.workspace;

  const blobsDir = path.join(dataRoot, LEGACY_SOURCES_DIR);
  const activeLegacyFiles = parsed.files.filter(
    (file) => isSourceBlobRequired(file.status),
  );
  if (activeLegacyFiles.length > 0) {
    const blobDirStat = lstatSync(blobsDir);
    if (!blobDirStat.isDirectory() || blobDirStat.isSymbolicLink() || (blobDirStat.mode & 0o077) !== 0) {
      throw new Error('Unsafe project source storage directory');
    }
  }

  const artifactStore = await ensureArtifactStoreLoaded();
  const artifactIdsByFileId = new Map<string, string | null>();
  for (const file of parsed.files) {
    if (!isSourceBlobRequired(file.status)) {
      artifactIdsByFileId.set(file.fileId, null);
      continue;
    }
    const blobPath = path.join(blobsDir, projectSourceBlobFileName(file.fileId));
    const blobStat = lstatSync(blobPath);
    if (!blobStat.isFile() || blobStat.isSymbolicLink() || blobStat.nlink !== 1 || (blobStat.mode & 0o077) !== 0) {
      throw new Error('Unsafe persisted source file');
    }
    const blobFd = openSync(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let actualSha256: string;
    let actualSize = 0;
    try {
      const opened = fstatSync(blobFd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== blobStat.dev || opened.ino !== blobStat.ino) {
        throw new Error('Unsafe persisted source file');
      }
      const hasher = crypto.createHash('sha256');
      const chunk = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const bytesRead = readSync(blobFd, chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        hasher.update(chunk.subarray(0, bytesRead));
        actualSize += bytesRead;
      }
      actualSha256 = hasher.digest('hex');
    } finally {
      closeSync(blobFd);
    }
    if (actualSize !== file.sizeBytes || actualSha256 !== file.sha256) {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
    let artifact = artifactStore.findSourceBySha256Sync(file.projectId, file.sha256);
    if (!artifact) {
      artifact = await artifactStore.putSource({ projectId: file.projectId, sourceFilePath: blobPath });
    }
    if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
      throw new Error(`Migrated source artifact integrity check failed: ${file.fileId}`);
    }
    artifactIdsByFileId.set(file.fileId, artifact.artifactId);
  }

  const tempDbPath = path.join(dataRoot, `.workspace-migrate-${crypto.randomUUID()}.sqlite`);
  const tempFd = openSync(
    tempDbPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  closeSync(tempFd);
  chmodSync(tempDbPath, 0o600);

  let tempDb: DatabaseSync | null = null;
  try {
    tempDb = new DatabaseSync(tempDbPath);
    tempDb.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA journal_mode = WAL;');
    tempDb.exec('BEGIN IMMEDIATE;');
    try {
      populateDatabaseFromLegacyWorkspace(tempDb, parsed, artifactIdsByFileId);
      tempDb.exec('COMMIT;');
    } catch (error) {
      try { tempDb.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw error;
    }
    tempDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    tempDb.close();
    tempDb = null;

    try { if (existsSync(`${tempDbPath}-wal`)) unlinkSync(`${tempDbPath}-wal`); } catch { /* ignore */ }
    try { if (existsSync(`${tempDbPath}-shm`)) unlinkSync(`${tempDbPath}-shm`); } catch { /* ignore */ }
    chmodSync(tempDbPath, 0o600);
    renameSync(tempDbPath, dbPath);
    fsyncDirectorySync(dataRoot);
  } catch (error) {
    if (tempDb) {
      try { tempDb.close(); } catch { /* ignore */ }
    }
    try { if (existsSync(tempDbPath)) unlinkSync(tempDbPath); } catch { /* ignore */ }
    try { if (existsSync(`${tempDbPath}-wal`)) unlinkSync(`${tempDbPath}-wal`); } catch { /* ignore */ }
    try { if (existsSync(`${tempDbPath}-shm`)) unlinkSync(`${tempDbPath}-shm`); } catch { /* ignore */ }
    throw error;
  }

  try { unlinkSync(legacyManifestPath); } catch { /* best-effort */ }
  if (existsSync(blobsDir)) {
    try {
      for (const name of readdirSync(blobsDir)) {
        if (name.endsWith('.blob')) {
          unlinkSync(path.join(blobsDir, name));
        }
      }
      rmSync(blobsDir, { recursive: true, force: true });
    } catch { /* best-effort */ }
  }
  fsyncDirectorySync(dataRoot);
}

export async function seedDemoWorkspace(options: {
  runWriteTransaction: <T>(fn: () => T) => T;
  requireStatements: () => PreparedStatements;
  ingestBufferInternal: (
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean,
  ) => Promise<{ file: UploadedFileRecord; article?: StructuredArticle }>;
}): Promise<void> {
  const { runWriteTransaction, requireStatements, ingestBufferInternal } = options;
  const demoProjectId = 'project-demo-mizan';
  const now = new Date().toISOString();
  const demoProject: ProjectRecord = {
    projectId: demoProjectId,
    name: 'Mizan & Bellek — Sayı 49 Hazırlık (ÖRNEK VERİ)',
    publicationTitle: 'Mizan & Bellek Mimarlık ve Kültür Dergisi',
    issnOrCode: 'ISSN 2791-402X (DEMO)',
    createdAt: now,
    isSampleData: true,
  };
  const sampleProfile = getSampleDesignProfile();
  runWriteTransaction(() => {
    const stmts = requireStatements();
    stmts.insertProject.run(demoProject.projectId, demoProject.createdAt, JSON.stringify(demoProject));
    stmts.upsertDesignProfile.run(demoProject.projectId, JSON.stringify(sampleProfile));
  });

  const idmlBuf1 = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const resIdml1 = await ingestBufferInternal(demoProjectId, 'sayi48_forma02_yetim_oykulu.idml', idmlBuf1, true);

  const idmlBuf2 = await buildSyntheticIdmlBuffer('threaded-story');
  await ingestBufferInternal(demoProjectId, 'sayi47_forma03_zincirli_akis.idml', idmlBuf2, true);

  const docxBuf1 = await buildSyntheticDocxBuffer('simple-article');
  const resDocx1 = await ingestBufferInternal(demoProjectId, 'makale01_anadolu_brutalizm.docx', docxBuf1, true);

  const docxBuf2 = await buildSyntheticDocxBuffer('complex-article');
  const resDocx2 = await ingestBufferInternal(demoProjectId, 'makale02_kursun_hurufat_soylesi.docx', docxBuf2, true);

  const pdfBuf = buildSampleSourceProofPdfBuffer();
  await ingestBufferInternal(demoProjectId, 'sayi48_s24_25_kaynak_prova.pdf', pdfBuf, true);

  const archetypes = getSampleArchetypes();
  const art1 = resDocx1.article!;
  const art2 = resDocx2.article!;

  const demoPlan: VersionedIssuePlan = {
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
        targetIssueFileId: resIdml1.file.fileId,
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
        targetIssueFileId: resIdml1.file.fileId,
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

  runWriteTransaction(() => {
    requireStatements().upsertIssuePlan.run(
      demoPlan.planId,
      demoPlan.projectId,
      demoPlan.version,
      JSON.stringify(demoPlan),
    );
  });
}
