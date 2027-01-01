import { revisionParent } from './revision-native-baseline.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  NativeArticleStartSchema, NativeTocAndFolioConvergenceSchema,
} from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import { isIssueCompositionRecordComplete, type NativeStoryTargetCheck } from '../../../packages/contracts/src/index.ts';
import { updateTocAndFolios } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import type { NativeStageContext } from './neon106/native-stage-executor.ts';
import type { NativeStageRecord } from './neon106/native-run-stages.ts';
import { reservedContentsAnchor } from './native-contents-target.ts';
import { IssueError } from './issue.ts';
import type { ProjectRepository } from '../repository.ts';
import type { readNativeDelivery } from '../native-issue-delivery.ts';
import { sourceForPlan } from '../agent-layout.ts';
import { rtfHeader, rtfText } from './editable-word.ts';

type NativeReceipt = Awaited<ReturnType<typeof readNativeDelivery>>['receipt'];
type CompositionRecordInput = ReturnType<ProjectRepository['getIssueComposition']>;
type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type PlanArticle = IssuePlan['articles'][number];

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

function narrowCompleteCompositionRecord(record: CompositionRecordInput) {
  if (!isIssueCompositionRecordComplete(record)) {
    throw new Error('CONTENTS_OUTPUT_CHANGED');
  }
  return record;
}

type CompleteCompositionRecord = ReturnType<typeof narrowCompleteCompositionRecord>;
type CompositionArticle = CompleteCompositionRecord['articles'][number];

function currentCompositionPlan(repo: ProjectRepository, record: CompleteCompositionRecord) {
  const plan = repo.getIssuePlan(record.planId);
  if (!plan || plan.isSampleData) throw new Error('CONTENTS_SCOPE_CHANGED');
  if (plan.version !== record.planVersion || plan.projectId !== record.projectId) {
    throw new Error('CONTENTS_SCOPE_CHANGED');
  }
  return plan;
}

function resolveValidatedPlanAndLabels(
  repo: ProjectRepository,
  record: CompleteCompositionRecord,
  receipt: NativeReceipt,
): { readonly plan: IssuePlan; readonly labels: NonNullable<NativeReceipt['pageLabels']> } {
  const plan = currentCompositionPlan(repo, record);
  const labels = receipt.pageLabels;
  if (!labels || labels.length !== receipt.pages) throw new Error('CONTENTS_SCOPE_CHANGED');
  if (plan.articles.length !== receipt.articles.length || record.articles.length !== plan.articles.length) {
    throw new Error('CONTENTS_SCOPE_CHANGED');
  }
  return { plan, labels };
}

function matchesCompositionArticle(
  recordArticle: CompositionArticle,
  item: PlanArticle,
  file: { readonly sha256: string; readonly fileId: string },
): boolean {
  if (recordArticle.articleId !== item.articleId || recordArticle.targetStoryId !== item.targetStoryId) {
    return false;
  }
  return recordArticle.docxSha256 === file.sha256 && recordArticle.docxFileId === file.fileId;
}

function resolveMeasuredPageIndex(
  record: CompleteCompositionRecord,
  receipt: NativeReceipt,
  item: PlanArticle,
  file: { readonly sha256: string; readonly fileId: string },
): number {
  const match = record.articles.filter((a) => matchesCompositionArticle(a, item, file));
  if (match.length !== 1) throw new Error('CONTENTS_PAGE_UNKNOWN');
  const measurements = receipt.articles.filter((a) => a.position === item.position);
  if (measurements.length !== 1) throw new Error('CONTENTS_PAGE_UNKNOWN');
  const [measurement] = measurements;
  if (measurement.firstComposedPageIndex == null || measurement.unmeasuredFrameCount) {
    throw new Error('CONTENTS_PAGE_UNKNOWN');
  }
  return measurement.firstComposedPageIndex;
}

function assertValidContentsLabelAndTitle(
  label: string | null | undefined,
  title: string | null | undefined,
  labels: readonly (string | null)[],
): { readonly label: string; readonly title: string } {
  if (!label?.trim() || !title?.trim()) throw new Error('CONTENTS_REVIEW');
  if (labels.filter((l) => l === label).length !== 1) throw new Error('CONTENTS_REVIEW');
  if (CONTROL_CHAR_PATTERN.test(label) || CONTROL_CHAR_PATTERN.test(title)) {
    throw new Error('CONTENTS_REVIEW');
  }
  return { label, title };
}

export function nativeContents(
  repo: ProjectRepository,
  compositionId: string,
  receipt: NativeReceipt,
) {
  const record = narrowCompleteCompositionRecord(repo.getIssueComposition(compositionId));
  if (record.derivativeSha256 !== receipt.composed) {
    throw new Error('CONTENTS_OUTPUT_CHANGED');
  }
  const { plan, labels } = resolveValidatedPlanAndLabels(repo, record, receipt);
  const entries = [...plan.articles]
    .sort((a, b) => a.position - b.position)
    .map((item) => {
      const { file, article } = sourceForPlan(repo, plan.projectId, item.articleId);
      const page = resolveMeasuredPageIndex(record, receipt, item, file);
      const { label, title } = assertValidContentsLabelAndTitle(labels[page], article.title, labels);
      return { position: item.position, page: page + 1, label, title };
    })
    .sort((a, b) => a.page - b.page || a.position - b.position);
  const data = rtfHeader
    + entries.map((row) => '\\pard\\tqr\\tldot\\tx8400 ' + rtfText(row.title) + '\\tab ' + rtfText(row.label) + '\\par ').join('')
    + '}';
  const bytes = Buffer.from(data, 'ascii');
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    pdfSha256: receipt.pdf.sha256,
  };
}

type TocSummary = NativeStageRecord['tocConvergence'];
type Target = Parameters<typeof updateTocAndFolios>[0]['targetDocument'];
type TocReceipt = Awaited<ReturnType<typeof updateTocAndFolios>>;

function requireUnique<T>(values: readonly T[]) {
  if (new Set(values).size !== values.length) throw new IssueError('NATIVE_CONTENTS_SCOPE_CHANGED');
}

function requireOrderedPlan(ctx: NativeStageContext, articleStoryIds: readonly string[]) {
  const { repo, plan } = ctx;
  if (repo.getIssuePlan(plan.planId)?.version !== plan.version) throw new IssueError('NATIVE_CONTENTS_SCOPE_CHANGED');
  const articles = [...plan.articles].sort((a, b) => a.position - b.position);
  if (!articles.length || articleStoryIds.length !== articles.length) throw new IssueError('NATIVE_CONTENTS_SCOPE_CHANGED');
  requireUnique(articleStoryIds);
  requireUnique(articles.map(a => a.articleId));
  requireUnique(articles.map(a => a.position));
  requireUnique(articles.map(a => a.targetStoryId));
  return articles;
}

function checkedArticleStories(ctx: NativeStageContext) {
  return (ctx.ledger.stages.native_compose?.storyChecks ?? []).map(checkedStoryId);
}

function checkedStoryId(check: NativeStoryTargetCheck) {
  if (check.checkStatus !== 'verified-active' || check.storyContext !== 'document-active') {
    throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
  }
  if (!check.isActiveVisible || !check.visibleFrameCount) throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
  return check.storyId;
}

function validField(text: string, max: number) {
  return Boolean(text) && text === text.trim() && text.length <= max && !CONTROL_CHAR_PATTERN.test(text);
}

function boundTitle(ctx: NativeStageContext, item: PlanArticle, expectedHash?: string) {
  if (!item.targetStoryId || item.bindingStatus !== 'confirmed') throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
  const { article, file } = sourceForPlan(ctx.repo, ctx.plan.projectId, item.articleId);
  if (expectedHash && file.sha256 !== expectedHash) throw new IssueError('REVISION_PARENT_CHANGED');
  if (!validField(article.title, 160)) throw new IssueError('NATIVE_CONTENTS_TITLE_REVIEW');
  return article.title;
}

// The first INDD and its proof contain the pre-revision Word text. The
// subsequent update must verify the same rows before replacing their titles.
function contentsTitles(ctx: NativeStageContext, articles: readonly PlanArticle[], baseline: boolean) {
  const origin = ctx.plan.derivedFrom;
  if (ctx.composition.inputKind !== 'bound-template' || origin?.purpose !== 'manuscript-revision') {
    return articles.map(item => boundTitle(ctx, item));
  }
  const parent = revisionParent(ctx.repo, ctx.plan, origin);
  const originals = new Map(parent.articles.map(item => [item.position, item]));
  const changes = new Map(origin.changes.map(change => [change.position, change]));
  const sources = ctx.composition.styles.revisionBaseline;
  return articles.map(item => {
    const change = changes.get(item.position);
    if (!change) return boundTitle(ctx, item);
    const prior = originals.get(item.position);
    if (!prior || !sources?.has(item.articleId)) throw new IssueError('REVISION_PARENT_CHANGED');
    return baseline ? boundTitle(ctx, prior, change.originalSha256) : boundTitle(ctx, item, change.replacementSha256);
  });
}

function reservedInputs(
  ctx: NativeStageContext, articleStoryIds: readonly string[], tocStoryAnchor: string,
  baseline = ctx.ledger.stages.three_way_revision?.status !== 'running',
) {
  const articles = requireOrderedPlan(ctx, articleStoryIds);
  const ids = checkedArticleStories(ctx);
  if (ids.length !== articles.length || ids.some((id, index) => id !== articleStoryIds[index])) {
    throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
  }
  const articleTitles = contentsTitles(ctx, articles, baseline);
  if (new Set(articleTitles).size !== articles.length) throw new IssueError('NATIVE_CONTENTS_TITLE_REVIEW');
  return { tocStoryAnchor, articleStoryIds, articleTitles };
}

type ReservedInputs = ReturnType<typeof reservedInputs>;

const VerifiedContents = NativeTocAndFolioConvergenceSchema.extend({
  converged: z.literal(true),
  layoutConverged: z.literal(true),
  tocContentVerified: z.literal(true),
  mismatchedFolios: z.tuple([]),
  blankUnexpectedPages: z.tuple([]),
  articleStarts: z.array(NativeArticleStartSchema).min(1).max(500),
});

function verifiedStarts(summary: TocSummary, count: number) {
  const result = VerifiedContents.safeParse(summary);
  if (!result.success) throw new IssueError('NATIVE_CONTENTS_UNVERIFIED');
  const { articleStarts, tocEntriesCount } = result.data;
  if (articleStarts.length !== count || tocEntriesCount !== count) throw new IssueError('NATIVE_CONTENTS_UNVERIFIED');
  return articleStarts;
}

function verifiedRows(summary: TocSummary, inputs: ReservedInputs) {
  const starts = verifiedStarts(summary, inputs.articleTitles.length);
  return starts.map((start, i) => {
    if (start.storyId !== inputs.articleStoryIds[i] || !validField(start.pageLabel, 64)) {
      throw new IssueError('NATIVE_CONTENTS_START_CHANGED');
    }
    return { index: start.pageIndex, row: inputs.articleTitles[i] + '\t' + start.pageLabel };
  }).sort((a, b) => a.index - b.index).map(item => item.row);
}

export async function runNativeContentsStage(
  ctx: NativeStageContext, targetDocument: Target, articleStoryIds: readonly string[],
): Promise<TocReceipt> {
  const tocStoryAnchor = reservedContentsAnchor(ctx);
  const base = { runDir: ctx.runDir, targetDocument, runner: ctx.runner, articleStoryIds };
  if (!tocStoryAnchor) return updateTocAndFolios({ ...base, maxIterations: 3 });

  const inputs = reservedInputs(ctx, articleStoryIds, tocStoryAnchor);
  const previous = ctx.ledger.stages.native_toc_convergence;
  const revision = ctx.ledger.stages.three_way_revision?.status === 'running';
  const receipt = await updateTocAndFolios({
    ...base, ...inputs, maxIterations: 5,
    ...(revision ? { previousTocEntries: verifiedRows(previous?.tocConvergence, reservedInputs(ctx, articleStoryIds, tocStoryAnchor, true)) } : {}),
  });
  // Keep bounded non-convergence in the ledger as a failed measurement.
  if (!receipt.convergence.converged) return receipt;
  // The bridge checks exact ordered rows and page-label uniqueness.
  verifiedStarts(receipt.convergence, articleStoryIds.length);
  return receipt;
}

export async function verifyReopenedContents(
  ctx: NativeStageContext, targetDocument: Target, summary: TocSummary,
) {
  const tocStoryAnchor = reservedContentsAnchor(ctx);
  if (!tocStoryAnchor) return;
  if (!targetDocument.filePath) throw new IssueError('NATIVE_CONTENTS_REOPEN_REQUIRED');
  const ids = checkedArticleStories(ctx);
  const inputs = reservedInputs(ctx, ids, tocStoryAnchor);
  const prior = verifiedStarts(summary, ids.length);
  const receipt = await updateTocAndFolios({
    ...inputs, runDir: ctx.runDir, targetDocument, runner: ctx.runner,
    verifyOnly: true, allowUnsaved: false, stepName: 'verify-reopened-contents',
  });
  const current = verifiedStarts(receipt.convergence, ids.length);
  if (!isDeepStrictEqual(current, prior)) throw new IssueError('NATIVE_CONTENTS_START_CHANGED');
  const pageIndex = receipt.tocPageIndex;
  if (pageIndex === undefined || receipt.pages[pageIndex]?.pageIndex !== pageIndex) {
    throw new IssueError('NATIVE_CONTENTS_PAGE_UNMEASURED');
  }
  return { pageIndex, rows: receipt.tocEntries };
}
