import crypto from 'node:crypto';
import path from 'node:path';
import {
  DesignProfile,
  IdmlInspectionReport,
  IssueCompositionRecord,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  IssuePlanTransitionAuditRecord,
  IssuePlanTransitionAuditRecordSchema,
  LayoutArchetype,
  LegacyIssueCompositionRecordSchema,
  ProjectRecord,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../../packages/contracts/src/index.ts';
import { type LocalArtifactStore } from '../artifact-store.ts';
import {
  type PersistedProjectDesignDnaState,
  type ProjectDesignDnaSummary,
  buildProjectDesignDnaSummary,
} from '../design-dna-state.ts';
import { type DesignStateReadView } from './design-state.ts';
import {
  DEFAULT_MAX_WORKSPACE_STORED_BYTES,
  DEFAULT_MAX_WORKSPACE_STORED_FILES,
  MAX_WORKSPACE_MANIFEST_BYTES,
  canAdvanceComposition,
  sameCompositionIdentity,
  type DbRow,
  type PreparedStatements,
} from './sqlite-schema.ts';

type CompositionV2 = ReturnType<typeof IssueCompositionRecordV2Schema.parse>;

export interface CompositionLookup {
  getProject: (projectId: string) => ProjectRecord | undefined;
  getFile: (fileId: string) => UploadedFileRecord | undefined;
  getArticle: (articleId: string) => StructuredArticle | undefined;
  getIssuePlan: (planId: string) => VersionedIssuePlan | undefined;
  getIssueComposition: (compositionId: string) => IssueCompositionRecord | undefined;
  findCompositionByJobId: (jobId: string) => IssueCompositionRecord | undefined;
  findCompositionByRequestDigest: (projectId: string, requestDigest: string) => IssueCompositionRecord | undefined;
}

export interface NormalizedRepositoryOptions<TFault, TAccessMode> {
  dataRoot: string;
  fault?: TFault;
  accessMode: TAccessMode;
  artifactStore: LocalArtifactStore | null;
  maxStoredFiles: number;
  maxStoredBytes: number;
  maxManifestBytes: number;
}

function isValidMaxManifestBytes(value: number | undefined): boolean {
  if (value === undefined) return true;
  if (!Number.isSafeInteger(value)) return false;
  return value > 0 && value <= MAX_WORKSPACE_MANIFEST_BYTES;
}

export function normalizeRepositoryOptions<
  TFault extends (...args: never[]) => void,
  TAccessMode extends string,
>(
  dataRoot: string,
  faultOrOptions: TFault | {
    fault?: TFault;
    artifactStore?: LocalArtifactStore;
    accessMode?: TAccessMode;
    maxStoredFiles?: number;
    maxStoredBytes?: number;
    maxManifestBytes?: number;
  } | undefined,
  options: {
    fault?: TFault;
    artifactStore?: LocalArtifactStore;
    accessMode?: TAccessMode;
    maxStoredFiles?: number;
    maxStoredBytes?: number;
    maxManifestBytes?: number;
  },
  defaultAccessMode: TAccessMode,
): NormalizedRepositoryOptions<TFault, TAccessMode> {
  if (!path.isAbsolute(dataRoot)) {
    throw new Error('Project data root must be absolute');
  }
  const merged = typeof faultOrOptions === 'function' ? options : { ...faultOrOptions, ...options };
  const fault = typeof faultOrOptions === 'function' ? faultOrOptions : merged.fault;
  if (!isValidMaxManifestBytes(merged.maxManifestBytes)) {
    throw new Error(
      `Invalid maxManifestBytes limit: must be a positive integer <= ${MAX_WORKSPACE_MANIFEST_BYTES}`,
    );
  }
  return {
    dataRoot: path.resolve(dataRoot),
    fault,
    accessMode: merged.accessMode ?? defaultAccessMode,
    artifactStore: merged.artifactStore ?? null,
    maxStoredFiles: merged.maxStoredFiles ?? DEFAULT_MAX_WORKSPACE_STORED_FILES,
    maxStoredBytes: merged.maxStoredBytes ?? DEFAULT_MAX_WORKSPACE_STORED_BYTES,
    maxManifestBytes: merged.maxManifestBytes ?? MAX_WORKSPACE_MANIFEST_BYTES,
  };
}

export function buildNewProjectSeedRecords(input: {
  name: string;
  publicationTitle: string;
  issnOrCode?: string;
}): {
  record: ProjectRecord;
  emptyCleanProfile: DesignProfile;
  initialPlan: VersionedIssuePlan;
} {
  const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const record: ProjectRecord = {
    projectId,
    name: input.name.trim(),
    publicationTitle: input.publicationTitle.trim(),
    issnOrCode: input.issnOrCode?.trim() || undefined,
    createdAt: now,
    isSampleData: false,
  };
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
      columnGrid: 'Henüz ölçülmedi — gerçek .idml arşivi içe aktarıldığında ve Faz B Tasarım DNA analizi çalıştırıldığında oluşturulur.',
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

function matchesProjectFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
  sha256: string,
  kind?: UploadedFileRecord['kind'],
): boolean {
  if (!file || file.projectId !== projectId) return false;
  if (file.sha256 !== sha256) return false;
  return kind === undefined || file.kind === kind;
}

function matchesArticleSource(
  article: StructuredArticle | undefined,
  fileId: string,
  sha256: string,
): boolean {
  if (!article || article.sourceFileId !== fileId) return false;
  return article.sourceSha256 === sha256;
}

function validateV2CompositionSources(lookup: CompositionLookup, value: CompositionV2): void {
  const layoutOk = matchesProjectFile(lookup.getFile(value.idmlSourceFileId), value.projectId, value.idmlSourceSha256, 'idml');
  const plan = lookup.getIssuePlan(value.planId);
  const planOk = Boolean(plan) && plan!.projectId === value.projectId && plan!.version === value.planVersion;
  if (!layoutOk || !planOk) {
    throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
  }
  for (const item of value.articles) {
    const articleOk = matchesArticleSource(lookup.getArticle(item.articleId), item.docxFileId, item.docxSha256);
    const docxOk = matchesProjectFile(lookup.getFile(item.docxFileId), value.projectId, item.docxSha256, 'docx');
    if (!articleOk || !docxOk) {
      throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
    }
  }
}

function validateLegacyCompositionSources(lookup: CompositionLookup, parsed: IssueCompositionRecord): void {
  const legacy = LegacyIssueCompositionRecordSchema.parse(parsed);
  const layoutOk = matchesProjectFile(lookup.getFile(legacy.sourceIdmlFileId), legacy.projectId, legacy.sourceIdmlSha256);
  if (!layoutOk) throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
  const articleOk = matchesArticleSource(lookup.getArticle(legacy.articleId), legacy.sourceDocxFileId, legacy.sourceDocxSha256);
  const docxOk = matchesProjectFile(lookup.getFile(legacy.sourceDocxFileId), legacy.projectId, legacy.sourceDocxSha256);
  if (!articleOk || !docxOk) throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
}

function differsInDigestOrJob(a: IssueCompositionRecord, b: IssueCompositionRecord): boolean {
  return a.requestDigest !== b.requestDigest || a.jobId !== b.jobId;
}

function differsInJobOrId(a: IssueCompositionRecord, b: IssueCompositionRecord): boolean {
  return a.jobId !== b.jobId || a.compositionId !== b.compositionId;
}

function assertNoCompositionIdempotencyConflict(
  lookup: CompositionLookup,
  parsed: IssueCompositionRecord,
  existing: IssueCompositionRecord | undefined,
): void {
  if (existing && differsInDigestOrJob(existing, parsed)) {
    throw new Error('COMPOSITION_IDEMPOTENCY_RECORD_CONFLICT');
  }
  const byJob = lookup.findCompositionByJobId(parsed.jobId);
  if (byJob && byJob.compositionId !== parsed.compositionId) {
    throw new Error('COMPOSITION_IDEMPOTENCY_RECORD_CONFLICT');
  }
  const byDigest = lookup.findCompositionByRequestDigest(parsed.projectId, parsed.requestDigest);
  if (byDigest && differsInJobOrId(byDigest, parsed)) {
    throw new Error('COMPOSITION_IDEMPOTENCY_RECORD_CONFLICT');
  }
}

function assertImmutableV2CompositionFields(existing: CompositionV2, next: CompositionV2): void {
  if (!sameCompositionIdentity(existing, next) || !canAdvanceComposition(existing.lifecycleStatus, next.lifecycleStatus)) {
    throw new Error('COMPOSITION_LIFECYCLE_TRANSITION_INVALID');
  }
  const producerChanged = Boolean(existing.producerBinding) && JSON.stringify(existing.producerBinding) !== JSON.stringify(next.producerBinding);
  const refusalChanged = Boolean(existing.refusalCode) && existing.refusalCode !== next.refusalCode;
  if (producerChanged || refusalChanged) {
    throw new Error('COMPOSITION_PRODUCER_OR_REFUSAL_BINDING_IMMUTABLE');
  }
  const pairs: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
    [existing.derivativeArtifactId, next.derivativeArtifactId],
    [existing.qcArtifactId, next.qcArtifactId],
    [existing.derivativeSha256, next.derivativeSha256],
  ];
  if (pairs.some(([prev, curr]) => Boolean(prev) && prev !== curr)) {
    throw new Error('COMPOSITION_ARTIFACT_IDENTITY_CHANGED');
  }
}

function validateExistingCompositionUpdate(
  existing: IssueCompositionRecord,
  parsed: IssueCompositionRecord,
  v2: ReturnType<typeof IssueCompositionRecordV2Schema.safeParse>,
): { action: 'noop'; existing: IssueCompositionRecord } | { action: 'upsert'; parsed: IssueCompositionRecord; existing: IssueCompositionRecord } {
  if (!v2.success) {
    if (JSON.stringify(existing) !== JSON.stringify(parsed)) {
      throw new Error('LEGACY_COMPOSITION_RECORD_IMMUTABLE');
    }
    return { action: 'noop', existing };
  }
  const existingV2 = IssueCompositionRecordV2Schema.safeParse(existing);
  if (existingV2.success) assertImmutableV2CompositionFields(existingV2.data, v2.data);
  return { action: 'upsert', parsed, existing };
}

export function validateSqliteIssueCompositionWrite(
  lookup: CompositionLookup,
  record: IssueCompositionRecord,
): { action: 'noop'; existing?: IssueCompositionRecord } | { action: 'upsert'; parsed: IssueCompositionRecord; existing?: IssueCompositionRecord } {
  const parsed = IssueCompositionRecordSchema.parse(record);
  const project = lookup.getProject(parsed.projectId);
  if (!project || project.isSampleData) throw new Error('COMPOSITION_PROJECT_NOT_WRITABLE');
  const v2 = IssueCompositionRecordV2Schema.safeParse(parsed);
  if (v2.success) validateV2CompositionSources(lookup, v2.data);
  else validateLegacyCompositionSources(lookup, parsed);

  const existing = lookup.getIssueComposition(parsed.compositionId);
  assertNoCompositionIdempotencyConflict(lookup, parsed, existing);
  if (!existing) return { action: 'upsert', parsed, existing };
  return validateExistingCompositionUpdate(existing, parsed, v2);
}

function assertIssuePlanVersionSequence(
  existing: VersionedIssuePlan | undefined,
  parsed: VersionedIssuePlan,
): void {
  if (!existing) {
    if (parsed.version !== 1) throw new Error('SAYI_PLANI_ILK_SURUMU_GECERSIZ');
    return;
  }
  if (existing.projectId !== parsed.projectId) {
    throw new Error('SAYI_PLANI_PROJE_KIMLIGI_DEGISIMI_REDDEDILDI');
  }
  if (parsed.version !== existing.version + 1) {
    throw new Error('SAYI_PLANI_SURUM_ARTISI_GECERSIZ');
  }
}

function assertIssuePlanSectionsExist(parsed: VersionedIssuePlan): void {
  const sectionIds = new Set((parsed.sectionConstraints ?? []).map((section) => section.sectionId));
  for (const item of parsed.articles) {
    if (item.sectionId !== undefined && !sectionIds.has(item.sectionId)) {
      throw new Error(`SAYI_PLANI_BOLUM_KIMLIGI_BULUNAMADI:${item.sectionId}`);
    }
  }
}

function assertIssuePlanTransitionMatches(
  parsed: VersionedIssuePlan,
  transition: IssuePlanTransitionAuditRecord,
): void {
  if (transition.planId !== parsed.planId || transition.projectId !== parsed.projectId) {
    throw new Error('SAYI_PLANI_GECIS_KAYDI_KIMLIK_UYUSMAZLIGI');
  }
  if (transition.nextVersion !== parsed.version) {
    throw new Error('SAYI_PLANI_GECIS_KAYDI_KIMLIK_UYUSMAZLIGI');
  }
}

export function validateSqliteIssuePlanWrite(
  existing: VersionedIssuePlan | undefined,
  plan: VersionedIssuePlan,
  transitionRecord?: IssuePlanTransitionAuditRecord,
): { parsed: VersionedIssuePlan; parsedTransition?: IssuePlanTransitionAuditRecord } {
  const parsed = VersionedIssuePlanSchema.parse(plan);
  assertIssuePlanVersionSequence(existing, parsed);
  assertIssuePlanSectionsExist(parsed);
  const parsedTransition = transitionRecord
    ? IssuePlanTransitionAuditRecordSchema.parse(transitionRecord)
    : undefined;
  if (parsedTransition) assertIssuePlanTransitionMatches(parsed, parsedTransition);
  return { parsed, parsedTransition };
}

function extractSourceRowMeta(row: DbRow | undefined): {
  artifactId: string;
  expectedSha256: string;
  expectedSize: number;
} | null {
  if (!row || row.artifact_id == null) return null;
  return {
    artifactId: String(row.artifact_id),
    expectedSha256: String(row.sha256),
    expectedSize: Number(row.size_bytes),
  };
}

export function readVerifiedSourceBufferSync(
  row: DbRow | undefined,
  resolveStore: (artifactId: string) => LocalArtifactStore | null,
  fileId: string,
): Buffer | undefined {
  const meta = extractSourceRowMeta(row);
  if (!meta) return undefined;
  const store = resolveStore(meta.artifactId);
  if (!store || !store.isLoaded) return undefined;
  const bytes = store.readSync(meta.artifactId, meta.expectedSha256);
  if (bytes.length !== meta.expectedSize) {
    throw new Error(`Persisted source integrity check failed: ${fileId}`);
  }
  return bytes;
}

async function readVerifiedArtifactFromStore(
  store: LocalArtifactStore,
  meta: { artifactId: string; expectedSha256: string; expectedSize: number },
  fileId: string,
  verifyDigest: boolean,
): Promise<Buffer> {
  if (!store.isLoaded) await store.load();
  const metadata = await store.get(meta.artifactId);
  if (!metadata || metadata.sha256 !== meta.expectedSha256) {
    throw new Error(`Persisted source integrity check failed: ${fileId}`);
  }
  if (metadata.sizeBytes !== meta.expectedSize) {
    throw new Error(`Persisted source integrity check failed: ${fileId}`);
  }
  const bytes = await store.read(meta.artifactId);
  if (bytes.length !== meta.expectedSize) {
    throw new Error(`Persisted source integrity check failed: ${fileId}`);
  }
  if (verifyDigest && crypto.createHash('sha256').update(bytes).digest('hex') !== meta.expectedSha256) {
    throw new Error(`Persisted source integrity check failed: ${fileId}`);
  }
  return bytes;
}

export async function readVerifiedSourceBufferAsync(
  row: DbRow | undefined,
  resolveStore: (artifactId: string) => LocalArtifactStore | null,
  fileId: string,
): Promise<Buffer | undefined> {
  const meta = extractSourceRowMeta(row);
  if (!meta) return undefined;
  const store = resolveStore(meta.artifactId);
  if (!store) return undefined;
  return readVerifiedArtifactFromStore(store, meta, fileId, false);
}

export async function verifyAllSqliteSources(
  stmts: PreparedStatements,
  resolveStore: (artifactId: string) => LocalArtifactStore | null,
): Promise<void> {
  const rows = stmts.listAllFiles.all() as DbRow[];
  for (const row of rows) {
    const meta = extractSourceRowMeta(row);
    if (!meta) continue;
    const fileId = String(row.file_id);
    const store = resolveStore(meta.artifactId);
    if (!store) {
      throw new Error(`Persisted source artifact store missing: ${fileId}`);
    }
    await readVerifiedArtifactFromStore(store, meta, fileId, true);
  }
}

function populateProjectAssets(
  stmts: PreparedStatements,
  projectId: string,
  target: {
    files: Map<string, UploadedFileRecord>;
    idmlReports: Map<string, IdmlInspectionReport>;
    articles: Map<string, StructuredArticle>;
  },
): void {
  for (const row of stmts.listFilesByProject.all(projectId) as DbRow[]) {
    const file = JSON.parse(String(row.record_json)) as UploadedFileRecord;
    target.files.set(file.fileId, file);
  }
  for (const row of stmts.listIdmlReportsByProject.all(projectId) as DbRow[]) {
    target.idmlReports.set(String(row.file_id), JSON.parse(String(row.report_json)) as IdmlInspectionReport);
  }
  for (const row of stmts.listArticlesByProject.all(projectId) as DbRow[]) {
    const article = JSON.parse(String(row.article_json)) as StructuredArticle;
    target.articles.set(article.articleId, article);
  }
}

export function buildSqliteDesignStateReadView(
  ctx: {
    ready: boolean;
    stmts: PreparedStatements | null;
    getProject: (projectId: string) => ProjectRecord | undefined;
    getDesignProfileRecord: (projectId: string) => DesignProfile | undefined;
    getDesignDnaState: (projectId: string) => PersistedProjectDesignDnaState | undefined;
    getFileBuffer: (fileId: string) => Buffer | undefined;
  },
  projectId: string,
  includeProjectAssets: boolean,
): DesignStateReadView {
  const projects = new Map<string, ProjectRecord>();
  const files = new Map<string, UploadedFileRecord>();
  const idmlReports = new Map<string, IdmlInspectionReport>();
  const articles = new Map<string, StructuredArticle>();
  const designProfiles = new Map<string, DesignProfile>();
  const designDnaStates = new Map<string, PersistedProjectDesignDnaState>();
  if (!ctx.ready || !ctx.stmts) {
    return { projects, files, fileBuffers: { get: () => undefined }, idmlReports, articles, designProfiles, designDnaStates };
  }
  const project = ctx.getProject(projectId);
  if (project) projects.set(projectId, project);
  const profile = ctx.getDesignProfileRecord(projectId);
  if (profile) designProfiles.set(projectId, profile);
  const state = ctx.getDesignDnaState(projectId);
  if (state) designDnaStates.set(projectId, state);
  if (includeProjectAssets && project) {
    populateProjectAssets(ctx.stmts, projectId, { files, idmlReports, articles });
  }
  return {
    projects,
    files,
    fileBuffers: { get: (fileId: string) => ctx.getFileBuffer(fileId) },
    idmlReports,
    articles,
    designProfiles,
    designDnaStates,
  };
}

export function buildSqliteWorkspaceSnapshot(
  ctx: {
    stmts: PreparedStatements;
    listIssueCompositions: (projectId: string) => IssueCompositionRecord[];
    getDesignDnaState: (projectId: string) => PersistedProjectDesignDnaState | undefined;
    getDerivedArchetypesForReport: (report: IdmlInspectionReport) => LayoutArchetype[];
  },
  projectId: string,
): {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  issuePlans: VersionedIssuePlan[];
  issueCompositions: IssueCompositionRecord[];
  designProfile: DesignProfile;
  archetypes: LayoutArchetype[];
  designDna?: ProjectDesignDnaSummary;
} | null {
  const projectRow = ctx.stmts.getProject.get(projectId) as DbRow | undefined;
  if (!projectRow) return null;
  const project = JSON.parse(String(projectRow.record_json)) as ProjectRecord;
  const files = (ctx.stmts.listFilesByProject.all(projectId) as DbRow[]).map((row) => JSON.parse(String(row.record_json)) as UploadedFileRecord);
  const idmlReports: Record<string, IdmlInspectionReport> = {};
  for (const row of ctx.stmts.listIdmlReportsByProject.all(projectId) as DbRow[]) {
    idmlReports[String(row.file_id)] = JSON.parse(String(row.report_json)) as IdmlInspectionReport;
  }
  const articles = (ctx.stmts.listArticlesByProject.all(projectId) as DbRow[]).map((row) => JSON.parse(String(row.article_json)) as StructuredArticle);
  const issuePlans = (ctx.stmts.listIssuePlansByProject.all(projectId) as DbRow[]).map((row) => JSON.parse(String(row.plan_json)) as VersionedIssuePlan);
  const issueCompositions = ctx.listIssueCompositions(projectId);
  const profileRow = ctx.stmts.getDesignProfile.get(projectId) as DbRow | undefined;
  if (!profileRow) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
  }
  const designProfile = JSON.parse(String(profileRow.profile_json)) as DesignProfile;
  const persistedDesignDna = ctx.getDesignDnaState(projectId);
  const workspaceDesignProfile: DesignProfile = persistedDesignDna
    ? designProfile
    : {
        ...designProfile,
        archetypes: [
          ...designProfile.archetypes,
          ...Object.values(idmlReports).flatMap((report) => ctx.getDerivedArchetypesForReport(report)),
        ],
      };
  return {
    project,
    files,
    idmlReports,
    articles,
    issuePlans,
    issueCompositions,
    designProfile: workspaceDesignProfile,
    archetypes: workspaceDesignProfile.archetypes,
    ...(persistedDesignDna ? { designDna: buildProjectDesignDnaSummary(persistedDesignDna) } : {}),
  };
}
