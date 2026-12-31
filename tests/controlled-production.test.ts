import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import type {AddressInfo} from 'node:net';
import {createAppServer,listenLocalOnly} from '../server.ts';
import {startHostReadIpc} from '../src/server/mcp/host-read-ipc.ts';
import {createLeasedTestProjectRepository,releaseLeasedTestProjectRepository} from './helpers/project-repository.ts';
import {buildSyntheticDocxBuffer,buildSyntheticIdmlBuffer} from '../packages/fixtures/src/index.ts';
import {shareProof,revokeProof,requestProof} from '../src/server/production/proof-channel.ts';
import {PagePolicy} from '../src/server/production/pages.ts';
import {measuredPagePlan} from '../src/server/production/native-pages.ts';
import {rtfText} from '../src/server/production/editable-word.ts';
import type {VersionedIssuePlan} from '../packages/contracts/src/index.ts';

test('Untrusted RTF, Unicode and tab remain literal text',()=>{
  assert.equal(rtfText('İ\tş{\\field}😀'),'\\u304?\\tab \\u351?\\{\\\\field\\}\\u-10179?\\u-8704?');
});

test('Report reserved pages and repeated native labels without claiming printed folios',()=>{
  const plan={targetPageBudget:4,articles:[{position:1,estimatedPages:{min:1,max:1}}]} as VersionedIssuePlan;
  const policy=PagePolicy.parse({reservedPages:[2],fixedStarts:[{position:1,page:1}]});
  const proof={pdfSha256:'3'.repeat(64),pages:2,pageLabels:['I','I'],imagePageIndices:[1],
    articles:[{position:1,firstComposedPageIndex:1,lastComposedPageIndex:1,occupiedPageIndices:[1],unmeasuredFrameCount:0}]};
  const result=measuredPagePlan(plan,policy,proof);
  assert.equal(result.summary.printedFoliosVerified,false);
  assert.deepEqual(result.summary.conflictingImagePages,[2]);
  assert.ok(result.summary.issues.includes('REPEATED_PAGE_LABELS'));
  assert.ok(result.rows[0].findings.includes('PINNED_START_MOVED'));
  assert.ok(result.rows[0].findings.includes('RESERVED_PAGE_USED'));
  assert.throws(()=>measuredPagePlan(plan,policy,{...proof,imagePageIndices:[2]}),/PAGE_OUTSIDE_PROOF/);
});

test('Temporary editor proof access denies pages, other workspaces and revoked grants',async()=>{
  const selection={planId:'plan',compositionId:'composition',expectedVersion:1,derivativeSha256:'a'.repeat(64),
    offset:0,action:'summary' as const};
  let calls=0;
  const {grant}=await shareProof(process.cwd(),'editor',false,()=>true,async()=>({n:++calls}));
  try {
    assert.deepEqual((await requestProof(process.cwd(),grant,selection)).data,{n:1});
    await assert.rejects(requestProof(process.cwd(),grant,{...selection,action:'page',page:1}));
    await assert.rejects(requestProof(tmpdir(),grant,selection));
    assert.equal(calls,1);
  } finally {revokeProof('editor',grant);}
  await assert.rejects(requestProof(process.cwd(),grant,selection));
});

test('CLI issue produce via MCP queues one proposal and a retry preserves editor authority',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'fw-recipe-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repo=await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const {projectId}=repo.createProject({name:'Pilot',publicationTitle:'Demo'});
  const {file:word}=await repo.ingestBuffer(projectId,'story.docx',await buildSyntheticDocxBuffer('simple-article'),false);
  const {file:idml}=await repo.ingestBuffer(projectId,'template.idml',await buildSyntheticIdmlBuffer('two-stories-with-orphan'),false);
  const recipe={requestKey:randomUUID(),layout:{layoutFileId:idml.fileId,layoutSha256:idml.sha256},
    source:{kind:'new',projectId,issueTitle:'Pilot',issueNumber:'12',targetPageBudget:16,
      manuscripts:[{fileId:word.fileId,sourceSha256:word.sha256,section:'News'}]}};
  const app=await createAppServer({dataRoot:root,projectRepository:repo,agentProposalsEnabled:true});
  const listener=listenLocalOnly(app,0);
  await new Promise<void>(resolve=>listener.once('listening',resolve));
  const {port}=listener.address() as AddressInfo;
  const hostIpc=await startHostReadIpc({
    dataRoot:root,
    repository:repo,
    port,
    agentProposalsEnabled:true,
    proposalSessionToken:app.locals.proposalSessionToken as string,
  });
  t.after(async()=>{
    await hostIpc.close();
    await new Promise<void>(resolve=>listener.close(()=>resolve()));
    await releaseLeasedTestProjectRepository(repo);
  });
  async function run(){
    const child=spawn(process.execPath,['--import','tsx','tools/folioweave.ts','issue','produce','-'],{
      stdio:['pipe','pipe','pipe'],
      env:{...process.env,FOLIOWEAVE_DATA_DIR:root,FOLIOWEAVE_AGENT_PROPOSALS:'1'},
    });
    let stdout='';
    let stderr='';
    child.stdout.on('data',chunk=>{stdout+=String(chunk);});
    child.stderr.on('data',chunk=>{stderr+=String(chunk);});
    child.stdin.end(JSON.stringify({recipe}));
    const code=await new Promise<number|null>((resolve,reject)=>{
      child.once('error',reject);
      child.once('close',resolve);
    });
    assert.equal(code,0,stdout+stderr);
    return JSON.parse(stdout).data;
  }
  const first=await run();
  assert.equal(first.receipt.state,'pending');
  assert.equal(first.stage,'create_issue');
  assert.equal(first.publicationApproved,false);
  const again=await run();
  assert.equal(again.proposed,0);
  assert.equal(again.view.requestId,first.receipt.requestId);
  assert.equal(again.view.reason,'await-editor');
});

test('A valid DOCX with only an empty paragraph is blocked explicitly before composition',async()=>{
  const {default:JSZip}=await import('jszip');
  const {parseDocxBuffer}=await import('../packages/docx-core/src/index.ts');
  const {inspectManuscriptSource}=await import('../src/server/manuscript-readiness.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>');
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const article=await parseDocxBuffer(bytes,{fileName:'spacer.docx',articleId:'article-1',sourceFileId:'file-1'});
  const result=await inspectManuscriptSource('file-1',article.sourceSha256,article,bytes);
  assert.equal(result.status,'blocked');
  assert.deepEqual(result.issues.map(i=>i.code),['empty_manuscript']);
});

test('Reviewed Word paragraph marks stay separate from authored emphasis',async()=>{
  const {default:JSZip}=await import('jszip');
  const {parseDocxBuffer}=await import('../packages/docx-core/src/index.ts');
  const {compileArticleForComposition}=await import('../src/server/compiled-manuscript-composition.ts');
  const {reviewWordTransfer}=await import('../src/server/word-template-transfer.ts');
  async function fixture(mark:string){
    const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
    zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:rPr>'+mark+'</w:rPr></w:pPr><w:r><w:t>Şiir</w:t></w:r></w:p></w:body></w:document>');
    const bytes=await zip.generateAsync({type:'nodebuffer'});
    const article=await parseDocxBuffer(bytes,{fileName:'mark.docx',articleId:'article-1',sourceFileId:'file-1'});
    const c=await compileArticleForComposition({article,sourceDocxBytes:bytes});
    const block=c.compilation.ir.blocks[0];
    assert.ok(block.kind==='paragraph');
    assert.ok(!block.runs[0].formatting.bold);
    return reviewWordTransfer(article,bytes,c.compilation,c.lossReportDigest,null,true);
  }
  const review=await fixture('<w:b/><w:i w:val="0"/>');
  assert.ok(review.properties.includes('paragraph-mark/b/1'));
  assert.ok(review.properties.includes('paragraph-mark/i/0'));
  await assert.rejects(fixture('<w:b w:val="bad"/>'),/WORD_TEMPLATE_TRANSFER_REQUIRES_MANUAL_REVIEW/);
  await assert.rejects(fixture('<w:b><w:vanish/></w:b>'),/WORD_TEMPLATE_TRANSFER_REQUIRES_MANUAL_REVIEW/);
});

test('Word review holds repeated source identities and groups findings without exposing text', async () => {
  const {parseDocxBuffer}=await import('../packages/docx-core/src/index.ts');
  const {inspectManuscriptSource}=await import('../src/server/manuscript-readiness.ts');
  const {groupWordFindings}=await import('../src/server/production/word-findings.ts');
  const bytes=await buildSyntheticDocxBuffer('simple-article');
  const article=await parseDocxBuffer(bytes,{fileName:'a.docx',articleId:'a',sourceFileId:'f'});
  const repeated = article.segments.map((s) => ({...s,sourceBlockId:'block-1'}));
  assert.ok(repeated.length > 1);
  const report=await inspectManuscriptSource('f',article.sourceSha256,{...article,segments:repeated},bytes);
  assert.equal(report.status,'blocked');
  assert.deepEqual(groupWordFindings(report),[{group:'source',firstSourcePositions:[]}]);
});

test('a formatted spacer remains at its source position without shifting the next paragraph', async () => {
  const {default:JSZip}=await import('jszip');
  const {parseDocxBuffer}=await import('../packages/docx-core/src/index.ts');
  const {inspectManuscriptSource}=await import('../src/server/manuscript-readiness.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:spacing w:after="80"/></w:pPr></w:p><w:p><w:r><w:t xml:space="preserve">  İz  </w:t></w:r></w:p></w:body></w:document>');
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const article=await parseDocxBuffer(bytes,{fileName:'a.docx',articleId:'a',sourceFileId:'f'});
  assert.equal(article.segments[0].text,'  İz  ');
  const report=await inspectManuscriptSource('f',article.sourceSha256,article,bytes);
  assert.deepEqual(report.issues.find(i=>i.code==='blank_paragraph')?.firstSourcePositions,[1]);
  assert.ok(!report.issues.some(i=>i.code==='paragraph_alignment'));
});

test('Word headers, footers and bookmarks stay visible without shifting body positions', async () => {
  const {default:JSZip}=await import('jszip');
  const {parseDocxBuffer}=await import('../packages/docx-core/src/index.ts');
  const {inspectManuscriptSource}=await import('../src/server/manuscript-readiness.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  zip.file('word/document.xml',`<w:document xmlns:w="${ns}"><w:body><w:p><w:bookmarkStart w:id="1" w:name="Keep"/><w:bookmarkEnd w:id="1"/></w:p><w:p><w:r><w:t>Body</w:t></w:r></w:p></w:body></w:document>`);
  for (const [part,tag] of [['header1','hdr'],['footer1','ftr']]) {
    zip.file('word/'+part+'.xml',`<w:${tag} xmlns:w="${ns}"><w:p><w:r><w:t>Private ${tag}</w:t></w:r></w:p></w:${tag}>`);
  }
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const article=await parseDocxBuffer(bytes,{fileName:'a.docx',articleId:'a',sourceFileId:'f'});
  const report=await inspectManuscriptSource('f',article.sourceSha256,article,bytes);
  const codes=report.issues.map(i=>i.code);
  assert.equal(report.status,'blocked');
  assert.ok(codes.includes('header_text') && codes.includes('footer_text') && codes.includes('bookmark'));
  assert.ok(!codes.includes('paragraph_alignment'));
  assert.ok(!JSON.stringify(report).includes('Private'));
});
