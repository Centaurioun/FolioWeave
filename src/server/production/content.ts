import { join } from 'node:path';
import { z } from 'zod';
import { isIssueCompositionRecordComplete, type IssueCompositionRecordV2 } from '../../../packages/contracts/src/r14/issue-composition.ts';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { LocalArtifactStore } from '../artifact-store.ts';
import { editorialDelivery } from '../editorial-delivery.ts';
import { loadLayout } from '../agent-layout.ts';
import type { ProjectRepository } from '../repository.ts';
import { issue, IssueError, IssueKey, Window, windowOf } from './issue.ts';
import { readNativeStageLedger } from './neon106/native-run-stages.ts';

export const ContentSelection = IssueKey.extend({
  ...Window,
  compositionId: z.string().min(1).max(200),
  derivativeSha256: ProposalHash,
  position: z.number().int().positive().optional(),
  runRef: ProposalHash.optional(),
});

type IssuePlan = ReturnType<typeof issue>;
type ArtifactReader = Awaited<ReturnType<typeof LocalArtifactStore.openProductionReader>>;
type ArtifactRecord = NonNullable<Awaited<ReturnType<ArtifactReader['get']>>>;
type DeliveryLedger = Awaited<ReturnType<typeof editorialDelivery>>;
type CompleteSelectionRecord = IssueCompositionRecordV2 & {
  qcArtifactId: string;
  derivativeArtifactId: string;
};

function assertCompositionSelectionValid(
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  plan: IssuePlan,
  derivativeSha256: string,
): asserts record is CompleteSelectionRecord {
  if (!isIssueCompositionRecordComplete(record)) throw new IssueError('OUTPUT_SELECTION_CHANGED');
  if (record.planId !== plan.planId || record.planVersion !== plan.version) {
    throw new IssueError('OUTPUT_SELECTION_CHANGED');
  }
  if (record.projectId !== plan.projectId || record.derivativeSha256 !== derivativeSha256) {
    throw new IssueError('OUTPUT_SELECTION_CHANGED');
  }
  if (record.articles.length !== plan.articles.length) {
    throw new IssueError('OUTPUT_SELECTION_CHANGED');
  }
  if (!record.qcArtifactId || !record.derivativeArtifactId) {
    throw new IssueError('OUTPUT_SELECTION_CHANGED');
  }
}

function isSourceArtifactValid(
  original: ArtifactRecord | null | undefined,
  record: CompleteSelectionRecord,
  projectId: string,
): original is ArtifactRecord {
  if (!original || original.kind !== 'source') return false;
  if (original.cleanupState !== 'active') return false;
  return original.sha256 === record.idmlSourceSha256 && original.projectId === projectId;
}

function isJobStructuralArtifact(
  artifact: ArtifactRecord,
  record: CompleteSelectionRecord,
  projectId: string,
): boolean {
  if (artifact.jobId !== record.jobId || artifact.projectId !== projectId) return false;
  return artifact.validationStatus === 'structural';
}

function isDerivativeArtifactValid(
  derivative: ArtifactRecord | null | undefined,
  derivativeSha256: string,
): derivative is ArtifactRecord {
  if (!derivative || derivative.kind !== 'derivative') return false;
  return derivative.sha256 === derivativeSha256;
}

function isReportArtifactValid(
  report: ArtifactRecord | null | undefined,
  sourceArtifactId: string,
): report is ArtifactRecord {
  if (!report || report.kind !== 'report') return false;
  return report.sourceArtifactId === sourceArtifactId;
}

async function loadVerifiedOutputArtifacts(
  reader: ArtifactReader,
  record: CompleteSelectionRecord,
  plan: IssuePlan,
  derivativeSha256: string,
): Promise<{ derivative: ArtifactRecord; report: ArtifactRecord }> {
  const derivative = await reader.get(record.derivativeArtifactId);
  const report = await reader.get(record.qcArtifactId);
  const original = derivative?.sourceArtifactId ? await reader.get(derivative.sourceArtifactId) : undefined;
  if (!isSourceArtifactValid(original, record, plan.projectId)) {
    throw new IssueError('OUTPUT_LINEAGE_CHANGED');
  }
  if (!isDerivativeArtifactValid(derivative, derivativeSha256) || !isReportArtifactValid(report, original.artifactId)) {
    throw new IssueError('OUTPUT_LINEAGE_CHANGED');
  }
  if (!isJobStructuralArtifact(report, record, plan.projectId) || !isJobStructuralArtifact(derivative, record, plan.projectId)) {
    throw new IssueError('OUTPUT_LINEAGE_CHANGED');
  }
  return { derivative, report };
}

function buildArticleLedgerRow(
  article: IssuePlan['articles'][number],
  entry: DeliveryLedger['articles'][number] | undefined,
  idmlSourceFileId: string,
) {
  if (!entry || article.bindingStatus !== 'confirmed') throw new IssueError('ARTICLE_TARGET_CHANGED');
  if (article.targetIssueFileId !== idmlSourceFileId || article.targetStoryId !== entry.targetStoryId) {
    throw new IssueError('ARTICLE_TARGET_CHANGED');
  }
  return {
    position: article.position,
    sourceSha256: entry.sourceSha256,
    paragraphs: entry.paragraphs,
    omittedSpacers: entry.omittedSpacerPositions.length,
    firstOmittedPositions: entry.omittedSpacerPositions.slice(0, 10),
    requiresSpacingReview: entry.requiresSpacingReview,
    orderedEvidenceSha256: entry.orderedEvidenceSha256,
    templateTypography: entry.reviewedTemplateTypography,
    lineBreakConversions: entry.evidence.filter((b) => b.lineBreakConversion).length,
    sourceRuns: entry.evidence.reduce((n, b) => n + b.sourceRuns, 0),
  };
}

export async function contentLedger(root: string, repo: ProjectRepository, input: z.infer<typeof ContentSelection>) {
  const plan = issue(repo, input);
  const record = repo.getIssueComposition(input.compositionId);
  assertCompositionSelectionValid(record, plan, input.derivativeSha256);

  loadLayout(repo, {
    projectId: plan.projectId,
    planId: plan.planId,
    expectedVersion: plan.version,
    layoutFileId: record.idmlSourceFileId,
    layoutSha256: record.idmlSourceSha256,
  });

  const reader = await LocalArtifactStore.openProductionReader(join(root, 'artifacts-v1'));
  const { derivative, report } = await loadVerifiedOutputArtifacts(reader, record, plan, input.derivativeSha256);
  const ledger = await editorialDelivery(
    repo,
    record,
    await reader.read(report.artifactId),
    await reader.read(derivative.artifactId),
  );

  const rows = [...plan.articles]
    .sort((a, b) => a.position - b.position)
    .map((article) => {
      const entry = ledger.articles.find((a) => a.articleId === article.articleId);
      return buildArticleLedgerRow(article, entry, record.idmlSourceFileId);
    });

  const target = plan.articles.find((a) => a.position === input.position);
  const evidence = target && ledger.articles.find((a) => a.articleId === target.articleId)?.evidence;
  if (input.position !== undefined && !evidence) throw new IssueError('ARTICLE_POSITION_UNKNOWN');
  const nativeLedger = input.runRef
    ? await readNativeStageLedger(root, { projectId: plan.projectId, runRef: input.runRef }, {
        planId: plan.planId,
        planVersion: plan.version,
        compositionId: record.compositionId,
        derivativeSha256: input.derivativeSha256,
      }).catch(() => null)
    : null;
  const details: unknown[] = evidence ?? rows;
  return {
    ...windowOf(details, input, [plan, report.sha256, ledger.outputSha256, rows, input.position ?? null], 8),
    scope: 'compiled-word-paragraphs-to-structural-idml',
    validationStatus: ledger.validationStatus,
    outputSha256: ledger.outputSha256,
    articles: rows.length,
    paragraphs: ledger.paragraphs,
    sourceRuns: ledger.sourceRuns,
    view: evidence ? 'paragraphs' : 'articles',
    position: input.position,
    proofOfVisibleText: false,
    nativeLayoutVerified: Boolean(nativeLedger?.stages.native_proof_render?.status === 'completed'),
    overset: nativeLedger?.stages.native_reflow
      ? (nativeLedger.stages.native_reflow.oversetAfter ? 'overset-remaining' : 'measured-clear')
      : 'not-measured',
    ...(nativeLedger?.stages.native_compose
      ? {
          nativeComposeStage: {
            status: nativeLedger.stages.native_compose.status,
            storyChecks: nativeLedger.stages.native_compose.storyChecks?.length ?? 0,
            oversetStories: nativeLedger.stages.native_compose.oversetStoryIds?.length ?? 0,
          },
        }
      : {}),
    publicationApproved: false,
  };
}
