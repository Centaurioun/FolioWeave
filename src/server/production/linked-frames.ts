import type { IdmlInspectionReport, VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { ImageInstruction } from '../../../packages/native-bridge/src/issue-images.ts';
import { imageTargets } from '../issue-image-plan.ts';

export function replaceableFrames(plan:VersionedIssuePlan,report:IdmlInspectionReport) {
  const occupied=new Set(plan.plannedImages?.map(row=>row.frameRef));
  const pages=report.spreads.filter(s=>s.spreadType==='document-spread').flatMap(s=>s.pages);
  const frames=[...imageTargets(report)];
  const signatures=new Map<string,number>();
  for (const [,frame] of frames) {
    const key=JSON.stringify([frame.pageId,frame.worldBounds]);
    signatures.set(key,(signatures.get(key)??0)+1);
  }
  return frames.flatMap(([frameRef,frame])=>{
    if (occupied.has(frameRef) || frame.parentGroupId || (!frame.linkedResourceUri && !frame.emptyGraphicRectangle) ||
        signatures.get(JSON.stringify([frame.pageId,frame.worldBounds]))!==1) return [];
    let name:string;
    try {name=frame.linkedResourceUri?decodeURIComponent(frame.linkedResourceUri.split('/').at(-1)!):'';}
    catch {return [];}
    if (frame.linkedResourceUri && (!ImageInstruction.shape.originalName.safeParse(name).success || !/\.(png|jpe?g)$/i.test(name))) return [];
    const index=pages.findIndex(p=>p.pageId===frame.pageId);
    if (index<0 || !pages[index].worldBounds || pages.filter(p=>p.pageId===frame.pageId).length!==1) return [];
    const stories=new Set(report.textFrames.filter(f=>f.pageId===frame.pageId && f.spreadId===frame.spreadId &&
      f.isVisible && f.parentStoryResolved && f.resolutionConfidence==='exact').map(f=>f.parentStoryId));
    const positions=plan.articles.filter(a=>a.bindingStatus==='confirmed' && a.targetIssueFileId===report.fileId &&
      a.targetStoryId && stories.has(a.targetStoryId) && !a.locked &&
      !plan.sectionConstraints?.some(s=>s.sectionId===a.sectionId && s.locked)).map(a=>a.position);
    return positions.length?[{frameRef,frame,page:index+1,positions,untrustedName:name}]:[];
  });
}
