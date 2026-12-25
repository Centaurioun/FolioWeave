import { IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedPageGeometry, ExtractedTitlePlacementZones } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';
const empty=(availability:ExtractedTitlePlacementZones['availability']):ExtractedTitlePlacementZones=>({hasTitle:false,availability,titleFrameId:null,pageId:null,verticalZone:null,horizontalZone:null,normalizedCentroid:null,normalizedBounds:null});
function normalizeObjectStyle(value:string):{ascii:string;turkish:string}{
 const raw=value.trim();
 const ascii=raw.replace(/[\u0130\u0131I]/g,'i').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[\s_-]+/g,' ');
 const turkish=raw.toLocaleLowerCase('tr-TR').normalize('NFC').replace(/[\s_-]+/gu,' ');
 return {ascii,turkish};
}
function isTitleObjectStyle(objectStyle:string|null|undefined):boolean{
 if(!objectStyle)return false;
 const {ascii,turkish}=normalizeObjectStyle(objectStyle);
 if(/(?:subtitle|subhead|alt\s*baslik|altbaslik|ara\s*baslik|arabaslik)/i.test(ascii)||/(?:alt\s*başlık|altbaşlık|ara\s*başlık|arabaşlık)/u.test(turkish))return false;
 return /(?:title|headline|baslik)/i.test(ascii)||/(?:title|headline|başlık)/u.test(turkish);
}
export function extractTitlePlacementZones(textFrames:IdmlTextFrameRecord[],pages:ExtractedPageGeometry[]):ExtractedTitlePlacementZones{
 if(!pages.length||pages.some(p=>!p.pageBounds))return empty('unknown');
 const candidates=textFrames.filter(f=>f.isVisible&&f.spreadType==='document-spread'&&isTitleObjectStyle(f.objectStyle));
 if(candidates.length===0)return empty('no-candidate');
 if(candidates.length!==1)return empty('unknown');
 const frame=candidates[0],b=usableFrameBounds(frame),page=resolveFramePage(frame,pages);
 if(!b||!page?.pageBounds)return empty('unknown');
 const {top,left,bottom,right}=page.pageBounds;
 if(b.top<top||b.bottom>bottom||b.left<left||b.right>right)return empty('unknown');
 const width=right-left,height=bottom-top;if(width<=0||height<=0)return empty('unknown');
 const normalizedBounds={top:(b.top-top)/height,left:(b.left-left)/width,bottom:(b.bottom-top)/height,right:(b.right-left)/width};
 const x=(normalizedBounds.left+normalizedBounds.right)/2,y=(normalizedBounds.top+normalizedBounds.bottom)/2;
 return {hasTitle:true,availability:'observed',titleFrameId:frame.frameId,pageId:page.pageId,verticalZone:y<0.35?'top':y>0.65?'bottom':'middle',horizontalZone:x<0.38?'verso-left':x>0.62?'recto-right':'centered',normalizedCentroid:{x:Number(x.toFixed(3)),y:Number(y.toFixed(3))},normalizedBounds:{top:Number(normalizedBounds.top.toFixed(4)),left:Number(normalizedBounds.left.toFixed(4)),bottom:Number(normalizedBounds.bottom.toFixed(4)),right:Number(normalizedBounds.right.toFixed(4))}};
}
