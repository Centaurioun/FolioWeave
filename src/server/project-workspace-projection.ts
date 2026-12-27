import type {
  DesignProfile,
  IdmlInspectionReport,
  IssueCompositionRecord,
  LayoutArchetype,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { buildProjectDesignDnaSummary, type PersistedProjectDesignDnaState } from './design-dna-state.ts';
import type { ProjectWorkspaceSnapshot } from './repository.ts';

export function buildProjectArchetypes(input: {
  designProfile: DesignProfile | undefined;
  hasPersistedDesignDna: boolean;
  files: ReadonlyMap<string, UploadedFileRecord> | undefined;
  reports: ReadonlyMap<string, IdmlInspectionReport>;
  derive: (report: IdmlInspectionReport) => LayoutArchetype[];
}): LayoutArchetype[] {
  if (!input.designProfile) return [];
  if (input.hasPersistedDesignDna) return input.designProfile.archetypes;
  const derived: LayoutArchetype[] = [];
  for (const file of input.files?.values() ?? []) {
    const report = input.reports.get(file.fileId);
    if (report) derived.push(...input.derive(report));
  }
  return [...input.designProfile.archetypes, ...derived];
}

export function buildProjectDesignProfile(input: {
  projectExists: boolean;
  projectId: string;
  designProfile: DesignProfile | undefined;
  hasPersistedDesignDna: boolean;
  archetypes: LayoutArchetype[];
}): DesignProfile | null {
  if (!input.projectExists) return null;
  if (!input.designProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${input.projectId}" projesi için profil kaydı mevcut değil.`);
  }
  return input.hasPersistedDesignDna ? input.designProfile : { ...input.designProfile, archetypes: input.archetypes };
}

export function buildProjectOverview(input: {
  project: ProjectRecord | undefined;
  files: ReadonlyMap<string, UploadedFileRecord> | undefined;
  reports: ReadonlyMap<string, IdmlInspectionReport>;
  articles: ReadonlyMap<string, StructuredArticle> | undefined;
  plans: ReadonlyMap<string, VersionedIssuePlan> | undefined;
  compositions: ReadonlyMap<string, IssueCompositionRecord> | undefined;
}): {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  issuePlans: VersionedIssuePlan[];
  counts: { idmlReports: number; articles: number; compositions: number };
} | null {
  if (!input.project) return null;
  const files = [...(input.files?.values() ?? [])];
  const issuePlans = [...(input.plans?.values() ?? [])];
  return {
    project: input.project,
    files,
    issuePlans,
    counts: {
      idmlReports: files.filter((file) => input.reports.has(file.fileId)).length,
      articles: input.articles?.size ?? 0,
      compositions: input.compositions?.size ?? 0,
    },
  };
}

export function buildProjectMetadataSummary(
  project: ProjectRecord | undefined,
  fileCount: number,
  issuePlanCount: number,
): {
  projectId: string;
  name: string;
  publicationTitle: string;
  createdAt: string;
  isSampleData: boolean;
  fileCount: number;
  issuePlanCount: number;
} | null {
  if (!project) return null;
  return {
    projectId: project.projectId,
    name: project.name,
    publicationTitle: project.publicationTitle,
    createdAt: project.createdAt,
    isSampleData: project.isSampleData,
    fileCount,
    issuePlanCount,
  };
}

export function buildWorkspaceSnapshot(input: {
  project: ProjectRecord;
  files: ReadonlyMap<string, UploadedFileRecord> | undefined;
  reports: ReadonlyMap<string, IdmlInspectionReport>;
  articles: ReadonlyMap<string, StructuredArticle> | undefined;
  plans: ReadonlyMap<string, VersionedIssuePlan> | undefined;
  issueCompositions: IssueCompositionRecord[];
  designProfile: DesignProfile | undefined;
  persistedDesignDna: PersistedProjectDesignDnaState | undefined;
  derive: (report: IdmlInspectionReport) => LayoutArchetype[];
}): ProjectWorkspaceSnapshot {
  const files = [...(input.files?.values() ?? [])];
  const idmlReports: Record<string, IdmlInspectionReport> = {};
  for (const file of files) {
    const report = input.reports.get(file.fileId);
    if (report) idmlReports[file.fileId] = report;
  }
  if (!input.designProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${input.project.projectId}" projesi için profil kaydı mevcut değil.`);
  }
  const articles = [...(input.articles?.values() ?? [])];
  const issuePlans = [...(input.plans?.values() ?? [])];
  const designProfile = input.persistedDesignDna
    ? input.designProfile
    : {
        ...input.designProfile,
        archetypes: [
          ...input.designProfile.archetypes,
          ...Object.values(idmlReports).flatMap((report) => input.derive(report)),
        ],
      };
  return {
    project: input.project,
    files,
    idmlReports,
    articles,
    issuePlans,
    issueCompositions: input.issueCompositions,
    designProfile,
    archetypes: designProfile.archetypes,
    ...(input.persistedDesignDna ? { designDna: buildProjectDesignDnaSummary(input.persistedDesignDna) } : {}),
  };
}
