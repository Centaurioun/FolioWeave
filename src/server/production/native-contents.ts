import { createHash } from 'node:crypto';
import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/r14/issue-composition.ts';
import type { ProjectRepository } from '../repository.ts';
import type { readNativeDelivery } from '../native-issue-delivery.ts';
import { sourceForPlan } from '../agent-layout.ts';
import { rtfHeader, rtfText } from './editable-word.ts';

type NativeReceipt = Awaited<ReturnType<typeof readNativeDelivery>>['receipt'];
type CompositionRecordInput = ReturnType<ProjectRepository['getIssueComposition']>;
type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type PlanArticle = IssuePlan['articles'][number];

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f\u2028\u2029]/u;

function narrowCompleteCompositionRecord(record: CompositionRecordInput) {
  if (!isIssueCompositionRecordComplete(record)) {
    throw new Error('CONTENTS_OUTPUT_CHANGED');
  }
  return record;
}

type CompleteCompositionRecord = ReturnType<typeof narrowCompleteCompositionRecord>;
type CompositionArticle = CompleteCompositionRecord['articles'][number];

function resolveValidatedPlanAndLabels(
  repo: ProjectRepository,
  record: CompleteCompositionRecord,
  receipt: NativeReceipt,
): { readonly plan: IssuePlan; readonly labels: NonNullable<NativeReceipt['pageLabels']> } {
  const plan = repo.getIssuePlan(record.planId);
  const labels = receipt.pageLabels;
  if (!plan || plan.isSampleData) throw new Error('CONTENTS_SCOPE_CHANGED');
  if (plan.version !== record.planVersion || plan.projectId !== record.projectId) {
    throw new Error('CONTENTS_SCOPE_CHANGED');
  }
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
  const measurements = receipt.articles.filter((a) => a.position === item.position);
  if (match.length !== 1 || measurements.length !== 1) {
    throw new Error('CONTENTS_PAGE_UNKNOWN');
  }
  const measurement = measurements[0];
  if (!measurement || measurement.unmeasuredFrameCount) {
    throw new Error('CONTENTS_PAGE_UNKNOWN');
  }
  if (measurement.firstComposedPageIndex == null) {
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
    });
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
