import { RevisionDraft, RevisionReview } from '../../packages/contracts/src/agent-proposals.ts';
import { VersionedIssuePlanSchema, type VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import type { StructuredArticle } from '../../packages/contracts/src/r14/docx-content.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import { estimateHeuristicPageRange, validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { compareManuscripts } from './manuscript-revisions.ts';
import type { ProjectRepository } from './repository.ts';
import type { z } from 'zod';

type RevisionDraftInput = z.infer<typeof RevisionDraft>;
type ReplacementEntry = RevisionDraftInput['replacements'][number];
type RevisionChangeSummary = z.infer<typeof RevisionReview>['changes'][number];
type PlanArticle = VersionedIssuePlan['articles'][number];
type ManuscriptDiff = Awaited<ReturnType<typeof compareManuscripts>>;

function hasInvalidBasePlanState(base: VersionedIssuePlan, input: RevisionDraftInput): boolean {
  if (base.version !== input.expectedVersion) return true;
  if (base.projectId !== input.projectId) return true;
  if (base.isSampleData) return true;
  if (base.status === 'processing') return true;
  if (base.compositionProfileRef) return true;
  return base.articles.length > 100;
}

function loadEligibleBasePlan(repo: ProjectRepository, input: RevisionDraftInput): VersionedIssuePlan {
  const base = repo.getIssuePlan(input.planId);
  if (!base || hasInvalidBasePlanState(base, input)) {
    throw new Error('REVISION_BASE_UNAVAILABLE');
  }
  if (repo.getProject(input.projectId)?.isSampleData !== false) {
    throw new Error('REVISION_BASE_UNAVAILABLE');
  }
  return base;
}

function indexPendingReplacements(
  replacements: RevisionDraftInput['replacements'],
): Map<number, ReplacementEntry> {
  const pending = new Map(replacements.map((row) => [row.position, row]));
  if (pending.size !== replacements.length) {
    throw new Error('REPEATED_POSITION');
  }
  return pending;
}

function collectBaseArticleHashes(
  repo: ProjectRepository,
  articles: VersionedIssuePlan['articles'],
): Set<string> {
  const hashes = new Set<string>();
  for (const item of articles) {
    const source = repo.getArticle(item.articleId);
    if (!source || source.isSampleData) {
      throw new Error('REVISION_BASE_UNAVAILABLE');
    }
    hashes.add(source.sourceSha256);
  }
  return hashes;
}

function isArticleLockedForRevision(base: VersionedIssuePlan, item: PlanArticle): boolean {
  if (item.locked) return true;
  const constraints = base.sectionConstraints;
  if (!constraints) return false;
  return constraints.some((section) => section.sectionId === item.sectionId && section.locked);
}

function isNonSampleReplacementSet(params: {
  old: StructuredArticle | undefined;
  original: UploadedFileRecord | undefined;
  revised: UploadedFileRecord | undefined;
  article: StructuredArticle | undefined;
}): params is {
  old: StructuredArticle;
  original: UploadedFileRecord;
  revised: UploadedFileRecord;
  article: StructuredArticle;
} {
  const { old, original, revised, article } = params;
  if (!old || !original) return false;
  if (!revised || !article) return false;
  if (original.isSampleData) return false;
  if (revised.isSampleData) return false;
  return !article.isSampleData;
}

function matchesExpectedSourceHashes(params: {
  original: UploadedFileRecord;
  revised: UploadedFileRecord;
  article: StructuredArticle;
  entry: ReplacementEntry;
  hashes: ReadonlySet<string>;
}): boolean {
  const { original, revised, article, entry, hashes } = params;
  if (article.sourceFileId !== entry.fileId) return false;
  if (revised.status !== 'parsed') return false;
  if (original.sha256 !== entry.originalSha256) return false;
  if (revised.sha256 !== entry.sourceSha256) return false;
  if (hashes.has(entry.sourceSha256)) return false;
  return article.segments.length > 0;
}

function resolveReplacementSources(params: {
  repo: ProjectRepository;
  item: PlanArticle;
  entry: ReplacementEntry;
  hashes: ReadonlySet<string>;
}): { original: UploadedFileRecord; revised: UploadedFileRecord; article: StructuredArticle } {
  const { repo, item, entry, hashes } = params;
  const old = repo.getArticle(item.articleId);
  const original = old ? repo.getFile(old.sourceFileId) : undefined;
  const revised = repo.getFile(entry.fileId);
  const article = repo.getArticleByFileId(entry.fileId);
  const records = { old, original, revised, article };
  if (!isNonSampleReplacementSet(records)) {
    throw new Error('REVISION_SOURCE_UNAVAILABLE');
  }
  if (!matchesExpectedSourceHashes({ ...records, entry, hashes })) {
    throw new Error('REVISION_SOURCE_UNAVAILABLE');
  }
  return { original: records.original, revised: records.revised, article: records.article };
}

function buildChangeSummary(params: {
  item: PlanArticle;
  original: UploadedFileRecord;
  revised: UploadedFileRecord;
  diff: ManuscriptDiff;
  estimate: ReturnType<typeof estimateHeuristicPageRange>;
  previousTarget: boolean;
}): RevisionChangeSummary {
  const { item, original, revised, diff, estimate, previousTarget } = params;
  const { summary } = diff;
  return {
    position: item.position,
    original: original.sanitizedName.slice(0, 160),
    revised: revised.sanitizedName.slice(0, 160),
    originalBlocks: summary.originalBlocks,
    revisedBlocks: summary.revisedBlocks,
    ranges: diff.changes.length,
    formatting: diff.changes.filter((change) => change.kind === 'formatting').length,
    notesChanged: summary.noteRecordsDiffer,
    addedMedia: summary.media.added,
    removedMedia: summary.media.removed,
    inspectObjects: summary.needsObjectReview || summary.media.unresolved,
    previousTarget,
    previousMin: item.estimatedPages.min,
    previousMax: item.estimatedPages.max,
    nextMin: estimate.min,
    nextMax: estimate.max,
    disposition: summary.revisedDisposition,
  };
}

function updateArticleForReplacement(
  item: PlanArticle,
  articleId: string,
  estimate: ReturnType<typeof estimateHeuristicPageRange>,
  previousTarget: boolean,
): void {
  item.articleId = articleId;
  item.estimatedPages = estimate;
  item.reviewRequired = true;
  item.bindingStatus = previousTarget ? 'inferred' : 'unassigned';
  if (!previousTarget) {
    item.targetStoryId = null;
    item.targetIssueFileId = null;
  }
}

async function applyArticleReplacement(params: {
  repo: ProjectRepository;
  projectId: string;
  base: VersionedIssuePlan;
  item: PlanArticle;
  entry: ReplacementEntry;
  hashes: Set<string>;
}): Promise<{ change: RevisionChangeSummary; comparisonFingerprint: string }> {
  const { repo, projectId, base, item, entry, hashes } = params;
  if (isArticleLockedForRevision(base, item)) {
    throw new Error('REVISION_LOCKED');
  }
  const { original, revised, article } = resolveReplacementSources({ repo, item, entry, hashes });
  hashes.add(entry.sourceSha256);
  const diff = await compareManuscripts(
    repo,
    projectId,
    { fileId: original.fileId, sourceSha256: entry.originalSha256 },
    entry,
  );
  const estimate = estimateHeuristicPageRange(article);
  const previousTarget = Boolean(item.targetStoryId && item.targetIssueFileId);
  const change = buildChangeSummary({ item, original, revised, diff, estimate, previousTarget });
  updateArticleForReplacement(item, article.articleId, estimate, previousTarget);
  return { change, comparisonFingerprint: fingerprint(diff) };
}

function buildRevisedPlan(params: {
  base: VersionedIssuePlan;
  articles: PlanArticle[];
  replacements: RevisionDraftInput['replacements'];
  id: string;
  draftTitle: string;
}): VersionedIssuePlan {
  const { base, articles, replacements, id, draftTitle } = params;
  return VersionedIssuePlanSchema.parse({
    ...base,
    derivedFrom: {
      planId: base.planId,
      version: base.version,
      purpose: 'manuscript-revision',
      changes: replacements.map((row) => ({
        position: row.position,
        originalSha256: row.originalSha256,
        replacementSha256: row.sourceSha256,
      })),
    },
    planId: id,
    version: 1,
    issueTitle: draftTitle,
    updatedAt: new Date().toISOString(),
    status: 'proposed',
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
    articles,
  });
}

function buildRevisionReview(params: {
  base: VersionedIssuePlan;
  articles: PlanArticle[];
  changes: RevisionChangeSummary[];
  draftTitle: string;
  targetPages: number;
  warningCount: number;
}) {
  const { base, articles, changes, draftTitle, targetPages, warningCount } = params;
  const affectedImages = (base.plannedImages ?? []).filter(
    (image) => !articles.some((item) => item.articleId === image.articleId),
  ).length;
  return RevisionReview.parse({
    affectedImages,
    issue: base.issueTitle.slice(0, 160),
    draftTitle,
    changes,
    unchanged: articles.length - changes.length,
    minPages: articles.reduce((total, article) => total + article.estimatedPages.min, 0),
    maxPages: articles.reduce((total, article) => total + article.estimatedPages.max, 0),
    targetPages,
    warningCount,
  });
}

async function applyAllReplacements(params: {
  repo: ProjectRepository;
  projectId: string;
  base: VersionedIssuePlan;
  articles: PlanArticle[];
  pending: Map<number, ReplacementEntry>;
  hashes: Set<string>;
}): Promise<{ changes: RevisionChangeSummary[]; comparisons: string[] }> {
  const { repo, projectId, base, articles, pending, hashes } = params;
  const changes: RevisionChangeSummary[] = [];
  const comparisons: string[] = [];
  for (const item of articles) {
    const entry = pending.get(item.position);
    if (!entry) continue;
    pending.delete(item.position);
    const result = await applyArticleReplacement({ repo, projectId, base, item, entry, hashes });
    changes.push(result.change);
    comparisons.push(result.comparisonFingerprint);
  }
  if (pending.size) throw new Error('POSITION_UNAVAILABLE');
  return { changes, comparisons };
}

export async function prepareRevision(repo: ProjectRepository, input: RevisionDraftInput) {
  const { projectId, planId, replacements } = input;
  const base = loadEligibleBasePlan(repo, input);
  const pending = indexPendingReplacements(replacements);
  const hashes = collectBaseArticleHashes(repo, base.articles);
  const articles = structuredClone(base.articles);
  const { changes, comparisons } = await applyAllReplacements({
    repo,
    projectId,
    base,
    articles,
    pending,
    hashes,
  });

  const identity = fingerprint([base, articles, comparisons]);
  const id = 'revision-' + identity.slice(0, 32);
  if (repo.getIssuePlan(id)) throw new Error('REVISION_ALREADY_EXISTS');

  const draftTitle = base.issueTitle.slice(0, 128) + ' · Revizyon ' + identity.slice(0, 8);
  const plan = buildRevisedPlan({ base, articles, replacements, id, draftTitle });
  const { warnings } = validateIssuePlanProposal(plan, repo.getValidationContextForProject(projectId));
  const review = buildRevisionReview({
    base,
    articles,
    changes,
    draftTitle,
    targetPages: plan.targetPageBudget,
    warningCount: warnings.length,
  });
  if (fingerprint(repo.getIssuePlan(planId) ?? null) !== fingerprint(base)) {
    throw new Error('REVISION_BASE_UNAVAILABLE');
  }
  return { plan, review, digest: fingerprint([identity, review, warnings]) };
}
