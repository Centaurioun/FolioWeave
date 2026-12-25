import { type IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { type ExtractedImageOccupancy, type ExtractedImageFrameItem, type ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

type Rect={top:number;left:number;bottom:number;right:number};
const valid=(b:Rect|null):b is Rect=>Boolean(b&&[b.top,b.left,b.bottom,b.right].every(Number.isFinite)&&b.bottom>b.top&&b.right>b.left);
const clip=(a:Rect,b:Rect):Rect|null=>{const r={top:Math.max(a.top,b.top),left:Math.max(a.left,b.left),bottom:Math.min(a.bottom,b.bottom),right:Math.min(a.right,b.right)};return valid(r)?r:null;};
function unionArea(rects:Rect[]):number {
 const xs=[...new Set(rects.flatMap(r=>[r.left,r.right]))].sort((a,b)=>a-b);let area=0;
 for(let i=0;i<xs.length-1;i++){const x1=xs[i],x2=xs[i+1];const ys=rects.filter(r=>r.left<x2&&r.right>x1).map(r=>[r.top,r.bottom] as const).sort((a,b)=>a[0]-b[0]);let start:number|undefined,end:number|undefined,covered=0;
  for(const [top,bottom] of ys){if(start===undefined){start=top;end=bottom;}else if(top<=end!)end=Math.max(end!,bottom);else{covered+=end!-start;start=top;end=bottom;}}if(start!==undefined)covered+=end!-start;area+=(x2-x1)*covered;
 }return area;
}
export function extractImageOccupancy(imageFrames:IdmlImageFrameRecord[],pages:ExtractedPageGeometry[]):ExtractedImageOccupancy {
 let pageAreasDisjoint=true;for(let i=0;i<pages.length;i++)for(let j=i+1;j<pages.length;j++){const a=pages[i].pageBounds,b=pages[j].pageBounds;if(a&&b&&Math.min(a.right,b.right)>Math.max(a.left,b.left)&&Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top))pageAreasDisjoint=false;}
 const frames:ExtractedImageFrameItem[]=[];const perPage=new Map<string,Rect[]>();let attributable=pageAreasDisjoint;
 for(const f of imageFrames.filter(f=>f.isVisible)){
  const b=usableFrameBounds(f);if(!valid(b)){attributable=false;continue;}
  const page=resolveFramePage(f,pages);if(!page?.pageBounds){attributable=false;continue;}
  const clipped=clip(b,page.pageBounds);if(!clipped)continue;
  perPage.set(page.pageId,[...(perPage.get(page.pageId)??[]),clipped]);
  const w=clipped.right-clipped.left,h=clipped.bottom-clipped.top,ratio=w/h;
  frames.push({frameId:f.frameId,pageId:page.pageId,bounds:{top:clipped.top,left:clipped.left,bottom:clipped.bottom,right:clipped.right},widthPt:Number(w.toFixed(2)),heightPt:Number(h.toFixed(2)),aspectRatio:Number(ratio.toFixed(3)),orientation:ratio>1.15?'landscape':ratio<0.85?'portrait':'square',isHero:Boolean(page.totalAreaPt2&&((w*h)/page.totalAreaPt2>=0.35||(page.widthPt&&w/page.widthPt>=0.85)))});
 }
 const totalImageAreaPt2=pages.reduce((sum,p)=>sum+unionArea(perPage.get(p.pageId)??[]),0);
 const pageArea=pages.reduce((sum,p)=>sum+(p.totalAreaPt2??0),0);
 const ratio=attributable&&pageArea>0?Number(Math.max(0,Math.min(1,totalImageAreaPt2/pageArea)).toFixed(4)):null;
 return {imageCount:frames.length,totalImageAreaPt2:attributable?Number(totalImageAreaPt2.toFixed(2)):null,imageOccupancyRatio:ratio,hasHeroImage:frames.some(f=>f.isHero),frames};
}
