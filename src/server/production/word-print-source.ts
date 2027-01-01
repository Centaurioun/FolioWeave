import JSZip from 'jszip';
import {posix} from 'node:path';
import {XMLBuilder} from 'fast-xml-parser';
import {loadAndValidateZipArchive} from '../../../packages/idml-core/src/index.ts';
import {parseSafeDocxXml} from '../../../packages/docx-core/src/safe-xml-parser.ts';
import {getTagName as tag,getChildren as children,extractDirectText,type OrderedXmlNode as Node} from '../../../packages/docx-core/src/ooxml-traversal.ts';
import {sha256Hex} from './delivery-files.ts';

const writer=new XMLBuilder({ignoreAttributes:false,attributeNamePrefix:'@_',preserveOrder:true,processEntities:true});
const limits={archiveLabel:'DOCX' as const,maxCompressedBytes:25*1024*1024,maxUncompressedBytes:60*1024*1024,
  maxSingleEntryUncompressedBytes:25*1024*1024,maxEntries:1000,maxCompressionRatio:120};
type Entries=ReadonlyMap<string,{buffer:Buffer}>;
type Audit={objects:{source:string;preview:string}[]; equations:number; fields:string[]; noteImages:number; text:string[]};
const xml=(data:Buffer,name:string)=>parseSafeDocxXml<Node[]>(data,name);
const attr=(n:Node,k:string)=>String(n[':@']?.['@_'+k]??'');
function descendants(nodes:Node[]) {
  const all=nodes.slice();
  for(const node of all) {
    if(all.length>300000) throw Error('WORD_PRINT_XML_LIMIT');
    for(const child of children(node)) all.push(child);
  }
  return all;
}
function isLocalTargetMode(node:Node):boolean {
  const raw=attr(node,'TargetMode');
  if(raw==='') return true;
  return raw.trim().toLowerCase()==='internal';
}
function isUnsafeTarget(target:string):boolean {
  if(!target||target.startsWith('/')) return true;
  if(/[:%\\?#]/.test(target)) return true;
  return target.split('/').includes('..');
}
function localTarget(node:Node,folder:string,entries:Entries) {
  const target=attr(node,'Target');
  if(!isLocalTargetMode(node)||isUnsafeTarget(target)) throw Error('WORD_PRINT_RELATIONSHIP_REVIEW');
  const path=posix.join(folder,target);
  if(!entries.has(path)) throw Error('WORD_PRINT_RELATIONSHIP_REVIEW');
  return path;
}

function relationships(nodes:Node[],name:string,entries:Entries) {
  const folder=posix.dirname(posix.dirname(name));
  const index=new Map<string,string>();
  for(const n of descendants(nodes).filter(x=>tag(x)==='Relationship')) {
    const id=attr(n,'Id');
    if(!id||index.has(id)) throw Error('WORD_PRINT_RELATIONSHIP_REVIEW');
    index.set(id,localTarget(n,folder,entries));
  }
  return index;
}
function asset(node:Node|undefined,rels:Map<string,string>,entries:Entries) {
  const path=node && rels.get(attr(node,'r:id')||attr(node,'r:embed'));
  const data=path && entries.get(path)?.buffer;
  if(!data) throw Error('WORD_PRINT_MEDIA_MISSING');
  return {path,digest:sha256Hex(data)};
}
function preview(n:Node,rels:Map<string,string>,entries:Entries,audit:Audit) {
  const shape=children(n).filter(c=>tag(c)==='v:shape');
  const objects=children(n).filter(c=>tag(c)==='o:OLEObject');
  if(children(n).length!==2) throw Error('WORD_PRINT_OBJECT_REVIEW');
  if(shape.length!==1||objects.length!==1) throw Error('WORD_PRINT_OBJECT_REVIEW');
  checkReferences(objects[0]);
  const images=children(shape[0]).filter(c=>tag(c)==='v:imagedata');
  if(images.length!==1||attr(objects[0],'Type')!=='Embed') throw Error('WORD_PRINT_PREVIEW_REQUIRED');
  const source=asset(objects[0],rels,entries), image=asset(images[0],rels,entries);
  if(!source.path.startsWith('word/embeddings/')||!image.path.startsWith('word/media/')) throw Error('WORD_PRINT_OBJECT_PATH');
  audit.objects.push({source:source.digest,preview:image.digest});
  delete n['w:object'];
  delete n[':@'];
  n['w:pict']=shape;
}
function field(instr:string,audit:Audit) {
  const kind=instr.trim().split(/\s/)[0].toUpperCase();
  if(!/^(PAGE|NUMPAGES|SECTIONPAGES|DATE|TIME|CREATEDATE|SAVEDATE|TITLE|AUTHOR|REF|PAGEREF|SEQ|TOC|DOCPROPERTY)$/.test(kind))
    throw Error('WORD_PRINT_FIELD_REVIEW');
  audit.fields.push(kind);
}
type Context={entries:Entries;audit:Audit;rels:Map<string,string>;note:boolean};
const held=new Set([
  'w:altChunk','w:ins','w:del','w:moveFrom','w:moveTo','w:subDoc','w:control',
  'w:attachedTemplate','w:mailMerge','w:dataSource','w:odso','w:sourceFileName','w:fldData','w:framePr',
]);
const externalRefAttrs=new Set(['src','href','link']);
function attrLocalName(key:string):string {
  const stripped=key.startsWith('@_')?key.slice(2):key;
  const colon=stripped.lastIndexOf(':');
  return (colon===-1?stripped:stripped.slice(colon+1)).toLowerCase();
}
function checkReferences(n:Node) {
  const attrs=n[':@'];
  if(!attrs) return;
  for(const key of Object.keys(attrs)) {
    if(externalRefAttrs.has(attrLocalName(key))) throw Error('WORD_PRINT_EXTERNAL_REFERENCE');
  }
}
function isOleObjectTag(t:string|null):boolean {
  if(!t) return false;
  const colon=t.lastIndexOf(':');
  return (colon===-1?t:t.slice(colon+1)).toLowerCase()==='oleobject';
}

const mediaTags=new Set(['a:blip','v:imagedata']);
function recordAuditNode(n:Node,t:string|null,ctx:Context) {
  const {note,rels,entries,audit}=ctx;
  if(t==='m:oMath') audit.equations++;
  if(t==='w:fldSimple') field(attr(n,'w:instr'),audit);
  if(t==='w:instrText') field(extractDirectText(children(n)),audit);
  if(t==='w:t') audit.text.push(extractDirectText(children(n)));
  if(note && mediaTags.has(t??'')) {
    asset(n,rels,entries);
    audit.noteImages++;
  }
}
function inspectNode(n:Node,ctx:Context) {
  const {rels,entries,audit}=ctx;
  const t=tag(n);
  if(held.has(t??'')) throw Error('WORD_PRINT_EDITOR_REVIEW');
  if(isOleObjectTag(t)) throw Error('WORD_PRINT_OBJECT_REVIEW');
  checkReferences(n);
  if(t==='w:object') preview(n,rels,entries,audit);
  recordAuditNode(n,t,ctx);
}

const strippedRelTypes=/(oleobject|package|attachedtemplate|mailmergesource|subdocument)$/i;
function shouldKeepRelationship(n:Node):boolean {
  if(!isLocalTargetMode(n)) return false;
  return !strippedRelTypes.test(attr(n,'Type'));
}
function stripEmbeddedRelationships(nodes:Node[]) {
  for(const root of nodes) {
    if(tag(root)!=='Relationships') continue;
    root.Relationships=children(root).filter(shouldKeepRelationship);
  }
  return writer.build(nodes);
}

function walkAndInspect(nodes:Node[],ctx:Context) {
  const queue=nodes.slice();
  for(const node of queue) {
    if(queue.length>300000) throw Error('WORD_PRINT_XML_LIMIT');
    inspectNode(node,ctx);
    for(const child of children(node)) queue.push(child);
  }
}

function packagePart(name:string,data:Buffer,ctx:Context) {
  if(/^word\/media\/[\w .-]+\.(png|jpe?g|emf|wmf|tiff?)$/i.test(name)) return data;
  if(!name.endsWith('.xml')) throw Error('WORD_PRINT_UNKNOWN_PART');
  const nodes=xml(data,name);
  walkAndInspect(nodes,ctx);
  return writer.build(nodes);
}

function prepareRelations(entries:Entries,out:JSZip) {
  const maps=new Map<string,Map<string,string>>();
  for(const [name,entry] of entries) {
    if(!name.endsWith('.rels')) continue;
    const nodes=xml(entry.buffer,name);
    maps.set(name,relationships(nodes,name,entries));
    out.file(name,stripEmbeddedRelationships(nodes));
  }
  return maps;
}

export async function printSource(bytes:Buffer) {
  const {entries}=await loadAndValidateZipArchive(bytes,limits);
  const out=new JSZip();
  const audit:Audit={objects:[],equations:0,fields:[],noteImages:0,text:[]};
  if(!entries.has('word/document.xml')) throw Error('WORD_PRINT_DOCUMENT_MISSING');
  const maps=prepareRelations(entries,out);
  for(const [name,entry] of entries) {
    if(name.endsWith('.rels')||name.startsWith('word/embeddings/')) continue;
    const key=posix.join(posix.dirname(name),'_rels',posix.basename(name)+'.rels');
    const note=/^word\/(foot|end)notes\.xml$/.test(name);
    const rels=maps.get(key)??new Map();
    out.file(name,packagePart(name,entry.buffer,{entries,audit,rels,note}));
  }
  return {bytes:await out.generateAsync({type:'nodebuffer',compression:'DEFLATE'}),audit};
}
