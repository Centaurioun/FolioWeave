import { proposalReply } from './agent-proposals.ts';
import { IssueError } from '../production/issue.ts';
export const readHints = {readOnlyHint:true,destructiveHint:false,openWorldHint:false};
export function bounded(value:unknown) {
  const result = proposalReply(value);
  return Buffer.byteLength(result.content[0].text)>24576 ? proposalReply('NARROW_SELECTION',true) : result;
}
export function failure(error:unknown) {
  return proposalReply(error instanceof IssueError ? error.message : 'PRODUCTION_INPUT_UNAVAILABLE',true);
}

// The storage-level "await-editor" hold also covers outstanding automatic requests.
// Never ask a client to approve, wait for or replay those unresolved operations.
export function sessionRunView(view: Record<string, unknown>, automaticLocal = view.automaticLocal === true) {
  if (!automaticLocal || view.reason !== 'await-editor') return view;
  return {
    ...view, reason: 'reconcile-request', automaticLocal, automaticRetry: false,
    next: view.requestId ? 'get_proposal_status' : 'resume_issue_run',
  };
}

// Keep an already executed stage resumable even when per-page or per-story
// evidence exceeds the MCP reply budget. The full record stays in the ledger.
export function nativeStageReply(record: import('../production/neon106/native-run-stages.ts').NativeStageRecord) {
  if (Buffer.byteLength(JSON.stringify(record)) <= 20 * 1024) return record;
  const {
    proofPages, storyChecks, oversetStoryIds, fontReconciliation, reflowAdjustments,
    imageQc, tocConvergence, threeWayRevision, ...receipt
  } = record;
  return {
    ...receipt,
    detailsOmitted: true,
    proofPageCount: proofPages?.length,
    storyCheckCount: storyChecks?.length,
    oversetStoryCount: oversetStoryIds?.length,
    fontCheckCount: fontReconciliation?.length,
    reflowAdjustmentCount: reflowAdjustments?.length,
    imageWarningCount: imageQc?.warnings.length,
    tocConverged: tocConvergence?.converged,
    tocContentVerified: tocConvergence?.tocContentVerified === true,
    measuredArticleCount: tocConvergence?.articleStarts?.length,
    revisedInddSha256: threeWayRevision?.revisedInddSha256,
  };
}
