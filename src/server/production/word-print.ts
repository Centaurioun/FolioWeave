import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {homedir} from 'node:os';
import {lstat,mkdir,mkdtemp,realpath,writeFile,rm,rename} from 'node:fs/promises';
import type {Stats} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {z} from 'zod';
import {inspectExportedPdfFile,hasAuthenticatedPopplerBrand} from '../../../packages/native-bridge/src/r05/pdf-inspector.ts';
import {readBounded,sha256Hex} from './delivery-files.ts';
import {printSource} from './word-print-source.ts';
const execute=promisify(execFile);
const limit=128*1024*1024;
const schema=z.object({path:z.string().min(1),sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),outputDirectory:z.string().min(1)}).strict();

function assertPrivateOwnedDirectoryStat(stat:Stats) {
  if(stat.isSymbolicLink() || !stat.isDirectory()) throw Error('WORD_PRINT_OUTPUT_DIR_UNSAFE');
  const uid=process.getuid?.();
  if(uid!==undefined && stat.uid!==uid) throw Error('WORD_PRINT_OUTPUT_DIR_UNSAFE');
  if((stat.mode & 0o022)!==0) throw Error('WORD_PRINT_OUTPUT_DIR_UNSAFE');
}

async function resolveCanonicalOrNearest(targetPath:string):Promise<string> {
  const absolute=resolve(targetPath);
  const trailing:string[]=[];
  let current=absolute;
  while(true) {
    try {
      const resolved=await realpath(current);
      return trailing.length?join(resolved,...trailing.reverse()):resolved;
    } catch(error) {
      const code=(error as NodeJS.ErrnoException)?.code;
      const parent=dirname(current);
      if(code!=='ENOENT' || parent===current) return absolute;
      trailing.push(relative(parent,current));
      current=parent;
    }
  }
}

function isContainedOrEqual(base:string,target:string):boolean {
  const rel=relative(base,target);
  if(rel==='') return true;
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function pathsOverlap(first:string,second:string):boolean {
  return isContainedOrEqual(first,second) || isContainedOrEqual(second,first);
}

export async function assertSafeOutputDirectory(
  outputDirectory:string,
  env:NodeJS.ProcessEnv=process.env,
):Promise<string> {
  const directStat=await lstat(outputDirectory);
  assertPrivateOwnedDirectoryStat(directStat);
  const canonical=await realpath(outputDirectory);
  const canonicalStat=await lstat(canonical);
  assertPrivateOwnedDirectoryStat(canonicalStat);
  const configuredDataDir=env.FOLIOWEAVE_DATA_DIR?.trim() || join(homedir(),'.local','share','folioweave');
  const canonicalDataDir=await resolveCanonicalOrNearest(configuredDataDir);
  if(pathsOverlap(canonical,canonicalDataDir)) throw Error('WORD_PRINT_OUTPUT_DIR_OVERLAP');
  return canonical;
}

export async function assertRegularFile(filePath:string):Promise<void> {
  const stat=await lstat(filePath);
  if(stat.isSymbolicLink() || !stat.isFile()) throw Error('WORD_PRINT_UNSAFE_ARTIFACT');
  const uid=process.getuid?.();
  if(uid!==undefined && stat.uid!==uid) throw Error('WORD_PRINT_UNSAFE_ARTIFACT');
}

export function buildLibreOfficeRegistryXcu():string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    '  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">',
    '    <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>',
    '  </item>',
    '  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">',
    '    <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>',
    '  </item>',
    '  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">',
    '    <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>',
    '  </item>',
    '  <item oor:path="/org.openoffice.Office.Writer/Content/Update">',
    '    <prop oor:name="Link" oor:op="fuse"><value>0</value></prop>',
    '  </item>',
    '</oor:items>',
    '',
  ].join('\n');
}

export async function seedLibreOfficeProfile(dir:string):Promise<string> {
  const profileDir=join(dir,'profile');
  const userDir=join(profileDir,'user');
  await mkdir(userDir,{recursive:true,mode:0o700});
  await writeFile(join(userDir,'registrymodifications.xcu'),buildLibreOfficeRegistryXcu(),{flag:'wx',mode:0o600});
  return pathToFileURL(profileDir).href;
}

export function buildLibreOfficeArgs(params:{profileUrl:string;outDir:string;inputFile:string}):string[] {
  return [
    '-env:UserInstallation='+params.profileUrl,
    '--headless',
    '--norestore',
    '--nofirststartwizard',
    '--nologo',
    '--nodefault',
    '--nolockcheck',
    '--convert-to',
    'pdf:writer_pdf_Export',
    '--outdir',
    params.outDir,
    params.inputFile,
  ];
}

async function render(dir:string, source:Buffer) {
  const file=join(dir,'source.docx');
  await writeFile(file,source,{flag:'wx',mode:0o600});
  const profileUrl=await seedLibreOfficeProfile(dir);
  const options={cwd:dir,timeout:90000,env:{HOME:dir,TMPDIR:dir,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}};
  const args=buildLibreOfficeArgs({profileUrl,outDir:dir,inputFile:file});
  await execute('/Applications/LibreOffice.app/Contents/MacOS/soffice',args,options);
  const pdf=join(dir,'source.pdf');
  await assertRegularFile(pdf);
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
  await assertRegularFile(path);
  const proof=await inspectExportedPdfFile(path);
  if(!hasAuthenticatedPopplerBrand(proof)||proof.pageCount!==1||proof.pagesText[0]!==expected) throw Error('WORD_PRINT_SPLIT_MISMATCH');
  return {name,page,sha256:sha256Hex(await readBounded({path,limit})),validationStatus:'structural-pdf-verified'};
}

// Every rendered page is a review candidate, never native composition evidence.
export async function wordPrint(input:unknown) {
  const spec=schema.parse(input);
  const safeOutputDir=await assertSafeOutputDirectory(spec.outputDirectory);
  const original=await readBounded({path:spec.path,limit:25*1024*1024});
  if(sha256Hex(original)!==spec.sourceSha256) throw Error('WORD_PRINT_SOURCE_CHANGED');
  const {bytes,audit}=await printSource(original);
  const root=await mkdtemp(join(safeOutputDir,'word-pages-'));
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
    for(const page of pages) {
      const src=join(dir,page.name);
      await assertRegularFile(src);
      await rename(src,join(root,page.name));
    }
    await writeFile(join(root,'manifest.json'),JSON.stringify(record),{flag:'wx',mode:0o600});
    return {root,...record};
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}
