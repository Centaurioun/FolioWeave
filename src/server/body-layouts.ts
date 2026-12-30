import type { IdmlInspectionReport } from '../../packages/contracts/src/index.ts';
import { fingerprint } from './agent-proposal-store.ts';

type Sample = { issue:number; pageId:string; frameId:string; box:number[]; size:number[]; columns:number };
export function bodySamples(issue:number, report:IdmlInspectionReport) {
  const pages=new Map(report.spreads.filter(s=>s.spreadType==='document-spread')
    .flatMap(s=>s.pages.map(p=>[JSON.stringify([s.spreadId,p.pageId]),p.worldBounds] as const)));
  const active=new Set(report.stories.filter(s=>s.isActive && s.storyContext==='document-active').map(s=>s.storyId));
  const samples:Sample[]=[];
  for(const f of report.textFrames){
    if(!f.isVisible || !f.parentStoryResolved || !f.parentStoryId || !active.has(f.parentStoryId) ||
      f.spreadType!=='document-spread' || !f.pageId || !f.columnCount || f.resolutionConfidence!=='exact') continue;
    const p=pages.get(JSON.stringify([f.spreadId,f.pageId])), b=f.worldBounds;
    if(!p || !b) continue;
    const w=p.right-p.left,h=p.bottom-p.top;
    if(!(w>0 && h>0 && b.right-b.left>=w*.2 && b.bottom-b.top>=h*.4)) continue;
    const box=[b.left-p.left,b.top-p.top,b.right-p.left,b.bottom-p.top];
    if(box[0]<-0.01 || box[1]<-0.01 || box[2]>w+.01 || box[3]>h+.01) continue;
    samples.push({issue,pageId:f.pageId,frameId:f.frameId,box:box.map(n=>+n.toFixed(2)),
      size:[w,h].map(n=>+n.toFixed(2)),columns:f.columnCount});
  }
  return samples;
}

export function bodyLibrary(samples:Sample[]) {
  const groups=new Map<string,Sample[]>();
  for(const s of samples){
    const key=fingerprint([s.size,s.columns,s.box.map(Math.round)]);
    const group=groups.get(key)??[];
    group.push(s);
    groups.set(key,group);
  }
  return [...groups].map(([reference,group])=>{
    const issues=[...new Set(group.map(s=>s.issue))];
    const {size,columns,box}=group[0];
    return {reference,size,columns,box,issues,occurrences:group.length,
      evidence:issues.map(i=>group.find(s=>s.issue===i)!)};
  }).sort((a,b)=>b.issues.length-a.issues.length || b.occurrences-a.occurrences || a.reference.localeCompare(b.reference));
}

export function calibrateBody(samples:Sample[],library:ReturnType<typeof bodyLibrary>, tolerancePt:number){
  if(!Number.isFinite(tolerancePt)||tolerancePt<0||tolerancePt>6 ||
    samples.some(s=>library.some(l=>l.issues.includes(s.issue)))) throw Error('INVALID_CALIBRATION');
  const matches=samples.map(s=>{
    const candidates=library.filter(l=>l.issues.length>=2 && l.columns===s.columns &&
      l.size.every((n,i)=>n===s.size[i]) && l.box.every((n,i)=>Math.abs(n-s.box[i])<=tolerancePt));
    return {...s,candidates:candidates.map(c=>c.reference)};
  });
  return {tolerancePt,total:samples.length,unique:matches.filter(m=>m.candidates.length===1).length,
    ambiguous:matches.filter(m=>m.candidates.length>1).length,missing:matches.filter(m=>!m.candidates.length).length,matches};
}
