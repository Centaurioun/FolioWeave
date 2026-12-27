import type {
  IdmlInspectionReport,
  IssueCompositionRecord,
  LayoutArchetype,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { deriveArchetypesFromIdml } from '../../packages/issue-planner/src/index.ts';

export class ProjectWorkspaceIndex {
  private filesByProject = new Map<string, Map<string, UploadedFileRecord>>();
  private idmlReportsByProject = new Map<string, Map<string, IdmlInspectionReport>>();
  private articlesByProject = new Map<string, Map<string, StructuredArticle>>();
  private articleBySourceFileId = new Map<string, StructuredArticle>();
  private issuePlansByProject = new Map<string, Map<string, VersionedIssuePlan>>();
  private issueCompositionsByProject = new Map<string, Map<string, IssueCompositionRecord>>();
  private derivedArchetypesCache = new Map<string, { sha256: string; archetypes: LayoutArchetype[] }>();
  private projectRevisions = new Map<string, number>();
  private committedProjectRevisions = new Map<string, number>();

  clear(): void {
    this.filesByProject.clear();
    this.idmlReportsByProject.clear();
    this.articlesByProject.clear();
    this.articleBySourceFileId.clear();
    this.issuePlansByProject.clear();
    this.issueCompositionsByProject.clear();
    this.derivedArchetypesCache.clear();
    this.projectRevisions.clear();
    this.committedProjectRevisions.clear();
  }

  ensureProject(projectId: string): void {
    if (!this.filesByProject.has(projectId)) this.filesByProject.set(projectId, new Map());
    if (!this.idmlReportsByProject.has(projectId)) this.idmlReportsByProject.set(projectId, new Map());
    if (!this.articlesByProject.has(projectId)) this.articlesByProject.set(projectId, new Map());
    if (!this.issuePlansByProject.has(projectId)) this.issuePlansByProject.set(projectId, new Map());
    if (!this.issueCompositionsByProject.has(projectId)) this.issueCompositionsByProject.set(projectId, new Map());
  }

  indexFile(file: UploadedFileRecord): void {
    this.ensureProject(file.projectId);
    this.filesByProject.get(file.projectId)!.set(file.fileId, file);
  }

  indexIdmlReport(projectId: string, report: IdmlInspectionReport): void {
    this.ensureProject(projectId);
    this.idmlReportsByProject.get(projectId)!.set(report.fileId, report);
  }

  indexArticle(projectId: string, article: StructuredArticle): void {
    this.ensureProject(projectId);
    this.articlesByProject.get(projectId)!.set(article.articleId, article);
    this.articleBySourceFileId.set(article.sourceFileId, article);
  }

  indexIssuePlan(plan: VersionedIssuePlan): void {
    this.ensureProject(plan.projectId);
    this.issuePlansByProject.get(plan.projectId)!.set(plan.planId, plan);
  }

  indexIssueComposition(record: IssueCompositionRecord): void {
    this.ensureProject(record.projectId);
    this.issueCompositionsByProject.get(record.projectId)!.set(record.compositionId, record);
  }

  rebuild(state: {
    projectIds: Iterable<string>;
    files: Map<string, UploadedFileRecord>;
    idmlReports: Map<string, IdmlInspectionReport>;
    articles: Iterable<StructuredArticle>;
    issuePlans: Iterable<VersionedIssuePlan>;
    issueCompositions: Iterable<IssueCompositionRecord>;
  }): void {
    this.filesByProject.clear();
    this.idmlReportsByProject.clear();
    this.articlesByProject.clear();
    this.articleBySourceFileId.clear();
    this.issuePlansByProject.clear();
    this.issueCompositionsByProject.clear();
    for (const projectId of state.projectIds) {
      this.ensureProject(projectId);
    }
    for (const file of state.files.values()) {
      this.indexFile(file);
    }
    for (const [fileId, report] of state.idmlReports.entries()) {
      const owner = state.files.get(fileId)?.projectId;
      if (owner) this.indexIdmlReport(owner, report);
    }
    for (const article of state.articles) {
      const owner = state.files.get(article.sourceFileId)?.projectId;
      if (owner) this.indexArticle(owner, article);
    }
    for (const plan of state.issuePlans) {
      this.indexIssuePlan(plan);
    }
    for (const composition of state.issueCompositions) {
      this.indexIssueComposition(composition);
    }
    this.derivedArchetypesCache.clear();
  }

  resetRevisions(projectIds: Iterable<string>): void {
    this.projectRevisions.clear();
    for (const projectId of projectIds) {
      this.projectRevisions.set(projectId, 1);
    }
  }

  bumpRevision(projectId: string): void {
    this.projectRevisions.set(projectId, (this.projectRevisions.get(projectId) ?? 0) + 1);
  }

  getRevision(projectId: string): number {
    return this.projectRevisions.get(projectId) ?? 1;
  }

  commitRevisions(): void {
    this.committedProjectRevisions = new Map(this.projectRevisions);
  }

  restoreRevisions(): void {
    this.projectRevisions = new Map(this.committedProjectRevisions);
  }

  invalidateDerivedArchetypes(fileId?: string): void {
    if (fileId !== undefined) {
      this.derivedArchetypesCache.delete(fileId);
      return;
    }
    this.derivedArchetypesCache.clear();
  }

  getDerivedArchetypesForReport(report: IdmlInspectionReport): LayoutArchetype[] {
    const cached = this.derivedArchetypesCache.get(report.fileId);
    if (cached && cached.sha256 === report.sha256) {
      return cached.archetypes;
    }
    const archetypes = deriveArchetypesFromIdml(report);
    this.derivedArchetypesCache.set(report.fileId, { sha256: report.sha256, archetypes });
    return archetypes;
  }

  getDerivedArchetypesForProject(projectId: string): LayoutArchetype[] {
    const derivedArchetypes: LayoutArchetype[] = [];
    const reports = this.idmlReportsByProject.get(projectId);
    if (reports) {
      for (const report of reports.values()) {
        derivedArchetypes.push(...this.getDerivedArchetypesForReport(report));
      }
    }
    return derivedArchetypes;
  }

  listFiles(projectId: string): UploadedFileRecord[] {
    return [...(this.filesByProject.get(projectId)?.values() ?? [])];
  }

  listArticles(projectId: string): StructuredArticle[] {
    return [...(this.articlesByProject.get(projectId)?.values() ?? [])];
  }

  listIssuePlans(projectId: string): VersionedIssuePlan[] {
    return [...(this.issuePlansByProject.get(projectId)?.values() ?? [])];
  }

  listCompositions(projectId: string): IssueCompositionRecord[] {
    return [...(this.issueCompositionsByProject.get(projectId)?.values() ?? [])];
  }

  listIdmlReports(projectId: string): IdmlInspectionReport[] {
    return [...(this.idmlReportsByProject.get(projectId)?.values() ?? [])];
  }

  getIdmlReportsRecord(projectId: string): Record<string, IdmlInspectionReport> {
    const idmlReports: Record<string, IdmlInspectionReport> = {};
    const projectIdmlReports = this.idmlReportsByProject.get(projectId);
    if (projectIdmlReports) {
      for (const [fileId, rep] of projectIdmlReports.entries()) {
        idmlReports[fileId] = rep;
      }
    }
    return idmlReports;
  }

  getIdmlReportsMap(projectId: string): Map<string, IdmlInspectionReport> {
    return new Map(this.idmlReportsByProject.get(projectId)?.entries() ?? []);
  }

  getArticleIds(projectId: string): Set<string> {
    return new Set(this.articlesByProject.get(projectId)?.keys() ?? []);
  }

  getArticleBySourceFileId(fileId: string): StructuredArticle | undefined {
    return this.articleBySourceFileId.get(fileId);
  }

  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined {
    const projectCompositions = this.issueCompositionsByProject.get(projectId);
    if (!projectCompositions) return undefined;
    for (const record of projectCompositions.values()) {
      if (record.requestDigest === requestDigest) return record;
    }
    return undefined;
  }

  getCounts(projectId: string): { idmlReports: number; articles: number; compositions: number } {
    return {
      idmlReports: this.idmlReportsByProject.get(projectId)?.size ?? 0,
      articles: this.articlesByProject.get(projectId)?.size ?? 0,
      compositions: this.issueCompositionsByProject.get(projectId)?.size ?? 0,
    };
  }

  getFileCount(projectId: string): number {
    return this.filesByProject.get(projectId)?.size ?? 0;
  }

  getIssuePlanCount(projectId: string): number {
    return this.issuePlansByProject.get(projectId)?.size ?? 0;
  }
}
