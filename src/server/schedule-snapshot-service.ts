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

export function digestIssuePlanSync(plan: VersionedIssuePlan): string {
  return crypto
    .createHash('sha256')
    .update(canonicalizeIssueCompositionProposal(plan), 'utf8')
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

  const articleById = new Map(articles.map((article) => [article.articleId, article]));
  const archetypeById = new Map(archetypes.map((archetype) => [archetype.archetypeId, archetype]));
  const orderedPlanItems = [...plan.articles].sort((a, b) => a.position - b.position);

  const sectionConstraints = plan.sectionConstraints ?? [];
  const hasPersistedConstraints = sectionConstraints.length > 0;
  const sectionConstraintById = new Map<string, IssueSectionConstraint>(
    sectionConstraints.map((constraint) => [constraint.sectionId, constraint])
  );

  if (
    hasPersistedConstraints &&
    sectionConstraints.some(
      (constraint) => !orderedPlanItems.some((item) => item.sectionId === constraint.sectionId)
    )
  ) {
    return {
      ok: false,
      reason: 'A persisted section constraint has no stable article membership in the current plan.',
    };
  }

  const lockedArticles: LockedArticleConstraint[] = orderedPlanItems
    .filter((item) => item.locked)
    .map((item) => ({
      articleId: item.articleId,
      lockedPosition: item.position,
      lockedSectionLabel: item.sectionLabel,
      ...(item.targetIssueFileId ? { targetIssueFileId: item.targetIssueFileId } : {}),
      ...(item.targetStoryId ? { targetStoryId: item.targetStoryId } : {}),
    }));

  const classifications: ArticleClassificationReport[] = [];
  const initialPlacements: PlannedArticlePlacement[] = [];
  const constrainedSectionRoleById = new Map<string, EditorialSectionRole>();
  const usedUnconstrainedSectionIds = new Set<string>(sectionConstraintById.keys());
  let previousUnconstrainedKey: string | null = null;
  let previousUnconstrainedSectionId: string | null = null;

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

    const primaryArchetypeId = item.archetypeCandidates[0];
    const selectedArchetype = primaryArchetypeId
      ? archetypeById.get(primaryArchetypeId)
      : undefined;

    const effectiveContentRole = (
      classification.articleType.status === 'classified' && classification.articleType.value
        ? classification.articleType.value
        : article.editorialType
    ) as EditorialContentRole;

    const rawPageFit = pageFitAdapter.measureArticleFit({
      articleId: article.articleId,
      contentRole: effectiveContentRole,
      metrics: classification.manuscriptMetrics,
      archetype: selectedArchetype,
    });
    const uiHeuristicRange = estimateHeuristicPageRange(article, selectedArchetype);

    let validatedRange = rawPageFit.estimatedPages;
    let effectivePageFit = rawPageFit;
    if (sameHeuristicPageRange(item.estimatedPages, rawPageFit.estimatedPages)) {
      validatedRange = rawPageFit.estimatedPages;
    } else if (sameHeuristicPageRange(item.estimatedPages, uiHeuristicRange)) {
      validatedRange = uiHeuristicRange;
      effectivePageFit = { ...rawPageFit, estimatedPages: uiHeuristicRange };
    }

    const rawRole = (classification.sectionRole?.value ?? 'general') as EditorialSectionRole;
    const classifiedRole: EditorialSectionRole = CANONICAL_SECTION_ORDER.includes(rawRole)
      ? rawRole
      : 'general';

    let sectionId: string;
    let sectionLabel: string;
    let sectionRole: EditorialSectionRole;

    if (hasPersistedConstraints && item.sectionId !== undefined) {
      const constraint = sectionConstraintById.get(item.sectionId);
      if (!constraint) {
        return {
          ok: false,
          reason: `Plan article ${item.articleId} references unknown persisted section ${item.sectionId}.`,
        };
      }
      sectionId = constraint.sectionId;
      sectionLabel = constraint.sectionLabel;
      const existingRole = constrainedSectionRoleById.get(sectionId);
      if (existingRole) {
        sectionRole = existingRole;
      } else {
        const candidateRole = (constraint.sectionRole ?? classifiedRole) as EditorialSectionRole;
        sectionRole = CANONICAL_SECTION_ORDER.includes(candidateRole) ? candidateRole : 'general';
        constrainedSectionRoleById.set(sectionId, sectionRole);
      }
      previousUnconstrainedKey = null;
      previousUnconstrainedSectionId = null;
    } else {
      sectionLabel = item.sectionLabel;
      sectionRole = classifiedRole;
      const runKey = `${sectionRole}::${sectionLabel}`;
      if (previousUnconstrainedKey === runKey && previousUnconstrainedSectionId) {
        sectionId = previousUnconstrainedSectionId;
      } else {
        const baseId = `sec-${sectionRole}-${slugifyTurkishLabel(sectionLabel)}`;
        let candidateId = baseId;
        let suffix = 2;
        while (usedUnconstrainedSectionIds.has(candidateId)) {
          candidateId = `${baseId}-${suffix}`;
          suffix += 1;
        }
        usedUnconstrainedSectionIds.add(candidateId);
        sectionId = candidateId;
        previousUnconstrainedKey = runKey;
        previousUnconstrainedSectionId = candidateId;
      }
    }

    initialPlacements.push({
      articleId: item.articleId,
      position: index + 1,
      sectionId,
      sectionLabel,
      sectionRole,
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
    });
  }

  try {
    const scheduled = computePlacementSchedule(
      initialPlacements,
      sectionConstraints,
      lockedArticles,
      hasPersistedConstraints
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
    const article = articleById.get(item.articleId);
    if (!article) return null;
    const docxFile = fileById.get(article.sourceFileId);
    if (!docxFile || docxFile.kind !== 'docx' || docxFile.projectId !== plan.projectId || docxFile.sha256 !== article.sourceSha256) {
      return null;
    }
    articleSourceSha256ByArticleId[article.articleId] = docxFile.sha256;

    if (item.targetIssueFileId) {
      const idmlFile = fileById.get(item.targetIssueFileId);
      if (!idmlFile || idmlFile.kind !== 'idml' || idmlFile.projectId !== plan.projectId) {
        return null;
      }
      idmlSourceSha256ByFileId[idmlFile.fileId] = idmlFile.sha256;
    }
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
