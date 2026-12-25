import { type IdmlTextFrameRecord, type IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { type ExtractedPageGeometry, type ExtractedWhitespaceMetrics } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

type Rect = { top: number; left: number; bottom: number; right: number };
const valid = (b: Rect | null): b is Rect => Boolean(b && [b.top,b.left,b.bottom,b.right].every(Number.isFinite) && b.bottom > b.top && b.right > b.left);
const clip = (a: Rect, b: Rect): Rect | null => {
  const r = { top: Math.max(a.top,b.top), left: Math.max(a.left,b.left), bottom: Math.min(a.bottom,b.bottom), right: Math.min(a.right,b.right) };
  return valid(r) ? r : null;
};
function unionArea(rects: Rect[]): number {
  const xs = [...new Set(rects.flatMap((r) => [r.left,r.right]))].sort((a,b) => a-b);
  let area = 0;
  for (let i=0;i<xs.length-1;i++) {
    const x1=xs[i], x2=xs[i+1];
    const ys=rects.filter((r)=>r.left < x2 && r.right > x1).map((r)=>[r.top,r.bottom] as const).sort((a,b)=>a[0]-b[0]);
    let covered=0, start:number|undefined, end:number|undefined;
    for (const [top,bottom] of ys) {
      if (start===undefined) { start=top; end=bottom; }
      else if (top <= end!) end=Math.max(end!,bottom);
      else { covered+=end!-start; start=top; end=bottom; }
    }
    if (start!==undefined) covered+=end!-start;
    area+=(x2-x1)*covered;
  }
  return area;
}
export function extractWhitespaceMetrics(pages: ExtractedPageGeometry[], textFrames: IdmlTextFrameRecord[], imageFrames: IdmlImageFrameRecord[]): ExtractedWhitespaceMetrics {
  if (pages.length===0 || pages.some((p)=>p.totalAreaPt2===null || !p.pageBounds)) return { totalWhitespaceRatio:null, internalLiveAreaWhitespaceRatio:null, marginWhitespaceRatio:null, contentAreaPt2:null };
  for(let i=0;i<pages.length;i++)for(let j=i+1;j<pages.length;j++){const a=pages[i].pageBounds!,b=pages[j].pageBounds!;if(Math.min(a.right,b.right)>Math.max(a.left,b.left)&&Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top))return { totalWhitespaceRatio:null, internalLiveAreaWhitespaceRatio:null, marginWhitespaceRatio:null, contentAreaPt2:null };}
  const allFrames=[...textFrames,...imageFrames].filter((f)=>f.isVisible);
  const pageArea=pages.reduce((sum,p)=>sum+(p.totalAreaPt2??0),0);
  if (!(pageArea>0)) return { totalWhitespaceRatio:null, internalLiveAreaWhitespaceRatio:null, marginWhitespaceRatio:null, contentAreaPt2:null };
  const byPage=new Map<string,Rect[]>();
  for (const frame of allFrames) {
    const page=resolveFramePage(frame,pages);
    const bounds=usableFrameBounds(frame);
    if (!page || !valid(bounds)) return { totalWhitespaceRatio:null, internalLiveAreaWhitespaceRatio:null, marginWhitespaceRatio:null, contentAreaPt2:null };
    const clipped=clip(bounds,page.pageBounds!);
    if (clipped) byPage.set(page.pageId,[...(byPage.get(page.pageId)??[]),clipped]);
  }
  const contentAreaPt2=pages.reduce((sum,p)=>sum+unionArea(byPage.get(p.pageId)??[]),0);
  return {
    totalWhitespaceRatio:Number(Math.max(0,Math.min(1,1-contentAreaPt2/pageArea)).toFixed(4)),
    internalLiveAreaWhitespaceRatio:null,
    marginWhitespaceRatio:null,
    contentAreaPt2:Number(contentAreaPt2.toFixed(2)),
  };
}
