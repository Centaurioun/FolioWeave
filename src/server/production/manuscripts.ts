import { sourceForPlan } from '../agent-layout.ts';
import { compileArticleForComposition } from '../compiled-manuscript-composition.ts';
import { reviewWordTransfer, TransferReviewRequired } from '../word-template-transfer.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { inspectProjectManuscriptDetailed } from '../manuscript-readiness.ts';
import type { ProjectRepository } from '../repository.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/r14/issue-plan.ts';
import { IssueError } from './issue.ts';

const TEMPLATE_REVIEWABLE_ISSUES = new Set([
  'paragraph_alignment',
  'paragraph_property',
  'run_property',
  'character_style',
  'blank_paragraph',
  'bookmark',
  'review_required',
]);

const HARD_SOURCE_ISSUES = new Set([
  'unsupported_content',
  'identity_mismatch',
  'compiler_error',
  'source_unavailable',
]);

// Only an exact secondary XML/IR agreement may route a blocked source to typography review.
async function templateReview(repo: ProjectRepository, projectId: string, fileId: string) {
  const record = repo.getArticleByFileId(fileId);
  if (!record) return { reason: 'article_missing' };
  try {
    const { article, bytes, file } = sourceForPlan(repo, projectId, record.articleId);
    if (file.fileId !== fileId) return { reason: 'identity_mismatch' };
    const { compilation, coverage, lossReportDigest, reconciliation } = await compileArticleForComposition({
      article,
      sourceDocxBytes: bytes,
    });
    if (coverage.requiresReview || reconciliation.unexplainedBlockCount > 0) return { reason: 'source_coverage' };
    const review = await reviewWordTransfer(article, bytes, compilation, lossReportDigest, null, true);
    return {
      requiresEditorApproval: true,
      spacers: review.blankPositions.length,
      propertyCount: review.properties.length,
    };
  } catch (error) {
    return { reason: error instanceof TransferReviewRequired ? error.reason : 'inspection_failed' };
  }
}

export async function manuscriptWindow(
  repo: ProjectRepository,
  plan: VersionedIssuePlan,
  offset: number,
  expectedSnapshot?: string,
) {
  const sources = [...plan.articles]
    .sort((a, b) => a.position - b.position)
    .map((item) => {
      const article = repo.getArticle(item.articleId);
      const file = article && repo.getFile(article.sourceFileId);
      const valid =
        article &&
        !article.isSampleData &&
        file &&
        !file.isSampleData &&
        file.projectId === plan.projectId &&
        file.sha256 === article.sourceSha256 &&
        file.kind === 'docx';
      if (!valid) throw new IssueError('SOURCE_CHANGED');
      return { position: item.position, fileId: file.fileId, sourceSha256: file.sha256, status: file.status };
    });
  const snapshot = fingerprint([plan, sources]);
  if ((expectedSnapshot || offset) && snapshot !== expectedSnapshot) throw new IssueError('RESTART_PAGINATION');

  const items = [];
  for (const row of sources.slice(offset, offset + 4)) {
    const detailed = await inspectProjectManuscriptDetailed(repo, plan.projectId, row.fileId);
    if (!detailed || detailed.report.sourceSha256 !== row.sourceSha256) throw new IssueError('SOURCE_CHANGED');
    const { report: diagnostic, reviewGroups, reconciliation } = detailed;
    const editorHold = diagnostic.issues.some((f) => f.code === 'revision') ? 'tracked-changes' : null;
    const requiresSourceReview =
      Boolean(editorHold) ||
      row.status !== 'parsed' ||
      diagnostic.status === 'blocked' ||
      diagnostic.status === 'unavailable' ||
      Boolean(reconciliation?.unexplainedBlockCount) ||
      diagnostic.issues.some((f) => HARD_SOURCE_ISSUES.has(f.code));
    const canTryTemplate =
      diagnostic.status === 'blocked' &&
      row.status === 'parsed' &&
      !reconciliation?.unexplainedBlockCount &&
      diagnostic.issues.every((i) => TEMPLATE_REVIEWABLE_ISSUES.has(i.code));
    const assessment = canTryTemplate ? await templateReview(repo, plan.projectId, row.fileId) : null;
    const transfer = assessment && !('reason' in assessment) ? assessment : null;
    const transferBlocker =
      assessment && 'reason' in assessment
        ? assessment.reason
        : !assessment && requiresSourceReview
          ? 'source_findings'
          : null;
    const inspectionDigest = fingerprint([
      snapshot,
      row.fileId,
      row.sourceSha256,
      diagnostic.status,
      diagnostic.sourceBlocks,
      reviewGroups,
      reconciliation?.reconciliationDigest ?? null,
    ]);
    items.push({
      ...row,
      editorHold,
      transferBlocker,
      templateReview: transfer,
      readiness: diagnostic.status,
      requiresSourceReview,
      blocks: diagnostic.sourceBlocks,
      reviewGroups,
      reconciliation,
      snapshotBinding: {
        snapshot,
        sourceSha256: row.sourceSha256,
        reconciliationDigest: reconciliation?.reconciliationDigest ?? null,
        inspectionDigest,
      },
      issueCount: diagnostic.issues.length,
      findings: diagnostic.issues.slice(0, 10),
      next: transfer
        ? 'preview_word_transfer'
        : requiresSourceReview
          ? 'inspect_word_objects'
          : diagnostic.issues.length
            ? 'get_manuscript_findings'
            : 'preview_word_transfer',
    });
  }
  const end = offset + items.length;
  return {
    snapshot,
    items,
    trackedChangesPolicy: 'hold-for-editor',
    total: sources.length,
    nextOffset: end < sources.length ? end : null,
    scope: 'source-only',
    layoutVerified: false,
  };
}
