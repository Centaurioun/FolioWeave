import {
  canonicalizeIssueCompositionProposal,
  digestIssueCompositionProposal,
  IdmlInspectionReportSchema,
  IssueSectionConstraintSchema,
  LockedArticleConstraintSchema,
  StoryContinuationAlternativeSchema,
  StoryContinuationPlanningResultSchema,
  SCHEMA_VERSION,
  StructuredArticleSchema,
  VersionedIssuePlanSchema,
  WholeIssuePlanningResultSchema,
  type HeuristicOversetRisk,
  type IdmlInspectionReport,
  type IssueSectionConstraint,
  type LockedArticleConstraint,
  type StructuredArticle,
  type StoryContinuationAlternative,
  type StoryContinuationDiagnostic,
  type StoryContinuationPlanningResult,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
} from '../../contracts/src/index.ts';
import { validateAndOptimizeIssueBudget } from '../../issue-planner/src/budget-optimizer.ts';
import { analyzeStoryFlows } from './graph.ts';

export type { StoryContinuationAlternative, StoryContinuationDiagnostic, StoryContinuationPlanningResult, StoryFlowFitEvidence } from '../../contracts/src/index.ts';
export type StoryContinuationDiagnosticCode = StoryContinuationDiagnostic['code'];

export interface StoryContinuationPlanningInput {
  report: IdmlInspectionReport;
  article: StructuredArticle;
  expectedArticleSha256: string;
  plan: VersionedIssuePlan;
  expectedPlanDigest: string;
  expectedPlanVersion: number;
  expectedSourceIdmlSha256: string;
  expectedTargetStoryId: string;
  wholeIssueResult?: WholeIssuePlanningResult;
  sectionConstraints?: readonly IssueSectionConstraint[];
  lockedArticles?: readonly LockedArticleConstraint[];
}

const unknownMeasurements = [
  'Font and glyph metrics', 'InDesign composition/reflow', 'Actual overset', 'Native frame capacity',
];

function mergeSectionConstraints(
  existing: IssueSectionConstraint,
  incoming: IssueSectionConstraint,
): { merged: IssueSectionConstraint; conflicts: string[] } {
  const conflicts: string[] = [];
  if (existing.sectionLabel !== incoming.sectionLabel || (existing.sectionRole && incoming.sectionRole && existing.sectionRole !== incoming.sectionRole) ||
      (existing.orderIndex !== undefined && incoming.orderIndex !== undefined && existing.orderIndex !== incoming.orderIndex) ||
      (existing.lockedStartPage !== undefined && incoming.lockedStartPage !== undefined && existing.lockedStartPage !== incoming.lockedStartPage) ||
      (existing.fixedPageCount !== undefined && incoming.fixedPageCount !== undefined && existing.fixedPageCount !== incoming.fixedPageCount) ||
      (existing.startPageParity !== undefined && existing.startPageParity !== 'any' && incoming.startPageParity !== undefined && incoming.startPageParity !== 'any' && existing.startPageParity !== incoming.startPageParity)) {
    conflicts.push('Caller section constraints conflict with the existing whole-issue schedule.');
  }
  const minPageBudget = Math.max(existing.minPageBudget ?? 0, incoming.minPageBudget ?? 0) || undefined;
  const maxPageBudget = Math.min(existing.maxPageBudget ?? Number.POSITIVE_INFINITY, incoming.maxPageBudget ?? Number.POSITIVE_INFINITY);
  if (minPageBudget !== undefined && maxPageBudget !== Number.POSITIVE_INFINITY && minPageBudget > maxPageBudget) {
    conflicts.push('Merged section minimum exceeds its maximum page budget.');
  }
  return {
    merged: {
      sectionId: existing.sectionId,
      sectionLabel: existing.sectionLabel,
      ...(existing.sectionRole ?? incoming.sectionRole ? { sectionRole: existing.sectionRole ?? incoming.sectionRole } : {}),
      ...(existing.orderIndex ?? incoming.orderIndex !== undefined ? { orderIndex: existing.orderIndex ?? incoming.orderIndex } : {}),
      locked: Boolean(existing.locked || incoming.locked),
      ...(existing.lockedStartPage ?? incoming.lockedStartPage !== undefined ? { lockedStartPage: existing.lockedStartPage ?? incoming.lockedStartPage } : {}),
      startPageParity: existing.startPageParity === 'any' || existing.startPageParity === undefined
        ? incoming.startPageParity ?? existing.startPageParity ?? 'any'
        : existing.startPageParity,
      ...(existing.fixedPageCount ?? incoming.fixedPageCount !== undefined ? { fixedPageCount: existing.fixedPageCount ?? incoming.fixedPageCount } : {}),
      ...(minPageBudget !== undefined ? { minPageBudget } : {}),
      ...(maxPageBudget !== Number.POSITIVE_INFINITY ? { maxPageBudget } : {}),
    },
    conflicts,
  };
}

/**
 * Produce at most two read-only alternatives. New frame/page slots are hypothetical labels,
 * never source identities. The function does not create edit operations or mutate the plan.
 */
export async function planStoryContinuation(input: StoryContinuationPlanningInput): Promise<StoryContinuationPlanningResult> {
  const report = IdmlInspectionReportSchema.parse(input.report);
  const article = StructuredArticleSchema.parse(input.article);
  const plan = VersionedIssuePlanSchema.parse(input.plan);
  const wholeIssueResult = input.wholeIssueResult ? WholeIssuePlanningResultSchema.parse(input.wholeIssueResult) : undefined;
  const suppliedSectionConstraints = (input.sectionConstraints ?? []).map((constraint) => IssueSectionConstraintSchema.parse(constraint));
  const suppliedLockedArticles = (input.lockedArticles ?? []).map((constraint) => LockedArticleConstraintSchema.parse(constraint));
  const sourcePlanDigest = await digestIssueCompositionProposal(plan);
  const diagnostics: StoryContinuationDiagnostic[] = [];
  const item = plan.articles.find((candidate) => candidate.articleId === article.articleId);
  const fail = (code: StoryContinuationDiagnosticCode, message: string) => diagnostics.push({ code, message });
  const sectionConstraintMap = new Map<string, IssueSectionConstraint>();
  for (const summary of wholeIssueResult?.sections ?? []) {
    sectionConstraintMap.set(summary.sectionId, {
      sectionId: summary.sectionId,
      sectionLabel: summary.sectionLabel,
      sectionRole: summary.sectionRole,
      orderIndex: summary.orderIndex,
      locked: summary.locked,
      ...(summary.lockedStartPage !== undefined ? { lockedStartPage: summary.lockedStartPage } : {}),
      startPageParity: summary.startPageParity,
      ...(summary.fixedPageCount !== undefined ? { fixedPageCount: summary.fixedPageCount } : {}),
    });
  }
  for (const constraint of suppliedSectionConstraints) {
    const existing = sectionConstraintMap.get(constraint.sectionId);
    if (!existing) {
      if (wholeIssueResult) fail('section-constraint-conflict', `Section ${constraint.sectionId} is absent from the supplied whole-issue schedule.`);
      sectionConstraintMap.set(constraint.sectionId, constraint);
    } else {
      const { merged, conflicts } = mergeSectionConstraints(existing, constraint);
      sectionConstraintMap.set(constraint.sectionId, merged);
      for (const conflict of conflicts) fail('section-constraint-conflict', conflict);
    }
  }
  const effectiveSectionConstraints = [...sectionConstraintMap.values()];
  const lockedArticleMap = new Map<string, LockedArticleConstraint>();
  for (const placement of wholeIssueResult?.placements.filter((item) => item.locked) ?? []) {
    lockedArticleMap.set(placement.articleId, {
      articleId: placement.articleId,
      lockedPosition: placement.position,
      lockedStartPage: placement.startPageMin,
      lockedSectionLabel: placement.sectionLabel,
    });
  }
  for (const constraint of suppliedLockedArticles) {
    lockedArticleMap.set(constraint.articleId, { ...lockedArticleMap.get(constraint.articleId), ...constraint });
  }
  const effectiveLockedArticles = [...lockedArticleMap.values()];

  if (input.expectedPlanVersion !== plan.version) fail('stale-plan-version', `Expected plan v${input.expectedPlanVersion}, received v${plan.version}.`);
  if (input.expectedPlanDigest !== sourcePlanDigest) fail('plan-digest-mismatch', 'The current issue-plan content differs from the expected proposal source.');
  if (wholeIssueResult && (wholeIssueResult.plan.planId !== plan.planId || wholeIssueResult.plan.version !== plan.version)) {
    fail('stale-plan-version', 'The whole-issue schedule does not match the supplied issue plan identity/version.');
  }
  if (!/^[a-f0-9]{64}$/i.test(report.sha256) || input.expectedSourceIdmlSha256 !== report.sha256) fail('source-hash-mismatch', 'The current IDML SHA-256 is invalid or differs from the proposal source identity.');
  if (!/^[a-f0-9]{64}$/i.test(article.sourceSha256) || input.expectedArticleSha256 !== article.sourceSha256) fail('article-hash-mismatch', 'The current article source SHA-256 is invalid or differs from the proposal identity.');
  if (!item) fail('article-not-in-plan', `Article ${article.articleId} is absent from the issue plan.`);
  if (item && (item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId || !item.targetStoryId)) {
    fail('unconfirmed-story-binding', 'Continuation requires a confirmed article-to-Story binding in this IDML source.');
  }
  if (item?.targetStoryId !== input.expectedTargetStoryId) fail('story-binding-mismatch', 'The current plan Story binding differs from the expected proposal target.');
  const unsupportedBlocks = article.lossAccounting.unsupportedBlocks > 0 || article.segments.some((segment) => segment.role === 'unsupported' || segment.preservationStatus === 'unsupported');
  if (unsupportedBlocks) fail('unsupported-docx-content', 'Unsupported DOCX content prevents a safe continuation proposal.');
  const flow = item?.targetStoryId ? analyzeStoryFlows(report).find((candidate) => candidate.storyId === item.targetStoryId) : undefined;
  if (!flow || flow.status !== 'verified-structural-chain') fail('story-flow-not-verified', 'A single active, visible, reciprocal, source-grounded Story chain is required.');
  const lock = effectiveLockedArticles.find((candidate) => candidate.articleId === article.articleId);
  if (item?.locked || lock) fail('locked-article', 'The article placement is locked; adding continuation capacity would alter that placement.');
  const section = effectiveSectionConstraints.find((candidate) => candidate.sectionLabel === item?.sectionLabel || candidate.sectionId === item?.sectionLabel);
  if (section?.locked || (section?.fixedPageCount !== undefined && section.fixedPageCount > 0)) {
    fail('locked-section', 'The article section has a hard lock or fixed page count that prevents adding a continuation page.');
  }
  if (section?.maxPageBudget !== undefined) {
    const sectionMaximum = plan.articles.filter((planned) => planned.sectionLabel === section.sectionLabel)
      .reduce((sum, planned) => sum + planned.estimatedPages.max, 0);
    if (sectionMaximum + 1 > section.maxPageBudget) fail('section-budget-exceeded', 'Adding a continuation page exceeds the section maximum page budget.');
  }
  const hasRhythmConstraints = effectiveSectionConstraints.some((candidate) =>
    Boolean(candidate.startPageParity && candidate.startPageParity !== 'any') || candidate.lockedStartPage !== undefined || candidate.locked ||
    candidate.fixedPageCount !== undefined || candidate.minPageBudget !== undefined || candidate.maxPageBudget !== undefined,
  );
  if (hasRhythmConstraints && !wholeIssueResult) fail('whole-issue-schedule-required', 'Section parity and locks require the existing whole-issue schedule to evaluate downstream page rhythm.');

  const baselineTotalMaxPages = wholeIssueResult?.budgetReport.totalMaxPages ??
    plan.articles.reduce((sum, planned) => sum + planned.estimatedPages.max, 0);
  let continuationTotalMaxPages = baselineTotalMaxPages + 1;
  const targetPageBudget = plan.targetPageBudget;
  if (continuationTotalMaxPages > targetPageBudget) fail('page-budget-exhausted', 'Adding one hypothetical continuation page exceeds the issue page budget at the heuristic maximum.');

  if (wholeIssueResult && flow && item && diagnostics.length === 0) {
    const placement = wholeIssueResult.placements.find((candidate) => candidate.articleId === article.articleId);
    if (!placement) {
      fail('article-not-in-plan', 'The whole-issue placement schedule has no placement for this article.');
    } else {
      const updatedRange = {
        min: placement.estimatedPages.min + 1,
        max: placement.estimatedPages.max + 1,
        source: 'heuristic-unmeasured' as const,
        rationale: 'Hypothetical continuation page added for budget analysis; no fit was measured.',
      };
      const budgetReport = validateAndOptimizeIssueBudget({
        plan,
        placements: wholeIssueResult.placements.map((candidate) => candidate.articleId === article.articleId
          ? { ...candidate, estimatedPages: updatedRange, pageFitRecord: { ...candidate.pageFitRecord, estimatedPages: updatedRange, rationale: 'Hypothetical continuation page; native fit remains unmeasured.' } }
          : candidate),
        sectionConstraints: effectiveSectionConstraints,
        lockedArticles: effectiveLockedArticles,
        expectedVersion: input.expectedPlanVersion,
        humanApprovalGranted: plan.status === 'approved',
      });
      if (!budgetReport.feasible) fail('optimizer-infeasible', 'Existing whole-issue budget optimization reports a hard constraint conflict for the continuation scenario.');
      continuationTotalMaxPages = budgetReport.totalMaxPages;
    }
  }

  const base: Omit<StoryContinuationAlternative, 'proposalId' | 'rank' | 'kind' | 'proposedStructure' | 'budgetImpact' | 'fitEvidence' | 'nativeVerificationRequired' | 'rationale'> = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    sourceArticleSha256: article.sourceSha256,
    sourcePlanId: plan.planId,
    sourcePlanVersion: plan.version,
    sourcePlanDigest,
    sourceIdmlSha256: report.sha256,
    targetStoryId: item?.targetStoryId ?? '',
    observedStructure: {
      frameIds: flow?.orderedFrameIds ?? [],
      pageIds: flow?.pageIds ?? [],
      spreadIds: flow?.spreadIds ?? [],
      pageAssignmentStatus: flow?.pageAssignmentStatus ?? 'unavailable',
      geometryEvidenceStatus: flow?.geometryEvidenceStatus ?? 'unavailable',
    },
    oversetRisk: flow && item && flow.pageIds.length > 0
      ? item.estimatedPages.min > flow.pageIds.length ? 'high-heuristic'
        : item.estimatedPages.max > flow.pageIds.length ? 'moderate-heuristic' : 'low-heuristic'
      : 'unknown-unmeasured',
    constraints: [
      ...(item?.locked ? ['Article placement lock'] : []),
      ...(section?.locked ? ['Section lock'] : []),
      ...(section?.startPageParity && section.startPageParity !== 'any' ? [`Section start parity: ${section.startPageParity}`] : []),
      ...(section?.lockedStartPage ? [`Section start page: ${section.lockedStartPage}`] : []),
    ],
    unknownMeasurements,
    humanReviewRequired: true,
  };
  if (diagnostics.length > 0 || !flow || !item) {
    return StoryContinuationPlanningResultSchema.parse({ schemaVersion: SCHEMA_VERSION, status: 'refused', sourcePlanVersion: plan.version, sourceIdmlSha256: report.sha256, alternatives: [], diagnostics, nativeLayoutVerified: false });
  }

  const rawAlternatives: Omit<StoryContinuationAlternative, 'proposalId'>[] = [
    {
      ...base, rank: 1, kind: 'preserve-existing-threading',
      proposedStructure: { kind: 'preserve-observed', hypotheticalFrameSlots: [], hypotheticalPageSlots: [] },
      budgetImpact: { pageDelta: 0, projectedTotalMaxPages: baselineTotalMaxPages, targetPageBudget, fitsHeuristicMaximum: baselineTotalMaxPages <= targetPageBudget },
      fitEvidence: flow.pageIds.length > 0 ? 'heuristic-unmeasured' : 'unknown', nativeVerificationRequired: false,
      rationale: `Retain the observed source thread. The planner’s ${item.estimatedPages.min}–${item.estimatedPages.max} page range against ${flow.pageIds.length || 'unknown'} observed pages yields only a heuristic risk estimate; actual composition and overset remain unknown.`,
    },
    {
      ...base, rank: 2, kind: 'review-required-continuation-page',
      proposedStructure: { kind: 'hypothetical-continuation', hypotheticalFrameSlots: ['hypothetical-frame-slot-1'], hypotheticalPageSlots: ['hypothetical-page-slot-1'] },
      budgetImpact: { pageDelta: 1, projectedTotalMaxPages: continuationTotalMaxPages, targetPageBudget, fitsHeuristicMaximum: continuationTotalMaxPages <= targetPageBudget },
      fitEvidence: 'requires-native-verification', nativeVerificationRequired: true,
      rationale: `One hypothetical page slot against the planner’s ${item.estimatedPages.min}–${item.estimatedPages.max} page estimate may provide additional structure; an editor selects its archetype and InDesign must verify actual reflow.`,
    },
  ];
  const alternatives: StoryContinuationAlternative[] = [];
  for (const candidate of rawAlternatives) {
    const canonical = canonicalizeIssueCompositionProposal(candidate);
    const proposalId = await digestIssueCompositionProposal(JSON.parse(canonical));
    alternatives.push(StoryContinuationAlternativeSchema.parse({ ...candidate, proposalId }));
  }
  return StoryContinuationPlanningResultSchema.parse({ schemaVersion: SCHEMA_VERSION, status: 'proposed', sourcePlanVersion: plan.version, sourceIdmlSha256: report.sha256, alternatives, diagnostics, nativeLayoutVerified: false });
}
