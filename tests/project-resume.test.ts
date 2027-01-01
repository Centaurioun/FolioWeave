import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerIssueWorkflow } from '../src/server/mcp/issue-workflow.ts';
import { claimProposal, enqueueProposal, finishProposal } from '../src/server/agent-proposal-store.ts';
import type { ProjectRepository } from '../src/server/repository.ts';

const draft=()=>({version:1 as const,created:Date.now(),requestKey:randomUUID(),before:'a'.repeat(64),
  action:{kind:'create_project' as const,name:'Private label',publicationTitle:'Private journal'}});

test('next_issue_step resumes first creation across pending, uncertain and declined states',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'fw-resume-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const server=new McpServer({name:'test',version:'1'});
  registerIssueWorkflow(server,async()=>({listProjects:()=>[]} as unknown as ProjectRepository),
    {root,proposals:true,inbox:true});
  const client=new Client({name:'editor',version:'1'});
  const [a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async()=>{await client.close();await server.close();});
  async function next(){
    const result=await client.callTool({name:'next_issue_step',arguments:{}});
    const text=(result.content as {text:string}[])[0].text;
    assert.ok(!text.includes('Private'));
    return JSON.parse(text);
  }
  const unitFence = { mode: 'explicit-unfenced', reason: 'unit-test' } as const;
  assert.equal((await next()).step,'create-publication');
  const {requestId}=await enqueueProposal(root,draft(),unitFence);
  assert.equal((await next()).step,'await-editor');
  await claimProposal(root,requestId,'fixture','decline',unitFence);
  const interrupted=await next();
  assert.equal(interrupted.step,'reconcile-creation');
  assert.equal(interrupted.automaticRetry,false);
  await finishProposal(root,{requestId,state:'declined'},unitFence);
  assert.equal((await next()).step,'create-publication');
});

test('a full queue still resolves the same request key without appending another proposal',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'fw-queue-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const unitFence = { mode: 'explicit-unfenced', reason: 'unit-test' } as const;
  const first=draft();
  const receipt=await enqueueProposal(root,first,unitFence);
  for(let i=1;i<32;i++) await enqueueProposal(root,draft(),unitFence);
  assert.deepEqual(await enqueueProposal(root,first,unitFence),receipt);
  await assert.rejects(enqueueProposal(root,draft(),unitFence),/QUEUE_FULL/);
});
