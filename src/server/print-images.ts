import {extname} from 'node:path';

const formats:Record<string,{mime:string;magic:(bytes:Buffer)=>boolean}>={
  tif:{mime:'image/tiff',magic:b=>b.length>=8 && [0x49492a00,0x4d4d002a].includes(b.readUInt32BE(0))},
  psd:{mime:'image/vnd.adobe.photoshop',magic:b=>b.length>=26 && b.readUInt32BE(0)===0x38425053 && b.readUInt16BE(4)===1},
  ai:{mime:'application/illustrator',magic:b=>b.subarray(0,5).equals(Buffer.from('%PDF-')) && b.subarray(-1024).includes('%%EOF')},
  eps:{mime:'image/x-eps',magic:b=>/^%!PS-Adobe-\d\.\d EPSF-\d\.\d/.test(b.subarray(0,40).toString('latin1'))},
};
export function printImageType(name:string) {
  const ext=extname(name).slice(1).toLowerCase();
  return formats[ext==='tiff'?'tif':ext]?.mime;
}
export function sourceImageType(name:string) {
  if (/\.png$/i.test(name)) return 'image/png';
  if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
  return printImageType(name);
}
export function validPrintSignature(mime:string|undefined,bytes:Buffer) {
  return Object.values(formats).some(x=>x.mime===mime && x.magic(bytes));
}
export function plannedExtension(mime:string) {
  if(mime==='image/png') return 'png';
  if(mime==='image/jpeg') return 'jpg';
  const ext=Object.keys(formats).find(key=>formats[key].mime===mime);
  if(!ext) throw Error('UNSUPPORTED_PRINT_IMAGE');
  return ext;
}

function readTiffTags(bytes:Buffer) {
  const little=bytes[0]===0x49;
  const short=(at:number)=>little?bytes.readUInt16LE(at):bytes.readUInt16BE(at);
  const long=(at:number)=>little?bytes.readUInt32LE(at):bytes.readUInt32BE(at);
  const first=long(4);
  if(first<8 || first+2>bytes.length) return null;
  const count=short(first), end=first+2+count*12;
  if(count>1024 || end+4>bytes.length || long(end)!==0) return null;
  const tags=new Map<number,number>();
  for(let at=first+2;at<end;at+=12) {
    const key=short(at);
    if(![256,257,274].includes(key)) continue;
    const type=short(at+2);
    if(tags.has(key)||long(at+4)!==1||![3,4].includes(type)) return null;
    tags.set(key,type===3?short(at+8):long(at+8));
  }
  return tags;
}

export function printDimensions(bytes:Buffer) {
  if(formats.psd.magic(bytes)) return {width:bytes.readUInt32BE(18),height:bytes.readUInt32BE(14)};
  if(!formats.tif.magic(bytes)) return null;
  const tags=readTiffTags(bytes);
  if(!tags || (tags.get(274)??1)!==1) return null;
  const width=tags.get(256),height=tags.get(257);
  return width && height ? {width,height}:null;
}
