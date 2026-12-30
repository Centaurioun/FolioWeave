import JSZip from 'jszip';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {z} from 'zod';
import {isIssueCompositionRecordComplete} from '../../../packages/contracts/src/index.ts';
import {ProposalHash} from '../../../packages/contracts/src/agent-proposals.ts';
import {inspectIdmlArchiveSession} from '../../../packages/idml-core/src/index.ts';
import {allocateMultiFrameSlots,composeMultiFrameIdmlPackage,extractStoryParagraphsFromXml} from '../../../packages/idml-core/src/composer/multi-frame.ts';
import {analyzeStoryFlows} from '../../../packages/story-flow/src/graph.ts';
import {eligibleStories,storyRef} from '../agent-layout.ts';
import {LocalArtifactStore} from '../artifact-store.ts';
import {fingerprint} from '../agent-proposal-store.ts';
import {editorialDelivery} from '../editorial-delivery.ts';
import type {ProjectRepository} from '../repository.ts';
import {ContentSelection,contentLedger} from './content.ts';
import {issue,IssueError} from './issue.ts';

export const TailPages=ContentSelection.pick({projectId:true,planId:true,expectedVersion:true,
  compositionId:true,derivativeSha256:true}).extend({count:z.number().int().min(1).max(4),
  approvedDigest:ProposalHash.optional()}).strict();

export async function tailPages(root:string,repo:ProjectRepository,input:z.infer<typeof TailPages>) {
  const plan=issue(repo,input);
  const record=repo.getIssueComposition(input.compositionId);
  const last=[...plan.articles].sort((a,b)=>b.position-a.position)[0];
  const storyId=last.targetStoryId;
  if (!storyId || last.locked || plan.sectionConstraints?.length || plan.plannedImages?.length ||
      !isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId)
    throw new IssueError('MANUAL_CONTINUATION_REQUIRED');
  await contentLedger(root,repo,{...input,offset:0});
  const reader=await LocalArtifactStore.openProductionReader(join(root,'artifacts-v1'));
  const source=await reader.read(record.derivativeArtifactId);
  const session=await inspectIdmlArchiveSession(source,{fileId:'tail-source',fileName:'source.idml'});
  const {report}=session;
  const story=eligibleStories(report).get(storyRef(report,storyId))?.story;
  const flow=analyzeStoryFlows(report).find(f=>f.storyId===storyId);
  const spreads=report.spreads.filter(s=>s.spreadType==='document-spread');
  const pages=spreads.flatMap(s=>s.pages);
  const tail=pages.at(-1);
  const frame=report.textFrames.find(f=>f.frameId===flow?.orderedFrameIds.at(-1));
  const box=frame?.worldBounds,p=tail?.worldBounds;
  if (session.sha256!==input.derivativeSha256 || report.status!=='parsed' || !story ||
      !flow || flow.status!=='verified-structural-chain' || !tail || !frame || !box || !p ||
      frame.pageId!==tail.pageId || !frame.isVisible || frame.nestingDepth || frame.resolutionConfidence!=='exact' ||
      pages.length!==report.counts.pages || pages.length+input.count>plan.targetPageBudget ||
      pages.some((page,i)=>page.name!==String(i+1)) ||
      box.top<p.top || box.bottom>p.bottom || box.left<p.left || box.right>p.right ||
      box.bottom<=box.top || box.right<=box.left || (frame.columnCount??1)>6)
    throw new IssueError('TAIL_GEOMETRY_OR_BUDGET_UNAVAILABLE');
  const frames=allocateMultiFrameSlots({report,existingFrameIds:flow.orderedFrameIds,newFrameCount:input.count,
    templatePageBounds:[0,0,p.bottom-p.top,p.right-p.left],
    templateFrameBounds:[box.top-p.top,box.left-p.left,box.bottom-p.top,box.right-p.left],
    columnCount:frame.columnCount??1,startPageNumber:pages.length+1,oneFramePerNewSpread:true});
  const digest=fingerprint([plan,record.requestDigest,session.sha256,frames]);
  if (!input.approvedDigest) return {kind:'preview' as const,digest,position:last.position,
    currentPages:pages.length,newPages:pages.length+input.count,columns:frame.columnCount??1,
    masterInherited:false,nativeLayoutVerified:false,overset:'not-measured',editorApprovalRequired:true};
  if (digest!==input.approvedDigest) throw new IssueError('STALE_TAIL_PREVIEW');
  const original=session.entries.get(story.filePath);
  if (!original) throw new IssueError('STORY_MISSING');
  const draft=await composeMultiFrameIdmlPackage({source,storyId,frames,
    paragraphs:extractStoryParagraphsFromXml(original.buffer.toString('utf8'))});
  const generated=await inspectIdmlArchiveSession(draft.buffer,{fileId:'tail-template',fileName:'draft.idml'});
  const additions=new Set(draft.addedSpreadPaths);
  if (additions.size!==input.count || [...additions].some(path=>session.entries.has(path) ||
      !path.startsWith('Spreads/') || !generated.entries.has(path))) throw new IssueError('SPREAD_COLLISION');
  // Use only the generated page registrations, terminal link and new spreads. Keep all Story bytes.
  const terminal=spreads.at(-1)!.filePath;
  const zip=new JSZip();
  const paths=[...session.entries.keys(),...additions].sort((a,b)=>Number(b==='mimetype')-Number(a==='mimetype'));
  for (const path of paths) {
    const changed=path===terminal || path==='designmap.xml' || additions.has(path);
    const entry=(changed?generated:session).entries.get(path);
    if (!entry) throw new IssueError('MISSING_TAIL_ENTRY');
    zip.file(path,entry.buffer,{date:new Date('2000-01-01T00:00:00Z'),createFolders:false,
      compression:path==='mimetype'?'STORE':'DEFLATE'});
  }
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const output=await inspectIdmlArchiveSession(bytes,{fileId:'tail-output',fileName:'continued.idml'});
  const chain=analyzeStoryFlows(output.report).find(f=>f.storyId===storyId);
  const ordered=output.report.spreads.filter(s=>s.spreadType==='document-spread').flatMap(s=>s.pages.map(p=>p.pageId));
  if (output.report.status!=='parsed' || chain?.status!=='verified-structural-chain' ||
      fingerprint(chain.orderedFrameIds)!==fingerprint(frames.map(f=>f.frameId)) ||
      fingerprint(ordered)!==fingerprint([...pages.map(p=>p.pageId),...frames.slice(flow.orderedFrameIds.length).map(f=>f.pageId)]))
    throw new IssueError('CONTINUATION_CHAIN_CHANGED');
  const sha256=createHash('sha256').update(bytes).digest('hex');
  await editorialDelivery(repo,record,await reader.read(record.qcArtifactId),bytes,sha256);
  if (fingerprint(issue(repo,input))!==fingerprint(plan)) throw new IssueError('STALE_PLAN_VERSION');
  return {kind:'copy' as const,bytes,sha256,validationStatus:'structural' as const};
}
