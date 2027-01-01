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
  type BudgetValidationAndOptimizationReport,
  type IdmlInspectionReport,
  type IssueSectionConstraint,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  type StructuredArticle,
  type StoryContinuationAlternative,
  type StoryContinuationDiagnostic,
  type StoryContinuationPlanningResult,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
} from '../../contracts/src/index.ts';
import { analyzeStoryFlows, type StoryFlowAnalysis } from './graph.ts';
import { mergeSectionConstraints, scheduleConsistencyIssues } from './planning-consistency.ts';

export type { StoryContinuationAlternative, StoryContinuationDiagnostic, StoryContinuationPlanningResult, StoryFlowFitEvidence } from '../../contracts/src/index.ts';
export type StoryContinuationDiagnosticCode = StoryContinuationDiagnostic['code'];

export type IssueBudgetValidator = (input: {
  plan: VersionedIssuePlan;
  placements: readonly PlannedArticlePlacement[];
  sectionConstraints?: readonly IssueSectionConstraint[];
  sectionConstraintsUseStableIds?: boolean;
  lockedArticles?: readonly LockedArticleConstraint[];
  expectedVersion?: number;
  humanApprovalGranted?: boolean;
}) => BudgetValidationAndOptimizationReport;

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
  /**
   * Injected issue-budget validator (e.g. `validateAndOptimizeIssueBudget` from `@folioweave/issue-planner`)
   * required whenever `wholeIssueResult` is provided so `story-flow` stays decoupled from `issue-planner`.
   */
  validateIssueBudget?: IssueBudgetValidator;
}

const UNKNOWN_MEASUREMENTS = [
  'Font and glyph metrics', 'InDesign composition/reflow', 'Actual overset', 'Native frame capacity',
];

function toSectionConstraintFromSummary(summary: WholeIssuePlanningResult['sections'][number]): IssueSectionConstraint {
  return {
    sectionId: summary.sectionId,
    sectionLabel: summary.sectionLabel,
    sectionRole: summary.sectionRole,
    orderIndex: summary.orderIndex,
    locked: summary.locked,
    ...(summary.lockedStartPage !== undefined ? { lockedStartPage: summary.lockedStartPage } : {}),
    startPageParity: summary.startPageParity,
    ...(summary.fixedPageCount !== undefined ? { fixedPageCount: summary.fixedPageCount } : {}),
    ...(summary.minPageBudget !== undefined ? { minPageBudget: summary.minPageBudget } : {}),
    ...(summary.maxPageBudget !== undefined ? { maxPageBudget: summary.maxPageBudget } : {}),
  };
}

function mergeSuppliedSections(
  sectionMap: Map<string, IssueSectionConstraint>,
  suppliedSectionConstraints: readonly IssueSectionConstraint[],
  hasWholeIssue: boolean,
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void,
): void {
  for (const constraint of suppliedSectionConstraints) {
    const existing = sectionMap.get(constraint.sectionId);
    if (!existing) {
      if (hasWholeIssue) fail('section-constraint-conflict', `Section ${constraint.sectionId} is absent from the supplied whole-issue schedule.`);
      sectionMap.set(constraint.sectionId, constraint);
      continue;
    }
    const { merged, conflicts } = mergeSectionConstraints(existing, constraint);
    sectionMap.set(constraint.sectionId, merged);
    for (const conflict of conflicts) fail('section-constraint-conflict', conflict);
  }
}

function resolveEffectiveConstraints(
  wholeIssueResult: WholeIssuePlanningResult | undefined,
  suppliedSectionConstraints: readonly IssueSectionConstraint[],
  suppliedLockedArticles: readonly LockedArticleConstraint[],
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void,
): {
  effectiveSectionConstraints: IssueSectionConstraint[];
  effectiveLockedArticles: LockedArticleConstraint[];
} {
  const sectionMap = new Map<string, IssueSectionConstraint>();
  for (const summary of wholeIssueResult?.sections ?? []) {
    sectionMap.set(summary.sectionId, toSectionConstraintFromSummary(summary));
  }
  mergeSuppliedSections(sectionMap, suppliedSectionConstraints, Boolean(wholeIssueResult), fail);

  const lockedMap = new Map<string, LockedArticleConstraint>();
  for (const placement of wholeIssueResult?.placements.filter((p) => p.locked) ?? []) {
    lockedMap.set(placement.articleId, {
      articleId: placement.articleId,
      lockedPosition: placement.position,
      lockedStartPage: placement.startPageMin,
      lockedSectionLabel: placement.sectionLabel,
    });
  }
  for (const constraint of suppliedLockedArticles) {
    lockedMap.set(constraint.articleId, { ...lockedMap.get(constraint.articleId), ...constraint });
  }
  return {
    effectiveSectionConstraints: [...sectionMap.values()],
    effectiveLockedArticles: [...lockedMap.values()],
  };
}

async function validatePlanAndScheduleConsistency(params: {
  input: StoryContinuationPlanningInput;
  plan: VersionedIssuePlan;
  sourcePlanDigest: string;
  wholeIssueResult: WholeIssuePlanningResult | undefined;
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void;
}): Promise<void> {
  const { input, plan, sourcePlanDigest, wholeIssueResult, fail } = params;
  if (input.expectedPlanVersion !== plan.version) {
    fail('stale-plan-version', `Expected plan v${input.expectedPlanVersion}, received v${plan.version}.`);
  }
  if (input.expectedPlanDigest !== sourcePlanDigest) {
    fail('plan-digest-mismatch', 'The current issue-plan content differs from the expected proposal source.');
  }
  if (!wholeIssueResult) return;

  if (wholeIssueResult.plan.planId !== plan.planId || wholeIssueResult.plan.version !== plan.version) {
    fail('stale-plan-version', 'The whole-issue schedule does not match the supplied issue plan identity/version.');
  }
  const scheduledDigest = await digestIssueCompositionProposal(wholeIssueResult.plan);
  if (scheduledDigest !== sourcePlanDigest) {
    fail('whole-issue-schedule-mismatch', 'The embedded schedule plan content differs from the current issue plan. Recompute the whole-issue schedule.');
  }
  for (const issue of scheduleConsistencyIssues(plan, wholeIssueResult)) {
    fail('whole-issue-schedule-mismatch', `${issue} Recompute the whole-issue schedule.`);
  }
  if (!wholeIssueResult.budgetReport.valid || !wholeIssueResult.budgetReport.feasible) {
    fail('optimizer-infeasible', 'The supplied whole-issue schedule is already invalid or infeasible; resolve its constraints before proposing continuation.');
  }
}

function checkArticleBindingTarget(
  input: StoryContinuationPlanningInput,
  report: IdmlInspectionReport,
  article: StructuredArticle,
  item: VersionedIssuePlan['articles'][number] | undefined,
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void,
): void {
  if (!item) {
    fail('article-not-in-plan', `Article ${article.articleId} is absent from the issue plan.`);
  } else if (item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId || !item.targetStoryId) {
    fail('unconfirmed-story-binding', 'Continuation requires a confirmed article-to-Story binding in this IDML source.');
  }
  if (item?.targetStoryId !== input.expectedTargetStoryId) {
    fail('story-binding-mismatch', 'The current plan Story binding differs from the expected proposal target.');
  }
}

function validateArticleAndStoryBinding(params: {
  input: StoryContinuationPlanningInput;
  report: IdmlInspectionReport;
  article: StructuredArticle;
  item: VersionedIssuePlan['articles'][number] | undefined;
  flow: StoryFlowAnalysis | undefined;
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void;
}): void {
  const { input, report, article, item, flow, fail } = params;
  const shaPattern = /^[a-f0-9]{64}$/i;
  if (!shaPattern.test(report.sha256) || input.expectedSourceIdmlSha256 !== report.sha256) {
    fail('source-hash-mismatch', 'The current IDML SHA-256 is invalid or differs from the proposal source identity.');
  }
  if (!shaPattern.test(article.sourceSha256) || input.expectedArticleSha256 !== article.sourceSha256) {
    fail('article-hash-mismatch', 'The current article source SHA-256 is invalid or differs from the proposal identity.');
  }
  checkArticleBindingTarget(input, report, article, item, fail);
  const hasUnsupported =
    article.lossAccounting.unsupportedBlocks > 0 ||
    article.segments.some((s) => s.role === 'unsupported' || s.preservationStatus === 'unsupported');
  if (hasUnsupported) {
    fail('unsupported-docx-content', 'Unsupported DOCX content prevents a safe continuation proposal.');
  }
  if (!flow || flow.status !== 'verified-structural-chain') {
    fail('story-flow-not-verified', 'A single active, visible, reciprocal, source-grounded Story chain is required.');
  }
}

function findMatchingSectionConstraint(
  plan: VersionedIssuePlan,
  item: VersionedIssuePlan['articles'][number] | undefined,
  effectiveSectionConstraints: readonly IssueSectionConstraint[],
): IssueSectionConstraint | undefined {
  if (item?.sectionId !== undefined) {
    return effectiveSectionConstraints.find((c) => c.sectionId === item.sectionId);
  }
  if (plan.sectionConstraints?.length) return undefined;
  return effectiveSectionConstraints.find((c) => c.sectionLabel === item?.sectionLabel || c.sectionId === item?.sectionLabel);
}

function hasRhythmConstraintsPresent(constraints: readonly IssueSectionConstraint[]): boolean {
  return constraints.some((c) =>
    Boolean(c.startPageParity && c.startPageParity !== 'any') ||
    c.lockedStartPage !== undefined ||
    c.locked ||
    c.fixedPageCount !== undefined ||
    c.minPageBudget !== undefined ||
    c.maxPageBudget !== undefined,
  );
}

function isSectionMember(
  planned: VersionedIssuePlan['articles'][number],
  section: IssueSectionConstraint,
): boolean {
  return planned.sectionId !== undefined
    ? planned.sectionId === section.sectionId
    : planned.sectionLabel === section.sectionLabel;
}

function checkSectionLockAndBudget(
  plan: VersionedIssuePlan,
  section: IssueSectionConstraint | undefined,
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void,
): void {
  if (!section) return;
  if (section.locked || (section.fixedPageCount !== undefined && section.fixedPageCount > 0)) {
    fail('locked-section', 'The article section has a hard lock or fixed page count that prevents adding a continuation page.');
  }
  if (section.maxPageBudget === undefined) return;
  const sectionMax = plan.articles.filter((p) => isSectionMember(p, section)).reduce((sum, p) => sum + p.estimatedPages.max, 0);
  if (sectionMax + 1 > section.maxPageBudget) {
    fail('section-budget-exceeded', 'Adding a continuation page exceeds the section maximum page budget.');
  }
}

function evaluateLocksAndBudgets(params: {
  plan: VersionedIssuePlan;
  articleId: string;
  item: VersionedIssuePlan['articles'][number] | undefined;
  section: IssueSectionConstraint | undefined;
  effectiveSectionConstraints: readonly IssueSectionConstraint[];
  effectiveLockedArticles: readonly LockedArticleConstraint[];
  wholeIssueResult: WholeIssuePlanningResult | undefined;
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void;
}): { baselineTotalMaxPages: number; continuationTotalMaxPages: number } {
  const { plan, articleId, item, section, effectiveSectionConstraints, effectiveLockedArticles, wholeIssueResult, fail } = params;
  if (item?.locked || effectiveLockedArticles.some((c) => c.articleId === articleId)) {
    fail('locked-article', 'The article placement is locked; adding continuation capacity would alter that placement.');
  }
  checkSectionLockAndBudget(plan, section, fail);
  if (hasRhythmConstraintsPresent(effectiveSectionConstraints) && !wholeIssueResult) {
    fail('whole-issue-schedule-required', 'Section parity and locks require the existing whole-issue schedule to evaluate downstream page rhythm.');
  }
  const baselineTotalMaxPages =
    wholeIssueResult?.budgetReport.totalMaxPages ??
    plan.articles.reduce((sum, planned) => sum + planned.estimatedPages.max, 0);
  const continuationTotalMaxPages = baselineTotalMaxPages + 1;
  if (continuationTotalMaxPages > plan.targetPageBudget) {
    fail('page-budget-exhausted', 'Adding one hypothetical continuation page exceeds the issue page budget at the heuristic maximum.');
  }
  return { baselineTotalMaxPages, continuationTotalMaxPages };
}

function evaluateContinuationBudgetImpact(params: {
  wholeIssueResult: WholeIssuePlanningResult;
  plan: VersionedIssuePlan;
  articleId: string;
  expectedPlanVersion: number;
  effectiveSectionConstraints: readonly IssueSectionConstraint[];
  effectiveLockedArticles: readonly LockedArticleConstraint[];
  validateIssueBudget?: IssueBudgetValidator;
  fallbackTotalMax: number;
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void;
}): number {
  const { wholeIssueResult, plan, articleId, expectedPlanVersion, effectiveSectionConstraints, effectiveLockedArticles, validateIssueBudget, fallbackTotalMax, fail } = params;
  const placement = wholeIssueResult.placements.find((c) => c.articleId === articleId);
  if (!placement) {
    fail('article-not-in-plan', 'The whole-issue placement schedule has no placement for this article.');
    return fallbackTotalMax;
  }
  if (!validateIssueBudget) {
    fail('optimizer-infeasible', 'Whole-issue budget validation callback is required to evaluate continuation against a whole-issue schedule.');
    return fallbackTotalMax;
  }
  const updatedRange = {
    min: placement.estimatedPages.min + 1,
    max: placement.estimatedPages.max + 1,
    source: 'heuristic-unmeasured' as const,
    rationale: 'Hypothetical continuation page added for budget analysis; no fit was measured.',
  };
  const budgetReport = validateIssueBudget({
    plan,
    placements: wholeIssueResult.placements.map((c) =>
      c.articleId === articleId
        ? { ...c, estimatedPages: updatedRange, pageFitRecord: { ...c.pageFitRecord, estimatedPages: updatedRange, rationale: 'Hypothetical continuation page; native fit remains unmeasured.' } }
        : c,
    ),
    sectionConstraints: effectiveSectionConstraints,
    sectionConstraintsUseStableIds: Boolean(plan.sectionConstraints?.length),
    lockedArticles: effectiveLockedArticles,
    expectedVersion: expectedPlanVersion,
    humanApprovalGranted: plan.status === 'approved',
  });
  if (!budgetReport.feasible) {
    fail('optimizer-infeasible', 'Existing whole-issue budget optimization reports a hard constraint conflict for the continuation scenario.');
  }
  return budgetReport.totalMaxPages;
}

function buildAlternativeBase(params: {
  article: StructuredArticle;
  plan: VersionedIssuePlan;
  sourcePlanDigest: string;
  reportSha256: string;
  item: VersionedIssuePlan['articles'][number];
  flow: StoryFlowAnalysis;
  section: IssueSectionConstraint | undefined;
}): Omit<StoryContinuationAlternative, 'proposalId' | 'rank' | 'kind' | 'proposedStructure' | 'budgetImpact' | 'fitEvidence' | 'nativeVerificationRequired' | 'rationale'> {
  const { article, plan, sourcePlanDigest, reportSha256, item, flow, section } = params;
  const oversetRisk =
    flow.pageIds.length === 0
      ? 'unknown-unmeasured'
      : item.estimatedPages.min > flow.pageIds.length
        ? 'high-heuristic'
        : item.estimatedPages.max > flow.pageIds.length
          ? 'moderate-heuristic'
          : 'low-heuristic';

  return {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    sourceArticleSha256: article.sourceSha256,
    sourcePlanId: plan.planId,
    sourcePlanVersion: plan.version,
    sourcePlanDigest,
    sourceIdmlSha256: reportSha256,
    targetStoryId: item.targetStoryId ?? '',
    observedStructure: {
      frameIds: flow.orderedFrameIds,
      pageIds: flow.pageIds,
      spreadIds: flow.spreadIds,
      pageAssignmentStatus: flow.pageAssignmentStatus,
      geometryEvidenceStatus: flow.geometryEvidenceStatus,
    },
    oversetRisk,
    constraints: [
      ...(item.locked ? ['Article placement lock'] : []),
      ...(section?.locked ? ['Section lock'] : []),
      ...(section?.startPageParity && section.startPageParity !== 'any' ? [`Section start parity: ${section.startPageParity}`] : []),
      ...(section?.lockedStartPage ? [`Section start page: ${section.lockedStartPage}`] : []),
    ],
    unknownMeasurements: UNKNOWN_MEASUREMENTS,
    humanReviewRequired: true,
  };
}

async function buildSignedAlternatives(params: {
  base: ReturnType<typeof buildAlternativeBase>;
  item: VersionedIssuePlan['articles'][number];
  flow: StoryFlowAnalysis;
  baselineTotalMaxPages: number;
  continuationTotalMaxPages: number;
  targetPageBudget: number;
}): Promise<StoryContinuationAlternative[]> {
  const { base, item, flow, baselineTotalMaxPages, continuationTotalMaxPages, targetPageBudget } = params;
  const rawAlternatives: Omit<StoryContinuationAlternative, 'proposalId'>[] = [
    {
      ...base,
      rank: 1,
      kind: 'preserve-existing-threading',
      proposedStructure: { kind: 'preserve-observed', hypotheticalFrameSlots: [], hypotheticalPageSlots: [] },
      budgetImpact: { pageDelta: 0, projectedTotalMaxPages: baselineTotalMaxPages, targetPageBudget, fitsHeuristicMaximum: baselineTotalMaxPages <= targetPageBudget },
      fitEvidence: flow.pageIds.length > 0 ? 'heuristic-unmeasured' : 'unknown',
      nativeVerificationRequired: false,
      rationale: `Retain the observed source thread. The planner’s ${item.estimatedPages.min}–${item.estimatedPages.max} page range against ${flow.pageIds.length || 'unknown'} observed pages yields only a heuristic risk estimate; actual composition and overset remain unknown.`,
    },
    {
      ...base,
      rank: 2,
      kind: 'review-required-continuation-page',
      proposedStructure: { kind: 'hypothetical-continuation', hypotheticalFrameSlots: ['hypothetical-frame-slot-1'], hypotheticalPageSlots: ['hypothetical-page-slot-1'] },
      budgetImpact: { pageDelta: 1, projectedTotalMaxPages: continuationTotalMaxPages, targetPageBudget, fitsHeuristicMaximum: continuationTotalMaxPages <= targetPageBudget },
      fitEvidence: 'requires-native-verification',
      nativeVerificationRequired: true,
      rationale: `One hypothetical page slot against the planner’s ${item.estimatedPages.min}–${item.estimatedPages.max} page estimate may provide additional structure; an editor selects its archetype and InDesign must verify actual reflow.`,
    },
  ];
  const alternatives: StoryContinuationAlternative[] = [];
  for (const candidate of rawAlternatives) {
    const canonical = canonicalizeIssueCompositionProposal(candidate);
    const proposalId = await digestIssueCompositionProposal(JSON.parse(canonical));
    alternatives.push(StoryContinuationAlternativeSchema.parse({ ...candidate, proposalId }));
  }
  return alternatives;
}

function parseContinuationInputs(input: StoryContinuationPlanningInput) {
  const report = IdmlInspectionReportSchema.parse(input.report);
  const article = StructuredArticleSchema.parse(input.article);
  const plan = VersionedIssuePlanSchema.parse(input.plan);
  const wholeIssueResult = input.wholeIssueResult ? WholeIssuePlanningResultSchema.parse(input.wholeIssueResult) : undefined;
  const suppliedSectionConstraints = (input.sectionConstraints ?? []).map((c) => IssueSectionConstraintSchema.parse(c));
  const suppliedLockedArticles = (input.lockedArticles ?? []).map((c) => LockedArticleConstraintSchema.parse(c));
  return { report, article, plan, wholeIssueResult, suppliedSectionConstraints, suppliedLockedArticles };
}

function buildRefusedContinuation(
  plan: VersionedIssuePlan,
  reportSha256: string,
  diagnostics: StoryContinuationDiagnostic[],
): StoryContinuationPlanningResult {
  return StoryContinuationPlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    status: 'refused',
    sourcePlanVersion: plan.version,
    sourceIdmlSha256: reportSha256,
    alternatives: [],
    diagnostics,
    nativeLayoutVerified: false,
  });
}

/**
 * Produce at most two read-only alternatives. New frame/page slots are hypothetical labels,
 * never source identities. The function does not create edit operations or mutate the plan.
 */
export async function planStoryContinuation(input: StoryContinuationPlanningInput): Promise<StoryContinuationPlanningResult> {
  const { report, article, plan, wholeIssueResult, suppliedSectionConstraints, suppliedLockedArticles } =
    parseContinuationInputs(input);
  const sourcePlanDigest = await digestIssueCompositionProposal(plan);
  const diagnostics: StoryContinuationDiagnostic[] = [];
  const fail = (code: StoryContinuationDiagnosticCode, message: string) => diagnostics.push({ code, message });
  const item = plan.articles.find((c) => c.articleId === article.articleId);
  const { effectiveSectionConstraints, effectiveLockedArticles } = resolveEffectiveConstraints(
    wholeIssueResult, suppliedSectionConstraints, suppliedLockedArticles, fail,
  );

  await validatePlanAndScheduleConsistency({ input, plan, sourcePlanDigest, wholeIssueResult, fail });
  const flow = item?.targetStoryId ? analyzeStoryFlows(report).find((c) => c.storyId === item.targetStoryId) : undefined;
  validateArticleAndStoryBinding({ input, report, article, item, flow, fail });

  const section = findMatchingSectionConstraint(plan, item, effectiveSectionConstraints);
  const budgets = evaluateLocksAndBudgets({
    plan, articleId: article.articleId, item, section,
    effectiveSectionConstraints, effectiveLockedArticles, wholeIssueResult, fail,
  });

  const canEvaluateOptimizer = wholeIssueResult && flow && item && diagnostics.length === 0;
  const continuationTotalMaxPages = canEvaluateOptimizer
    ? evaluateContinuationBudgetImpact({
        wholeIssueResult, plan, articleId: article.articleId,
        expectedPlanVersion: input.expectedPlanVersion,
        effectiveSectionConstraints, effectiveLockedArticles,
        validateIssueBudget: input.validateIssueBudget,
        fallbackTotalMax: budgets.continuationTotalMaxPages, fail,
      })
    : budgets.continuationTotalMaxPages;

  if (diagnostics.length > 0 || !flow || !item) {
    return buildRefusedContinuation(plan, report.sha256, diagnostics);
  }

  const base = buildAlternativeBase({ article, plan, sourcePlanDigest, reportSha256: report.sha256, item, flow, section });
  const alternatives = await buildSignedAlternatives({
    base, item, flow,
    baselineTotalMaxPages: budgets.baselineTotalMaxPages,
    continuationTotalMaxPages,
    targetPageBudget: plan.targetPageBudget,
  });
  return StoryContinuationPlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION, status: 'proposed', sourcePlanVersion: plan.version,
    sourceIdmlSha256: report.sha256, alternatives, diagnostics, nativeLayoutVerified: false,
  });
}
