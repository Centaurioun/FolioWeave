import { IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedPageGeometry, ExtractedTitlePlacementZones } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';
const empty=(availability:ExtractedTitlePlacementZones['availability']):ExtractedTitlePlacementZones=>({hasTitle:false,availability,titleFrameId:null,pageId:null,verticalZone:null,horizontalZone:null,normalizedCentroid:null,normalizedBounds:null});
export function extractTitlePlacementZones(textFrames:IdmlTextFrameRecord[],pages:ExtractedPageGeometry[]):ExtractedTitlePlacementZones{
 if(!pages.length||pages.some(p=>!p.pageBounds))return empty('unknown');
 const candidates=textFrames.filter(f=>f.isVisible&&f.spreadType==='document-spread'&&f.bounds&&/title|headline|baslik/i.test(f.objectStyle??''));
 if(candidates.length===0)return empty('no-candidate');
 if(candidates.length!==1)return empty('unknown');
 const frame=candidates[0],b=usableFrameBounds(frame);
 if(!b||!resolveFramePage(frame,pages))return empty('unknown');
 const top=Math.min(...pages.map(p=>p.pageBounds!.top)),bottom=Math.max(...pages.map(p=>p.pageBounds!.bottom));
 const left=Math.min(...pages.map(p=>p.pageBounds!.left)),right=Math.max(...pages.map(p=>p.pageBounds!.right));
 if(b.top<top||b.bottom>bottom||b.left<left||b.right>right)return empty('unknown');
 const width=right-left,height=bottom-top;if(width<=0||height<=0)return empty('unknown');
 const normalizedBounds={top:(b.top-top)/height,left:(b.left-left)/width,bottom:(b.bottom-top)/height,right:(b.right-left)/width};
 const x=(normalizedBounds.left+normalizedBounds.right)/2,y=(normalizedBounds.top+normalizedBounds.bottom)/2;
 const midX=(left+right)/2;
 return {hasTitle:true,availability:'observed',titleFrameId:frame.frameId,pageId:resolveFramePage(frame,pages)!.pageId,verticalZone:y<0.35?'top':y>0.65?'bottom':'middle',horizontalZone:b.left<midX&&b.right>midX?'cross-gutter-span':x<0.38?'verso-left':x>0.62?'recto-right':'centered',normalizedCentroid:{x:Number(x.toFixed(3)),y:Number(y.toFixed(3))},normalizedBounds:{top:Number(normalizedBounds.top.toFixed(4)),left:Number(normalizedBounds.left.toFixed(4)),bottom:Number(normalizedBounds.bottom.toFixed(4)),right:Number(normalizedBounds.right.toFixed(4))}};
}
