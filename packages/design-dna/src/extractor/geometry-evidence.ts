import { type IdmlImageFrameRecord, type IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { type ExtractedPageGeometry } from './types.ts';

type Frame = IdmlImageFrameRecord | IdmlTextFrameRecord;
export type Bounds = { top:number; left:number; bottom:number; right:number };
export function polygonMatchesBounds(polygon: {x:number;y:number}[]|null|undefined,bounds:Bounds):boolean {
  if(!polygon||polygon.length<4)return false;
  const corners=new Set(polygon.map(p=>`${p.x}:${p.y}`));
  const expected=[`${bounds.left}:${bounds.top}`,`${bounds.left}:${bounds.bottom}`,`${bounds.right}:${bounds.top}`,`${bounds.right}:${bounds.bottom}`];
  return expected.every((point)=>corners.has(point))&&[...corners].every((point)=>expected.includes(point));
}

export function usableFrameBounds(frame:Frame):Bounds|null {
  if ('resolutionConfidence' in frame && frame.resolutionConfidence === 'ambiguous') return null;
  if (frame.geometry && (frame.geometry.geometryResolution !== 'resolved' || (frame.geometry.coordinateFrame === 'raw-object' && !frame.worldBounds))) return null;
  const bounds=frame.worldBounds ?? frame.bounds;
  if(!bounds||![bounds.top,bounds.left,bounds.bottom,bounds.right].every(Number.isFinite)||bounds.bottom<=bounds.top||bounds.right<=bounds.left)return null;
  if(frame.geometry?.coordinateFrame==='raw-object'&&!polygonMatchesBounds(frame.geometry.polygon,bounds))return null;
  return bounds;
}
export function resolveFramePage(frame:Frame,pages:ExtractedPageGeometry[]):ExtractedPageGeometry|null {
  if(frame.geometry?.pageAssignment && frame.geometry.pageAssignment.status!=='resolved')return null;
  if('pageId' in frame && frame.pageId)return pages.find(p=>p.pageId===frame.pageId)??null;
  if(frame.geometry?.pageAssignment?.candidatePageIds.length===1)return pages.find(p=>p.pageId===frame.geometry!.pageAssignment!.candidatePageIds[0])??null;
  if(frame.pageName){const matches=pages.filter(p=>p.pageName===frame.pageName);return matches.length===1?matches[0]:null;}
  return null;
}
