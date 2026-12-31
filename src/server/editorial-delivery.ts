import { createHash } from 'node:crypto';
import { z } from 'zod';
import { IssueCompositionArticleSchema, IssueCompositionRecordV2Schema } from '../../packages/contracts/src/r14/issue-composition.ts';
import { inspectIdmlArchiveSession, type ValidatedArchiveSession } from '../../packages/idml-core/src/index.ts';
import { reconcileEditorialContent } from './editorial-reconciliation.ts';
import { validateAndResolveCompiledArticle } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const review = z.object({
  articles: z.array(IssueCompositionArticleSchema),
  requestDigest: hash,
  derivativeSha256: hash,
  wordTemplateTransfers: z.array(z.object({
    articleId: z.string(),
    sourceSha256: hash,
    lossReportDigest: hash,
    reviewDigest: hash,
    properties: z.array(z.string()),
    blankPositions: z.array(z.number().int().nonnegative()),
    spacerStyleId: z.string().nullable(),
    policy: z.literal('editor-reviewed-template-typography-v1'),
  })).optional(),
});

type CompositionRecord = z.infer<typeof IssueCompositionRecordV2Schema>;
type ReviewReport = z.infer<typeof review>;
type TransferApproval = NonNullable<ReviewReport['wordTemplateTransfers']>[number];
type CompositionBinding = CompositionRecord['articles'][number];
type RequestedArticle = ReviewReport['articles'][number];
type ArticleLossReportDigest = NonNullable<CompositionRecord['compositionMetadata']>['articleLossReportDigests'][number];

type EditorialDeliveryContext = {
  repo: ProjectRepository;
  record: CompositionRecord;
  session: ValidatedArchiveSession;
  transfers: Map<string, TransferApproval>;
  stories: Set<string>;
};

function verifyOutputEnvelope(
  report: ReviewReport,
  record: CompositionRecord,
  bytes: Buffer,
  expectedSha256: string,
): void {
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (report.requestDigest !== record.requestDigest || report.derivativeSha256 !== record.derivativeSha256) {
    throw new Error('EDITORIAL_OUTPUT_CHANGED');
  }
  if (report.articles.length !== record.articles.length || actualSha !== expectedSha256) {
    throw new Error('EDITORIAL_OUTPUT_CHANGED');
  }
}

function isParsedProjectDocx(
  file: ReturnType<ProjectRepository['getFile']>,
  projectId: string,
): file is NonNullable<ReturnType<ProjectRepository['getFile']>> {
  if (!file || file.isSampleData) return false;
  if (file.projectId !== projectId || file.kind !== 'docx') return false;
  return file.status === 'parsed';
}

function isValidDocxSourceFile(
  file: ReturnType<ProjectRepository['getFile']>,
  source: Buffer | undefined,
  record: CompositionRecord,
  binding: CompositionBinding,
): file is NonNullable<ReturnType<ProjectRepository['getFile']>> {
  if (!isParsedProjectDocx(file, record.projectId) || file.sha256 !== binding.docxSha256) return false;
  return Boolean(source && source.length === file.sizeBytes);
}

function isMatchingArticleSource(
  article: ReturnType<ProjectRepository['getArticle']>,
  file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
): article is NonNullable<ReturnType<ProjectRepository['getArticle']>> {
  if (!article || article.isSampleData) return false;
  return article.sourceFileId === file.fileId && article.sourceSha256 === file.sha256;
}

function isMatchingRequestedBinding(
  article: ReturnType<ProjectRepository['getArticle']>,
  file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
  requested: RequestedArticle,
  binding: CompositionBinding,
): article is NonNullable<ReturnType<ProjectRepository['getArticle']>> {
  if (!isMatchingArticleSource(article, file)) return false;
  if (requested.articleId !== binding.articleId || requested.docxSha256 !== binding.docxSha256) return false;
  return requested.docxFileId === file.fileId && requested.targetStoryId === binding.targetStoryId;
}

function isValidTransferApproval(
  approval: TransferApproval | undefined,
  fileSha256: string,
  lossReportDigest: string,
): boolean {
  if (!approval) return true;
  return approval.sourceSha256 === fileSha256 && approval.lossReportDigest === lossReportDigest;
}

function validateDeliveryArticleInputs(params: {
  ctx: EditorialDeliveryContext;
  binding: CompositionBinding;
  requested: RequestedArticle;
  article: ReturnType<ProjectRepository['getArticle']>;
  file: ReturnType<ProjectRepository['getFile']>;
  source: Buffer | undefined;
  approval: TransferApproval | undefined;
  metadata: ArticleLossReportDigest | undefined;
}): {
  article: NonNullable<ReturnType<ProjectRepository['getArticle']>>;
  source: Buffer;
  metadata: ArticleLossReportDigest;
} {
  const { ctx, binding, requested, article, file, source, approval, metadata } = params;
  if (!metadata || ctx.stories.has(binding.targetStoryId)) {
    throw new Error('EDITORIAL_ARTICLE_CHANGED');
  }
  if (!isValidDocxSourceFile(file, source, ctx.record, binding) || !source) {
    throw new Error('EDITORIAL_ARTICLE_CHANGED');
  }
  if (!isMatchingRequestedBinding(article, file, requested, binding)) {
    throw new Error('EDITORIAL_ARTICLE_CHANGED');
  }
  if (metadata.lossReportDigest !== requested.lossReportDigest) {
    throw new Error('EDITORIAL_ARTICLE_CHANGED');
  }
  if (!isValidTransferApproval(approval, file.sha256, metadata.lossReportDigest)) {
    throw new Error('EDITORIAL_ARTICLE_CHANGED');
  }
  return { article, source, metadata };
}

async function reconcileDeliveryArticle(
  ctx: EditorialDeliveryContext,
  binding: CompositionBinding,
  requested: RequestedArticle,
) {
  const article = ctx.repo.getArticle(binding.articleId);
  const file = ctx.repo.getFile(binding.docxFileId);
  const source = ctx.repo.getFileBuffer(binding.docxFileId);
  const approval = ctx.transfers.get(binding.articleId);
  const metadata = ctx.record.compositionMetadata?.articleLossReportDigests.find(
    (a) => a.articleId === binding.articleId,
  );
  const verified = validateDeliveryArticleInputs({
    ctx, binding, requested, article, file, source, approval, metadata,
  });

  const compiled = await validateAndResolveCompiledArticle({
    article: verified.article,
    requested,
    sourceDocxBytes: verified.source,
    capabilities: ctx.record.compositionMetadata?.capabilities,
    reviewedTransfer: approval,
  });
  if (compiled.compilation.ir.fingerprints.representationSha256 !== verified.metadata.irRepresentationSha256) {
    throw new Error('EDITORIAL_REPRESENTATION_CHANGED');
  }
  const evidence = reconcileEditorialContent([compiled], ctx.session).articles[0];
  if (evidence.requiresSpacingReview) throw new Error('WORD_SPACER_STYLE_REQUIRED');
  ctx.stories.add(binding.targetStoryId);
  ctx.transfers.delete(binding.articleId);
  return { ...evidence, reviewedTemplateTypography: Boolean(approval) };
}

function buildTransferApprovalMap(
  list: ReviewReport['wordTemplateTransfers'],
): Map<string, TransferApproval> {
  const transfers = new Map(list?.map((t) => [t.articleId, t]));
  if (transfers.size !== (list?.length ?? 0)) {
    throw new Error('DUPLICATE_TRANSFER');
  }
  return transfers;
}

function countEditorialSourceRuns(
  articles: ReadonlyArray<{ evidence: ReadonlyArray<{ sourceRuns: number }> }>,
): number {
  return articles.reduce((n, a) => n + a.evidence.reduce((sum, b) => sum + b.sourceRuns, 0), 0);
}

async function openVerifiedOutputSession(bytes: Buffer, expectedSha256: string): Promise<ValidatedArchiveSession> {
  const session = await inspectIdmlArchiveSession(bytes, { fileId: 'editorial-output', fileName: 'output.idml' });
  if (session.report.status !== 'parsed' || session.sha256 !== expectedSha256) {
    throw new Error('EDITORIAL_OUTPUT_UNREADABLE');
  }
  return session;
}

export async function editorialDelivery(
  repo: ProjectRepository,
  record: CompositionRecord,
  qc: Buffer,
  bytes: Buffer,
  linkedSha256?: string,
) {
  const report = review.parse(JSON.parse(qc.toString('utf8')));
  const expected = linkedSha256 ?? record.derivativeSha256;
  if (!expected) {
    throw new Error('EDITORIAL_OUTPUT_CHANGED');
  }
  verifyOutputEnvelope(report, record, bytes, expected);
  const session = await openVerifiedOutputSession(bytes, expected);
  const transfers = buildTransferApprovalMap(report.wordTemplateTransfers);

  const stories = new Set<string>();
  const ctx: EditorialDeliveryContext = { repo, record, session, transfers, stories };
  const articles = [];
  for (const [index, binding] of record.articles.entries()) {
    articles.push(await reconcileDeliveryArticle(ctx, binding, report.articles[index]));
  }
  if (transfers.size) throw new Error('UNBOUND_EDITORIAL_TRANSFER');

  return {
    validationStatus: 'structural',
    nativeLayoutVerified: false,
    proofOfVisibleText: false,
    outputSha256: expected,
    articles,
    paragraphs: articles.reduce((n, a) => n + a.paragraphs, 0),
    sourceRuns: countEditorialSourceRuns(articles),
  };
}
