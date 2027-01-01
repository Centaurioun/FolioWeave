import { z } from 'zod';
import {
  SafeIssuePlanIdSchema,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
} from '../../../packages/contracts/src/index.ts';
import type { DesignDnaRoleStyleMapping } from '../../../packages/design-dna/src/index.ts';
import { projectSavedPlanSchedule, SavedPlanProjectionError } from '../../../packages/story-flow/src/index.ts';
import {
  createProjectDesignDnaPlanningContext,
  findCrossEraArchetypeViolation,
} from '../design-dna-state.ts';
import type { ProjectRepository, ProjectWorkspaceSnapshot } from '../repository.ts';
import { resolveFixedPageAssets } from './fixed-page-assets.ts';
import { PagePolicy, planPages, validFixedPageReservations, type Conflict, type Policy, type Span } from './pages.ts';

export const JointPlanRequestSchema = PagePolicy.omit({ scenario: true }).extend({
  planId: SafeIssuePlanIdSchema,
  expectedVersion: z.number().int().positive(),
  targetDesignEraId: z.string().trim().min(1).max(128).optional(),
  expectedDesignDnaBundleSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
}).strict();

export type JointPlanRequest = z.infer<typeof JointPlanRequestSchema>;
export type JointScenarioName = 'compact' | 'balanced' | 'conservative';

export interface JointPlanAlternativeCost {
  readonly scenario: JointScenarioName;
  readonly complete: boolean;
  readonly articleDemand: number;
  readonly minimumShortfall: number;
  readonly unassignedNonReserved: number | null;
  readonly gapsBeforeLastArticle: number | null;
  readonly allocatedPages: number;
  readonly sectionPaddingPages: number | null;
  readonly lastCommittedPage: number | null;
  readonly spreadCount: number;
  readonly recommended: boolean;
  readonly placements: readonly (Span & { continuationRoomPages: number | null })[];
  readonly conflicts: readonly Conflict[];
}

export interface JointIssuePlanEvaluation {
  readonly projectId: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly budget: number;
  readonly reservedPageCount: number;
  readonly coverPageCount: number;
  readonly advertisementPageCount: number;
  readonly evidence: 'heuristic-unmeasured';
  readonly nativeLayoutVerified: false;
  readonly publicationApproved: false;
  readonly targetDesignEraId?: string;
  readonly designDnaBundleSha256?: string | null;
  readonly roleStyleMappings?: readonly DesignDnaRoleStyleMapping[];
  readonly savedSchedule: WholeIssuePlanningResult;
  readonly alternatives: readonly JointPlanAlternativeCost[];
  readonly recommendedScenario: JointScenarioName | null;
}

export class JointPlannerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'JointPlannerError';
  }
}

function buildMidpointPlan(plan: VersionedIssuePlan): VersionedIssuePlan {
  return {
    ...plan,
    articles: plan.articles.map((article) => {
      const mid = Math.ceil((article.estimatedPages.min + article.estimatedPages.max) / 2);
      return {
        ...article,
        estimatedPages: { ...article.estimatedPages, min: mid, max: mid },
      };
    }),
  };
}

function sectionLimits(plan: VersionedIssuePlan, placements: readonly Span[]) {
  const starts = new Map(placements.map(span => [span.position, span.start]));
  const limits = new Map<number, number>();
  for (const section of plan.sectionConstraints ?? []) {
    const size = section.fixedPageCount ?? section.maxPageBudget;
    if (!size) continue;
    const members = plan.articles.filter(article => article.sectionId === section.sectionId);
    const first = Math.min(...members.map(article => article.position));
    const start = starts.get(first);
    if (!start) continue;
    for (const article of members) limits.set(article.position, start + size - 1);
  }
  return limits;
}

// Consecutive room for one article with all other starts held constant.
// Section padding can absorb continuations but is not freely assignable elsewhere.
function continuationRooms(plan: VersionedIssuePlan, policy: Policy, result: ReturnType<typeof planPages>) {
  const limits = sectionLimits(plan, result.placements);
  const reserved = new Set(policy.reservedPages);
  return result.placements.map((span, i, spans) => {
    if (!result.complete) return { ...span, continuationRoomPages: null };
    const next = spans[i + 1]?.start ?? plan.targetPageBudget + 1;
    const limit = Math.min(next - 1, limits.get(span.position) ?? plan.targetPageBudget);
    let end = span.end;
    while (end < limit && !reserved.has(end + 1)) end++;
    return { ...span, continuationRoomPages: end - span.end };
  });
}

function toAlternativeCost(
  scenario: JointScenarioName,
  plan: VersionedIssuePlan,
  policy: Policy,
): Omit<JointPlanAlternativeCost, 'recommended'> {
  const result = planPages(plan, policy);
  return {
    scenario,
    complete: result.complete,
    articleDemand: result.cost.articleDemand,
    minimumShortfall: result.cost.minimumShortfall,
    unassignedNonReserved: result.cost.unassignedNonReserved,
    gapsBeforeLastArticle: result.cost.gapsBeforeLastArticle,
    allocatedPages: result.allocated,
    sectionPaddingPages: result.sectionPaddingPages,
    lastCommittedPage: result.lastCommittedPage,
    spreadCount: Math.ceil((result.lastCommittedPage ?? 0) / 2),
    placements: continuationRooms(plan, policy, result),
    conflicts: result.conflicts,
  };
}

function checkFixedSources(repository: ProjectRepository, projectId: string, policy: Policy): void {
  // Bad reservation shapes are reported with the rest of the placement conflicts.
  if (!policy.fixedPageAssets?.length || !validFixedPageReservations(policy)) return;
  const unique = new Map(policy.fixedPageAssets.map(asset => [JSON.stringify([asset.fileId, asset.sourceSha256]), asset]));
  try {
    resolveFixedPageAssets(repository, projectId, { ...policy, fixedPageAssets: [...unique.values()] });
  } catch {
    throw new JointPlannerError(409, 'FIXED_PAGE_SOURCE_CHANGED', 'Sabit sayfanın PDF kaynağı proje veya özetle eşleşmiyor.');
  }
}

function pickRecommendedScenario(
  candidates: ReadonlyArray<Omit<JointPlanAlternativeCost, 'recommended'>>,
): JointScenarioName | null {
  const feasible = candidates.filter((c) => c.complete && c.conflicts.length === 0);
  if (feasible.length === 0) return null;
  const preferenceOrder: Record<JointScenarioName, number> = {
    conservative: 0,
    balanced: 1,
    compact: 2,
  };
  const best = [...feasible].sort((a, b) => {
    const gapDiff = (a.gapsBeforeLastArticle ?? 0) - (b.gapsBeforeLastArticle ?? 0);
    if (gapDiff !== 0) return gapDiff;
    return preferenceOrder[a.scenario] - preferenceOrder[b.scenario];
  })[0];
  return best?.scenario ?? null;
}

function loadRequest(
  repository: ProjectRepository,
  projectId: string,
  rawBody: unknown,
) {
  const parsed = JointPlanRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new JointPlannerError(400, 'INVALID_JOINT_PLAN_REQUEST', 'Geçersiz ortak planlama isteği.', parsed.error.issues);
  }
  const request = parsed.data;
  const snapshot = repository.getWorkspaceSnapshot(projectId);
  if (snapshot?.project.projectId !== projectId) throw new JointPlannerError(404, 'PROJECT_NOT_FOUND', 'Proje bulunamadı.');
  const plan = savedPlanForRequest(snapshot, request);
  const { reservedPages, fixedPageAssets, fixedStarts } = request;
  const basePolicy = PagePolicy.parse({ reservedPages, fixedPageAssets, fixedStarts });
  checkFixedSources(repository, projectId, basePolicy);
  return { snapshot, request, plan, basePolicy };
}

function savedPlanForRequest(snapshot: ProjectWorkspaceSnapshot, request: JointPlanRequest) {
  const plan = snapshot.issuePlans.find((candidate) => candidate.planId === request.planId);
  if (!plan || plan.projectId !== snapshot.project.projectId) {
    throw new JointPlannerError(404, 'ISSUE_PLAN_NOT_FOUND', 'Sayı planı bu projede bulunamadı.');
  }
  if (plan.version !== request.expectedVersion) {
    throw new JointPlannerError(
      409,
      'SURUM_CAKISMASI',
      `SURUM_CAKISMASI (VERSION_CONFLICT): Beklenen sürüm v${request.expectedVersion}, mevcut v${plan.version}.`,
    );
  }
  if (plan.articles.length > 100 || plan.targetPageBudget > 2000) {
    throw new JointPlannerError(422, 'ISSUE_SIZE_UNSUPPORTED', 'Ortak planlama en fazla 100 yazı ve 2000 sayfa destekler.');
  }
  return plan;
}

function targetEra(plan: VersionedIssuePlan, requestedEra?: string) {
  const templateEra = plan.publicationTemplate?.eraId;
  if (!requestedEra) return templateEra;
  if (templateEra && requestedEra !== templateEra) {
    throw new JointPlannerError(422, 'CROSS_ERA_CONTAMINATION_PREVENTED', 'Planın kayıtlı tasarım dönemi değiştirilemez.');
  }
  return requestedEra;
}

function designContext(snapshot: ProjectWorkspaceSnapshot, request: JointPlanRequest, plan: VersionedIssuePlan) {
  const dnaContext = createProjectDesignDnaPlanningContext({
    projectId: plan.projectId,
    publicationName: snapshot.project.publicationTitle,
    state: snapshot.designDna,
    targetDesignEraId: targetEra(plan, request.targetDesignEraId),
    idmlReports: Object.values(snapshot.idmlReports),
  });
  if (
    request.expectedDesignDnaBundleSha256 &&
    dnaContext.designDnaBundleSha256?.toLowerCase() !== request.expectedDesignDnaBundleSha256.toLowerCase()
  ) {
    throw new JointPlannerError(409, 'DESIGN_DNA_BUNDLE_STALE', 'Design DNA kısıt paketi değişmiş.');
  }
  const crossEra = findCrossEraArchetypeViolation(
    dnaContext.targetDesignEraId,
    plan.articles.flatMap((a) => a.archetypeCandidates),
    dnaContext.allArchetypes,
  );
  if (crossEra) {
    throw new JointPlannerError(
      422,
      'CROSS_ERA_CONTAMINATION_PREVENTED',
      `CROSS_ERA_CONTAMINATION_PREVENTED: "${crossEra.archetypeId}" arketipi "${crossEra.actualEraId}" dönemine ait.`,
      crossEra,
    );
  }
  return dnaContext;
}

function projectSavedSchedule(snapshot: ProjectWorkspaceSnapshot, plan: VersionedIssuePlan) {
  const savedSchedule = projectSavedPlanSchedule(plan, {
    knownArticleIds: new Set(snapshot.articles.map((a) => a.articleId)),
    knownArchetypeIds: new Set(snapshot.archetypes.map((a) => a.archetypeId)),
  });

  const missing = savedSchedule.budgetReport.diagnostics.find(item =>
    item.code === 'UNKNOWN_ARTICLE_ID' || item.code === 'MISSING_OR_UNSUPPORTED_ARCHETYPE');
  if (missing) {
    throw new JointPlannerError(422, missing.code, 'Kayıtlı yazı veya şablon bu projede bulunamadı.');
  }
  return savedSchedule;
}

export function evaluateJointIssuePlan(
  repository: ProjectRepository,
  projectId: string,
  rawBody: unknown,
): JointIssuePlanEvaluation {
  const { snapshot, request, plan, basePolicy } = loadRequest(repository, projectId, rawBody);
  const dnaContext = designContext(snapshot, request, plan);
  const savedSchedule = projectSavedSchedule(snapshot, plan);
  const { reservedPages, fixedPageAssets = [] } = basePolicy;
  const rawAlternatives = [
    toAlternativeCost('compact', plan, { ...basePolicy, scenario: 'compact' }),
    toAlternativeCost('balanced', buildMidpointPlan(plan), { ...basePolicy, scenario: 'compact' }),
    toAlternativeCost('conservative', plan, { ...basePolicy, scenario: 'conservative' }),
  ];
  const recommendedScenario = pickRecommendedScenario(rawAlternatives);

  return {
    projectId,
    planId: plan.planId,
    planVersion: plan.version,
    budget: plan.targetPageBudget,
    reservedPageCount: new Set(reservedPages).size,
    coverPageCount: fixedPageAssets.filter(asset => asset.role === 'cover').length,
    advertisementPageCount: fixedPageAssets.filter(asset => asset.role === 'advertisement').length,
    evidence: 'heuristic-unmeasured',
    nativeLayoutVerified: false,
    publicationApproved: false,
    targetDesignEraId: dnaContext.targetDesignEraId,
    designDnaBundleSha256: dnaContext.designDnaBundleSha256,
    roleStyleMappings: dnaContext.roleStyleMappings,
    savedSchedule,
    alternatives: rawAlternatives.map((alt) => ({ ...alt, recommended: alt.scenario === recommendedScenario })),
    recommendedScenario,
  };
}

export function jointPlanErrorCode(error: unknown) {
  return error instanceof JointPlannerError || error instanceof SavedPlanProjectionError
    ? error.code : 'JOINT_PLANNER_FAILED';
}

// An advisory alternative cannot override the scenario in the saved run recipe.
export function evaluateConfiguredSchedule(
  repository: ProjectRepository,
  key: { projectId: string; planId: string; expectedVersion: number },
  policy: Policy,
) {
  const { scenario, ...constraints } = policy;
  try {
    const evaluation = evaluateJointIssuePlan(repository, key.projectId, {
      planId: key.planId, expectedVersion: key.expectedVersion, ...constraints,
    });
    const selected = evaluation.alternatives.find(item => item.scenario === scenario);
    if (selected) return { ...selected, recommendedScenario: evaluation.recommendedScenario };
  } catch (error) {
    return { complete: false, conflicts: [{ code: jointPlanErrorCode(error) }], recommendedScenario: null };
  }
  return { complete: false, conflicts: [{ code: 'SCENARIO_UNAVAILABLE' }], recommendedScenario: null };
}
