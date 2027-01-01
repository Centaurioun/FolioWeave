import { groupIssueDecisions } from './decision-groups.ts';
import { z } from 'zod';
import { isIssueCompositionRecordComplete, type IssueCompositionRecordV2 } from '../../../packages/contracts/src/index.ts';
import {
  LayoutSelection,
  ProposalHash,
  ProposalId,
  type ProposalAction,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint, pendingProposals, lifetime } from '../agent-proposal-store.ts';
import { automaticDraftMode } from '../mcp/standalone-auto-writer.ts';
import { currentNativeOverset, hasVerifiedNativeLayout, readNativeStageLedger } from './neon106/native-run-stages.ts';
import { sourceForPlan, loadLayout } from '../agent-layout.ts';
import { imagePlanState, imageTargets, plannedImageSource } from '../issue-image-plan.ts';
import { reviewSectionPages } from '../section-page-review.ts';
import { reviewIssueSources } from '../issue-source-review.ts';
import { layoutDependencies } from '../layout-dependencies.ts';
import { templateRemainders } from '../template-remainders.ts';
import { rankIssueTemplates, TemplateComparison } from '../issue-template-ranking.ts';
import type { ProjectRepository } from '../repository.ts';
import { PagePolicy, planPages } from './pages.ts';
import { IssueError } from './issue-error.ts';

export const IssueKey = LayoutSelection.pick({ projectId: true, planId: true, expectedVersion: true });
export const Window = {
  offset: z.number().int().min(0).max(100000).default(0),
  expectedSnapshot: ProposalHash.optional(),
};
export const Preparation = IssueKey.extend({
  ...Window,
  policy: PagePolicy.optional(),
  // Template ranking reaches issue helpers via the revision modules during ESM initialization.
  references: z.lazy(() => TemplateComparison.shape.references).optional(),
  compositionId: ProposalId.optional(),
  runRef: ProposalHash.optional(),
});
export type Settings = { root: string; inbox: boolean; proposals: boolean };
export { IssueError };

type IssueKeyData = z.infer<typeof IssueKey>;
type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type ProjectFile = NonNullable<ReturnType<ProjectRepository['getProjectOverview']>>['files'][number];
type Decision = { code: string; position?: number; tool: string; count?: number; requestId?: string };
type StructuralSummary = {
  pages: number;
  unresolved: number;
  collisions: number;
  sections: number;
  remainders: number;
  fonts: number;
};

function isPlanAvailable(
  repo: ProjectRepository,
  plan: ReturnType<ProjectRepository['getIssuePlan']>,
  key: IssueKeyData,
): plan is IssuePlan {
  if (!plan || plan.isSampleData) return false;
  if (plan.projectId !== key.projectId) return false;
  return repo.getProject(key.projectId)?.isSampleData === false;
}

export function issue(repo: ProjectRepository, key: IssueKeyData) {
  const plan = repo.getIssuePlan(key.planId);
  if (!isPlanAvailable(repo, plan, key)) throw new IssueError('ISSUE_UNAVAILABLE');
  if (plan.version !== key.expectedVersion) throw new IssueError('STALE_PLAN_VERSION');
  if (!plan.articles.length || plan.articles.length > 100) throw new IssueError('ISSUE_SIZE_UNSUPPORTED');
  return plan;
}

export function windowOf<T>(
  items: T[],
  input: { offset: number; expectedSnapshot?: string },
  seed: unknown,
  size = 12,
) {
  const snapshot = fingerprint([seed, items]);
  const hasAnchor = input.offset > 0 || Boolean(input.expectedSnapshot);
  if (hasAnchor && snapshot !== input.expectedSnapshot) throw new IssueError('RESTART_PAGINATION');
  const end = input.offset + size;
  return {
    snapshot,
    total: items.length,
    items: items.slice(input.offset, end),
    nextOffset: end < items.length ? end : null,
  };
}

function isMatchingPendingAction(op: ProposalAction, key: IssueKeyData): boolean {
  if (!('projectId' in op) || op.projectId !== key.projectId) return false;
  return !('planId' in op) || op.planId === key.planId;
}

export async function pending(settings: Settings, key: IssueKeyData) {
  if (!settings.proposals) return [];
  const requests = await pendingProposals(settings.root);
  return requests
    .flatMap(({ requestId, proposal }) => {
      if (!isMatchingPendingAction(proposal.action, key)) return [];
      return [{ requestId, operation: proposal.action.kind, expiresAt: proposal.created + lifetime }];
    })
    .sort((a, b) => a.requestId.localeCompare(b.requestId));
}

function isPlanCompositionRecord(
  record: ReturnType<ProjectRepository['listIssueCompositions']>[number],
  plan: IssuePlan,
): boolean {
  if (!('planId' in record)) return false;
  return record.planId === plan.planId && record.planVersion === plan.version && record.projectId === plan.projectId;
}

function pickSelectedOutput(
  complete: IssueCompositionRecordV2[],
  compositionId: string | undefined,
): IssueCompositionRecordV2 | undefined {
  if (compositionId) return complete.find((c) => c.compositionId === compositionId);
  return complete.length === 1 ? complete[0] : undefined;
}

function resolveOutputSelection(
  repo: ProjectRepository,
  plan: IssuePlan,
  compositionId: string | undefined,
  decisions: Decision[],
): { complete: IssueCompositionRecordV2[]; output: IssueCompositionRecordV2 | undefined } {
  const records = repo.listIssueCompositions(plan.projectId).filter((r) => isPlanCompositionRecord(r, plan));
  const complete = records.filter(isIssueCompositionRecordComplete);
  if (records.length !== complete.length || plan.status === 'processing') {
    decisions.unshift({ code: 'RECONCILE_BEFORE_RETRY', tool: 'list_issue_outputs' });
  }
  const output = pickSelectedOutput(complete, compositionId);
  if (compositionId && !output) throw new IssueError('COMPOSITION_UNAVAILABLE');
  if (!output && complete.length > 1) decisions.push({ code: 'SELECT_OUTPUT', tool: 'list_issue_outputs' });
  return { complete, output };
}

function findingToolForCode(code: string): string {
  if (code === 'partial_import' || code === 'editor_review') return 'get_manuscript_findings';
  if (code === 'missing_or_changed_manuscript') return 'review_issue_sources';
  return 'inspect_layout_targets';
}

function collectSourceDecisions(
  sourceRows: ReturnType<typeof reviewIssueSources>,
  decisions: Decision[],
): Set<string> {
  const used = new Set<string>();
  for (const row of sourceRows) {
    if (row.fileId) used.add(row.fileId);
    for (const code of row.findings) {
      decisions.push({ code, position: row.position, tool: findingToolForCode(code) });
    }
  }
  return used;
}

function isPlannedImageFresh(
  repo: ProjectRepository,
  item: ReturnType<typeof imagePlanState>,
  targets: ReturnType<typeof imageTargets>,
  image: NonNullable<IssuePlan['plannedImages']>[number],
): boolean {
  if (!item || !targets.has(image.frameRef)) return false;
  return repo.getArticle(item.articleId)?.sourceSha256 === image.manuscriptSha256;
}

function verifyPlannedLayoutImages(
  repo: ProjectRepository,
  plan: IssuePlan,
  report: ReturnType<typeof loadLayout>['report'],
  decisions: Decision[],
): Set<string> {
  const verified = new Set<string>();
  const targets = imageTargets(report);
  for (const image of plan.plannedImages ?? []) {
    const item = imagePlanState(plan, report, image);
    try {
      if (verified.has(image.frameRef) || !isPlannedImageFresh(repo, item, targets, image)) throw new IssueError('STALE_IMAGE');
      plannedImageSource(repo, plan.projectId, image.fileId, image.sourceSha256);
      verified.add(image.frameRef);
    } catch {
      decisions.push({ code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: item?.position });
    }
  }
  return verified;
}

function analyzeLayoutStructure(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  key: IssueKeyData;
  layoutFile: ProjectFile;
  files: ProjectFile[];
  policy: ReturnType<typeof PagePolicy.parse>;
  output: IssueCompositionRecordV2 | undefined;
  decisions: Decision[];
}): { layout: z.infer<typeof LayoutSelection>; structural: StructuralSummary } {
  const { repo, plan, key, layoutFile, files, policy, output, decisions } = ctx;
  const layout = { ...key, layoutFileId: layoutFile.fileId, layoutSha256: layoutFile.sha256 };
  const { report } = loadLayout(repo, layout);
  const reserved = policy.reservedPages.filter((p) => p <= report.counts.pages);
  const reviewed = reviewSectionPages(plan, report.fileId, report, reserved);
  const confirmedStories = plan.articles.flatMap((a) =>
    a.bindingStatus === 'confirmed' && a.targetIssueFileId === report.fileId && a.targetStoryId ? [a.targetStoryId] : [],
  );
  const confirmedImageFrameRefs = verifyPlannedLayoutImages(repo, plan, report, decisions);
  const { summary } = templateRemainders(report, confirmedStories, { confirmedImageFrameRefs });
  const dependencies = layoutDependencies(report, files);
  const structural: StructuralSummary = {
    pages: reviewed.pageCount,
    unresolved: reviewed.unassigned.length,
    collisions: reviewed.collisions.length,
    sections: reviewed.checks.filter((c) => c.findings.length).length,
    remainders: summary.reviewCount + summary.unresolvedFrames + summary.duplicateClaims + summary.unexplainedImageLeftovers,
    fonts: dependencies.fonts.length,
  };
  const hasFrameConflict = structural.collisions > 0 || structural.sections > 0 || structural.unresolved > 0;
  if (hasFrameConflict) decisions.push({ code: 'FRAME_PAGE_CONFLICT', tool: 'review_section_pages' });
  if (structural.remainders) {
    decisions.push({ code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders', count: structural.remainders });
  }
  const templateChanged =
    output !== undefined && (output.idmlSourceFileId !== report.fileId || output.idmlSourceSha256 !== report.sha256);
  if (templateChanged) throw new IssueError('OUTPUT_TEMPLATE_CHANGED');
  return { layout, structural };
}

function isOutputBindingMatching(
  output: IssueCompositionRecordV2,
  item: IssuePlan['articles'][number],
  file: { fileId: string; sha256: string },
): boolean {
  const matches = output.articles.filter((a) => a.articleId === item.articleId);
  const binding = matches[0];
  if (matches.length !== 1 || !binding) return false;
  if (binding.docxFileId !== file.fileId || binding.docxSha256 !== file.sha256) return false;
  return binding.targetStoryId === item.targetStoryId;
}

function collectSourceIdentities(
  repo: ProjectRepository,
  plan: IssuePlan,
  output: IssueCompositionRecordV2 | undefined,
  decisions: Decision[],
): Array<[number, string, string] | [number, null]> {
  return plan.articles.map((item) => {
    try {
      const { file } = sourceForPlan(repo, plan.projectId, item.articleId);
      if (output && !isOutputBindingMatching(output, item, file)) {
        decisions.push({ code: 'OUTPUT_SOURCE_MISMATCH', position: item.position, tool: 'list_issue_outputs' });
      }
      return [item.position, file.fileId, file.sha256];
    } catch {
      decisions.push({ code: 'SOURCE_BYTES_UNAVAILABLE', position: item.position, tool: 'review_issue_sources' });
      return [item.position, null];
    }
  });
}

function resolveSingleLayoutFile(plan: IssuePlan, files: ProjectFile[]): ProjectFile | undefined {
  const bound = new Set(plan.articles.map((item) => item.targetIssueFileId));
  const layoutId = bound.size === 1 ? plan.articles[0].targetIssueFileId : undefined;
  return files.find((f) => f.fileId === layoutId && f.kind === 'idml');
}

function formatOutputSelection(plan: IssuePlan, output: IssueCompositionRecordV2 | undefined) {
  if (!output) return null;
  return {
    planId: plan.planId,
    expectedVersion: plan.version,
    compositionId: output.compositionId,
    derivativeSha256: output.derivativeSha256,
    reviewFragment: '#fw-review=' + output.requestDigest + '.' + output.derivativeSha256,
  };
}

function pickNextBriefTool(decisions: Decision[], hasSelection: boolean, automaticNext?: string): string {
  const primary = decisions.find((d) => d.code !== 'editor_review')?.tool;
  if (primary) return primary;
  if (decisions[0]?.tool) return decisions[0].tool;
  if (!hasSelection) return 'preview_issue_styles';
  return automaticNext ?? 'paired-editor-native-review';
}

function evaluateLayoutOrDefer(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  key: IssueKeyData;
  layoutFile: ProjectFile | undefined;
  files: ProjectFile[];
  policy: ReturnType<typeof PagePolicy.parse>;
  output: IssueCompositionRecordV2 | undefined;
  decisions: Decision[];
}): { layout: z.infer<typeof LayoutSelection> | null; structural: StructuralSummary | null } {
  if (!ctx.layoutFile) {
    ctx.decisions.push({ code: 'SELECT_ONE_LAYOUT', tool: 'rank_issue_templates' });
    return { layout: null, structural: null };
  }
  return analyzeLayoutStructure({ ...ctx, layoutFile: ctx.layoutFile });
}

export async function productionBrief(
  repo: ProjectRepository, input: z.infer<typeof Preparation>, settings: Settings, env: NodeJS.ProcessEnv = process.env,
) {
  const plan = issue(repo, input);
  const key = IssueKey.parse({ projectId: plan.projectId, planId: plan.planId, expectedVersion: plan.version });
  const overview = repo.getProjectOverview(plan.projectId);
  if (!overview) throw new IssueError('PROJECT_UNAVAILABLE');
  const automaticLocal = settings.proposals && await automaticDraftMode(settings.root, env);
  const requests = await pending(settings, key);
  const decisions: Decision[] = requests.map((request) => ({
    code: automaticLocal ? 'RECONCILE_BEFORE_RETRY' : 'AWAIT_EDITOR',
    tool: 'get_proposal_status',
    requestId: request.requestId,
  }));
  const { complete, output } = resolveOutputSelection(repo, plan, input.compositionId, decisions);
  const used = collectSourceDecisions(reviewIssueSources(repo, plan), decisions);
  const files = overview.files.filter((f) => !f.isSampleData);
  const unselected = files.filter((f) => f.kind === 'docx' && !used.has(f.fileId));
  const policy = input.policy ?? PagePolicy.parse({});
  const schedule = planPages(plan, policy);
  if (!schedule.complete) {
    decisions.push({ code: 'REVIEW_PAGE_BUDGET', tool: 'plan_issue_pages', count: schedule.conflicts.length });
  }
  const ranking = input.references
    ? rankIssueTemplates(repo, TemplateComparison.parse({ ...key, references: input.references }))
    : null;
  const layoutFile = resolveSingleLayoutFile(plan, files);
  const { layout, structural } = evaluateLayoutOrDefer({ repo, plan, key, layoutFile, files, policy, output, decisions });
  const sourceIdentity = collectSourceIdentities(repo, plan, output, decisions);
  if (output && output.articles.length !== plan.articles.length) {
    decisions.push({ code: 'OUTPUT_COUNT_MISMATCH', tool: 'list_issue_outputs' });
  }
  const selection = formatOutputSelection(plan, output);
  const automaticNext = input.runRef ? 'inspect_native_stages' : 'list_issue_runs';
  const next = pickNextBriefTool(decisions, Boolean(selection), automaticLocal ? automaticNext : undefined);
  const sourceDigest = fingerprint([plan, sourceIdentity, files.map((f) => [f.fileId, f.sha256, f.status])]);
  const nativeLedger = input.runRef && output?.derivativeSha256
    ? await readNativeStageLedger(settings.root, { projectId: plan.projectId, runRef: input.runRef }, {
        planId: plan.planId,
        planVersion: plan.version,
        compositionId: output.compositionId,
        derivativeSha256: output.derivativeSha256,
      }).catch(() => null)
    : null;
  const requiresRevision = plan.derivedFrom?.purpose === 'manuscript-revision';
  const nativeLayoutVerified = hasVerifiedNativeLayout(nativeLedger, requiresRevision);
  return {
    ...key, sourceDigest, layout, selection, next,
    localMode: automaticLocal ? 'auto' : 'manual',
    approval: automaticLocal ? 'automatic-local-coordinated' : 'paired-editor-only',
    counts: {
      articles: plan.articles.length, otherProjectManuscripts: unselected.length,
      plannedImages: plan.plannedImages?.length ?? 0, pending: requests.length, structuralOutputs: complete.length,
    },
    schedule: { complete: schedule.complete, scenario: policy.scenario, unplaced: schedule.unplaced, estimatedOnly: true },
    structural, ranking, decisions: windowOf(decisions, input, [sourceDigest, policy, selection, ranking?.snapshot]),
    decisionGroups: groupIssueDecisions(decisions, input.offset, 12),
    ...(nativeLedger
      ? {
          nativeStages: Object.fromEntries(
            Object.entries(nativeLedger.stages).map(([stage, rec]) => [stage, rec?.status ?? 'pending']),
          ),
        }
      : {}),
    scope: 'source-identity-and-structural-records', textEquivalenceVerified: false,
    nativeLayoutVerified,
    overset: currentNativeOverset(nativeLedger, requiresRevision),
    printReady: false, publicationApproved: false,
  };
}
