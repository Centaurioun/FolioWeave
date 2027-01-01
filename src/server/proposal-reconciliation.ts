import { isIssueCompositionRecordComplete, type VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { ProposalAction } from '../../packages/contracts/src/agent-proposals.ts';
import { loadProposal, proposalStatus } from './agent-proposal-store.ts';
import { readNativeStageLedger } from './production/neon106/native-run-stages.ts';
import type { ProjectRepository } from './repository.ts';

type ImageAction = Extract<ProposalAction, { kind: 'plan_images' }>;
type AssignmentKey = Pick<ImageAction['assignments'][number], 'frameRef' | 'fileId' | 'sourceSha256' | 'fit' | 'editorial'>;

function assignmentKey(row: AssignmentKey, position: number | undefined) {
  return JSON.stringify([position, row.frameRef, row.fileId, row.sourceSha256, row.fit, row.editorial]);
}

function matchingAssignments(plan: VersionedIssuePlan | undefined, action: ImageAction) {
  if (!plan) return 0;
  const positions = new Map(plan.articles.map(item => [item.articleId, item.position]));
  const keys = new Set(plan.plannedImages
    ?.filter(row => row.layoutFileId === action.layoutFileId && row.layoutSha256 === action.layoutSha256)
    .map(row => assignmentKey(row, positions.get(row.articleId))));
  return action.assignments.filter(a => keys.delete(assignmentKey(a, a.position))).length;
}

export async function observeProposal(repo: ProjectRepository, root: string, requestId: string) {
  const { action } = await loadProposal(root, requestId);
  const receipt = await proposalStatus(root, requestId);
  const base = { requestId, state: receipt.state, operation: action.kind, replayAllowed: false,
    historicalAttributionVerified: false };
  if (action.kind === 'create_project') {
    const candidates = repo.listProjects().filter(project => !project.isSampleData && project.name === action.name &&
      project.publicationTitle === action.publicationTitle);
    return { ...base, matchingProjects: candidates.length, projectId: candidates.length === 1 ? candidates[0].projectId : null };
  }
  const state = repo.getProjectOverview(action.projectId);
  if (!state || state.project.isSampleData) return { ...base, projectAvailable: false };
  if (action.kind === 'import_files') {
    const matches = action.files.map((item, index) => {
      const files = state.files.filter(f => !f.isSampleData && f.sha256 === item.sha256 && f.sizeBytes === item.sizeBytes);
      return { position: index + 1, matches: files.length, status: files.length === 1 ? files[0].status : null };
    });
    return { ...base, archiveIntegrityVerified: false, matches };
  }
  if (action.kind === 'advance_native_stage') {
    const ledger = await readNativeStageLedger(root, { projectId: action.projectId, runRef: action.runRef });
    const stageRecord = ledger?.stages[action.stage];
    return {
      ...base,
      stage: action.stage,
      stageStatus: stageRecord?.status ?? 'pending',
      executionRunId: stageRecord?.executionRunId ?? null,
      jobId: stageRecord?.jobId ?? null,
      publicationApproved: false,
      printReady: false,
    };
  }
  if (action.kind === 'profile_template') {
    const draft = state.issuePlans.find(p => p.planId === 'template-' + action.digest.slice(0,32) &&
      p.derivedFrom?.purpose === 'profile-template' && p.derivedFrom.planId === action.planId &&
      p.derivedFrom.version === action.expectedVersion && p.publicationTemplate?.selectionDigest === action.digest &&
      p.publicationTemplate.layoutSha256 === action.layoutSha256);
    return { ...base, planId: draft?.planId ?? null, currentVersion: draft?.version ?? null, nativeLayoutVerified: false };
  }
  if (action.kind === 'reference_era') {
    const design = repo.getDesignDnaProjection(action.projectId)?.designDna;
    return { ...base, currentVersion: design?.stateVersion ?? 0, expectedVersion: action.expectedStateVersion };
  }
  if (action.kind === 'create_issue') {
    const matches = state.issuePlans.filter(plan => plan.issueNumber === action.issueNumber &&
      plan.issueTitle === action.issueTitle && plan.targetPageBudget === action.targetPageBudget &&
      plan.articles.length === action.manuscripts.length && plan.articles.every(item => {
        const expected = action.manuscripts[item.position - 1];
        const article = repo.getArticle(item.articleId);
        return expected && article?.sourceFileId === expected.fileId && article.sourceSha256 === expected.sourceSha256 &&
          item.sectionLabel === expected.section;
      }));
    return { ...base, matches: matches.length, planId: matches.length === 1 ? matches[0].planId : null };
  }
  const plan = state.issuePlans.find(p => p.planId === action.planId);
  const version = { expectedVersion: action.expectedVersion, currentVersion: plan?.version ?? null };
  if (action.kind === 'compose_idml') {
    const record = repo.findCompositionByRequestDigest(action.projectId, action.digest);
    const complete = isIssueCompositionRecordComplete(record) && record.planId === action.planId &&
      record.planVersion === action.expectedVersion && record.idmlSourceSha256 === action.layoutSha256;
    return { ...base, ...version, completionRecorded: complete, compositionId: complete ? record?.compositionId : null,
      artifactIntegrityVerified: false, nativeLayoutVerified: false };
  }
  if (action.kind === 'revise_issue' || action.kind === 'continuation_draft') {
    const purpose = action.kind === 'revise_issue' ? 'manuscript-revision' : 'continuation';
    const matches = state.issuePlans.filter(p => p.derivedFrom?.planId === action.planId &&
      p.derivedFrom.version === action.expectedVersion && p.derivedFrom.purpose === purpose &&
      (action.kind !== 'revise_issue' || (p.derivedFrom.changes.length === action.replacements.length &&
        action.replacements.every(r => p.derivedFrom?.changes.some(c => c.position === r.position &&
          c.originalSha256 === r.originalSha256 && c.replacementSha256 === r.sourceSha256)))));
    return { ...base, ...version, matchingDrafts: matches.length, planId: matches.length === 1 ? matches[0].planId : null };
  }
  if (action.kind === 'plan_images') {
    return { ...base, ...version, assignments: action.assignments.length, matching: matchingAssignments(plan, action),
      removals: action.remove.length, currentlyAbsent: plan ? action.remove.filter(ref =>
        !plan.plannedImages?.some(row => row.frameRef === ref)).length : null };
  }
  const report = repo.getIdmlReport(action.layoutFileId);
  if (!plan || report?.sha256 !== action.layoutSha256) return { ...base, ...version, layoutAvailable: false };
  const { storyRef } = await import('./agent-layout.ts');
  const matches = action.assignments.filter(a => plan.articles.some(item => {
    const article = repo.getArticle(item.articleId);
    return item.bindingStatus === 'confirmed' && item.targetIssueFileId === report.fileId && item.targetStoryId &&
      article?.sourceFileId === a.fileId && article.sourceSha256 === a.sourceSha256 &&
      storyRef(report, item.targetStoryId) === a.storyRef;
  }));
  return { ...base, ...version, assignments: action.assignments.length, matching: matches.length };
}
