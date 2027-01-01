import crypto from 'node:crypto';
import {
  canonicalizeIssueCompositionProposal,
  SCHEMA_VERSION,
  WholeIssueScheduleSnapshotSchema,
  type ArticleClassificationReport,
  type BudgetValidationAndOptimizationReport,
  type EditorialContentRole,
  type EditorialSectionRole,
  type IdmlInspectionReport,
  type IssueSectionConstraint,
  type LayoutArchetype,
  type LockedArticleConstraint,
  type PageRangeEstimate,
  type PlannedArticlePlacement,
  type PlannedSectionSummary,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
  type WholeIssueScheduleSnapshot,
} from '../../packages/contracts/src/index.ts';
import {
  CANONICAL_SECTION_ORDER,
  classifyArticleStructure,
  computePlacementSchedule,
  estimateHeuristicPageRange,
  OfflineHeuristicPageFitAdapter,
  validateAndOptimizeIssueBudget,
} from '../../packages/issue-planner/src/index.ts';

export const MAX_SCHEDULE_SNAPSHOT_ARTICLES = 250;

const pageFitAdapter = new OfflineHeuristicPageFitAdapter();

function stripUndefinedObjectProperties(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedObjectProperties);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .map(([key, entryValue]) => [key, stripUndefinedObjectProperties(entryValue)]);
  return Object.fromEntries(entries);
}

export function digestIssuePlanSync(plan: VersionedIssuePlan): string {
  return crypto
    .createHash('sha256')
    .update(canonicalizeIssueCompositionProposal(stripUndefinedObjectProperties(plan)), 'utf8')
    .digest('hex');
}

function sameHeuristicPageRange(a: PageRangeEstimate, b: PageRangeEstimate): boolean {
  return a.min === b.min && a.max === b.max && a.source === b.source;
}

function slugifyTurkishLabel(label: string): string {
  const normalized = label
    .normalize('NFC')
    .toLocaleLowerCase('tr-TR')
    .replace(/[^a-z0-9çğıöşü]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return normalized || 'section';
}

export interface ProjectSavedPlanScheduleInput {
  plan: VersionedIssuePlan;
  articles: readonly StructuredArticle[];
  archetypes: readonly LayoutArchetype[];
  inspectedIdmlByFileId?: ReadonlyMap<string, IdmlInspectionReport>;
  knownArticleIds?: ReadonlySet<string>;
  knownArchetypeIds?: ReadonlySet<string>;
}

export type ProjectSavedPlanScheduleResult =
  | {
      ok: true;
      placements: PlannedArticlePlacement[];
      sections: PlannedSectionSummary[];
      budgetReport: BudgetValidationAndOptimizationReport;
      classifications: ArticleClassificationReport[];
    }
  | {
      ok: false;
      reason: string;
    };

interface SectionAssignment {
  sectionId: string;
  sectionLabel: string;
  sectionRole: EditorialSectionRole;
}

interface SectionAssignmentState {
  hasPersistedConstraints: boolean;
  sectionConstraintById: ReadonlyMap<string, IssueSectionConstraint>;
  constrainedSectionRoleById: Map<string, EditorialSectionRole>;
  usedUnconstrainedSectionIds: Set<string>;
  previousUnconstrainedKey: string | null;
  previousUnconstrainedSectionId: string | null;
}

function normalizeSectionRole(role: EditorialSectionRole | undefined): EditorialSectionRole {
  if (!role) return 'general';
  return CANONICAL_SECTION_ORDER.includes(role) ? role : 'general';
}

function hasUnmatchedSectionConstraint(
  sectionConstraints: readonly IssueSectionConstraint[],
  orderedPlanItems: readonly VersionedIssuePlan['articles'][number][],
): boolean {
  if (sectionConstraints.length === 0) return false;
  const referencedSectionIds = new Set(orderedPlanItems.map((item) => item.sectionId));
  return sectionConstraints.some((constraint) => !referencedSectionIds.has(constraint.sectionId));
}

function buildLockedArticleConstraints(
  orderedPlanItems: readonly VersionedIssuePlan['articles'][number][],
): LockedArticleConstraint[] {
  return orderedPlanItems
    .filter((item) => item.locked)
    .map((item) => ({
      articleId: item.articleId,
      lockedPosition: item.position,
      lockedSectionLabel: item.sectionLabel,
      ...(item.targetIssueFileId ? { targetIssueFileId: item.targetIssueFileId } : {}),
      ...(item.targetStoryId ? { targetStoryId: item.targetStoryId } : {}),
    }));
}

function resolveEffectiveContentRole(
  classification: ArticleClassificationReport,
  article: StructuredArticle,
): EditorialContentRole {
  if (classification.articleType.status === 'classified' && classification.articleType.value) {
    return classification.articleType.value as EditorialContentRole;
  }
  return article.editorialType as EditorialContentRole;
}

function resolveValidatedPageFit(
  item: VersionedIssuePlan['articles'][number],
  article: StructuredArticle,
  classification: ArticleClassificationReport,
  selectedArchetype: LayoutArchetype | undefined,
): {
  validatedRange: PageRangeEstimate;
  effectivePageFit: ReturnType<OfflineHeuristicPageFitAdapter['measureArticleFit']>;
} {
  const rawPageFit = pageFitAdapter.measureArticleFit({
    articleId: article.articleId,
    contentRole: resolveEffectiveContentRole(classification, article),
    metrics: classification.manuscriptMetrics,
    archetype: selectedArchetype,
  });
  if (sameHeuristicPageRange(item.estimatedPages, rawPageFit.estimatedPages)) {
    return { validatedRange: rawPageFit.estimatedPages, effectivePageFit: rawPageFit };
  }
  const uiHeuristicRange = estimateHeuristicPageRange(article, selectedArchetype);
  if (sameHeuristicPageRange(item.estimatedPages, uiHeuristicRange)) {
    return {
      validatedRange: uiHeuristicRange,
      effectivePageFit: { ...rawPageFit, estimatedPages: uiHeuristicRange },
    };
  }
  return { validatedRange: rawPageFit.estimatedPages, effectivePageFit: rawPageFit };
}

function allocateUniqueSectionId(baseId: string, usedIds: Set<string>): string {
  let candidateId = baseId;
  let suffix = 2;
  while (usedIds.has(candidateId)) {
    candidateId = `${baseId}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidateId);
  return candidateId;
}

function resolveConstrainedSection(
  item: VersionedIssuePlan['articles'][number],
  classifiedRole: EditorialSectionRole,
  state: SectionAssignmentState,
): { ok: true; value: SectionAssignment } | { ok: false; reason: string } {
  const constraint = item.sectionId ? state.sectionConstraintById.get(item.sectionId) : undefined;
  if (!constraint) {
    return {
      ok: false,
      reason: `Plan article ${item.articleId} references unknown persisted section ${item.sectionId}.`,
    };
  }
  let sectionRole = state.constrainedSectionRoleById.get(constraint.sectionId);
  if (!sectionRole) {
    sectionRole = normalizeSectionRole((constraint.sectionRole ?? classifiedRole) as EditorialSectionRole);
    state.constrainedSectionRoleById.set(constraint.sectionId, sectionRole);
  }
  state.previousUnconstrainedKey = null;
  state.previousUnconstrainedSectionId = null;
  return {
    ok: true,
    value: { sectionId: constraint.sectionId, sectionLabel: constraint.sectionLabel, sectionRole },
  };
}

function resolveUnconstrainedSection(
  item: VersionedIssuePlan['articles'][number],
  classifiedRole: EditorialSectionRole,
  state: SectionAssignmentState,
): SectionAssignment {
  const sectionLabel = item.sectionLabel;
  const runKey = `${classifiedRole}::${sectionLabel}`;
  if (state.previousUnconstrainedKey === runKey && state.previousUnconstrainedSectionId) {
    return {
      sectionId: state.previousUnconstrainedSectionId,
      sectionLabel,
      sectionRole: classifiedRole,
    };
  }
  const baseId = `sec-${classifiedRole}-${slugifyTurkishLabel(sectionLabel)}`;
  const sectionId = allocateUniqueSectionId(baseId, state.usedUnconstrainedSectionIds);
  state.previousUnconstrainedKey = runKey;
  state.previousUnconstrainedSectionId = sectionId;
  return { sectionId, sectionLabel, sectionRole: classifiedRole };
}

function resolveSectionAssignment(
  item: VersionedIssuePlan['articles'][number],
  classifiedRole: EditorialSectionRole,
  state: SectionAssignmentState,
): { ok: true; value: SectionAssignment } | { ok: false; reason: string } {
  if (state.hasPersistedConstraints && item.sectionId !== undefined) {
    return resolveConstrainedSection(item, classifiedRole, state);
  }
  return { ok: true, value: resolveUnconstrainedSection(item, classifiedRole, state) };
}

function buildInitialPlacement(
  item: VersionedIssuePlan['articles'][number],
  index: number,
  article: StructuredArticle,
  classification: ArticleClassificationReport,
  selectedArchetype: LayoutArchetype | undefined,
  section: SectionAssignment,
): PlannedArticlePlacement {
  const { validatedRange, effectivePageFit } = resolveValidatedPageFit(
    item,
    article,
    classification,
    selectedArchetype,
  );
  return {
    articleId: item.articleId,
    position: index + 1,
    sectionId: section.sectionId,
    sectionLabel: section.sectionLabel,
    sectionRole: section.sectionRole,
    startPageMin: 1,
    endPageMin: validatedRange.min,
    startPageMax: 1,
    endPageMax: validatedRange.max,
    parityPaddingBeforeMin: 0,
    estimatedPages: validatedRange,
    pageFitRecord: effectivePageFit,
    archetypeCandidates: [...item.archetypeCandidates],
    bindingStatus: item.bindingStatus,
    locked: item.locked,
    reviewRequired: item.reviewRequired,
    noMatchDiagnostics: [],
    provenanceVerified: false,
    ...(item.notes !== undefined ? { notes: item.notes } : {}),
  };
}

function buildInitialPlacements(
  orderedPlanItems: readonly VersionedIssuePlan['articles'][number][],
  articleById: ReadonlyMap<string, StructuredArticle>,
  archetypeById: ReadonlyMap<string, LayoutArchetype>,
  sectionState: SectionAssignmentState,
):
  | { ok: true; placements: PlannedArticlePlacement[]; classifications: ArticleClassificationReport[] }
  | { ok: false; reason: string } {
  const classifications: ArticleClassificationReport[] = [];
  const placements: PlannedArticlePlacement[] = [];

  for (let index = 0; index < orderedPlanItems.length; index++) {
    const item = orderedPlanItems[index];
    const article = articleById.get(item.articleId);
    if (!article) {
      return {
        ok: false,
        reason: `Plan article ${item.articleId} cannot be resolved from this project.`,
      };
    }
    const classification = classifyArticleStructure(article);
    classifications.push(classification);
    const classifiedRole = normalizeSectionRole(classification.sectionRole?.value as EditorialSectionRole | undefined);
    const sectionResult = resolveSectionAssignment(item, classifiedRole, sectionState);
    if (!sectionResult.ok) return sectionResult;

    const primaryArchetypeId = item.archetypeCandidates[0];
    const selectedArchetype = primaryArchetypeId ? archetypeById.get(primaryArchetypeId) : undefined;
    placements.push(
      buildInitialPlacement(item, index, article, classification, selectedArchetype, sectionResult.value),
    );
  }

  return { ok: true, placements, classifications };
}

/**
 * Deterministically projects a saved VersionedIssuePlan into a full placement schedule,
 * section summaries, and budget report while preserving saved editorial order, single-archetype
 * selections, custom Turkish section labels, and validated heuristic page ranges.
 *
 * Any tampered `estimatedPages` that matches neither `OfflineHeuristicPageFitAdapter` nor
 * `estimateHeuristicPageRange` is NOT trusted; the placement uses the recomputed heuristic
 * range so `scheduleConsistencyIssues` fails closed with `whole-issue-schedule-mismatch`.
 */
export function projectSavedPlanSchedule(
  input: ProjectSavedPlanScheduleInput
): ProjectSavedPlanScheduleResult {
  const { plan, articles, archetypes } = input;
  if (plan.articles.length === 0 || plan.articles.length > MAX_SCHEDULE_SNAPSHOT_ARTICLES) {
    return {
      ok: false,
      reason: 'The current issue plan has no articles or exceeds the bounded schedule projection limit.',
    };
  }

  const orderedPlanItems = [...plan.articles].sort((a, b) => a.position - b.position);
  const sectionConstraints = plan.sectionConstraints ?? [];
  if (hasUnmatchedSectionConstraint(sectionConstraints, orderedPlanItems)) {
    return {
      ok: false,
      reason: 'A persisted section constraint has no stable article membership in the current plan.',
    };
  }

  const articleById = new Map(articles.map((article) => [article.articleId, article]));
  const archetypeById = new Map(archetypes.map((archetype) => [archetype.archetypeId, archetype]));
  const sectionConstraintById = new Map<string, IssueSectionConstraint>(
    sectionConstraints.map((constraint) => [constraint.sectionId, constraint])
  );
  const hasPersistedConstraints = sectionConstraints.length > 0;
  const initialResult = buildInitialPlacements(orderedPlanItems, articleById, archetypeById, {
    hasPersistedConstraints,
    sectionConstraintById,
    constrainedSectionRoleById: new Map(),
    usedUnconstrainedSectionIds: new Set<string>(sectionConstraintById.keys()),
    previousUnconstrainedKey: null,
    previousUnconstrainedSectionId: null,
  });
  if (!initialResult.ok) return initialResult;

  const lockedArticles = buildLockedArticleConstraints(orderedPlanItems);
  return computeScheduledBudgetResult(
    input,
    initialResult.placements,
    initialResult.classifications,
    sectionConstraints,
    lockedArticles,
    hasPersistedConstraints,
  );
}

function computeScheduledBudgetResult(
  input: ProjectSavedPlanScheduleInput,
  initialPlacements: PlannedArticlePlacement[],
  classifications: ArticleClassificationReport[],
  sectionConstraints: readonly IssueSectionConstraint[],
  lockedArticles: LockedArticleConstraint[],
  hasPersistedConstraints: boolean,
): ProjectSavedPlanScheduleResult {
  const { plan, articles, archetypes } = input;
  try {
    const scheduled = computePlacementSchedule(
      initialPlacements,
      sectionConstraints,
      lockedArticles,
      hasPersistedConstraints,
    );
    const budgetReport = validateAndOptimizeIssueBudget({
      plan,
      placements: scheduled.scheduledPlacements,
      sectionConstraints,
      sectionConstraintsUseStableIds: hasPersistedConstraints,
      lockedArticles,
      knownArticleIds: input.knownArticleIds ?? new Set(articles.map((article) => article.articleId)),
      requireAllKnownArticles: false,
      knownArchetypeIds: input.knownArchetypeIds ?? new Set(archetypes.map((archetype) => archetype.archetypeId)),
      inspectedIdmlByFileId: input.inspectedIdmlByFileId,
      expectedVersion: plan.version,
      humanApprovalGranted: plan.status === 'approved',
    });
    return {
      ok: true,
      placements: scheduled.scheduledPlacements,
      sections: scheduled.sections,
      budgetReport,
      classifications,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error
        ? error.message
        : 'The saved issue plan could not be projected into a consistent schedule.',
    };
  }
}

export interface BuildScheduleSnapshotInput extends ProjectSavedPlanScheduleInput {
  files: readonly UploadedFileRecord[];
  computedAt?: string;
}

function isValidProjectDocxFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
  expectedSha256: string,
): file is UploadedFileRecord {
  if (!file || file.kind !== 'docx') return false;
  if (file.projectId !== projectId) return false;
  return file.sha256 === expectedSha256;
}

function isValidProjectIdmlFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
): file is UploadedFileRecord {
  if (!file || file.kind !== 'idml') return false;
  return file.projectId === projectId;
}

function resolveVerifiedDocxSha(
  article: StructuredArticle | undefined,
  projectId: string,
  fileById: ReadonlyMap<string, UploadedFileRecord>,
): string | null {
  if (!article) return null;
  const docxFile = fileById.get(article.sourceFileId);
  return isValidProjectDocxFile(docxFile, projectId, article.sourceSha256)
    ? docxFile.sha256
    : null;
}

function resolveVerifiedIdmlSha(
  targetIssueFileId: string,
  projectId: string,
  fileById: ReadonlyMap<string, UploadedFileRecord>,
): string | null {
  const idmlFile = fileById.get(targetIssueFileId);
  return isValidProjectIdmlFile(idmlFile, projectId) ? idmlFile.sha256 : null;
}

export function collectPlanSourceSha256Bindings(
  plan: VersionedIssuePlan,
  articles: readonly StructuredArticle[],
  files: readonly UploadedFileRecord[]
): {
  articleSourceSha256ByArticleId: Record<string, string>;
  idmlSourceSha256ByFileId: Record<string, string>;
} | null {
  const articleById = new Map(articles.map((article) => [article.articleId, article]));
  const fileById = new Map(files.map((file) => [file.fileId, file]));
  const articleSourceSha256ByArticleId: Record<string, string> = {};
  const idmlSourceSha256ByFileId: Record<string, string> = {};

  for (const item of plan.articles) {
    const docxSha = resolveVerifiedDocxSha(articleById.get(item.articleId), plan.projectId, fileById);
    if (!docxSha) return null;
    articleSourceSha256ByArticleId[item.articleId] = docxSha;

    if (!item.targetIssueFileId) continue;
    const idmlSha = resolveVerifiedIdmlSha(item.targetIssueFileId, plan.projectId, fileById);
    if (!idmlSha) return null;
    idmlSourceSha256ByFileId[item.targetIssueFileId] = idmlSha;
  }

  return { articleSourceSha256ByArticleId, idmlSourceSha256ByFileId };
}

export function buildWholeIssueScheduleSnapshot(
  input: BuildScheduleSnapshotInput
): WholeIssueScheduleSnapshot | undefined {
  if (input.plan.articles.length === 0) return undefined;
  const bindings = collectPlanSourceSha256Bindings(input.plan, input.articles, input.files);
  if (!bindings) return undefined;

  const projected = projectSavedPlanSchedule(input);
  if (!projected.ok) return undefined;

  return WholeIssueScheduleSnapshotSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: input.plan.planId,
    planVersion: input.plan.version,
    planDigest: digestIssuePlanSync(input.plan),
    articleSourceSha256ByArticleId: bindings.articleSourceSha256ByArticleId,
    idmlSourceSha256ByFileId: bindings.idmlSourceSha256ByFileId,
    placements: projected.placements,
    sections: projected.sections,
    budgetReport: {
      ...projected.budgetReport,
      alternativePlans: [],
    },
    computedAt: input.computedAt ?? input.plan.updatedAt,
  });
}

export function buildWholeIssueScheduleSnapshotForWorkspace(
  plan: VersionedIssuePlan,
  workspaceSnap: {
    articles: readonly StructuredArticle[];
    archetypes: readonly LayoutArchetype[];
    files: readonly UploadedFileRecord[];
    idmlReports: Record<string, IdmlInspectionReport>;
  } | null
): WholeIssueScheduleSnapshot | undefined {
  if (!workspaceSnap) return undefined;
  return buildWholeIssueScheduleSnapshot({
    plan,
    articles: workspaceSnap.articles,
    archetypes: workspaceSnap.archetypes,
    files: workspaceSnap.files,
    inspectedIdmlByFileId: new Map(Object.entries(workspaceSnap.idmlReports)),
  });
}

function sameStringRecord(
  actual: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>
): boolean {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (actual[key] !== expected[key]) return false;
  }
  return true;
}

export function verifyScheduleSnapshotBindings(
  snapshot: WholeIssueScheduleSnapshot,
  expected: {
    planId: string;
    planVersion: number;
    planDigest: string;
    articleSourceSha256ByArticleId: Readonly<Record<string, string>>;
    idmlSourceSha256ByFileId: Readonly<Record<string, string>>;
  }
): { valid: true } | { valid: false; reason: string } {
  if (snapshot.planId !== expected.planId) {
    return { valid: false, reason: 'Persisted schedule snapshot planId does not match the current issue plan.' };
  }
  if (snapshot.planVersion !== expected.planVersion) {
    return { valid: false, reason: 'Persisted schedule snapshot planVersion does not match the current issue plan.' };
  }
  if (snapshot.planDigest !== expected.planDigest) {
    return { valid: false, reason: 'Persisted schedule snapshot planDigest does not match the current issue plan.' };
  }
  if (!sameStringRecord(snapshot.articleSourceSha256ByArticleId, expected.articleSourceSha256ByArticleId)) {
    return { valid: false, reason: 'Persisted schedule snapshot DOCX source SHA-256 bindings do not match current project records.' };
  }
  if (!sameStringRecord(snapshot.idmlSourceSha256ByFileId, expected.idmlSourceSha256ByFileId)) {
    return { valid: false, reason: 'Persisted schedule snapshot IDML source SHA-256 bindings do not match current project records.' };
  }
  return { valid: true };
}

export function toWholeIssuePlanningResult(
  plan: VersionedIssuePlan,
  schedule: {
    placements: PlannedArticlePlacement[];
    sections: PlannedSectionSummary[];
    budgetReport: BudgetValidationAndOptimizationReport;
    classifications?: ArticleClassificationReport[];
  }
): WholeIssuePlanningResult {
  return {
    schemaVersion: SCHEMA_VERSION,
    plan,
    placements: schedule.placements,
    sections: schedule.sections,
    classifications: schedule.classifications ?? [],
    budgetReport: schedule.budgetReport,
    candidatePlans: [
      {
        candidateId: `schedule-${plan.planId}-v${plan.version}`,
        strategy: 'primary-balanced',
        label: 'Kayıtlı sayı planı yerleşimi',
        explanation: 'Doğrulanmış kayıtlı sayı planından türetilen deterministik yerleşim özeti.',
        tradeoffs: [],
        resolvedViolationCodes: [],
        deferredArticleIds: [],
        totalMinPages: schedule.budgetReport.totalMinPages,
        totalMaxPages: schedule.budgetReport.totalMaxPages,
        fitsTargetBudgetAtMin: schedule.budgetReport.totalMinPages <= plan.targetPageBudget,
        fitsTargetBudgetAtMax: schedule.budgetReport.totalMaxPages <= plan.targetPageBudget,
        plan,
        placements: schedule.placements,
        sections: schedule.sections,
      },
    ],
    humanApprovalRequired: true,
    nativeLayoutVerified: false,
  };
}
