import { z } from 'zod';
import {
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
} from '../../../packages/contracts/src/issue-plan.ts';
import type { DesignDnaRoleStyleMapping } from '../../../packages/design-dna/src/index.ts';
import { projectSavedPlanSchedule } from '../../../packages/story-flow/src/index.ts';
import {
  createProjectDesignDnaPlanningContext,
  findCrossEraArchetypeViolation,
} from '../design-dna-state.ts';
import type { ProjectRepository } from '../repository.ts';
import { PagePolicy, planPages, type Conflict, type Span } from './pages.ts';

export const JointPlanRequestSchema = z.object({
  planId: z.string().min(1),
  expectedVersion: z.number().int().positive(),
  targetDesignEraId: z.string().min(1).optional(),
  expectedDesignDnaBundleSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  reservedPages: z.array(z.number().int().min(1).max(2000)).max(500).default([]),
  fixedStarts: z.array(
    z.object({ position: z.number().int().positive(), page: z.number().int().positive().max(2000) }).strict(),
  ).max(100).default([]),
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
  readonly spreadCount: number;
  readonly recommended: boolean;
  readonly placements: readonly Span[];
  readonly conflicts: readonly Conflict[];
}

export interface JointIssuePlanEvaluation {
  readonly projectId: string;
  readonly planId: string;
  readonly planVersion: number;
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

function toAlternativeCost(
  scenario: JointScenarioName,
  result: ReturnType<typeof planPages>,
): Omit<JointPlanAlternativeCost, 'recommended'> {
  const maxPage = result.placements.reduce((m, span) => Math.max(m, span.end), 0);
  return {
    scenario,
    complete: result.complete,
    articleDemand: result.cost.articleDemand,
    minimumShortfall: result.cost.minimumShortfall,
    unassignedNonReserved: result.cost.unassignedNonReserved,
    gapsBeforeLastArticle: result.cost.gapsBeforeLastArticle,
    allocatedPages: result.allocated,
    spreadCount: Math.ceil(maxPage / 2),
    placements: result.placements,
    conflicts: result.conflicts,
  };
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

export function evaluateJointIssuePlan(
  repository: ProjectRepository,
  projectId: string,
  rawBody: unknown,
): JointIssuePlanEvaluation {
  const parsed = JointPlanRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new JointPlannerError(400, 'INVALID_JOINT_PLAN_REQUEST', 'Geçersiz ortak planlama isteği.', parsed.error.issues);
  }
  const request = parsed.data;
  const snapshot = repository.getWorkspaceSnapshot(projectId);
  if (!snapshot) throw new JointPlannerError(404, 'PROJECT_NOT_FOUND', 'Proje bulunamadı.');

  const plan = snapshot.issuePlans.find((candidate) => candidate.planId === request.planId);
  if (!plan || plan.projectId !== projectId) {
    throw new JointPlannerError(404, 'ISSUE_PLAN_NOT_FOUND', 'Sayı planı bu projede bulunamadı.');
  }
  if (plan.version !== request.expectedVersion) {
    throw new JointPlannerError(
      409,
      'SURUM_CAKISMASI',
      `SURUM_CAKISMASI (VERSION_CONFLICT): Beklenen sürüm v${request.expectedVersion}, mevcut v${plan.version}.`,
    );
  }

  const dnaContext = createProjectDesignDnaPlanningContext({
    projectId,
    publicationName: snapshot.project.publicationTitle,
    state: snapshot.designDna,
    targetDesignEraId: request.targetDesignEraId ?? plan.publicationTemplate?.eraId ?? snapshot.designDna?.activeEraId,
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

  const savedSchedule = projectSavedPlanSchedule(plan, {
    knownArticleIds: new Set(snapshot.articles.map((a) => a.articleId)),
    knownArchetypeIds: new Set(snapshot.archetypes.map((a) => a.archetypeId)),
  });

  const basePolicy = PagePolicy.parse({ reservedPages: request.reservedPages, fixedStarts: request.fixedStarts });
  const compactResult = planPages(plan, { ...basePolicy, scenario: 'compact' });
  const balancedResult = planPages(buildMidpointPlan(plan), { ...basePolicy, scenario: 'compact' });
  const conservativeResult = planPages(plan, { ...basePolicy, scenario: 'conservative' });

  const rawAlternatives = [
    toAlternativeCost('compact', compactResult),
    toAlternativeCost('balanced', balancedResult),
    toAlternativeCost('conservative', conservativeResult),
  ];
  const recommendedScenario = pickRecommendedScenario(rawAlternatives);

  return {
    projectId,
    planId: plan.planId,
    planVersion: plan.version,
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
