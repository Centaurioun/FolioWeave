import { resolveTemplateChoices } from './production/template-choice.ts';
import { templateRemainders } from './template-remainders.ts';
import { profileIdentity } from './production/profile-identity.ts';
import type { z } from 'zod';
import {
  VersionedIssuePlanSchema,
  type IdmlInspectionReport,
  type SynthesizedDesignRule,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { ProfileSelection, ProfileTemplate } from '../../packages/contracts/src/agent-proposals.ts';
import { extractPublicationLayoutFeatures } from '../../packages/design-dna/src/extractor/index.ts';
import { rankArchetypesForContent } from '../../packages/design-dna/src/retrieval/engine.ts';
import { extractManuscriptMetrics } from '../../packages/issue-planner/src/article-classification.ts';
import { validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import { manuscriptRequirements, storyCompatibility } from './template-alignment.ts';
import { templateStorySlots, type TemplateStorySlot } from './template-story-slots.ts';
import { rankIssueTemplates } from './issue-template-ranking.ts';
import { sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';

type SelectionInput = z.infer<typeof ProfileSelection>;
type DesignProjection = ReturnType<ProjectRepository['getDesignDnaProjection']>;
type DesignDna = NonNullable<NonNullable<DesignProjection>['designDna']>;
type ProjectOverview = NonNullable<ReturnType<ProjectRepository['getProjectOverview']>>;
type ApprovedArchetype = DesignDna['archetypes'][number];
type RankedTemplateRow = Extract<ReturnType<typeof rankIssueTemplates>['items'][number], { layoutSha256: string }>;

function compareRangeRule(measured: number, value: unknown): boolean | null {
  if (!Array.isArray(value)) return null;
  const [low, high] = value;
  if (typeof low !== 'number' || typeof high !== 'number') return null;
  return measured >= low && measured <= high;
}

function compareNumericRule(
  operator: SynthesizedDesignRule['predicate']['operator'],
  measured: number,
  value: unknown,
): boolean | null {
  if (operator === 'range') return compareRangeRule(measured, value);
  if (typeof value !== 'number') return null;
  if (operator === 'equals') return measured === value;
  if (operator === 'greaterThanOrEqual') return measured >= value;
  if (operator === 'lessThanOrEqual') return measured <= value;
  return null;
}

function evaluateRuleMatch(
  rule: SynthesizedDesignRule,
  measured: number | null | undefined,
): boolean | null {
  const { metricName, operator, expectedValue, unit } = rule.predicate;
  const expectedUnit = metricName === 'defaultColumns' ? 'count' : 'pt';
  if (measured == null || !Number.isFinite(measured)) return null;
  if (unit !== expectedUnit) return null;
  return compareNumericRule(operator, measured, expectedValue);
}

function checkRule(rule: SynthesizedDesignRule, metrics: Record<string, number | null | undefined>) {
  const { metricName, expectedValue: value } = rule.predicate;
  const measured = Object.hasOwn(metrics, metricName) ? metrics[metricName] : null;
  return {
    reference: fingerprint(rule.ruleId),
    category: rule.category,
    enforcement: rule.enforcement,
    metric: measured == null ? null : metricName,
    measured: measured ?? null,
    expected: typeof value === 'number' ? value : null,
    matches: evaluateRuleMatch(rule, measured),
  };
}

function requireValidDesignDna(
  projection: DesignProjection,
  eraId: string,
  designVersion: number,
): DesignDna {
  if (!projection) throw new Error('PROFILE_CHANGED');
  if (!projection.eraFound) throw new Error('PROFILE_CHANGED');
  const dna = projection.designDna;
  if (!dna) throw new Error('PROFILE_CHANGED');
  if (dna.activeEraId !== eraId) throw new Error('PROFILE_CHANGED');
  if (dna.stateVersion !== designVersion) throw new Error('PROFILE_CHANGED');
  if (!dna.chainVerification.valid) throw new Error('PROFILE_CHANGED');
  return dna;
}

function requireValidPlan(
  plan: ReturnType<ProjectRepository['getIssuePlan']>,
  input: SelectionInput,
): VersionedIssuePlan {
  if (!plan) throw new Error('PROFILE_CHANGED');
  if (plan.projectId !== input.projectId) throw new Error('PROFILE_CHANGED');
  if (plan.version !== input.expectedVersion) throw new Error('PROFILE_CHANGED');
  if (plan.isSampleData) throw new Error('PROFILE_CHANGED');
  if (plan.articles.length > 100) throw new Error('PROFILE_CHANGED');
  return plan;
}

function requireValidOverview(
  overview: ReturnType<ProjectRepository['getProjectOverview']>,
): ProjectOverview {
  if (!overview) throw new Error('PROFILE_CHANGED');
  if (overview.project.isSampleData) throw new Error('PROFILE_CHANGED');
  return overview;
}

function loadValidatedTemplateContext(repo: ProjectRepository, input: SelectionInput) {
  const projection = repo.getDesignDnaProjection(input.projectId, input.eraId);
  const rawPlan = repo.getIssuePlan(input.planId);
  const rawOverview = repo.getProjectOverview(input.projectId);
  const dna = requireValidDesignDna(projection, input.eraId, input.designVersion);
  const plan = requireValidPlan(rawPlan, input);
  const overview = requireValidOverview(rawOverview);
  return { dna, plan, overview };
}

function isApprovedForEra(
  item: { designEraId: string; status: string; provenance: { reviewLifecycleStatus: string; sourceSha256: string } },
  eraId: string,
  hashes: readonly string[],
): boolean {
  if (item.designEraId !== eraId || item.status !== 'approved') return false;
  return item.provenance.reviewLifecycleStatus === 'approved' && hashes.includes(item.provenance.sourceSha256);
}

function isProtectedArticle(
  item: VersionedIssuePlan['articles'][number],
  plan: VersionedIssuePlan,
): boolean {
  if (item.locked || item.bindingStatus !== 'unassigned') return true;
  if (item.targetStoryId || item.targetIssueFileId) return true;
  return Boolean(plan.sectionConstraints?.some((s) => s.sectionId === item.sectionId && s.locked));
}

function rankArticlesForTemplate(
  repo: ProjectRepository,
  plan: VersionedIssuePlan,
  input: SelectionInput,
  library: {
    schemaVersion: '1.0.0';
    libraryId: string;
    publicationName: string;
    updatedAt: string;
    archetypes: ApprovedArchetype[];
    rules: SynthesizedDesignRule[];
  },
) {
  const { projectId, planId, eraId, designVersion } = input;
  return [...plan.articles]
    .sort((a, b) => a.position - b.position)
    .map((item) => {
      const { article, file } = sourceForPlan(repo, projectId, item.articleId);
      const protectedItem = isProtectedArticle(item, plan);
      const result =
        protectedItem || !library.archetypes.length
          ? null
          : rankArchetypesForContent(
              {
                schemaVersion: '1.0.0',
                requestId: fingerprint([planId, item.position, file.sha256, eraId, designVersion]),
                targetDesignEraId: eraId,
                editorialContentRole: article.editorialType,
                manuscriptMetrics: extractManuscriptMetrics(article),
                editorialPreferences: {
                  targetPageBudget: [item.estimatedPages.min, item.estimatedPages.max],
                  allowPageBudgetFlexibility: false,
                  minimumConfidenceThreshold: 0.5,
                },
              },
              library,
            );
      return {
        item,
        protectedItem,
        source: file.sha256,
        requirements: manuscriptRequirements(article, item.position),
        roleReview: article.classificationReviewRequired,
        candidates: result && result.status !== 'no-match' ? result.candidates : [],
      };
    });
}

function hasExactOriginFrame(
  report: IdmlInspectionReport,
  storyId: string,
  origin: ApprovedArchetype['provenance'],
): boolean {
  return report.textFrames.some(
    (f) =>
      f.parentStoryId === storyId &&
      f.spreadId === origin.spreadId &&
      f.spreadType === 'document-spread' &&
      f.isVisible &&
      f.parentStoryResolved &&
      f.resolutionConfidence === 'exact' &&
      origin.frameIds.includes(f.frameId),
  );
}

type TemplateMatchContext = {
  row: RankedTemplateRow;
  report: IdmlInspectionReport;
  approved: readonly ApprovedArchetype[];
  targets: ReadonlyMap<string, TemplateStorySlot>;
  taken: Set<string>;
};

function isAvailableFlowStory(storyId: string | null | undefined, ctx: TemplateMatchContext): storyId is string {
  if (!storyId) return false;
  if (ctx.taken.has(storyId)) return false;
  return true;
}

function matchCandidateStory(
  candidate: ReturnType<typeof rankArticlesForTemplate>[number]['candidates'][number],
  requirements: ReturnType<typeof manuscriptRequirements>,
  ctx: TemplateMatchContext,
) {
  const archetype = ctx.approved.find((a) => a.archetypeId === candidate.archetypeId);
  if (!archetype) return null;
  const origin = archetype.provenance;
  if (origin.sourceSha256 !== ctx.row.layoutSha256) return null;
  const id = origin.storyId;
  if (!isAvailableFlowStory(id, ctx)) return null;
  const ref = storyRef(ctx.report, id);
  const target = ctx.targets.get(ref);
  if (!target || storyCompatibility(requirements, target)) return null;
  if (!hasExactOriginFrame(ctx.report, id, origin)) return null;
  return {
    storyId: id,
    storyRef: ref,
    archetypeId: candidate.archetypeId,
    pages: target.pages.slice(0, 8),
    score: candidate.overallScore,
    confidence: candidate.confidence,
    factors: Object.fromEntries(Object.entries(candidate.factorBreakdown).map(([key,value]) => [key,value.score])),
  };
}

function selectArticleStoryMatch(
  articleEntry: ReturnType<typeof rankArticlesForTemplate>[number],
  ctx: TemplateMatchContext,
) {
  const base = {
    position: articleEntry.item.position,
    source: articleEntry.source,
    roleReview: articleEntry.roleReview,
    protectedItem: articleEntry.protectedItem,
  };
  const options = articleEntry.candidates.flatMap(candidate => {
    const match = matchCandidateStory(candidate, articleEntry.requirements, ctx);
    return match ? [match] : [];
  });
  return { ...base, options };
}

function hasBlockingRowIssues(
  row: RankedTemplateRow,
  hard: number,
  pinnedElsewhere: boolean,
): boolean {
  if (hard) return true;
  if (pinnedElsewhere) return true;
  if (row.conflicts) return true;
  return Boolean(row.exceedsBudget);
}

function isPlanTemplateEligible(plan: VersionedIssuePlan): boolean {
  if (plan.status !== 'proposed') return false;
  if (plan.compositionProfileRef) return false;
  if (plan.publicationTemplate) return false;
  return !plan.plannedImages?.length;
}

function isCandidateSelectable(
  plan: VersionedIssuePlan,
  row: RankedTemplateRow,
  hard: number,
  pinnedElsewhere: boolean,
): boolean {
  if (hasBlockingRowIssues(row, hard, pinnedElsewhere)) return false;
  return isPlanTemplateEligible(plan);
}

function collectTakenStoryIds(plan: VersionedIssuePlan, fileId: string): Set<string> {
  return new Set<string>(
    plan.articles.flatMap((a) =>
      a.targetIssueFileId === fileId && typeof a.targetStoryId === 'string'
        ? [a.targetStoryId]
        : [],
    ),
  );
}

function evaluateTemplateCandidate(
  repo: ProjectRepository,
  row: RankedTemplateRow,
  ctx: {
    plan: VersionedIssuePlan;
    rules: readonly SynthesizedDesignRule[];
    approved: readonly ApprovedArchetype[];
    articles: ReturnType<typeof rankArticlesForTemplate>;
  },
) {
  const report = repo.getIdmlReport(row.fileId)!;
  const features = extractPublicationLayoutFeatures(report);
  const checks = ctx.rules.map((rule) =>
    checkRule(rule, {
      primaryBodyPointSizePt: features.aggregateBaselineTypography.primaryBodySizePt,
      headingPointSizePt: features.spreads[0]?.typography.primaryHeadingPointSizePt,
      defaultColumns: features.aggregateBaselineGeometry.defaultColumns,
    }),
  );
  const hard = checks.filter((c) => c.enforcement === 'hard' && c.matches !== true).length;
  const soft = checks.filter((c) => c.enforcement === 'soft' && c.matches === false).length;
  const targets = new Map(templateStorySlots(report).map(slot => [slot.ref, slot]));
  const taken = collectTakenStoryIds(ctx.plan, row.fileId);
  const pinnedElsewhere = ctx.articles.some(
    (a) => a.item.targetIssueFileId && a.item.targetIssueFileId !== row.fileId,
  );
  const rows = ctx.articles.map((entry) =>
    selectArticleStoryMatch(entry, { row, report, approved: ctx.approved, targets, taken }),
  );
  const choices = resolveTemplateChoices(rows).map((choice,index) => ({...choice,source:rows[index].source}));
  const confirmed = ctx.plan.articles.flatMap(item =>
    item.bindingStatus === 'confirmed' && item.targetIssueFileId === row.fileId && item.targetStoryId
      ? [item.targetStoryId] : []);
  const remainders = templateRemainders(report, confirmed).summary;
  const projected = [...confirmed, ...choices.flatMap(choice => choice.match ? [choice.match.storyId] : [])];
  const remaining = templateRemainders(report, projected).summary;
  return {
    ...row,
    remainders,
    remaining,
    choices,
    matched: choices.filter((c) => c.match).length,
    checks,
    hard,
    soft,
    selectable: isCandidateSelectable(ctx.plan, row, hard, pinnedElsewhere),
    name: repo.getFile(row.fileId)!.sanitizedName.slice(0, 160),
  };
}

function compareTemplateCandidates(
  a: ReturnType<typeof evaluateTemplateCandidate>,
  b: ReturnType<typeof evaluateTemplateCandidate>,
): number {
  return (
    Number(b.selectable) - Number(a.selectable) ||
    a.hard - b.hard ||
    b.matched - a.matched ||
    a.soft - b.soft ||
    a.remaining.reviewCount - b.remaining.reviewCount ||
    a.remaining.unexplainedImageLeftovers - b.remaining.unexplainedImageLeftovers ||
    a.unpaired - b.unpaired ||
    b.sharedSignals - a.sharedSignals ||
    a.pageDistance - b.pageDistance ||
    a.layoutSha256.localeCompare(b.layoutSha256)
  );
}

function resolveEraLabel(
  selected: { label?: string | null } | undefined,
  era: { label?: string | null } | undefined,
  eraId: string,
): string {
  if (selected && selected.label != null) return selected.label;
  if (era && era.label != null) return era.label;
  return eraId;
}

function resolveEraReferenceSet(dna: DesignDna, eraId: string) {
  const era = dna.eras.find((e) => e.eraId === eraId);
  const selected = dna.referenceSets?.find((e) => e.eraId === eraId);
  const rawHashes = selected?.hashes ?? era?.contributingIssueHashes ?? [];
  const hashes = [...new Set(rawHashes)].sort();
  if (hashes.length < 2 || hashes.length > 6) throw new Error('SELECT_REFERENCE_SET');
  return { hashes, label: resolveEraLabel(selected, era, eraId) };
}

export function publicationTemplates(repo: ProjectRepository, input: SelectionInput) {
  const { projectId, planId, expectedVersion, eraId, designVersion } = input;
  const { dna, plan, overview } = loadValidatedTemplateContext(repo, input);
  const { hashes, label } = resolveEraReferenceSet(dna, eraId);

  const { digest: profileDigest, references } = profileIdentity(repo, plan, eraId, designVersion);
  const ranked = rankIssueTemplates(repo, {
    projectId,
    planId,
    expectedVersion,
    references,
    view: 'ranking',
    offset: 0,
  });
  const approved = dna.archetypes.filter((a) => isApprovedForEra(a, eraId, hashes));
  const rules = dna.rules.filter((r) => isApprovedForEra(r, eraId, hashes));
  const library = {
    schemaVersion: '1.0.0' as const,
    libraryId: projectId,
    publicationName: overview.project.publicationTitle,
    updatedAt: dna.lastExtractedAt ?? '',
    archetypes: approved,
    rules,
  };
  const articles = rankArticlesForTemplate(repo, plan, input, library);
  const rows: Array<(typeof ranked.items)[number]> = [...ranked.items];
  const candidates = rows
    .flatMap((row) =>
      'layoutSha256' in row ? [evaluateTemplateCandidate(repo, row, { plan, rules, approved, articles })] : [],
    )
    .sort(compareTemplateCandidates);

  const digest = fingerprint([plan, profileDigest, eraId, designVersion, references, ranked.snapshot, candidates]);
  return {
    plan,
    candidates,
    digest,
    profileDigest,
    references,
    label,
    approvedRules: rules.length,
    approvedLayouts: approved.length,
    provenanceVerified: dna.offlineProvenanceVerified,
  };
}

function applyTemplateMatchToArticle(
  item: VersionedIssuePlan['articles'][number],
  chosen: ReturnType<typeof publicationTemplates>['candidates'][number],
  knownArchetypeIds: ReadonlySet<string>,
) {
  const match = chosen.choices.find((c) => c.position === item.position)?.match;
  if (!match) return item;
  const archetypeCandidates = knownArchetypeIds.has(match.archetypeId)
    ? [...new Set([match.archetypeId, ...item.archetypeCandidates])]
    : item.archetypeCandidates;
  return {
    ...item,
    targetIssueFileId: chosen.fileId,
    targetStoryId: match.storyId,
    bindingStatus: 'inferred',
    reviewRequired: true,
    archetypeCandidates,
  };
}

export function profileDraft(repo: ProjectRepository, input: z.infer<typeof ProfileTemplate>) {
  const comparison = publicationTemplates(repo, input);
  const chosen = comparison.candidates.find((c) => c.layoutSha256 === input.layoutSha256);
  if (!chosen?.selectable) throw new Error('PROFILE_TEMPLATE_UNAVAILABLE');
  const base = comparison.plan;
  const digest = fingerprint([comparison.digest, chosen.layoutSha256]);
  const planId = 'template-' + digest.slice(0, 32);
  if (repo.getIssuePlan(planId)) throw new Error('PROFILE_DRAFT_EXISTS');
  const context = repo.getValidationContextForProject(input.projectId);
  const plan = VersionedIssuePlanSchema.parse({
    ...base,
    planId,
    version: 1,
    status: 'proposed',
    nativeLayoutVerified: false,
    issueTitle: base.issueTitle.slice(0, 120) + ' · ' + comparison.label.slice(0, 32),
    createdBy: 'user-or-ai-proposal',
    updatedAt: new Date().toISOString(),
    derivedFrom: { planId: base.planId, version: base.version, purpose: 'profile-template', changes: [] },
    publicationTemplate: {
      eraId: input.eraId,
      designVersion: input.designVersion,
      selectionDigest: digest,
      profileDigest: comparison.profileDigest,
      layoutFileId: chosen.fileId,
      layoutSha256: chosen.layoutSha256,
      referenceHashes: comparison.references.map((r) => r.sourceSha256),
    },
    articles: base.articles.map((item) =>
      applyTemplateMatchToArticle(item, chosen, context.knownArchetypeIds),
    ),
  });
  validateIssuePlanProposal(plan, context);
  return {
    plan,
    digest,
    titles: [base.issueTitle.slice(0, 160), comparison.label.slice(0, 160), chosen.name],
    warnings: chosen.checks.filter((c) => c.matches !== true).length,
    suggestions: chosen.choices.flatMap((c) =>
      c.match ? [{ position: c.position, pages: c.match.pages.map((page) => String(page).slice(0, 64)) }] : [],
    ),
    matched: chosen.matched,
    pages: chosen.pages,
    budget: base.targetPageBudget,
  };
}

export function profileSummary(repo: ProjectRepository, input: SelectionInput) {
  const result = publicationTemplates(repo, input);
  return {
    snapshot: result.digest,
    profileDigest: result.profileDigest,
    untrustedLabel: result.label.slice(0, 160),
    approvedRules: result.approvedRules,
    approvedLayouts: result.approvedLayouts,
    provenanceVerified: result.provenanceVerified,
    nativeLayoutVerified: false,
    overset: 'not-measured',
    items: result.candidates.map((c) => {
      const draftDigest = fingerprint([result.digest, c.layoutSha256]);
      const existing = repo.getIssuePlan('template-' + draftDigest.slice(0, 32));
      return {
        fileId: c.fileId,
        layoutSha256: c.layoutSha256,
        untrustedName: c.name,
        pages: c.pages,
        matched: c.matched,
        remaindersBeforeDraft: c.remainders,
        projectedRemainders: c.remaining,
        matchHolds: c.matchHolds,
        decisions: c.choices.filter(choice => !choice.protectedItem && !choice.match)
          .slice(0, 8).map(({ position, reason, alternativeCount }) => ({ position, reason, alternativeCount })),
        decisionCount: c.choices.filter(choice => !choice.protectedItem && !choice.match).length,
        conflicts: c.conflicts,
        exceedsBudget: c.exceedsBudget,
        hard: c.hard,
        soft: c.soft,
        unknown: c.checks.filter((rule) => rule.matches === null).length,
        sharedSignals: c.sharedSignals,
        unpaired: c.unpaired,
        draftDigest,
        ruleCount: c.checks.length,
        rules: c.checks.slice(0, 8),
        suggestions: c.choices
          .flatMap((choice) =>
            choice.match
              ? [{ position: choice.position, pages: choice.match.pages, roleReview: choice.roleReview }]
              : [],
          )
          .slice(0, 8),
        existingPlanId: existing?.projectId === input.projectId ? existing.planId : null,
        selectable: c.selectable && !existing,
      };
    }),
  };
}
