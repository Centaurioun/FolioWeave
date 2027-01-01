import { z } from 'zod';
import {
  SCHEMA_VERSION,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  computeLayoutConstraintHash,
  LayoutConstraintContractSchema,
  verifyLayoutConstraintContractIntegrity,
  type LayoutConstraintContract,
  type WritingDirection,
} from '../../packages/issue-planner/src/server-guards.ts';
import {
  guardPaginationPlanProposal,
  type SourceProseSnapshot,
} from '../../packages/story-flow/src/index.ts';
import type { ProjectRepository } from './repository.ts';

export const SourceProseSnapshotSchema = z.object({
  articleId: z.string().min(1),
  blockIds: z.array(z.string().min(1)),
  wordCount: z.number().int().min(0),
}).strict();

export function deriveSourceProseSnapshotsForPlan(
  plan: VersionedIssuePlan,
  repository: ProjectRepository,
): SourceProseSnapshot[] {
  const seen = new Set<string>();
  const snapshots: SourceProseSnapshot[] = [];
  for (const item of plan.articles) {
    if (seen.has(item.articleId)) continue;
    const article = repository.getArticle(item.articleId);
    const sourceFile = article ? repository.getFile(article.sourceFileId) : undefined;
    if (!article || sourceFile?.projectId !== plan.projectId) continue;
    seen.add(item.articleId);
    snapshots.push({
      articleId: article.articleId,
      blockIds: article.segments.map((segment) => segment.sourceBlockId),
      wordCount: article.lossAccounting.totalWordsExtracted,
    });
  }
  return snapshots;
}

function resolveWritingDirection(directions: ReadonlySet<string>): WritingDirection {
  if (directions.has('mixed') || (directions.has('ltr') && directions.has('rtl'))) return 'mixed';
  if (directions.has('rtl')) return 'rtl';
  return 'ltr';
}

function collectFingerprintsAndDirection(
  plan: VersionedIssuePlan,
  repository: ProjectRepository,
): { sourceDocumentFingerprints: Record<string, string>; writingDirection: WritingDirection } {
  const sourceDocumentFingerprints: Record<string, string> = {};
  const directions = new Set<string>();

  for (const item of plan.articles) {
    const article = repository.getArticle(item.articleId);
    const sourceFile = article ? repository.getFile(article.sourceFileId) : undefined;
    if (article && sourceFile?.projectId === plan.projectId) {
      sourceDocumentFingerprints[`article:${article.articleId}`] = article.sourceSha256;
      const detected = repository.getArticleTypographyAudit(article)?.scriptDirectionality.detectedDirection;
      if (detected) directions.add(detected);
    }
    if (!item.targetIssueFileId) continue;
    const targetFile = repository.getFile(item.targetIssueFileId);
    if (targetFile?.projectId !== plan.projectId) continue;
    sourceDocumentFingerprints[`file:${targetFile.fileId}`] = targetFile.sha256;
  }

  return {
    sourceDocumentFingerprints,
    writingDirection: resolveWritingDirection(directions),
  };
}

export function buildValidatedLayoutConstraintContract(
  plan: VersionedIssuePlan,
  repository: ProjectRepository,
): { layoutConstraintContract: LayoutConstraintContract; canonicalSha256: string } {
  const { sourceDocumentFingerprints, writingDirection } = collectFingerprintsAndDirection(plan, repository);
  const lockedArticles = plan.articles
    .filter((item) => item.locked)
    .map((item) => ({
      articleId: item.articleId,
      lockedPosition: item.position,
      ...(item.sectionLabel ? { lockedSectionLabel: item.sectionLabel } : {}),
      ...(item.archetypeCandidates[0] ? { lockedArchetypeId: item.archetypeCandidates[0] } : {}),
      ...(item.targetIssueFileId !== undefined ? { targetIssueFileId: item.targetIssueFileId } : {}),
      ...(item.targetStoryId !== undefined ? { targetStoryId: item.targetStoryId } : {}),
    }));

  const layoutConstraintContract = LayoutConstraintContractSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: plan.planId,
    projectId: plan.projectId,
    expectedPlanVersion: plan.version,
    targetPageBudget: plan.targetPageBudget,
    writingDirection,
    typographyLocale: 'tr-TR',
    evidenceClassification: 'heuristic-unmeasured',
    nativeLayoutVerified: false,
    sourceDocumentFingerprints,
    sectionConstraints: plan.sectionConstraints ?? [],
    lockedArticles,
    notes: [],
  });
  return {
    layoutConstraintContract,
    canonicalSha256: computeLayoutConstraintHash(layoutConstraintContract),
  };
}

export function evaluateIssuePlanGuards(params: {
  plan: VersionedIssuePlan;
  repository: ProjectRepository;
  expectedVersion: number;
  nativeLayoutVerified?: boolean;
  proposedProse?: SourceProseSnapshot[];
  expectedLayoutConstraintSha256?: string;
  baseWarnings: readonly string[];
}) {
  const sourceProse = deriveSourceProseSnapshotsForPlan(params.plan, params.repository);
  const guardedPlan =
    params.nativeLayoutVerified === true
      ? ({ ...params.plan, nativeLayoutVerified: true } as unknown as VersionedIssuePlan)
      : params.plan;
  const paginationGuard = guardPaginationPlanProposal({
    plan: guardedPlan,
    expectedVersion: params.expectedVersion,
    sourceProse,
    proposedProse: params.proposedProse ?? sourceProse,
  });
  const { layoutConstraintContract, canonicalSha256 } = buildValidatedLayoutConstraintContract(
    params.plan,
    params.repository,
  );
  if (params.expectedLayoutConstraintSha256 !== undefined) {
    verifyLayoutConstraintContractIntegrity(
      layoutConstraintContract,
      params.expectedLayoutConstraintSha256,
    );
  }
  return {
    warnings: [...new Set([...params.baseWarnings, ...paginationGuard.warnings])],
    paginationGuard,
    layoutConstraintContract,
    canonicalSha256,
  };
}

export { verifyLayoutConstraintContractIntegrity };
