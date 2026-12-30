import { profileDraft } from './publication-template.ts';
import { prepareReferenceEra } from './reference-era.ts';
import { continuationDraft } from './continuation-draft.ts';
import { prepareImagePlan } from './issue-image-plan.ts';
import { prepareRevision } from './issue-revision.ts';
import type { IssueCompositionService } from './issue-composition-service.ts';
import { prepareBindings, prepareComposition } from './agent-layout.ts';
import { VersionedIssuePlanSchema, type UploadedFileRecord } from '../../packages/contracts/src/index.ts';
import type { AgentProposal, ProposalAction, ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';
import { estimateHeuristicPageRange, UNASSIGNED_ARCHETYPE_ID, validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import type { ProjectRepository } from './repository.ts';
import { readInboxSelection } from './agent-inbox-source.ts';
import { fingerprint, lifetime } from './agent-proposal-store.ts';

export function proposalBaseline(repo: ProjectRepository, action: ProposalAction) {
  if (action.kind === 'create_project') {
    return fingerprint(repo.listProjects().map(p => [p.projectId, p.name, p.publicationTitle]).sort());
  }
  const state = repo.getProjectOverview(action.projectId);
  if (!state || state.project.isSampleData) throw new Error('REAL_PROJECT_REQUIRED');
  return fingerprint({
    project: state.project,
    files: state.files.map(f => [f.fileId, f.sha256, f.status]).sort(),
    plans: state.issuePlans.map(p => [p.planId, p.version]).sort(),
  });
}

export function buildIssueDraft(repo: ProjectRepository, action: Extract<ProposalAction, {kind: 'create_issue'}>) {
  const seen = new Set<string>();
  const titles: string[] = [];
  const articles = action.manuscripts.map((item, index) => {
    const file = repo.getFile(item.fileId);
    const article = repo.getArticleByFileId(item.fileId);
    if (!file || !article || file.projectId !== action.projectId || file.kind !== 'docx' ||
        file.isSampleData || article.isSampleData || !['parsed', 'partially-parsed'].includes(file.status) ||
        file.sha256 !== item.sourceSha256 || article.sourceSha256 !== file.sha256 || seen.has(file.sha256)) {
      throw new Error('INVALID_ISSUE_SOURCE');
    }
    seen.add(file.sha256);
    titles.push(file.sanitizedName.slice(0, 160));
    return {
      articleId: article.articleId, position: index + 1, sectionLabel: item.section,
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID], estimatedPages: estimateHeuristicPageRange(article),
      bindingStatus: 'unassigned' as const, locked: false, reviewRequired: true,
    };
  });
  const plan = VersionedIssuePlanSchema.parse({
    schemaVersion: '1.0.0', planId: 'plan-' + fingerprint([action.projectId, action.issueNumber]).slice(0, 24),
    projectId: action.projectId, publicationId: 'pub-' + action.projectId,
    issueNumber: action.issueNumber, issueTitle: action.issueTitle, targetPageBudget: action.targetPageBudget,
    version: 1, updatedAt: new Date().toISOString(), status: 'proposed', articles,
    createdBy: 'user-or-ai-proposal', nativeLayoutVerified: false, isSampleData: false,
  });
  validateIssuePlanProposal(plan, repo.getValidationContextForProject(action.projectId));
  return {
    plan, titles,
    minPages: articles.reduce((sum, item) => sum + item.estimatedPages.min, 0),
    maxPages: articles.reduce((sum, item) => sum + item.estimatedPages.max, 0),
  };
}

export type ArchiveSource = (projectId: string, file: UploadedFileRecord, bytes: Buffer) =>
  Promise<{ artifactStorage: { status: 'stored' | 'failed' } }>;

export async function applyProposal(
  repo: ProjectRepository, root: string, inbox: string | undefined, archive: ArchiveSource,
  requestId: string, proposal: AgentProposal, composition: IssueCompositionService,
): Promise<ProposalReceipt> {
  const { action, before } = proposal;
  if (Date.now() < proposal.created || Date.now() >= proposal.created + lifetime ||
      proposalBaseline(repo, action) !== before) return { requestId, state: 'stale' };
  if (action.kind === 'create_project') {
    if (repo.listProjects().some(p => p.name === action.name && p.publicationTitle === action.publicationTitle)) {
      return { requestId, state: 'stale' };
    }
    const project = repo.createProject({ name: action.name, publicationTitle: action.publicationTitle });
    return { requestId, state: 'applied', projectId: project.projectId };
  }
  const projectId = action.projectId;
  if (action.kind === 'profile_template') {
    const draft = profileDraft(repo, action);
    if (draft.digest !== action.digest || Date.now() >= proposal.created + lifetime) return { requestId, state: 'stale' };
    repo.saveIssuePlan(draft.plan);
    return { requestId, projectId, state: 'applied', planId: draft.plan.planId, planVersion: 1,
      nativeLayoutVerified: false, overset: 'not-measured', needsReview: draft.matched };
  }
  if (action.kind === 'reference_era') {
    const selection = prepareReferenceEra(repo, action);
    if (selection.digest !== action.digest || Date.now() >= proposal.created + lifetime) return { requestId, state: 'stale' };
    const { designDna } = repo.extractDesignDna(projectId, { eraId: selection.eraId, eraLabel: action.label,
      selectedReferences: action.references, expectedStateVersion: action.expectedStateVersion });
    return { requestId, projectId, state: 'applied', eraId: designDna.activeEraId, designVersion: designDna.stateVersion };
  }
  if (action.kind === 'continuation_draft') {
    const draft = continuationDraft(repo, action);
    if (draft.digest !== action.digest || Date.now() >= proposal.created + lifetime) return { requestId, state: 'stale' };
    repo.saveIssuePlan(draft.plan);
    return { requestId, projectId, state: 'applied', planId: draft.plan.planId, planVersion: 1, nativeLayoutVerified: false };
  }
  if (action.kind === 'plan_images') {
    const prepared = prepareImagePlan(repo, action);
    if (prepared.digest !== action.digest || Date.now() >= proposal.created + lifetime) return { requestId, state: 'stale' };
    repo.saveIssuePlan(prepared.plan);
    return { requestId, projectId, state: 'applied', planId: prepared.plan.planId,
      planVersion: prepared.plan.version, nativeLayoutVerified: false };
  }
  if (action.kind === 'revise_issue') {
    const { plan, digest } = await prepareRevision(repo, action);
    if (digest !== action.digest || proposalBaseline(repo, action) !== before || repo.getIssuePlan(plan.planId) ||
        Date.now() >= proposal.created + lifetime) return { requestId, state: 'stale' };
    repo.saveIssuePlan(plan);
    return { requestId, projectId, state: 'applied', planId: plan.planId, planVersion: plan.version,
      nativeLayoutVerified: false, overset: 'not-measured' };
  }
  if (action.kind === 'bind_stories') {
    const { plan } = prepareBindings(repo, action, true);
    repo.saveIssuePlan(plan);
    return { requestId, projectId, state: 'applied', planId: plan.planId, planVersion: plan.version };
  }
  if (action.kind === 'compose_idml') {
    const prepared = await prepareComposition(repo, action, proposal.requestKey);
    if (prepared.digest !== action.digest || proposalBaseline(repo, action) !== before ||
        Date.now() >= proposal.created + lifetime) return { requestId, state: 'stale' };
    const record = await composition.compose(prepared.request, prepared.transfers);
    await composition.verifyCompletedRecord(record);
    if (record.lifecycleStatus !== 'completed' || !record.derivativeSha256 ||
        !record.derivativeArtifactId || !record.qcArtifactId || record.requestDigest !== action.digest ||
        record.projectId !== projectId || record.planVersion !== action.expectedVersion ||
        record.planId !== action.planId || record.idmlSourceSha256 !== action.layoutSha256) {
      return { requestId, state: 'uncertain' };
    }
    return {
      requestId, projectId, state: 'applied', planId: record.planId, planVersion: record.planVersion,
      compositionId: record.compositionId, derivativeSha256: record.derivativeSha256,
      nativeLayoutVerified: false, overset: 'not-measured',
    };
  }
  if (action.kind === 'create_issue') {
    const { plan } = buildIssueDraft(repo, action);
    if (repo.getIssuePlan(plan.planId) || repo.getProjectOverview(projectId)?.issuePlans.some(p =>
      p.issueNumber === action.issueNumber)) return { requestId, state: 'stale' };
    repo.saveIssuePlan(plan);
    return { requestId, state: 'applied', projectId, planId: plan.planId };
  }
  if (!inbox) return { requestId, state: 'stale' };
  let stored = 0, duplicates = 0, needsReview = 0;
  let expected = before;
  for (const entry of action.files) {
    try {
      const { bytes, sha256 } = await readInboxSelection(inbox, root, entry.name, entry.reference);
      if (sha256 !== entry.sha256 || bytes.length !== entry.sizeBytes ||
          Date.now() >= proposal.created + lifetime || proposalBaseline(repo, action) !== expected) {
        return { requestId, projectId, state: stored ? 'partial' : 'stale', stored, duplicates, needsReview };
      }
      const existing = repo.getProjectOverview(projectId)?.files.find(file =>
        file.sha256 === sha256 && ['parsed', 'partially-parsed'].includes(file.status));
      if (existing) { duplicates++; continue; }
      const { file } = await repo.ingestBuffer(projectId, entry.name, bytes, false);
      if (file.sha256 !== sha256 || file.projectId !== projectId) throw new Error('SOURCE_CHANGED');
      if (file.status !== 'parsed') needsReview++;
      if (file.status !== 'parsed' && file.status !== 'partially-parsed') {
        return { requestId, projectId, state: 'partial', stored, duplicates, needsReview };
      }
      stored++;
      expected = proposalBaseline(repo, action);
      if ((await archive(projectId, file, bytes)).artifactStorage.status !== 'stored') {
        return { requestId, projectId, state: 'partial', stored, duplicates, needsReview };
      }
    } catch {
      return { requestId, projectId, state: 'uncertain', stored, duplicates, needsReview };
    }
  }
  return { requestId, projectId, state: 'applied', stored, duplicates, needsReview };
}
