import {
  DesignProfileSchema,
  IdmlInspectionReportSchema,
  IssueCompositionRecordSchema,
  IssuePlanTransitionAuditRecordSchema,
  ProjectRecordSchema,
  StructuredArticleSchema,
  UploadedFileRecordSchema,
  VersionedIssuePlanSchema,
  type DesignProfile,
  type IdmlInspectionReport,
  type IssueCompositionRecord,
  type IssuePlanTransitionAuditRecord,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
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
  designDnaStates?: Array<[string, PersistedProjectDesignDnaState]>;
}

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

function parseTupleArray<T>(raw: unknown[], parseValue: (value: unknown) => T): Array<[string, T]> {
  return raw.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new Error('Invalid project workspace manifest');
    }
    return [entry[0], parseValue(entry[1])];
  });
}

export function parsePersistedWorkspace(input: string | Buffer): PersistedWorkspace {
  let raw: Record<string, unknown>;
  try {
    const text = typeof input === 'string' ? input : input.toString('utf8');
    const parsedJson = JSON.parse(text) as unknown;
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new Error();
    }
    raw = parsedJson as Record<string, unknown>;
  } catch {
    throw new Error('Invalid project workspace manifest');
  }

  if (
    raw.schemaVersion !== 1 ||
    !Array.isArray(raw.projects) ||
    !Array.isArray(raw.files) ||
    !Array.isArray(raw.idmlReports) ||
    !Array.isArray(raw.articles) ||
    !Array.isArray(raw.issuePlans) ||
    !Array.isArray(raw.designProfiles) ||
    (raw.issueCompositions !== undefined && !Array.isArray(raw.issueCompositions)) ||
    (raw.issuePlanTransitions !== undefined && !Array.isArray(raw.issuePlanTransitions)) ||
    (raw.designDnaStates !== undefined && !Array.isArray(raw.designDnaStates))
  ) {
    throw new Error('Invalid project workspace manifest');
  }

  return {
    schemaVersion: 1,
    projects: raw.projects.map((value) => ProjectRecordSchema.parse(value)),
    files: raw.files.map((value) => UploadedFileRecordSchema.parse(value)),
    idmlReports: parseTupleArray(raw.idmlReports, (value) => IdmlInspectionReportSchema.parse(value)),
    articles: parseTupleArray(raw.articles, (value) => StructuredArticleSchema.parse(value)),
    issuePlans: parseTupleArray(raw.issuePlans, (value) => VersionedIssuePlanSchema.parse(value)),
    designProfiles: parseTupleArray(raw.designProfiles, (value) => DesignProfileSchema.parse(value)),
    issueCompositions: parseTupleArray(
      (raw.issueCompositions as unknown[] | undefined) ?? [],
      (value) => IssueCompositionRecordSchema.parse(value),
    ),
    ...(raw.issuePlanTransitions !== undefined
      ? {
          issuePlanTransitions: raw.issuePlanTransitions.map((value) =>
            IssuePlanTransitionAuditRecordSchema.parse(value),
          ),
        }
      : {}),
    designDnaStates: parseTupleArray(
      (raw.designDnaStates as unknown[] | undefined) ?? [],
      (value) => PersistedProjectDesignDnaStateSchema.parse(value),
    ),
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
    designDnaStatesByProjectId,
  };
}

export function parseAndValidatePersistedWorkspace(
  input: string | Buffer,
): ValidatedPersistedWorkspace {
  return validatePersistedWorkspaceManifest(parsePersistedWorkspace(input));
}
