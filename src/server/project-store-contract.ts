import { z } from 'zod';
import {
  DesignProfileSchema,
  IdmlInspectionReportSchema,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  IssuePlanTransitionAuditRecordSchema,
  ProjectRecordSchema,
  StructuredArticleSchema,
  UploadedFileRecordSchema,
  VersionedIssuePlanSchema,
  WholeIssueScheduleSnapshotSchema,
  type DesignProfile,
  type IdmlInspectionReport,
  type IssueCompositionRecord,
  type IssuePlanTransitionAuditRecord,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
  type WholeIssueScheduleSnapshot,
} from '../../packages/contracts/src/index.ts';
import {
  PersistedProjectDesignDnaStateSchema,
  validatePersistedProjectDesignDnaState,
  type PersistedProjectDesignDnaState,
} from './design-dna-state.ts';

export const PROJECT_SOURCE_FILE_ID = /^file-[a-f0-9]{8}$/;
export const PROJECT_SOURCE_BLOB_SUFFIX = '.blob';

export type ProjectSourceBlobRequirement = 'required' | 'optional';

export interface PersistedWorkspace {
  schemaVersion: 1;
  projects: ProjectRecord[];
  files: UploadedFileRecord[];
  idmlReports: Array<[string, IdmlInspectionReport]>;
  articles: Array<[string, StructuredArticle]>;
  issuePlans: Array<[string, VersionedIssuePlan]>;
  designProfiles: Array<[string, DesignProfile]>;
  issueCompositions: Array<[string, IssueCompositionRecord]>;
  issuePlanTransitions?: IssuePlanTransitionAuditRecord[];
  issuePlanScheduleSnapshots?: Array<[string, WholeIssueScheduleSnapshot]>;
  designDnaStates?: Array<[string, PersistedProjectDesignDnaState]>;
}

/** One shared schema for the known fields of persisted schema-v1 workspace manifests. */
export const PersistedWorkspaceManifestSchema = z.object({
  schemaVersion: z.literal(1),
  projects: z.array(ProjectRecordSchema),
  files: z.array(UploadedFileRecordSchema),
  idmlReports: z.array(z.tuple([z.string(), IdmlInspectionReportSchema])),
  articles: z.array(z.tuple([z.string(), StructuredArticleSchema])),
  issuePlans: z.array(z.tuple([z.string(), VersionedIssuePlanSchema])),
  designProfiles: z.array(z.tuple([z.string(), DesignProfileSchema])),
  issueCompositions: z.array(z.tuple([z.string(), IssueCompositionRecordSchema])).optional(),
  issuePlanTransitions: z.array(IssuePlanTransitionAuditRecordSchema).optional(),
  issuePlanScheduleSnapshots: z.array(z.tuple([z.string(), WholeIssueScheduleSnapshotSchema])).optional(),
  designDnaStates: z.array(z.tuple([z.string(), PersistedProjectDesignDnaStateSchema])).optional(),
});

export interface ValidatedPersistedWorkspace {
  workspace: PersistedWorkspace;
  projectsById: Map<string, ProjectRecord>;
  projectIds: Set<string>;
  filesById: Map<string, UploadedFileRecord>;
  idmlReportsById: Map<string, IdmlInspectionReport>;
  articlesById: Map<string, StructuredArticle>;
  issuePlansById: Map<string, VersionedIssuePlan>;
  designProfilesByProjectId: Map<string, DesignProfile>;
  issueCompositionsById: Map<string, IssueCompositionRecord>;
  issuePlanTransitions: IssuePlanTransitionAuditRecord[];
  issuePlanScheduleSnapshotsByPlanId: Map<string, WholeIssueScheduleSnapshot>;
  designDnaStatesByProjectId: Map<string, PersistedProjectDesignDnaState>;
}

export interface ClassifiedSourceBlobEntries {
  presentBlobFiles: UploadedFileRecord[];
  missingRequiredFileIds: string[];
  untrackedEntries: string[];
}

export function classifyUploadedFileBlobRequirement(
  status: UploadedFileRecord['status'],
): ProjectSourceBlobRequirement {
  switch (status) {
    case 'importing':
    case 'parsed':
    case 'partially-parsed':
      return 'required';
    case 'rejected':
    case 'unsupported':
      return 'optional';
    default: {
      const exhaustive: never = status;
      throw new Error(`Unsupported uploaded file status: ${String(exhaustive)}`);
    }
  }
}

export function isSourceBlobRequired(status: UploadedFileRecord['status']): boolean {
  return classifyUploadedFileBlobRequirement(status) === 'required';
}

export function projectSourceBlobFileName(fileId: string): string {
  return `${fileId}${PROJECT_SOURCE_BLOB_SUFFIX}`;
}

export function classifySourceBlobEntries(
  filesById: ReadonlyMap<string, UploadedFileRecord>,
  presentBlobFileNames: readonly string[],
): ClassifiedSourceBlobEntries {
  const presentIds = new Set<string>();
  const untrackedEntries: string[] = [];

  for (const name of presentBlobFileNames) {
    if (!name.endsWith(PROJECT_SOURCE_BLOB_SUFFIX)) {
      untrackedEntries.push(name);
      continue;
    }
    const stem = name.slice(0, -PROJECT_SOURCE_BLOB_SUFFIX.length);
    if (!PROJECT_SOURCE_FILE_ID.test(stem) || !filesById.has(stem) || presentIds.has(stem)) {
      untrackedEntries.push(name);
      continue;
    }
    presentIds.add(stem);
  }

  const missingRequiredFileIds: string[] = [];
  const presentBlobFiles: UploadedFileRecord[] = [];
  for (const [fileId, file] of filesById) {
    if (presentIds.has(fileId)) {
      presentBlobFiles.push(file);
    } else if (isSourceBlobRequired(file.status)) {
      missingRequiredFileIds.push(fileId);
    }
  }

  presentBlobFiles.sort((a, b) => (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0));
  return { presentBlobFiles, missingRequiredFileIds, untrackedEntries };
}

export function parsePersistedWorkspace(input: string | Buffer): PersistedWorkspace {
  let raw: unknown;
  try {
    const text = typeof input === 'string' ? input : input.toString('utf8');
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Invalid project workspace manifest');
  }
  const result = PersistedWorkspaceManifestSchema.safeParse(raw);
  if (!result.success) {
    throw new Error('Invalid project workspace manifest');
  }
  const parsed = result.data;
  return {
    schemaVersion: 1,
    projects: parsed.projects,
    files: parsed.files,
    idmlReports: parsed.idmlReports,
    articles: parsed.articles,
    issuePlans: parsed.issuePlans,
    designProfiles: parsed.designProfiles,
    issueCompositions: parsed.issueCompositions ?? [],
    ...(parsed.issuePlanTransitions !== undefined ? { issuePlanTransitions: parsed.issuePlanTransitions } : {}),
    ...(parsed.issuePlanScheduleSnapshots !== undefined ? { issuePlanScheduleSnapshots: parsed.issuePlanScheduleSnapshots } : {}),
    designDnaStates: parsed.designDnaStates ?? [],
  };
}

export function validatePersistedWorkspaceManifest(
  parsed: PersistedWorkspace,
): ValidatedPersistedWorkspace {
  const projectsById = new Map<string, ProjectRecord>();
  const projectIds = new Set<string>();
  for (const project of parsed.projects) {
    if (projectIds.has(project.projectId)) {
      throw new Error('Persisted project manifest contains duplicate project IDs');
    }
    projectIds.add(project.projectId);
    projectsById.set(project.projectId, project);
  }

  const filesById = new Map<string, UploadedFileRecord>();
  for (const file of parsed.files) {
    if (!PROJECT_SOURCE_FILE_ID.test(file.fileId) || !projectIds.has(file.projectId) || filesById.has(file.fileId)) {
      throw new Error('Persisted source file identity or project reference is invalid');
    }
    filesById.set(file.fileId, file);
  }

  const idmlReportsById = new Map<string, IdmlInspectionReport>();
  for (const [id, value] of parsed.idmlReports) {
    const source = filesById.get(id);
    if (id !== value.fileId || source?.kind !== 'idml' || source.sha256 !== value.sha256) {
      throw new Error('Persisted IDML report reference is invalid');
    }
    idmlReportsById.set(id, value);
  }

  const articlesById = new Map<string, StructuredArticle>();
  for (const [id, value] of parsed.articles) {
    const source = filesById.get(value.sourceFileId);
    if (id !== value.articleId || source?.kind !== 'docx' || source.sha256 !== value.sourceSha256) {
      throw new Error('Persisted DOCX article reference is invalid');
    }
    articlesById.set(id, value);
  }

  const issuePlansById = new Map<string, VersionedIssuePlan>();
  for (const [id, value] of parsed.issuePlans) {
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

  const designProfilesByProjectId = new Map<string, DesignProfile>();
  for (const [id, value] of parsed.designProfiles) {
    if (!projectIds.has(id) || value.profileId.length === 0) {
      throw new Error('Persisted design profile reference is invalid');
    }
    designProfilesByProjectId.set(id, value);
  }

  const issueCompositionsById = new Map<string, IssueCompositionRecord>();
  for (const [id, value] of parsed.issueCompositions) {
    if (id !== value.compositionId || !projectIds.has(value.projectId)) {
      throw new Error('Persisted composition reference is invalid');
    }
    issueCompositionsById.set(id, value);
  }

  const issuePlanTransitions: IssuePlanTransitionAuditRecord[] = [];
  for (const transition of parsed.issuePlanTransitions ?? []) {
    const plan = issuePlansById.get(transition.planId);
    if (!projectIds.has(transition.projectId) || !plan || plan.projectId !== transition.projectId) {
      throw new Error('Persisted issue plan transition reference is invalid');
    }
    issuePlanTransitions.push(transition);
  }

  const designDnaStatesByProjectId = new Map<string, PersistedProjectDesignDnaState>();
  for (const [id, value] of parsed.designDnaStates ?? []) {
    if (designDnaStatesByProjectId.has(id)) {
      throw new Error(`Persisted Design DNA state contains duplicate project key: ${id}`);
    }
    const ownerProject = projectsById.get(id);
    if (!ownerProject) {
      throw new Error('Persisted Design DNA state project reference is invalid');
    }
    const ownedIdmlReports = Array.from(idmlReportsById.values()).filter(
      (report) => filesById.get(report.fileId)?.projectId === id,
    );
    validatePersistedProjectDesignDnaState({
      projectId: ownerProject.projectId,
      publicationName: ownerProject.publicationTitle,
      isSampleData: ownerProject.isSampleData,
      ownedIdmlReports,
      state: value,
    });
    designDnaStatesByProjectId.set(id, value);
  }

  const issuePlanScheduleSnapshotsByPlanId = new Map<string, WholeIssueScheduleSnapshot>();
  for (const [planId, snapshot] of parsed.issuePlanScheduleSnapshots ?? []) {
    if (issuePlanScheduleSnapshotsByPlanId.has(planId)) {
      throw new Error(`Persisted schedule snapshot contains duplicate plan key: ${planId}`);
    }
    if (planId !== snapshot.planId || !issuePlansById.has(planId)) {
      throw new Error('Persisted issue plan schedule snapshot reference is invalid');
    }
    issuePlanScheduleSnapshotsByPlanId.set(planId, snapshot);
  }

  return {
    workspace: parsed,
    projectsById,
    projectIds,
    filesById,
    idmlReportsById,
    articlesById,
    issuePlansById,
    designProfilesByProjectId,
    issueCompositionsById,
    issuePlanTransitions,
    issuePlanScheduleSnapshotsByPlanId,
    designDnaStatesByProjectId,
  };
}

export function parseAndValidatePersistedWorkspace(
  input: string | Buffer,
): ValidatedPersistedWorkspace {
  return validatePersistedWorkspaceManifest(parsePersistedWorkspace(input));
}

export type CompositionV2 = ReturnType<typeof IssueCompositionRecordV2Schema.parse>;
export function sameCompositionIdentity(a: CompositionV2, b: CompositionV2): boolean {
  return a.compositionId === b.compositionId && a.jobId === b.jobId && a.projectId === b.projectId &&
    a.planId === b.planId && a.planVersion === b.planVersion && a.idmlSourceFileId === b.idmlSourceFileId &&
    a.idmlSourceSha256 === b.idmlSourceSha256 && JSON.stringify(a.articles) === JSON.stringify(b.articles) &&
    a.requestDigest === b.requestDigest;
}

export function canAdvanceComposition(from: CompositionV2['lifecycleStatus'], to: CompositionV2['lifecycleStatus']): boolean {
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
