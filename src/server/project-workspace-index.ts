import type { IssueCompositionRecord, ProjectRecord, StructuredArticle, UploadedFileRecord, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';

/** Owns the project's read indexes and in-memory response revision. */
export class ProjectWorkspaceIndex {
  private readonly files = new Map<string, Map<string, UploadedFileRecord>>();
  private readonly articles = new Map<string, Map<string, StructuredArticle>>();
  private readonly issuePlans = new Map<string, Map<string, VersionedIssuePlan>>();
  private readonly issueCompositions = new Map<string, Map<string, IssueCompositionRecord>>();
  private readonly revisions = new Map<string, number>();

  clear(): void {
    this.files.clear();
    this.articles.clear();
    this.issuePlans.clear();
    this.issueCompositions.clear();
    this.revisions.clear();
  }

  filesFor(projectId: string): ReadonlyMap<string, UploadedFileRecord> | undefined { return this.files.get(projectId); }
  articlesFor(projectId: string): ReadonlyMap<string, StructuredArticle> | undefined { return this.articles.get(projectId); }
  plansFor(projectId: string): ReadonlyMap<string, VersionedIssuePlan> | undefined { return this.issuePlans.get(projectId); }
  compositionsFor(projectId: string): ReadonlyMap<string, IssueCompositionRecord> | undefined { return this.issueCompositions.get(projectId); }

  revisionFor(projectId: string, projectExists: boolean): number | undefined {
    return projectExists ? this.revisions.get(projectId) ?? 1 : undefined;
  }

  bumpRevision(projectId: string): number {
    const revision = (this.revisions.get(projectId) ?? 0) + 1;
    this.revisions.set(projectId, revision);
    return revision;
  }

  resetRevisions(projects: Iterable<ProjectRecord>): void {
    this.revisions.clear();
    for (const project of projects) this.revisions.set(project.projectId, 1);
  }

  snapshotRevisions(): Map<string, number> { return new Map(this.revisions); }
  restoreRevisions(snapshot: ReadonlyMap<string, number>): void {
    this.revisions.clear();
    for (const [projectId, revision] of snapshot) this.revisions.set(projectId, revision);
  }

  indexFile(file: UploadedFileRecord): void { this.bucket(this.files, file.projectId).set(file.fileId, file); }
  indexArticle(projectId: string, article: StructuredArticle): void { this.bucket(this.articles, projectId).set(article.articleId, article); }
  indexPlan(plan: VersionedIssuePlan): void { this.bucket(this.issuePlans, plan.projectId).set(plan.planId, plan); }
  indexComposition(record: IssueCompositionRecord): void { this.bucket(this.issueCompositions, record.projectId).set(record.compositionId, record); }

  rebuild(files: Iterable<UploadedFileRecord>, articles: Iterable<StructuredArticle>, issuePlans: Iterable<VersionedIssuePlan>, issueCompositions: Iterable<IssueCompositionRecord>): void {
    this.files.clear();
    this.articles.clear();
    this.issuePlans.clear();
    this.issueCompositions.clear();
    const projectByFileId = new Map<string, string>();
    for (const file of files) {
      this.indexFile(file);
      projectByFileId.set(file.fileId, file.projectId);
    }
    for (const article of articles) {
      const projectId = projectByFileId.get(article.sourceFileId);
      if (projectId) this.indexArticle(projectId, article);
    }
    for (const plan of issuePlans) this.indexPlan(plan);
    for (const composition of issueCompositions) this.indexComposition(composition);
  }

  private bucket<T>(index: Map<string, Map<string, T>>, projectId: string): Map<string, T> {
    let bucket = index.get(projectId);
    if (!bucket) {
      bucket = new Map();
      index.set(projectId, bucket);
    }
    return bucket;
  }
}
