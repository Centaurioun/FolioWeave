import { z } from 'zod';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { setTimeout as delay } from 'node:timers/promises';
import { RunSelection } from '../src/server/production/run.ts';

const controlled = RunSelection.extend({
  waitSeconds:z.number().int().min(0).max(900).default(0),
  maxProposals:z.number().int().min(1).max(4).default(4),
});
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const state = RunSelection.extend({
  readyToPropose:z.boolean(),publicationApproved:z.literal(false),reason:z.string().optional(),
  stage:z.enum(['create_issue','bind_stories','plan_images','compose_idml']).optional(),
  expectedDigest:hash.optional(),requestId:hash.optional(),
}).passthrough();

async function invoke(client:Client,name:string,args:Record<string,unknown>) {
  const reply = await client.callTool({name,arguments:args});
  const content = reply.content;
  if (!Array.isArray(content) || content.length!==1 || content[0].type!=='text') throw new Error('INVALID_RUN_REPLY');
  const body:unknown = JSON.parse(content[0].text);
  if (reply.isError) throw new Error(typeof body==='string'?body:'RESUME_BEFORE_RETRY');
  return body;
}

// A paired editor remains the only writer. On timeout the proposal stays pending.
export async function controlledIssue(client:Client,input:unknown) {
  const parsed = controlled.safeParse(input);
  if (!parsed.success) throw new Error('EXPECTED_RUN_SELECTION_AND_OPTIONAL_WAIT');
  const {waitSeconds,maxProposals,...selection} = parsed.data;
  const until = Date.now()+1000*waitSeconds;
  const sent = new Set<string>();
  let lastRequest:string|undefined;
  let interval=1500;
  for (;;) {
    const view = state.parse(await invoke(client,'resume_issue_run',selection));
    if (view.runRef!==selection.runRef || view.projectId!==selection.projectId) throw new Error('RUN_SELECTION_CHANGED');
    const result = {view,proposed:sent.size};
    if (!view.readyToPropose) {
      if (view.reason!=='await-editor' || !view.stage || !view.requestId || Date.now()>=until) return result;
      if (lastRequest!==view.requestId) {
        lastRequest=view.requestId;
        process.stderr.write(JSON.stringify({stage:view.stage,requestId:view.requestId,waitingForEditor:true})+'\n');
      }
      await delay(Math.min(interval,Math.max(0,until-Date.now())));
      interval=Math.min(10000,interval+1500);
      continue;
    }
    if (!view.stage || !view.expectedDigest || view.requiresPairedEditor!==true) throw new Error('REVIEW_STEP_REQUIRED');
    if (sent.has(view.stage) || sent.size>=maxProposals || (waitSeconds && Date.now()>=until)) return result;
    sent.add(view.stage);
    interval=1500;
    const receipt = z.object({requestId:hash,state:z.string()}).passthrough().parse(
      await invoke(client,'advance_issue_run',{...selection,expectedDigest:view.expectedDigest}));
    if (receipt.state!=='pending' || !waitSeconds) return {...selection,stage:view.stage,receipt,
      proposed:sent.size,publicationApproved:false,next:'resume_issue_run'};
  }
}

export async function produceIssue(client:Client,name:string,input:unknown) {
  const {recipe,waitSeconds,maxProposals}=controlled.pick({waitSeconds:true,maxProposals:true})
    .extend({recipe:z.record(z.string(),z.unknown())}).strict().parse(input);
  if (name!=='start_issue_run' && name!=='start_imported_issue') throw new Error('INVALID_START_TOOL');
  const selection=RunSelection.strip().parse(await invoke(client,name,recipe));
  const expected=name==='start_imported_issue'?recipe.projectId:
    z.object({projectId:z.string()}).parse(recipe.source).projectId;
  if (selection.projectId!==expected) throw new Error('RUN_SELECTION_CHANGED');
  process.stderr.write(JSON.stringify({...selection,resume:'issue auto'})+'\n');
  return controlledIssue(client,{...selection,waitSeconds,maxProposals});
}
