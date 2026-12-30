import { createHash } from 'node:crypto';
import { z } from 'zod';
import { IssueCompositionArticleSchema, IssueCompositionRecordV2Schema } from '../../packages/contracts/src/index.ts';
import { inspectIdmlArchiveSession } from '../../packages/idml-core/src/index.ts';
import { reconcileEditorialContent } from './editorial-reconciliation.ts';
import { validateAndResolveCompiledArticle } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const review = z.object({
  articles: z.array(IssueCompositionArticleSchema),
  requestDigest: hash, derivativeSha256: hash,
  wordTemplateTransfers: z.array(z.object({
    articleId: z.string(), sourceSha256: hash, lossReportDigest: hash, reviewDigest: hash,
    properties: z.array(z.string()), blankPositions: z.array(z.number().int().nonnegative()),
    spacerStyleId: z.string().nullable(), policy: z.literal('editor-reviewed-template-typography-v1'),
  })).optional(),
});
export async function editorialDelivery(repo: ProjectRepository, record: z.infer<typeof IssueCompositionRecordV2Schema>,
  qc: Buffer, bytes: Buffer, linkedSha256?: string) {
  const report = review.parse(JSON.parse(qc.toString('utf8')));
  const expected = linkedSha256 ?? record.derivativeSha256;
  if (report.requestDigest !== record.requestDigest || report.derivativeSha256 !== record.derivativeSha256 ||
      report.articles.length !== record.articles.length || createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('EDITORIAL_OUTPUT_CHANGED');
  }
  const session = await inspectIdmlArchiveSession(bytes, { fileId: 'editorial-output', fileName: 'output.idml' });
  if (session.report.status !== 'parsed' || session.sha256 !== expected) throw new Error('EDITORIAL_OUTPUT_UNREADABLE');
  const transfers = new Map(report.wordTemplateTransfers?.map(t => [t.articleId, t]));
  if (transfers.size !== (report.wordTemplateTransfers?.length ?? 0)) throw new Error('DUPLICATE_TRANSFER');
  const stories = new Set<string>();
  const articles = [];
  for (const [index, binding] of record.articles.entries()) {
    const requested = report.articles[index];
    const article = repo.getArticle(binding.articleId);
    const file = repo.getFile(binding.docxFileId);
    const source = repo.getFileBuffer(binding.docxFileId);
    const approval = transfers.get(binding.articleId);
    const metadata = record.compositionMetadata?.articleLossReportDigests.find(a => a.articleId === binding.articleId);
    if (!metadata || !article || article.isSampleData || !file || file.projectId !== record.projectId ||
        file.kind !== 'docx' || file.status !== 'parsed' || file.isSampleData || file.sha256 !== binding.docxSha256 ||
        !source || source.length !== file.sizeBytes || article.sourceFileId !== file.fileId ||
        article.sourceSha256 !== file.sha256 || requested.articleId !== binding.articleId ||
        requested.docxSha256 !== binding.docxSha256 || requested.docxFileId !== file.fileId ||
        requested.targetStoryId !== binding.targetStoryId || stories.has(binding.targetStoryId) ||
        metadata.lossReportDigest !== requested.lossReportDigest ||
        (approval && (approval.sourceSha256 !== file.sha256 || approval.lossReportDigest !== metadata.lossReportDigest))) {
      throw new Error('EDITORIAL_ARTICLE_CHANGED');
    }
    const compiled = await validateAndResolveCompiledArticle({ article, requested, sourceDocxBytes: source,
      capabilities: record.compositionMetadata?.capabilities, reviewedTransfer: approval });
    if (compiled.compilation.ir.fingerprints.representationSha256 !== metadata.irRepresentationSha256) {
      throw new Error('EDITORIAL_REPRESENTATION_CHANGED');
    }
    const evidence = reconcileEditorialContent([compiled], session).articles[0];
    if (evidence.requiresSpacingReview) throw new Error('WORD_SPACER_STYLE_REQUIRED');
    stories.add(binding.targetStoryId);
    transfers.delete(binding.articleId);
    articles.push({ ...evidence, reviewedTemplateTypography: Boolean(approval) });
  }
  if (transfers.size) throw new Error('UNBOUND_EDITORIAL_TRANSFER');
  return { validationStatus: 'structural', nativeLayoutVerified: false, proofOfVisibleText: false,
    outputSha256: expected, articles, paragraphs: articles.reduce((n, a) => n + a.paragraphs, 0),
    sourceRuns: articles.reduce((n, a) => n + a.evidence.reduce((sum, b) => sum + b.sourceRuns, 0), 0) };
}
