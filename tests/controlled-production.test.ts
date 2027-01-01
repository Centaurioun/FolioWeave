import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync,mkdtempSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {createLeasedTestProjectRepository,releaseLeasedTestProjectRepository} from './helpers/project-repository.ts';
import {buildSyntheticDocxBuffer,buildSyntheticIdmlBuffer} from '../packages/fixtures/src/index.ts';
import {
  shareProof,
  revokeProof,
  requestProof,
  closeAllProofChannels,
  closeAllProofChannelsSync,
} from '../src/server/production/proof-channel.ts';
import {fingerprint} from '../src/server/agent-proposal-store.ts';
import {isProofGrantAuthorityValid} from '../r01/neon106/execution-authority-proof-routes.ts';
import {LocalPairing} from '../src/server/local-pairing.ts';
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
  const recipe=await (async()=>{
    try {
      await repo.ensureInitialized();
      const {projectId}=repo.createProject({name:'Pilot',publicationTitle:'Demo'});
      const {file:word}=await repo.ingestBuffer(projectId,'story.docx',await buildSyntheticDocxBuffer('simple-article'),false);
      const {file:idml}=await repo.ingestBuffer(projectId,'template.idml',await buildSyntheticIdmlBuffer('two-stories-with-orphan'),false);
      return {requestKey:randomUUID(),layout:{layoutFileId:idml.fileId,layoutSha256:idml.sha256},
        source:{kind:'new',projectId,issueTitle:'Pilot',issueNumber:'12',targetPageBudget:16,
          manuscripts:[{fileId:word.fileId,sourceSha256:word.sha256,section:'News'}]}};
    } finally {await releaseLeasedTestProjectRepository(repo);}
  })();
  function run(){
    const result=spawnSync(process.execPath,['--import','tsx','tools/folioweave.ts','issue','produce','-'],{
      input:JSON.stringify({recipe}),encoding:'utf8',timeout:20000,env:{...process.env,FOLIOWEAVE_DATA_DIR:root,FOLIOWEAVE_AGENT_PROPOSALS:'1'}});
    assert.equal(result.status,0,result.stdout+result.stderr);
    return JSON.parse(result.stdout).data;
  }
  const first=run();
  assert.equal(first.receipt.state,'pending');
  assert.equal(first.stage,'create_issue');
  assert.equal(first.publicationApproved,false);
  const again=run();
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

const proofSelection = {
  planId: 'plan',
  compositionId: 'composition',
  expectedVersion: 1,
  derivativeSha256: 'a'.repeat(64),
  offset: 0,
  action: 'summary' as const,
};

function proofFolderForGrant(grant: string): string {
  return '/tmp/fw-proof-' + fingerprint(grant).slice(0, 48);
}

test('closeAllProofChannels destroys active sockets, closes servers and removes /tmp/fw-proof-* directories', async (t) => {
  t.after(() => closeAllProofChannels());
  let enteredLoad!: () => void;
  const loadStarted = new Promise<void>((resolve) => { enteredLoad = resolve; });
  const neverResolves = new Promise<unknown>(() => {});
  const first = await shareProof(process.cwd(), 'editor-a', false, () => true, async () => {
    enteredLoad();
    return neverResolves;
  });
  const second = await shareProof(process.cwd(), 'editor-b', false, () => true, async () => ({ ok: true }));
  const firstDir = proofFolderForGrant(first.grant);
  const secondDir = proofFolderForGrant(second.grant);
  assert.equal(existsSync(firstDir), true);
  assert.equal(existsSync(secondDir), true);

  const inFlight = assert.rejects(requestProof(process.cwd(), first.grant, proofSelection));
  await loadStarted;
  await closeAllProofChannels();
  await inFlight;
  assert.equal(existsSync(firstDir), false);
  assert.equal(existsSync(secondDir), false);
  await assert.rejects(requestProof(process.cwd(), second.grant, proofSelection));
});

test('closeAllProofChannelsSync synchronously removes active proof socket directories without throwing', async (t) => {
  t.after(() => closeAllProofChannelsSync());
  const { grant } = await shareProof(process.cwd(), 'editor-sync', false, () => true, async () => ({ ok: true }));
  const folder = proofFolderForGrant(grant);
  assert.equal(existsSync(join(folder, 'p')), true);
  assert.doesNotThrow(() => closeAllProofChannelsSync());
  assert.equal(existsSync(folder), false);
  assert.doesNotThrow(() => closeAllProofChannelsSync());
  await assert.rejects(requestProof(process.cwd(), grant, proofSelection));
});

test('unbinding the project repository invalidates proof grant validity and rejects subsequent proof queries', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-proof-lease-')));
  t.after(async () => {
    await closeAllProofChannels();
    rmSync(root, { recursive: true, force: true });
  });
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const secret = 'test-secret-for-proof-lease-verification-0123456789';
  const pairing = new LocalPairing(secret);
  const paired = pairing.pair(secret);
  assert.ok(paired);
  const session = paired.sessionToken;
  const actorId = paired.identity.actorId;
  const plan = { planId: 'plan', expectedVersion: 1 };
  const fakeRepo = Object.assign(repo, {
    getIssuePlan: (id: string) => (id === 'plan' ? { version: 1 } : undefined),
  });
  const ctx = { readOnly: false, repository: fakeRepo, localPairing: pairing };
  const valid = () => isProofGrantAuthorityValid(ctx, session, actorId, plan);

  assert.equal(valid(), true);
  const { grant } = await shareProof(root, actorId, false, valid, async () => ({ ok: true }));
  assert.deepEqual((await requestProof(root, grant, proofSelection)).data, { ok: true });

  await releaseLeasedTestProjectRepository(repo);
  assert.equal(valid(), false);
  await assert.rejects(requestProof(root, grant, proofSelection));

  const readOnlyCtx = { readOnly: true, repository: fakeRepo, localPairing: pairing };
  assert.equal(isProofGrantAuthorityValid(readOnlyCtx, session, actorId, plan), true);
});

async function runShutdownProbe(mode: 'sigterm' | 'exit', root: string) {
  const script = `
    import { createServer } from 'node:http';
    import path from 'node:path';
    import { registerServerShutdown } from './server.ts';
    import { shareProof } from './src/server/production/proof-channel.ts';
    import { fingerprint } from './src/server/agent-proposal-store.ts';
    import { acquireProjectWriterLease, bindProjectRepository } from './src/server/writer-authority.ts';
    import { ProjectRepository } from './src/server/repository.ts';
    const root = process.env.FW_PROBE_ROOT;
    const lease = await acquireProjectWriterLease(root, { createRoot: true });
    const repo = new ProjectRepository(path.join(root, 'projects-v1'));
    bindProjectRepository(lease, repo);
    const listener = createServer();
    await new Promise((r) => listener.listen(0, '127.0.0.1', r));
    registerServerShutdown({
      app: { locals: {} },
      listener,
      spa: { close: async () => undefined },
      lease,
      cleanupTokenFile: () => undefined,
    });
    const { grant } = await shareProof(root, 'editor', false, () => true, async () => ({ ok: true }));
    process.stdout.write('/tmp/fw-proof-' + fingerprint(grant).slice(0, 48) + '\\n');
    if (process.env.FW_PROBE_MODE === 'exit') process.exit(0);
    setInterval(() => {}, 60_000);
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, FW_PROBE_ROOT: root, FW_PROBE_MODE: mode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const folder = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`probe timeout: ${stderr}`)), 10_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const line = stdout.split('\n')[0]?.trim();
      if (line?.startsWith('/tmp/fw-proof-')) { clearTimeout(timer); resolve(line); }
    });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`probe exited early: ${stderr}`)); });
  });
  if (mode === 'sigterm') child.kill('SIGTERM');
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { folder, exit, stderr };
}

test('registerServerShutdown closes active proof channels on SIGTERM and process exit', async (t) => {
  const sigtermRoot = realpathSync(mkdtempSync(join(tmpdir(), 'fw-shutdown-sigterm-')));
  const exitRoot = realpathSync(mkdtempSync(join(tmpdir(), 'fw-shutdown-exit-')));
  t.after(() => {
    rmSync(sigtermRoot, { recursive: true, force: true });
    rmSync(exitRoot, { recursive: true, force: true });
  });

  const sigtermRun = await runShutdownProbe('sigterm', sigtermRoot);
  assert.equal(sigtermRun.exit.signal, 'SIGTERM', sigtermRun.stderr);
  assert.equal(existsSync(sigtermRun.folder), false);

  const exitRun = await runShutdownProbe('exit', exitRoot);
  assert.equal(exitRun.exit.code, 0, exitRun.stderr);
  assert.equal(existsSync(exitRun.folder), false);
});
