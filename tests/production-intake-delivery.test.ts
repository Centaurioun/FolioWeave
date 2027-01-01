import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, realpath, symlink, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerInbox } from '../src/server/mcp/inbox.ts';
import { readInboxSelection } from '../src/server/agent-inbox-source.ts';
import { printedFolios } from '../src/server/production/printed-folios.ts';
import { readNativeDelivery } from '../src/server/native-issue-delivery.ts';

const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const temp = async () => realpath(await mkdtemp(join(tmpdir(), 'fw-issue-')));

test('MCP inbox separates identical basenames and rejects replaced parents', async (t) => {
  const root = await temp();
  const workspace = root + '-workspace';
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ['a', 'b']) {
    await mkdir(join(root, folder), { mode: 0o700 });
    await writeFile(join(root, folder, 'İz.docx'), folder);
  }
  await writeFile(join(root, 'a', 'İz.png'), 'image');
  await symlink(join(root, 'a'), join(root, 'alias'));
  const query = await connectInbox(t, root, workspace);
  const preview = await query('preview_inbox', {});
  assert.equal(preview.total, 3);
  assert.equal(preview.rejected, 1);
  type Row = { kind: string; reference: string; folderRef: string };
  const rows: Row[] = preview.items;
  const image = rows.find((r) => r.kind === 'png')!;
  const docs = rows.filter((r) => r.kind === 'docx');
  const doc = docs.find((r) => r.folderRef === image.folderRef)!;
  const suggestion = await query('suggest_inbox_images', {
    snapshot: preview.snapshot,
    images: [image.reference],
    manuscripts: docs.map((r) => r.reference),
  });
  assert.equal(suggestion.items[0].manuscript, doc.reference);
  const read = () => readInboxSelection(root, workspace, 'İz.docx', doc.reference, ['a']);
  assert.equal((await read()).sha256, digest('a'));
  await rename(join(root, 'a'), join(root, 'old'));
  await mkdir(join(root, 'a'));
  await rename(join(root, 'old', 'İz.docx'), join(root, 'a', 'İz.docx'));
  await assert.rejects(read);
  await assert.rejects(readInboxSelection(root, workspace, 'İz.docx', doc.reference, ['..']));
});

test('caller observations require matching proof and measured article starts', () => {
  const proof = {
    pages: 2,
    pdfSha256: digest('pdf'),
    pageLabels: ['i', '1'],
    imagePageIndices: [],
    articles: [{ position: 1, firstComposedPageIndex: 1, lastComposedPageIndex: 1, unmeasuredFrameCount: 0 }],
  };
  const input = {
    pdfSha256: proof.pdfSha256,
    observations: [{ physicalPage: 2, printedObservation: '2', expectedHidden: false }],
    contents: [{ position: 1, label: '1' }],
  };
  const report = printedFolios(proof, input);
  assert.equal(report.summary.unverifiedPageCount, 1);
  assert.ok(report.findings.some((f) => f.code === 'TOC_PRINTED_MISMATCH' && f.physicalPage === 2));
  assert.throws(() => printedFolios(proof, { ...input, pdfSha256: digest('other') }), /STALE_PROOF/);
});

test('synthetic signed delivery rehashes extracted files and refuses changed artifacts', async (t) => {
  const root = await temp();
  t.after(() => rm(root, { recursive: true, force: true }));
  const runId = 'r59-' + digest('run'),
    jobId = randomUUID(),
    composed = digest('layout'),
    key = randomUUID();
  const dir = join(root, '.local', 'artifacts', 'publishing', runId);
  await mkdir(join(dir, 'Links'), { recursive: true });
  const doc = join(dir, 'derivative-' + runId + '.indd');
  await writeFile(doc, 'doc');
  await writeFile(join(dir, 'proof-' + runId + '.pdf'), 'pdf');
  const image = join(dir, 'Links', 'fw-' + digest('png') + '.png');
  await writeFile(image, 'png');
  const mtimeMs = 1700000000000;
  await utimes(image,new Date(mtimeMs),new Date(mtimeMs));
  const body = JSON.stringify({
    runId,
    jobId,
    composed,
    pages: 1,
    graphicReview: null,
    linkRepairs: {restored:1,datesReset:0},
    indd: { sha256: digest('doc'), sizeBytes: 3 },
    pdf: { sha256: digest('pdf'), sizeBytes: 3 },
    images: [{ mtimeMs, sha256: digest('png'), pageIndex: 0, frameRef: digest('frame'), ext: 'png', fit: 'contain' }],
    articles: [
      {
        position: 1,
        frameCount: 1,
        emptyFrameCount: 0,
        unmeasuredFrameCount: 0,
        firstComposedPageIndex: 0,
        lastComposedPageIndex: 0,
        singleLineFramePageIndices: [],
      },
    ],
  });
  const mac = createHmac('sha256', key).update('folioweave-native-delivery-v1\0').update(body).digest('hex');
  await writeFile(join(dir, 'editor-delivery-v1.json'), JSON.stringify({ body, mac }));
  const pack = () => readNativeDelivery(root, key, runId, jobId, composed, 'package');
  const output = await pack();
  assert.ok('verifiedEntries' in output && output.verifiedEntries === 4);
  const {proofReview}=await import('../src/server/production/proof-review.ts');
  assert.equal(output.receipt.linkRepairs?.restored,1);
  assert.ok(proofReview(output.receipt,0,300).items.some(f=>f.code==='STAGED_LINKS_RESTORED' && f.count===1));
  const {restoreDownloadedDelivery}=await import('../src/server/native-issue-delivery.ts');
  const archive = join(root,'issue.zip');
  assert.ok(output.file);
  await writeFile(archive,output.file.bytes);
  await assert.rejects(restoreDownloadedDelivery(archive,digest('changed')),/BYTES_CHANGED/);
  const restored = await restoreDownloadedDelivery(archive,output.file.sha256);
  t.after(()=>rm(restored.root,{recursive:true,force:true}));
  assert.equal(restored.datedLinks,1);
  assert.equal(restored.requiresNativeReopen,true);
  const original = JSON.parse(body);
  const duplicate = { ...original.images[0], frameRef: digest('other-frame') };
  async function signDuplicate(time: number) {
    const body = JSON.stringify({...original, images:[...original.images, {...duplicate,mtimeMs:time}]});
    const mac = createHmac('sha256', key).update('folioweave-native-delivery-v1\0').update(body).digest('hex');
    await writeFile(join(dir,'editor-delivery-v1.json'),JSON.stringify({body,mac}));
  }
  await signDuplicate(mtimeMs + 1000);
  await assert.rejects(pack,/LINK_DATE_CHANGED/);
  await signDuplicate(mtimeMs);
  const shared = await pack();
  assert.ok('verifiedEntries' in shared && shared.verifiedEntries === 4 && shared.file);
  const JSZip = (await import('jszip')).default;
  await writeFile(archive,shared.file.bytes);
  const secondRoot = await restoreDownloadedDelivery(archive,shared.file.sha256);
  t.after(()=>rm(secondRoot.root,{recursive:true,force:true}));
  assert.notEqual(secondRoot.root,restored.root);
  assert.equal(secondRoot.datedLinks,1);
  const zip = await JSZip.loadAsync(shared.file.bytes);
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  for (const change of [
    {images:[{...duplicate,mtimeMs:mtimeMs+1000},original.images[0]]},
    {printReady:true}, {relocationVerified:true}, {requiresEditorialApproval:false},
  ]) {
    zip.file('manifest.json',JSON.stringify({...manifest,...change}));
    const bytes = await zip.generateAsync({type:'nodebuffer'});
    await writeFile(archive,bytes);
    await assert.rejects(restoreDownloadedDelivery(archive,createHash('sha256').update(bytes).digest('hex')));
  }
  await utimes(image,new Date(),new Date());
  await assert.rejects(pack,/LINK_DATE_CHANGED/);
  await utimes(image,new Date(mtimeMs),new Date(mtimeMs));
  await writeFile(doc, 'bad');
  await assert.rejects(pack);
});

import { diagnoseLink } from '../src/server/production/link-evidence.ts';

test('native state, actual root, dates and inventory are independent', () => {
  const expected = { sha256: digest('asset'), mtimeMs: 1000 };
  const file = { ...expected, name: 'a.jpg' };
  const native = { status: 'NORMAL', inside: true, name: file.name } as const;
  assert.deepEqual(diagnoseLink(expected,[file],native), []);
  assert.deepEqual(diagnoseLink(expected,[file],{...native, inside:false}), ['outside']);
  assert.deepEqual(diagnoseLink(expected,[{...file,mtimeMs:2000}],{...native,status:'LINK_OUT_OF_DATE'}), ['date','stale']);
  assert.deepEqual(diagnoseLink(expected,[],{...native,status:'LINK_MISSING'}), ['missing','offline']);
  assert.deepEqual(diagnoseLink(expected,[file,{...file,name:'b.jpg'}],native), ['ambiguous']);
  assert.deepEqual(diagnoseLink(expected,[file]), ['unmeasured']);
  assert.deepEqual(diagnoseLink(expected,[{...file,sha256:digest('other')}],native), ['changed']);
});

test('restore verifies an independent inventory before dates and refuses changed, missing and ambiguous entries', async t => {
  const {restoreDelivery} = await import('../src/server/production/restore-delivery.ts');
  const {default:JSZip} = await import('jszip');
  const {stat} = await import('node:fs/promises');
  const row = {name:'Links/file.png',sha256:digest('a'),sizeBytes:1,mtimeMs:1700000001123};
  const zip = new JSZip().file(row.name,'a',{createFolders:false});
  const data = await zip.generateAsync({type:'nodebuffer'});
  const roots = new Set();
  for (let i=0;i<2;i++) {
    const restored = await restoreDelivery(data,[row]);
    t.after(()=>rm(restored.root,{recursive:true,force:true}));
    roots.add(restored.root);
    assert.equal(restored.relocationVerified,false);
    assert.equal(Math.round((await stat(join(restored.root,row.name))).mtimeMs),row.mtimeMs);
  }
  assert.equal(roots.size,2);
  await assert.rejects(restoreDelivery(data,[{...row,mtimeMs:0}]), /INVALID_LINK_DATE/);
  await assert.rejects(restoreDelivery(data,[{...row,sha256:digest('b')}]), /INVENTORY/);
  await assert.rejects(restoreDelivery(data,[row,{...row,name:'Links/B.png'}]), /INVENTORY/);
  await assert.rejects(restoreDelivery(data,[row,{...row,name:'Links/FILE.png'}]), /NAMES/);
  await assert.rejects(restoreDelivery(data.subarray(0,-1),[row]));
});

test('approved staging uses a fresh ZIP-compatible copy and retries idempotently',async t=>{
  const {stageImages,imageName,ImageInstruction}=await import('../packages/native-bridge/src/issue-images.ts');
  const root=await temp();
  t.after(()=>rm(root,{recursive:true,force:true}));
  const row=ImageInstruction.parse({frameRef:digest('frame'),sha256:digest('image'),ext:'jpg',fit:'cover',pageIndex:0,originalName:'file.jpg',rect:[0,0,4,4]});
  const images={instructions:[row,row],assets:new Map([[row.sha256,Buffer.from('image')]])};
  await stageImages(root,images);
  const {stat}=await import('node:fs/promises');
  const file=join(root,'Links',imageName(row));
  const firstStat=await stat(file);
  assert.equal(firstStat.mtimeMs%2000,0);
  assert.equal(firstStat.mode&0o777,0o400);
  await stageImages(root,images);
  const secondStat=await stat(file);
  assert.equal(secondStat.ino,firstStat.ino);
  assert.equal(secondStat.mtimeMs%2000,0);
});

test('host measurements distinguish external NORMAL links and mixed font use without returning paths',async()=>{
  const {readFile}=await import('node:fs/promises');
  const {runInNewContext}=await import('node:vm');
  const source=await readFile(new URL('../tools/native-inspector/extendscript/folioweave-host-runtime.jsx',import.meta.url),'utf8');
  const start=source.indexOf('function measureLinkRoots(');
  const end=source.indexOf('function handleInspectComposedDocument(',start);
  assert.ok(start>0 && end>start);
  const host=runInNewContext(source.slice(start,end)+';({measureLinkRoots,measureFontUse})',{
    LinkStatus:{LINK_EMBEDDED:'embedded'},
    File:class {parent;exists;constructor(path:string){this.parent={fsName:path.slice(0,path.lastIndexOf('/'))};this.exists=!path.endsWith('missing');}},
    Folder:class {fsName;constructor(path:string){this.fsName=path;}},
    readCollection:(rows:unknown[])=>rows,
  });
  const doc='/copy/file.indd';
  const links=['/old/Links/a','/copy/Links/a','/copy/Links/missing'].map(filePath=>({filePath,status:'NORMAL'}));
  const roots=host.measureLinkRoots([...links,{status:'embedded'}],doc);
  assert.deepEqual({...roots},{inside:1,outside:1,unresolved:1});
  const fonts=[{postScriptName:'Test',status:'missing-or-uninstalled'}];
  const textStyleRanges=[1,0].map(status=>({appliedFont:{status,postScriptName:'Test',location:'/copy/Document fonts/font.otf'}}));
  host.measureFontUse([{textStyleRanges}],fonts,1,doc,{});
  assert.deepEqual(JSON.parse(JSON.stringify(fonts))[0].rangeUse,{installed:1,documentLocal:1,unavailable:1});
  assert.equal(fonts[0].status,'missing-or-uninstalled');
});

async function connectInbox(t: test.TestContext, root: string, workspace: string) {
  const server = new McpServer({ name: 'inbox', version: '1' });
  await registerInbox(server, root, workspace);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  async function query(name: string, args: Record<string, unknown>) {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response.content));
    return JSON.parse((response.content as { text: string }[])[0].text);
  }
  return query;
}

test('IDML dependency inventory rejects stale snapshots and never infers byte identity', async t => {
  const root = await temp();
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root,'layout.idml'),await buildSyntheticIdmlBuffer('minimal-valid'));
  const query = await connectInbox(t,root,root+'-workspace');
  async function inspect() {
    const page = await query('preview_inbox',{});
    const reference = page.items.find((r:{kind:string}) => r.kind==='idml').reference;
    const args = {reference,snapshot:page.snapshot};
    const result = await query('inspect_inbox_links',args);
    assert.equal(result.summary.bytesMatched,false);
    assert.equal(result.summary.nativeVerified,false);
    assert.equal(result.summary.automaticRelink,false);
    assert.doesNotMatch(JSON.stringify(result),/FolioWeaveSynthetic|kent_hafizasi/);
    return {args,...result.items[0]};
  }
  const missing = await inspect();
  assert.equal(missing.state,'missing-candidate');
  const name = 'kent_hafizasi_portre.tif';
  await writeFile(join(root,name),'different');
  await assert.rejects(query('inspect_inbox_links',missing.args),/INBOX_CHANGED/);
  assert.equal((await inspect()).state,'outside-links');
  await mkdir(join(root,'Links'));
  await writeFile(join(root,'Links',name),'test');
  const ambiguous = await inspect();
  assert.equal(ambiguous.state,'ambiguous-name');
  assert.equal(ambiguous.candidateRef,null);
  await rm(join(root,name));
  const candidate = await inspect();
  assert.equal(candidate.state,'candidate');
  assert.equal(candidate.frameRef,missing.frameRef);
  assert.match(candidate.candidateRef,/^[a-f0-9]{64}$/);
  const measure = async (args:object) =>
    (await query('inspect_inbox_links',{...args,measure:true})).measurements[0].identity;
  const initial = await measure(candidate.args);
  assert.equal(initial.sha256,digest('test'));
  await assert.rejects(readInboxSelection(root,root+'-workspace',name,candidate.candidateRef,['Links']));
  const file = join(root,'Links',name);
  await utimes(file,1000,1000);
  await assert.rejects(measure(candidate.args),/INBOX_CHANGED/);
  async function compare(frameRef = candidate.frameRef) {
    const {args} = await inspect();
    const baseline = [{frameRef,sha256:initial.sha256,mtimeNs:initial.mtimeNs}];
    return (await query('inspect_inbox_links',{...args,baseline})).comparisons[0].state;
  }
  await assert.rejects(compare('0'.repeat(64)),/INVALID_LINK_BASELINE/);
  assert.equal(await compare(),'date-only');
  const touched = await measure((await inspect()).args);
  assert.equal(initial.sha256,touched.sha256);
  assert.notEqual(initial.mtimeNs,touched.mtimeNs);
  await writeFile(file,'swap');
  await utimes(file,1000,1000);
  const replaced = await measure((await inspect()).args);
  assert.equal(replaced.mtimeNs,touched.mtimeNs);
  assert.notEqual(replaced.sha256,touched.sha256);
  assert.equal(await compare(),'content-changed');
});

test('MCP template preview explains holds without exposing source content or granting transfer',async t=>{
  const root = await temp();
  t.after(()=>rm(root,{recursive:true,force:true}));
  const JSZip = (await import('jszip')).default;
  const {buildSyntheticDocxBuffer} = await import('../packages/fixtures/src/index.ts');
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  for (const [label,props] of [['plain',''],['held','<w:bCs/>'],['direction','<w:rtl w:val="1"/>'],['section','']]) {
    zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p>${label==='section'?'<w:pPr><w:sectPr><w:cols w:num="2"/></w:sectPr></w:pPr>':''}<w:r><w:rPr>${props}</w:rPr><w:t>Gizli kaynak</w:t></w:r></w:p></w:body></w:document>`);
    await writeFile(join(root,label+'.docx'),await zip.generateAsync({type:'nodebuffer'}));
  }
  const query = await connectInbox(t,root,root+'-workspace');
  const page = await query('preview_inbox',{});
  assert.equal(page.items.length,4);
  for (const row of page.items) {
    const result = await query('inspect_inbox_manuscript',{reference:row.reference,snapshot:page.snapshot});
    assert.doesNotMatch(JSON.stringify(result),/Gizli kaynak|word\/document|w:bCs/);
    const preview = result.templatePreview;
    assert.equal(preview.approved,false);
    const reason = new Map([['held.docx','complex_script_format'],['direction.docx','text_direction'],
      ['section.docx','section_layout']]).get(row.untrustedLabel);
    if (reason) {
      assert.equal(preview.state,'held');
      assert.equal(preview.reason,reason);
      assert.match(preview.nextAction,/inceleyin/);
    } else assert.equal(preview.state,'preview-only');
  }
});

test('Word page preserves duplicates and malformed neighbours and rejects a stale second page',async t=>{
  const root = await temp();
  t.after(()=>rm(root,{recursive:true,force:true}));
  const {buildSyntheticDocxBuffer}=await import('../packages/fixtures/src/index.ts');
  const bytes=await buildSyntheticDocxBuffer('simple-article');
  for(let i=0;i<8;i++) await writeFile(join(root,i+'.docx'),bytes);
  await writeFile(join(root,'broken.docx'),'invalid archive');
  const query=await connectInbox(t,root,root+'-workspace');
  const {snapshot}=await query('preview_inbox',{});
  const page=(offset:number)=>query('review_inbox_manuscripts',{snapshot,offset});
  const first=await page(0);
  assert.equal(first.total,9);
  assert.equal(first.nextOffset,8);
  const last=await page(first.nextOffset);
  assert.equal(last.nextOffset,null);
  const items=[...first.items,...last.items];
  assert.equal(new Set(items.map(i=>i.reference)).size,9);
  assert.equal(items.filter(i=>i.status==='unavailable').length,1);
  assert.equal(items.filter(i=>i.sha256===createHash('sha256').update(bytes).digest('hex')).length,8);
  await writeFile(join(root,'new.docx'),bytes);
  await assert.rejects(page(8),/INBOX_CHANGED/);
});

test('reference recovery binds two independent hashes and refuses unsafe or changed siblings',async t=>{
  const {restoreReferenceCopy}=await import('../src/server/production/restore-reference.ts');
  const {default:JSZip}=await import('jszip');
  const root=await temp();
  t.after(()=>rm(root,{recursive:true,force:true}));
  const referenceRoot=join(root,'baseline');
  const links=join(referenceRoot,'Links');
  await mkdir(links,{recursive:true,mode:0o700});
  const zip=new JSZip();
  const expected=[];
  for (const name of ['test.indd','proof.pdf','Links/art.psd','Links/vector.ai','Links/page.pdf']) {
    const content='synthetic inventory only '+name;
    await writeFile(join(referenceRoot,name),content);
    zip.file(name,content,{createFolders:false});
    expected.push({name,sizeBytes:content.length,sha256:digest(content)});
  }
  const manifest=JSON.stringify({printReady:false,fontsIncluded:false,expected});
  const manifestFile=join(referenceRoot,'manifest.json');
  await writeFile(manifestFile,manifest);
  zip.file('manifest.json',manifest);
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const path=join(root,'package.zip');
  await writeFile(path,bytes);
  const request={path,sha256:createHash('sha256').update(bytes).digest('hex'),referenceRoot,manifestSha256:digest(manifest)};
  const result=await restoreReferenceCopy(request);
  t.after(()=>rm(result.root,{recursive:true,force:true}));
  assert.equal(result.verifiedEntries,6);
  assert.equal(result.datedLinks,3);
  assert.equal(result.nativeVerified,false);
  assert.equal(result.relocationVerified,false);
  assert.equal(result.printReady,false);
  await assert.rejects(restoreReferenceCopy({...request,manifestSha256:digest('wrong')}),/MANIFEST_CHANGED/);
  await assert.rejects(restoreReferenceCopy({...request,sha256:digest('wrong')}),/BYTES_CHANGED/);
  await writeFile(path,bytes.subarray(0,-1));
  await assert.rejects(restoreReferenceCopy(request),/BYTES_CHANGED/);
  await writeFile(path,bytes);
  await rename(links,join(root,'moved'));
  await symlink(join(root,'moved'),links);
  await assert.rejects(restoreReferenceCopy(request),/INVALID_REFERENCE_ROOT/);
  await rm(links);
  await rename(join(root,'moved'),links);
  await writeFile(join(links,'art.psd'),'changed');
  await assert.rejects(restoreReferenceCopy(request),/NATIVE_ARTIFACT_CHANGED/);
  const invalid=manifest.replace('Links/art.psd','Links/../art.psd');
  await writeFile(manifestFile,invalid);
  await assert.rejects(restoreReferenceCopy({...request,manifestSha256:digest(invalid)}));
});

test('reference intake keeps competing editions, reserved hashes and copies separate without INDD import', async t=>{
  const root=await temp();
  const workspace=root+'-workspace';
  t.after(()=>rm(root,{recursive:true,force:true}));
  const spec = [
    [86,'same'],[86,'same'],[87,'other'],[88,'draft'],[88,'final'],
    [89,'reserved'],[90,'reserved'],[91,'cross'],[92,'cross'],
  ] as const;
  for (const [i,[,value]] of spec.entries()) await writeFile(join(root,i+'.indd'),value);
  const query=await connectInbox(t,root,workspace);
  const {snapshot,items}=await query('preview_inbox',{});
  const candidates=spec.map(([issue],i)=>({issue,reference:items.find((r:{untrustedLabel:string})=>r.untrustedLabel===i+'.indd').reference}));
  const args={snapshot,candidates,reservedIssues:[89]};
  const reply=await query('review_inbox_references',args);
  assert.equal(reply.approved,false);
  assert.equal(reply.nativeOpened,false);
  assert.equal(reply.distinctFiles,6);
  assert.equal(reply.items[0].copies,2);
  assert.deepEqual(reply.items.map((row:{state:string})=>row.state),[
    'requires-idml-export','requires-idml-export','requires-idml-export','edition-review','edition-review',
    'reserved','reserved','shared-across-issues','shared-across-issues',
  ]);
  assert.doesNotMatch(JSON.stringify(reply),/0\.indd/);
  assert.equal(reply.selectionDigest,(await query('review_inbox_references',args)).selectionDigest);
  await assert.rejects(readInboxSelection(root,workspace,'0.indd',candidates[0].reference));
  await assert.rejects(query('review_inbox_references',{...args,candidates:[candidates[0],candidates[0]]}));
  await writeFile(join(root,'0.indd'),'edit');
  await assert.rejects(query('review_inbox_references',args),/INBOX_CHANGED/);
});

test('Word holds expose bounded occurrence counts and positions without manuscript fragments', async t => {
  const root = await temp();
  t.after(() => rm(root, {recursive:true, force:true}));
  const JSZip = (await import('jszip')).default;
  const {buildSyntheticDocxBuffer} = await import('../packages/fixtures/src/index.ts');
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  const paragraph = '<w:p><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>Gizli kaynak</w:t></w:r></w:p>';
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + paragraph.repeat(7) + '</w:body></w:document>');
  await writeFile(join(root,'hold.docx'),await zip.generateAsync({type:'nodebuffer'}));
  const query = await connectInbox(t,root,root+'-workspace');
  const {snapshot, items} = await query('preview_inbox',{});
  const summary = await query('review_inbox_manuscripts',{snapshot});
  assert.equal(summary.items[0].preview.structureCount,1);
  assert.equal(summary.items[0].preview.structure,undefined);
  const args = {snapshot,reference:items[0].reference};
  const detail = await query('inspect_inbox_manuscript',args);
  assert.doesNotMatch(JSON.stringify(detail),/Gizli kaynak/);
  assert.deepEqual(detail.templatePreview.structure,{total:1,nextOffset:null,items:[
    {kind:'superscript',part:'body',count:7,firstSourcePositions:[1,2,3,4,5]},
  ]});
  const end = await query('inspect_inbox_manuscript',{...args,findingOffset:1});
  assert.deepEqual(end.templatePreview.structure.items,[]);
  assert.equal(end.templatePreview.state,'held');
  assert.equal(end.templatePreview.approved,false);
});

test('read-only rehearsal preserves duplicates, source order and holds across pages',async t=>{
  const root=await temp();
  t.after(()=>rm(root,{recursive:true,force:true}));
  const {buildSyntheticDocxBuffer}=await import('../packages/fixtures/src/index.ts');
  const bytes=await buildSyntheticDocxBuffer('simple-article');
  for(let i=0;i<9;i++) await writeFile(join(root,i+'.docx'),bytes);
  await writeFile(join(root,'draft.idml'),await buildSyntheticIdmlBuffer('minimal-valid'));
  const query=await connectInbox(t,root,root+'-workspace');
  const {items,snapshot}=await query('preview_inbox',{});
  const layout=items.find((i:any)=>i.kind==='idml').reference;
  const manuscripts=items.filter((i:any)=>i.kind==='docx').map((i:any)=>i.reference).reverse();
  const args={layout,manuscripts,snapshot};
  const run=(options:object)=>query('rehearse_inbox_issue',{...args,...options});
  const first=await run({});
  assert.equal(first.imported,false);
  assert.equal(first.nativeVerified,false);
  assert.equal(first.duplicateCopies,8);
  assert.equal(first.nextOffset,8);
  const second=await run({offset:8,expectedDigest:first.digest});
  assert.deepEqual([...first.items,...second.items].map(i=>i.reference),manuscripts);
  assert.equal(second.nextOffset,null);
  await assert.rejects(run({offset:8,expectedDigest:first.digest,manuscripts:[...manuscripts].reverse()}),/RESTART_PAGINATION/);
  await writeFile(join(root,'0.docx'),'changed');
  await assert.rejects(run({}),/INBOX_CHANGED/);
});
