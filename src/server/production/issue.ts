import { z } from 'zod';
import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/index.ts';
import { LayoutSelection, ProposalHash, ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint, pendingProposals, lifetime } from '../agent-proposal-store.ts';
import { sourceForPlan, loadLayout } from '../agent-layout.ts';
import { imagePlanState, imageTargets, plannedImageSource } from '../issue-image-plan.ts';
import { reviewSectionPages } from '../section-page-review.ts';
import { reviewIssueSources } from '../issue-source-review.ts';
import { layoutDependencies } from '../layout-dependencies.ts';
import { templateRemainders } from '../template-remainders.ts';
import { rankIssueTemplates, TemplateComparison } from '../issue-template-ranking.ts';
import type { ProjectRepository } from '../repository.ts';
import { PagePolicy, planPages } from './pages.ts';

export const IssueKey = LayoutSelection.pick({ projectId:true, planId:true, expectedVersion:true });
export const Window = {
  offset: z.number().int().min(0).max(100000).default(0),
  expectedSnapshot: ProposalHash.optional(),
};
export const Preparation = IssueKey.extend({
  ...Window, policy: PagePolicy.optional(),
  references: TemplateComparison.shape.references.optional(),
  compositionId: ProposalId.optional(),
});
export type Settings = { root: string; inbox: boolean; proposals: boolean };
export class IssueError extends Error {}

export function issue(repo: ProjectRepository, key: z.infer<typeof IssueKey>) {
  const plan = repo.getIssuePlan(key.planId);
  if (!plan || plan.projectId !== key.projectId || plan.isSampleData || repo.getProject(key.projectId)?.isSampleData !== false)
    throw new IssueError('ISSUE_UNAVAILABLE');
  if (plan.version !== key.expectedVersion) throw new IssueError('STALE_PLAN_VERSION');
  if (!plan.articles.length || plan.articles.length > 100) throw new IssueError('ISSUE_SIZE_UNSUPPORTED');
  return plan;
}

export function windowOf<T>(items: T[], input: {offset:number;expectedSnapshot?:string}, seed: unknown, size = 12) {
  const snapshot = fingerprint([seed,items]);
  if ((input.offset || input.expectedSnapshot) && snapshot !== input.expectedSnapshot) throw new IssueError('RESTART_PAGINATION');
  const end = input.offset + size;
  return { snapshot, total:items.length, items:items.slice(input.offset,end), nextOffset:end < items.length ? end : null };
}

export async function pending(settings: Settings, key: z.infer<typeof IssueKey>) {
  if (!settings.proposals) return [];
  const requests = await pendingProposals(settings.root);
  return requests.flatMap(({requestId,proposal}) => {
    const op = proposal.action;
    if (!('projectId' in op) || op.projectId !== key.projectId || ('planId' in op && op.planId !== key.planId)) return [];
    return [{ requestId, operation:op.kind, expiresAt:proposal.created+lifetime }];
  }).sort((a,b) => a.requestId.localeCompare(b.requestId));
}

export async function productionBrief(repo: ProjectRepository, input: z.infer<typeof Preparation>, settings: Settings) {
  const plan = issue(repo,input);
  const key = IssueKey.parse({ projectId:plan.projectId,planId:plan.planId,expectedVersion:plan.version });
  const overview = repo.getProjectOverview(plan.projectId);
  if (!overview) throw new IssueError('PROJECT_UNAVAILABLE');
  const requests = await pending(settings,key);
  const sourceRows = reviewIssueSources(repo,plan);
  const decisions: {code:string;position?:number;tool:string;count?:number;requestId?:string}[] = [];
  for (const request of requests) decisions.push({ code:'AWAIT_EDITOR', tool:'get_proposal_status', requestId:request.requestId });
  const records = repo.listIssueCompositions(plan.projectId).filter(r => 'planId' in r &&
    r.planId === plan.planId && r.planVersion === plan.version && r.projectId === plan.projectId);
  const complete = records.filter(isIssueCompositionRecordComplete);
  if (records.length !== complete.length || plan.status === 'processing') decisions.unshift({
    code:'RECONCILE_BEFORE_RETRY',tool:'list_issue_outputs' });
  const output = input.compositionId ? complete.find(c => c.compositionId === input.compositionId) :
    complete.length === 1 ? complete[0] : undefined;
  if (input.compositionId && !output) throw new IssueError('COMPOSITION_UNAVAILABLE');
  if (!output && complete.length > 1) decisions.push({code:'SELECT_OUTPUT',tool:'list_issue_outputs'});
  const used = new Set<string>();
  for (const row of sourceRows) {
    if (row.fileId) used.add(row.fileId);
    for (const code of row.findings) decisions.push({ code, position:row.position,
      tool: code === 'partial_import' || code === 'editor_review' ? 'get_manuscript_findings' :
        code === 'missing_or_changed_manuscript' ? 'review_issue_sources' : 'inspect_layout_targets' });
  }
  const files = overview.files.filter(f => !f.isSampleData);
  const unselected = files.filter(f => f.kind === 'docx' && !used.has(f.fileId));
  const bound = new Set(plan.articles.map(item => item.targetIssueFileId));
  const layoutId = bound.size === 1 ? plan.articles[0].targetIssueFileId : undefined;
  const layoutFile = files.find(f => f.fileId === layoutId && f.kind === 'idml');
  const policy = input.policy ?? PagePolicy.parse({});
  const schedule = planPages(plan, policy);
  if (!schedule.complete) decisions.push({code:'REVIEW_PAGE_BUDGET',tool:'plan_issue_pages',count:schedule.conflicts.length});
  const ranking = input.references ? rankIssueTemplates(repo,TemplateComparison.parse({...key,references:input.references})) : null;
  let layout: z.infer<typeof LayoutSelection> | null = null;
  let structural = null as null | {pages:number;unresolved:number;collisions:number;sections:number;remainders:number;fonts:number};
  if (layoutFile) {
    layout = {...key,layoutFileId:layoutFile.fileId,layoutSha256:layoutFile.sha256};
    const { report } = loadLayout(repo,layout);
    const reviewed = reviewSectionPages(plan,report.fileId,report,policy.reservedPages.filter(p=>p<=report.counts.pages));
    const remainders = templateRemainders(report,plan.articles.flatMap(a =>
      a.bindingStatus === 'confirmed' && a.targetStoryId ? [a.targetStoryId] : []));
    const dependencies = layoutDependencies(report,files);
    structural = {pages:reviewed.pageCount,unresolved:reviewed.unassigned.length,collisions:reviewed.collisions.length,
      sections:reviewed.checks.filter(c=>c.findings.length).length,remainders:remainders.rows.filter(r=>r.requiresReview).length,
      fonts:dependencies.fonts.length};
    if (structural.collisions || structural.sections || structural.unresolved)
      decisions.push({code:'FRAME_PAGE_CONFLICT',tool:'review_section_pages'});
    if (structural.remainders) decisions.push({code:'REVIEW_TEMPLATE_CONTENT',tool:'inspect_template_remainders',count:structural.remainders});
    const targets = imageTargets(report);
    for (const image of plan.plannedImages ?? []) {
      const item = imagePlanState(plan,report,image);
      try {
        if (!item || !targets.has(image.frameRef) || repo.getArticle(item.articleId)?.sourceSha256 !== image.manuscriptSha256)
          throw new IssueError('STALE_IMAGE');
        plannedImageSource(repo,plan.projectId,image.fileId,image.sourceSha256);
      } catch { decisions.push({code:'REVIEW_IMAGE',tool:'inspect_image_plan',position:item?.position}); }
    }
    if (output && (output.idmlSourceFileId !== report.fileId || output.idmlSourceSha256 !== report.sha256))
      throw new IssueError('OUTPUT_TEMPLATE_CHANGED');
  } else decisions.push({code:'SELECT_ONE_LAYOUT',tool:'rank_issue_templates'});
  const sourceIdentity = plan.articles.map(item => {
    try {
      const {file} = sourceForPlan(repo,plan.projectId,item.articleId);
      const matches = output?.articles.filter(a=>a.articleId === item.articleId);
      const binding = matches?.[0];
      if (output && (matches?.length !== 1 || !binding || binding.docxFileId !== file.fileId ||
        binding.docxSha256 !== file.sha256 || binding.targetStoryId !== item.targetStoryId)) {
        decisions.push({code:'OUTPUT_SOURCE_MISMATCH',position:item.position,tool:'list_issue_outputs'});
      }
      return [item.position,file.fileId,file.sha256];
    } catch {
      decisions.push({code:'SOURCE_BYTES_UNAVAILABLE',position:item.position,tool:'review_issue_sources'});
      return [item.position,null];
    }
  });
  if (output && output.articles.length !== plan.articles.length)
    decisions.push({code:'OUTPUT_COUNT_MISMATCH',tool:'list_issue_outputs'});
  const selection = output ? {planId:plan.planId,expectedVersion:plan.version,compositionId:output.compositionId,
    derivativeSha256:output.derivativeSha256,
    reviewFragment:'#fw-review='+output.requestDigest+'.'+output.derivativeSha256} : null;
  const next = decisions.find(d=>d.code!=='editor_review')?.tool ?? decisions[0]?.tool ?? (selection ? 'paired-editor-native-review' : 'preview_issue_styles');
  const sourceDigest = fingerprint([plan,sourceIdentity,files.map(f=>[f.fileId,f.sha256,f.status])]);
  return { ...key, sourceDigest, layout, selection, next, approval:'paired-editor-only',
    counts:{ articles:plan.articles.length,otherProjectManuscripts:unselected.length,plannedImages:plan.plannedImages?.length ?? 0,
      pending:requests.length,structuralOutputs:complete.length },
    schedule:{ complete:schedule.complete,scenario:policy.scenario,unplaced:schedule.unplaced,estimatedOnly:true },
    structural, ranking, decisions:windowOf(decisions,input,[sourceDigest,policy,selection,ranking?.snapshot]),
    scope:'source-identity-and-structural-records', textEquivalenceVerified:false,
    nativeLayoutVerified:false, overset:'not-measured', printReady:false, publicationApproved:false };
}
