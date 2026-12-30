import type { z } from 'zod';
import { VersionedIssuePlanSchema, type SynthesizedDesignRule } from '../../packages/contracts/src/index.ts';
import type { ProfileSelection, ProfileTemplate } from '../../packages/contracts/src/agent-proposals.ts';
import { extractPublicationLayoutFeatures } from '../../packages/design-dna/src/extractor/index.ts';
import { rankArchetypesForContent } from '../../packages/design-dna/src/retrieval/engine.ts';
import { extractManuscriptMetrics } from '../../packages/issue-planner/src/article-classification.ts';
import { validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';
import { rankIssueTemplates } from './issue-template-ranking.ts';
import { eligibleStories, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';

function checkRule(rule: SynthesizedDesignRule, metrics: Record<string, number | null | undefined>) {
  const { metricName, operator, expectedValue: value, unit } = rule.predicate;
  const measured = Object.hasOwn(metrics, metricName) ? metrics[metricName] : null;
  const result = (matches: boolean | null) => ({
    reference: fingerprint(rule.ruleId), category: rule.category, enforcement: rule.enforcement,
    metric: measured == null ? null : metricName, measured: measured ?? null,
    expected: typeof value === 'number' ? value : null, matches,
  });
  if (measured == null || !Number.isFinite(measured) || unit !== (metricName === 'defaultColumns' ? 'count' : 'pt')) return result(null);
  if (operator === 'range' && Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'number') {
    return result(measured >= value[0] && measured <= value[1]);
  }
  if (typeof value !== 'number') return result(null);
  if (operator === 'equals') return result(measured === value);
  if (operator === 'greaterThanOrEqual') return result(measured >= value);
  if (operator === 'lessThanOrEqual') return result(measured <= value);
  return result(null);
}

export function publicationTemplates(repo: ProjectRepository, input: z.infer<typeof ProfileSelection>) {
  const { projectId, planId, expectedVersion, eraId, designVersion } = input;
  const projection = repo.getDesignDnaProjection(projectId, eraId);
  const dna = projection?.designDna;
  const plan = repo.getIssuePlan(planId);
  const overview = repo.getProjectOverview(projectId);
  if (!projection?.eraFound || !dna || dna.activeEraId !== eraId || !dna.chainVerification.valid ||
      dna.stateVersion !== designVersion || !plan || plan.projectId !== projectId || plan.version !== expectedVersion ||
      !overview || overview.project.isSampleData || plan.isSampleData || plan.articles.length > 100) throw new Error('PROFILE_CHANGED');
  const era = dna.eras.find(e => e.eraId === eraId);
  const selected = dna.referenceSets?.find(e => e.eraId === eraId);
  const hashes = [...new Set(selected?.hashes ?? era?.contributingIssueHashes ?? [])].sort();
  if (hashes.length < 2 || hashes.length > 6) throw new Error('SELECT_REFERENCE_SET');
  const references = hashes.map(sourceSha256 => {
    const files = overview.files.filter(f => f.kind === 'idml' && !f.isSampleData && f.status === 'parsed' && f.sha256 === sourceSha256)
      .sort((a,b) => a.fileId.localeCompare(b.fileId));
    if (!files.length) throw new Error('REFERENCE_MISSING');
    return { fileId: files[0].fileId, sourceSha256 };
  });
  const ranked = rankIssueTemplates(repo, { projectId, planId, expectedVersion, references, view: 'ranking', offset: 0 });
  const approved = dna.archetypes.filter(a => a.designEraId === eraId && a.status === 'approved' &&
    a.provenance.reviewLifecycleStatus === 'approved' && hashes.includes(a.provenance.sourceSha256));
  const rules = dna.rules.filter(r => r.designEraId === eraId && r.status === 'approved' &&
    r.provenance.reviewLifecycleStatus === 'approved' && hashes.includes(r.provenance.sourceSha256));
  const library = { schemaVersion: '1.0.0' as const, libraryId: projectId, publicationName: overview.project.publicationTitle,
    updatedAt: dna.lastExtractedAt ?? '', archetypes: approved, rules };
  const articles = [...plan.articles].sort((a,b) => a.position - b.position).map(item => {
    const { article, file } = sourceForPlan(repo, projectId, item.articleId);
    const protectedItem = Boolean(item.locked || item.bindingStatus !== 'unassigned' || item.targetStoryId ||
      item.targetIssueFileId || plan.sectionConstraints?.some(s => s.sectionId === item.sectionId && s.locked));
    const result = protectedItem || !approved.length ? null : rankArchetypesForContent({
      schemaVersion: '1.0.0', requestId: fingerprint([planId, item.position, file.sha256, eraId, designVersion]),
      targetDesignEraId: eraId, editorialContentRole: article.editorialType,
      manuscriptMetrics: extractManuscriptMetrics(article), editorialPreferences: {
        targetPageBudget: [item.estimatedPages.min, item.estimatedPages.max], allowPageBudgetFlexibility: false,
        minimumConfidenceThreshold: 0.5,
      },
    }, library);
    return { item, protectedItem, source: file.sha256, roleReview: article.classificationReviewRequired,
      candidates: result && result.status !== 'no-match' ? result.candidates : [] };
  });
  const rows: Array<(typeof ranked.items)[number]> = [...ranked.items];
  const candidates = rows.flatMap(row => {
    if (!('layoutSha256' in row)) return [];
    const report = repo.getIdmlReport(row.fileId)!;
    const features = extractPublicationLayoutFeatures(report);
    const checks = rules.map(rule => checkRule(rule, {
      primaryBodyPointSizePt: features.aggregateBaselineTypography.primaryBodySizePt,
      headingPointSizePt: features.spreads[0]?.typography.primaryHeadingPointSizePt,
      defaultColumns: features.aggregateBaselineGeometry.defaultColumns,
    }));
    const hard = checks.filter(c => c.enforcement === 'hard' && c.matches !== true).length;
    const targets = eligibleStories(report);
    const flows = new Set(analyzeStoryFlows(report).filter(f => f.status === 'verified-structural-chain').map(f => f.storyId));
    const taken = new Set(plan.articles.filter(a => a.targetIssueFileId === row.fileId).map(a => a.targetStoryId));
    const pinnedElsewhere = articles.some(a => a.item.targetIssueFileId && a.item.targetIssueFileId !== row.fileId);
    const choices = articles.map(({ item, protectedItem, candidates, source, roleReview }) => {
      const base = { position: item.position, source, roleReview, protectedItem };
      for (const candidate of candidates) {
        const archetype = approved.find(a => a.archetypeId === candidate.archetypeId);
        const origin = archetype?.provenance;
        const id = origin?.storyId;
        if (!origin || origin.sourceSha256 !== row.layoutSha256 || !id || taken.has(id) || !flows.has(id)) continue;
        const ref = storyRef(report, id);
        const target = targets.get(ref);
        if (!target || !report.textFrames.some(f => f.parentStoryId === id && f.spreadId === origin.spreadId &&
            f.isVisible && f.parentStoryResolved && f.resolutionConfidence === 'exact' && origin.frameIds.includes(f.frameId))) continue;
        taken.add(id);
        return { ...base, match: { storyId: id, storyRef: ref, archetypeId: candidate.archetypeId,
          pages: target.pages.slice(0, 8), score: candidate.overallScore } };
      }
      return { ...base, match: null };
    });
    const matched = choices.filter(c => c.match).length;
    return [{ ...row, choices, matched, checks, hard, soft: checks.filter(c => c.enforcement === 'soft' && c.matches === false).length,
      selectable: !hard && !pinnedElsewhere && !row.conflicts && !row.exceedsBudget && plan.status === 'proposed' &&
        !plan.compositionProfileRef && !plan.publicationTemplate && !plan.plannedImages?.length,
      name: repo.getFile(row.fileId)!.sanitizedName.slice(0,160) }];
  }).sort((a,b) => Number(b.selectable) - Number(a.selectable) || a.hard - b.hard || b.matched - a.matched ||
    a.soft - b.soft || a.unpaired - b.unpaired || b.sharedSignals - a.sharedSignals || a.pageDistance - b.pageDistance ||
    a.layoutSha256.localeCompare(b.layoutSha256));
  const digest = fingerprint([plan, eraId, designVersion, references, ranked.snapshot, candidates]);
  return { plan, candidates, digest, references, label: selected?.label ?? era?.label ?? eraId,
    approvedRules: rules.length, approvedLayouts: approved.length, provenanceVerified: dna.offlineProvenanceVerified };
}

export function profileDraft(repo: ProjectRepository, input: z.infer<typeof ProfileTemplate>) {
  const comparison = publicationTemplates(repo, input);
  const chosen = comparison.candidates.find(c => c.layoutSha256 === input.layoutSha256);
  if (!chosen?.selectable) throw new Error('PROFILE_TEMPLATE_UNAVAILABLE');
  const base = comparison.plan;
  const digest = fingerprint([comparison.digest, chosen.layoutSha256]);
  const planId = 'template-' + digest.slice(0,32);
  if (repo.getIssuePlan(planId)) throw new Error('PROFILE_DRAFT_EXISTS');
  const context = repo.getValidationContextForProject(input.projectId);
  const plan = VersionedIssuePlanSchema.parse({
    ...base, planId, version: 1, status: 'proposed', nativeLayoutVerified: false,
    issueTitle: base.issueTitle.slice(0,120) + ' · ' + comparison.label.slice(0,32),
    createdBy: 'user-or-ai-proposal', updatedAt: new Date().toISOString(),
    derivedFrom: { planId: base.planId, version: base.version, purpose: 'profile-template', changes: [] },
    publicationTemplate: { eraId: input.eraId, designVersion: input.designVersion, selectionDigest: digest,
      layoutFileId: chosen.fileId, layoutSha256: chosen.layoutSha256, referenceHashes: comparison.references.map(r => r.sourceSha256) },
    articles: base.articles.map(item => {
      const match = chosen.choices.find(c => c.position === item.position)?.match;
      if (!match) return item;
      return { ...item, targetIssueFileId: chosen.fileId, targetStoryId: match.storyId,
        bindingStatus: 'inferred', reviewRequired: true,
        archetypeCandidates: context.knownArchetypeIds.has(match.archetypeId)
          ? [...new Set([match.archetypeId, ...item.archetypeCandidates])] : item.archetypeCandidates };
    }),
  });
  validateIssuePlanProposal(plan, context);
  return { plan, digest, titles: [base.issueTitle.slice(0,160), comparison.label.slice(0,160), chosen.name],
    warnings: chosen.checks.filter(c => c.matches !== true).length,
    suggestions: chosen.choices.flatMap(c => c.match ? [{ position: c.position,
      pages: c.match.pages.map(page => String(page).slice(0,64)) }] : []),
    matched: chosen.matched, pages: chosen.pages, budget: base.targetPageBudget };
}

export function profileSummary(repo: ProjectRepository, input: z.infer<typeof ProfileSelection>) {
  const result = publicationTemplates(repo, input);
  return {
    snapshot: result.digest, untrustedLabel: result.label.slice(0, 160),
    approvedRules: result.approvedRules, approvedLayouts: result.approvedLayouts,
    provenanceVerified: result.provenanceVerified, nativeLayoutVerified: false, overset: 'not-measured',
    items: result.candidates.map(c => {
      const draftDigest = fingerprint([result.digest, c.layoutSha256]);
      const existing = repo.getIssuePlan('template-' + draftDigest.slice(0,32));
      return {
        fileId: c.fileId, layoutSha256: c.layoutSha256, untrustedName: c.name, pages: c.pages,
        matched: c.matched, conflicts: c.conflicts, exceedsBudget: c.exceedsBudget,
        hard: c.hard, soft: c.soft, unknown: c.checks.filter(rule => rule.matches === null).length,
        sharedSignals: c.sharedSignals, unpaired: c.unpaired, draftDigest,
        ruleCount: c.checks.length, rules: c.checks.slice(0, 8),
        suggestions: c.choices.flatMap(choice => choice.match ? [{
          position: choice.position, pages: choice.match.pages, roleReview: choice.roleReview,
        }] : []).slice(0, 8),
        existingPlanId: existing?.projectId === input.projectId ? existing.planId : null,
        selectable: c.selectable && !existing,
      };
    }),
  };
}
