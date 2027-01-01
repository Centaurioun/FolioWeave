import type {ProjectRepository} from '../repository.ts';
import {inspectNativeDraft} from './native-draft.ts';
import {inspectNativeStages} from './neon106/native-stage-inspector.ts';
import type {RunSelectionData} from './neon106/run-storage.ts';

// Recovery is read-only. A stale reply cannot authorize the next dispatch.
export async function inspectCheckpoint(root:string,repo:ProjectRepository,selection:RunSelectionData) {
  const view=await inspectNativeStages(root,repo,selection);
  const native=view.stages.filter(s=>s.kind==='native');
  const completed=native.filter(s=>s.status==='completed');
  const state={...selection,planVersion:view.planVersion,completed:completed.map(s=>s.stage),
    automaticRetry:false,publicationApproved:false,printReady:false};
  const uncertain=native.find(s=>s.status==='running'||s.status==='reconciliation-required');
  if(uncertain) return {...state,action:'inspect-before-retry',stage:uncertain.stage,
    next:uncertain.status==='running'?'inspect_native_stages':'reconcile_failed_native_draft',
    executionRunId:uncertain.executionRunId,expectedDigest:uncertain.expectedDigest};
  if(view.blocked) return {...state,action:'resolve-blocker',reason:view.reason,next:'resume_issue_run'};
  if(view.nextNativeStage && view.expectedDigest) return {...state,action:'resume',next:'advance_native_stage',
    stage:view.nextNativeStage,expectedDigest:view.expectedDigest};
  const expectedPdfSha256=completed.at(-1)?.pdfProofSha256;
  if(!view.nativeLayoutVerified || !expectedPdfSha256) return {...state,action:'inspect',next:'resume_issue_run'};
  const draft=await inspectNativeDraft(root,repo,selection,{expectedPdfSha256,page:1});
  return {...state,action:'reuse-verified-draft',next:'inspect_native_draft',expectedPdfSha256,
    expectedInddSha256:draft.indd.sha256,validationStatus:draft.validationStatus};
}
