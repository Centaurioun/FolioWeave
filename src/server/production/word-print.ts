import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {homedir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import type {Stats} from 'node:fs';
import {lstat,mkdtemp,realpath,writeFile,rm,rename} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {z} from 'zod';
import {inspectExportedPdfFile,hasAuthenticatedPopplerBrand} from '../../../packages/native-bridge/src/r05/pdf-inspector.ts';
import {readBounded,sha256Hex} from './delivery-files.ts';
import {printSource} from './word-print-source.ts';
const execute=promisify(execFile);
const limit=128*1024*1024;
const schema=z.object({path:z.string().min(1),sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),outputDirectory:z.string().min(1)}).strict();

function isSafeOutputDirectoryStat(stat:Stats):boolean {
  if(!stat.isDirectory()||stat.isSymbolicLink()) return false;
  if((stat.mode&0o022)!==0) return false;
  return process.getuid===undefined||stat.uid===process.getuid();
}

function pathsOverlap(first:string,second:string):boolean {
  if(first===second) return true;
  const firstPrefix=first.endsWith(sep)?first:first+sep;
  const secondPrefix=second.endsWith(sep)?second:second+sep;
  return first.startsWith(secondPrefix)||second.startsWith(firstPrefix);
}

async function resolveRootPath(target:string):Promise<string> {
  const absolute=resolve(target);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

async function workspaceDataRoots():Promise<string[]> {
  const candidates=[join(homedir(),'.local','share','folioweave')];
  const configured=process.env.FOLIOWEAVE_DATA_DIR?.trim();
  if(configured) candidates.push(configured);
  return Promise.all(candidates.map(resolveRootPath));
}

async function validateOutputDirectory(outputDirectory:string):Promise<string> {
  if(outputDirectory.includes('\0')) throw Error('WORD_PRINT_OUTPUT_DIRECTORY');
  const stat=await lstat(outputDirectory).catch(()=>null);
  if(!stat||!isSafeOutputDirectoryStat(stat)) throw Error('WORD_PRINT_OUTPUT_DIRECTORY');
  const canonical=await realpath(outputDirectory);
  const roots=await workspaceDataRoots();
  if(roots.some(root=>pathsOverlap(canonical,root))) throw Error('WORD_PRINT_OUTPUT_DIRECTORY');
  return canonical;
}

async function render(dir:string, source:Buffer) {
  const file=join(dir,'source.docx');
  await writeFile(file,source,{flag:'wx',mode:0o600});
  const profile=pathToFileURL(join(dir,'profile')).href;
  const options={cwd:dir,timeout:90000,env:{HOME:dir,TMPDIR:dir,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}};
  await execute('/Applications/LibreOffice.app/Contents/MacOS/soffice',
    ['-env:UserInstallation='+profile,'--headless','--norestore','--convert-to','pdf:writer_pdf_Export','--outdir',dir,file],options);
  const pdf=join(dir,'source.pdf');
  await readBounded({path:pdf,limit});
  const checked=await inspectExportedPdfFile(pdf);
  if(!hasAuthenticatedPopplerBrand(checked)||checked.pageCount<1||checked.pageCount>256) throw Error('WORD_PRINT_PAGE_LIMIT');
  await execute('/opt/homebrew/bin/pdfseparate',[pdf,'page-%d.pdf'],options);
  const inventory=await execute('/opt/homebrew/bin/pdfimages',['-list',pdf],options);
  const imageCount=inventory.stdout.split('\n').filter(row=>/^\s*\d+\s+\d+\s+image\s/.test(row)).length;
  return {...checked,imageCount};
}

async function pageRecord(dir:string,page:number,expected:string) {
  const name='page-'+page+'.pdf';
  const path=join(dir,name);
  const proof=await inspectExportedPdfFile(path);
  if(!hasAuthenticatedPopplerBrand(proof)||proof.pageCount!==1||proof.pagesText[0]!==expected) throw Error('WORD_PRINT_SPLIT_MISMATCH');
  return {name,page,sha256:sha256Hex(await readBounded({path,limit})),validationStatus:'structural-pdf-verified'};
}

// Every rendered page is a review candidate, never native composition evidence.
export async function wordPrint(input:unknown) {
  const spec=schema.parse(input);
  const outputRoot=await validateOutputDirectory(spec.outputDirectory);
  const original=await readBounded({path:spec.path,limit:25*1024*1024});
  if(sha256Hex(original)!==spec.sourceSha256) throw Error('WORD_PRINT_SOURCE_CHANGED');
  const {bytes,audit}=await printSource(original);
  const root=await mkdtemp(join(outputRoot,'word-pages-'));
  const dir=await mkdtemp(join(root,'.render-'));
  try {
    const checked=await render(dir,bytes);
    const pages=[];
    for(const [i,text] of checked.pagesText.entries()) pages.push(await pageRecord(dir,i+1,text));
    const {text,...features}=audit;
    const compact=(s:string)=>s.normalize('NFC').replace(/\s+/gu,'');
    const rendered=compact(checked.pagesText.join(''));
    const missing=text.filter(t=>!rendered.includes(compact(t))).length;
    const expectedImages=features.objects.length+features.noteImages;
    const sourcePagination=features.fields.some(kind=>['PAGE','NUMPAGES','SECTIONPAGES','PAGEREF','TOC'].includes(kind));
    const record={sourcePagination,renderedRasterCount:checked.imageCount,
      checkVisualObjects:expectedImages>0,possibleMissingImages:checked.imageCount<expectedImages,
      sourceSha256:spec.sourceSha256,renderer:'libreoffice',pages,features,
      unmatchedTextRuns:missing,fieldScope:'source-document',editableText:false,editorReviewRequired:true,
      validationStatus:'static-review-required',nativeVerified:false,printReady:false};
    for(const page of pages) await rename(join(dir,page.name),join(root,page.name));
    await writeFile(join(root,'manifest.json'),JSON.stringify(record),{flag:'wx',mode:0o600});
    return {root,...record};
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}
