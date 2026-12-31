import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { profileIdentity, requireCurrentProfile } from '../src/server/production/profile-identity.ts';
import { resolveTemplateChoices } from '../src/server/production/template-choice.ts';

function fixture() {
  const project = {projectId:'p',publicationTitle:'Journal',issnOrCode:'edition-A',isSampleData:false};
  const files = ['a','b','c'].map(fileId => ({ fileId, projectId:'p', kind:'idml', status:'parsed',
    sha256:createHash('sha256').update(fileId).digest('hex'), sizeBytes:1, isSampleData:false }));
  const buffers = new Map(files.map(f=>[f.fileId,Buffer.from(f.fileId)]));
  const dna = {activeEraId:'e', stateVersion:2, chainVerification:{valid:true}, eras:[],
    referenceSets:[{eraId:'e',hashes:files.slice(0,2).map(f=>f.sha256)}],rules:[],archetypes:[]};
  const repo = {
    getProjectOverview:()=>({project,files}),
    getDesignDnaProjection:()=>({eraFound:true,designDna:dna}),
    getFileBuffer:(id:string)=>buffers.get(id),
    getIdmlReport:(id:string)=>files.find(f=>f.fileId===id),
  } as unknown as Parameters<typeof profileIdentity>[0];
  const base = {projectId:'p',publicationId:'pub'};
  const selection = profileIdentity(repo,base,'e',2);
  const plan = {...base,publicationTemplate:{eraId:'e',designVersion:2,layoutFileId:'a',
    layoutSha256:files[0].sha256,selectionDigest:'a'.repeat(64),referenceHashes:selection.hashes,profileDigest:selection.digest}};
  return {repo,project,files,buffers,dna,plan};
}

test('a persisted profile is held after changes to either reference, publication or reviewed era',()=>{
  for (const change of [
    (f:ReturnType<typeof fixture>)=>{f.buffers.set('b',Buffer.from('x'));},
    (f:ReturnType<typeof fixture>)=>{f.project.issnOrCode='edition-B';},
    (f:ReturnType<typeof fixture>)=>{f.plan.publicationId='another';},
    (f:ReturnType<typeof fixture>)=>{f.dna.stateVersion++;},
    (f:ReturnType<typeof fixture>)=>{f.dna.chainVerification.valid=false;},
    (f:ReturnType<typeof fixture>)=>{f.dna.referenceSets[0].hashes[1]=f.files[2].sha256;},
    (f:ReturnType<typeof fixture>)=>{f.dna.referenceSets[0].hashes.fill(f.files[0].sha256);},
    (f:ReturnType<typeof fixture>)=>{f.plan.publicationTemplate.profileDigest='';},
  ]) {
    const f=fixture();
    requireCurrentProfile(f.repo,f.plan);
    change(f);
    assert.throws(()=>requireCurrentProfile(f.repo,f.plan),/PROFILE|REFERENCE/);
  }
});

test('equal scores and shared targets are held independently of editorial order',()=>{
  const option=(storyId:string,score=0.8,confidence=0.9)=>({storyId,score,confidence});
  const row=(position:number,...options:ReturnType<typeof option>[])=>({position,options,protectedItem:false,roleReview:false});
  const rows=[row(1,option('x'),option('y')),row(2,option('x')),row(3,option('z'),option('w',0.4)),
    row(4,option('a',1,0.3)),{...row(5,option('z')),protectedItem:true},{...row(6,option('z')),roleReview:true}];
  const result=resolveTemplateChoices(rows);
  assert.deepEqual(result,resolveTemplateChoices([...rows].reverse()).reverse());
  assert.deepEqual(result.map(r=>r.reason),['equal-score','story-conflict','unique','no-eligible-story','preserved','role-review']);
  assert.deepEqual(result.flatMap(r=>r.match?[r.match.storyId]:[]),['z']);
});
