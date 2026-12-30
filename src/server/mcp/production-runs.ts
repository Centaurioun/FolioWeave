import { StyleHistory, styleConsensus } from '../production/style-consensus.ts';
import { AutomaticStyles } from '../production/drafts.ts';
import { Window, windowOf } from '../production/issue.ts';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { IssueDraft, ProposalHash, ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint, loadProposal, proposalStatus } from '../agent-proposal-store.ts';
import { buildIssueDraft } from '../agent-proposal-actions.ts';
import { sourceForPlan } from '../agent-layout.ts';
import { IssueError } from '../production/issue.ts';
import { Recipe, RunSelection, RunAdjustment, runHistory, previewAdjustment, savedRecipe, listRuns, nextRunStep, saveRecipe } from '../production/run.ts';
import type { ProjectRepository } from '../repository.ts';
import { bounded, failure, readHints } from './production-responses.ts';
import { proposalHints, proposalReply, type registerAgentProposals } from './agent-proposals.ts';

const Imported = IssueDraft.omit({manuscripts:true}).extend({
  importRequests:z.array(ProposalHash).min(1).max(10),
  defaultSection:IssueDraft.shape.manuscripts.element.shape.section,
  sections:z.array(z.object({sourceSha256:ProposalHash,section:IssueDraft.shape.manuscripts.element.shape.section}).strict()).max(100).default([]),
  order:z.array(ProposalHash).min(1).max(100).optional(),
});
async function importedIssue(repo:ProjectRepository,root:string,input:z.infer<typeof Imported>) {
  const files = repo.getProjectOverview(input.projectId)?.files;
  if (!files || repo.getProject(input.projectId)?.isSampleData!==false) throw new IssueError('REAL_PROJECT_REQUIRED');
  const sources = new Map<string,string>();
  if (new Set(input.importRequests).size!==input.importRequests.length) throw new IssueError('DUPLICATE_IMPORT_RECEIPT');
  const seenAssets = new Set<string>();
  const referenceOnly = [];
  const layouts = [];
  const images = [];
  for (const id of input.importRequests) {
    const receipt = await proposalStatus(root,id);
    const {action} = await loadProposal(root,id);
    if (receipt.state!=='applied' || receipt.projectId!==input.projectId ||
        action.kind!=='import_files' || action.projectId!==input.projectId) throw new IssueError('APPLIED_IMPORT_REQUIRED');
    for (const row of action.files) {
      const matches = files.filter(f=>f.sha256===row.sha256 && f.projectId===input.projectId && !f.isSampleData && f.status==='parsed');
      if (matches.length!==1) throw new IssueError('UNRESOLVED_IMPORT');
      const file = matches[0];
      const ref = {fileId:file.fileId,sourceSha256:file.sha256};
      if (file.kind!=='docx') {
        if (seenAssets.has(file.sha256)) continue;
        seenAssets.add(file.sha256);
        if (file.kind!=='idml' && file.kind!=='image') referenceOnly.push({...ref,kind:file.kind});
      }
      if (file.kind==='idml') layouts.push(ref);
      if (file.kind==='image') images.push(ref);
      if (file.kind!=='docx') continue;
      if (sources.has(file.sha256)) throw new IssueError('DUPLICATE_MANUSCRIPT');
      const article = repo.getArticleByFileId(file.fileId);
      if (!article || sourceForPlan(repo,input.projectId,article.articleId).file.fileId!==file.fileId)
        throw new IssueError('SOURCE_CHANGED');
      sources.set(file.sha256,file.fileId);
    }
  }
  const order = input.order ?? [...sources.keys()];
  if (new Set(order).size!==sources.size || order.length!==sources.size || order.some(k=>!sources.has(k)))
    throw new IssueError('ORDER_MUST_COVER_EVERY_WORD_FILE');
  const sections=new Map(input.sections.map(row=>[row.sourceSha256,row.section]));
  if (sections.size!==input.sections.length || input.sections.some(row=>!sources.has(row.sourceSha256)))
    throw new IssueError('INVALID_SECTION_SOURCE');
  const draft = IssueDraft.parse({projectId:input.projectId,issueTitle:input.issueTitle,issueNumber:input.issueNumber,
    targetPageBudget:input.targetPageBudget,manuscripts:order.map(sourceSha256=>({
      sourceSha256,fileId:sources.get(sourceSha256),section:sections.get(sourceSha256)??input.defaultSection,
    }))});
  const prepared = buildIssueDraft(repo,{...draft,kind:'create_issue'});
  return {draft,layouts,images,referenceOnly,minPages:prepared.minPages,maxPages:prepared.maxPages,expectedDigest:fingerprint([draft,layouts,images,referenceOnly,input.importRequests])};
}

export function registerProductionRuns(server:McpServer,read:()=>Promise<ProjectRepository>,root:string,
  submit:ReturnType<typeof registerAgentProposals>) {
  server.registerTool('preview_issue_style_history',{
    description:'Compare one to six applied composition request IDs across independent plans in the same project. Match the current issue by source key and unique style metadata. Review conflicts and visual equivalence. No authority or blank paragraph policy transfers.',
    annotations:readHints,inputSchema:AutomaticStyles.extend({...Window,styleHistory:StyleHistory,
      conflictsOnly:z.boolean().default(false)}),
  },async ({styleHistory,overrides,offset,expectedSnapshot,conflictsOnly,...selection})=>{
    try {
      const result=await styleConsensus(root,await read(),selection,styleHistory,overrides);
      return bounded({...windowOf(conflictsOnly?result.unresolved:result.items,{offset,expectedSnapshot},[result.snapshot,conflictsOnly]),
        conflicts:result.unresolved.length,reviewRequired:true,visualEquivalenceVerified:false,
        next:result.unresolved.length?'inspect_manuscript_styles':'preview_issue_adjustment'});
    } catch(e){return failure(e);}
  });
  server.registerTool('preview_imported_issue',{
    description:'Turn applied inbox receipts into an ordered issue. Every imported Word file must be included once. Initial preview uses receipt order only for discovery. Preview again with explicit order for multiple articles. Use section labels keyed by manuscript hash.',
    annotations:readHints,inputSchema:Imported.extend({offset:z.number().int().min(0).max(500).default(0)}),
  },async ({offset,...input})=>{
    try {
      const {draft,layouts,images,referenceOnly,...summary} = await importedIssue(await read(),root,input);
      const rows = [...draft.manuscripts.map((r,i)=>({kind:'docx',position:i+1,...r})),
        ...layouts.map(r=>({kind:'idml',...r})),...images.map(r=>({kind:'image',...r})),
        ...referenceOnly.map(r=>({...r,role:'reference-only'}))];
      return bounded({...summary,imagesRequiringDisposition:images.length,referenceOnlyCount:referenceOnly.length,total:rows.length,items:rows.slice(offset,offset+12),nextOffset:offset+12<rows.length?offset+12:null,
        requiresExplicitOrder:!input.order && draft.manuscripts.length>1,
        order:input.order?'explicit':'import-order',estimatedOnly:true,manuscripts:draft.manuscripts.length});
    } catch(e){return failure(e);}
  });
  server.registerTool('start_imported_issue',{
    description:'Save a resumable recipe from the complete reviewed inbox selection. Creates no document. Use resume_issue_run before advancing.',
    annotations:proposalHints,inputSchema:Imported.extend({...Recipe.omit({source:true,intake:true,parentRunRef:true}).shape,expectedDigest:ProposalHash,
      deferredImages:z.array(z.object({sourceSha256:ProposalHash,reason:z.enum(['reference-only','alternate','not-for-this-issue'])}).strict()).max(400).default([])}),
  },async input=>{
    try {
      const repo = await read();
      const {draft,expectedDigest,images:assets} = await importedIssue(repo,root,input);
      if (!input.order && draft.manuscripts.length>1) throw new IssueError('PREVIEW_EXPLICIT_ARTICLE_ORDER_FIRST');
      if (expectedDigest!==input.expectedDigest) throw new IssueError('RESTART_IMPORT_PREVIEW');
      const {requestKey,layout,references,policy,images,styleHistory,excludedStories,overrides} = input;
      const used = new Set<string>();
      for (const image of images?.sources??[]) {
        if (used.has(image.sourceSha256) || image.position>draft.manuscripts.length) throw new IssueError('INVALID_IMAGE_ASSIGNMENT');
        used.add(image.sourceSha256);
      }
      for (const image of input.deferredImages) {
        if (used.has(image.sourceSha256) || !assets.some(a=>a.sourceSha256===image.sourceSha256))
          throw new IssueError('INVALID_IMAGE_DISPOSITION');
        used.add(image.sourceSha256);
      }
      if (assets.some(a=>!used.has(a.sourceSha256))) throw new IssueError('ASSIGN_OR_EXPLICITLY_DEFER_EACH_IMAGE');
      return bounded(await saveRecipe(root,repo,Recipe.parse({requestKey,layout,references,policy,images,styleHistory,excludedStories,
        intake:{receipts:input.importRequests,digest:expectedDigest,deferredImages:input.deferredImages},
        overrides,source:{...draft,kind:'new'}})));
    } catch(e){return failure(e);}
  });
  server.registerTool('start_issue_run',{
    description:'Save immutable production choices for a new or existing issue. Supply an explicit layout or two to six pinned references. Does not authorize execution. Reuse the exact input after a lost response.',
    annotations:proposalHints,inputSchema:Recipe.omit({intake:true,parentRunRef:true}),
  },async input=>{
    try {return bounded(await saveRecipe(root,await read(),input));} catch(e){return failure(e);}
  });
  server.registerTool('list_issue_runs',{
    description:'Find saved production recipes from another agent session. Continue with nextCursor even after an empty page. Labels are untrusted.',
    annotations:readHints,inputSchema:z.object({projectId:ProposalId,cursor:ProposalHash.optional()}).strict(),
  },async input=>{
    try {
      if ((await read()).getProject(input.projectId)?.isSampleData!==false) throw new IssueError('REAL_PROJECT_REQUIRED');
      return bounded(await listRuns(root,input.projectId,input.cursor));
    } catch(e){return failure(e);}
  });
  server.registerTool('get_issue_run_history',{
    description:'Inspect proposal states and decision deadlines after interruption or a changed plan. Does not recompose, retry, or infer present artifact validity from old receipts.',
    annotations:readHints,inputSchema:RunSelection,
  },async selection=>{
    try {
      if ((await read()).getProject(selection.projectId)?.isSampleData!==false) throw new IssueError('REAL_PROJECT_REQUIRED');
      return bounded(await runHistory(root,selection));
    } catch(e){return failure(e);}
  });
  server.registerTool('inspect_issue_run',{
    description:'Inspect immutable recipe choices by category. No source prose, filenames, approval secrets or arbitrary filesystem paths.',
    annotations:readHints,inputSchema:RunSelection.extend({
      category:z.enum(['sources','images','references','policy','styles']).default('sources'),
      offset:z.number().int().nonnegative().max(5000).default(0),
    }),
  },async ({category,offset,...selection})=>{
    try {
      const repo=await read();
      if (repo.getProject(selection.projectId)?.isSampleData!==false) throw new IssueError('REAL_PROJECT_REQUIRED');
      const r=await savedRecipe(root,selection);
      const choices={
        sources:r.source.kind==='new'?r.source.manuscripts.map((row,i)=>({position:i+1,...row})):
          [{planId:r.source.planId,expectedVersion:r.source.expectedVersion}],
        images:[...(r.images?.allowedFrames??[]).map(frameRef=>({frameRef,role:'allowed-replacement'})),
          ...(r.images?.sources??[]).map(row=>({...row,role:'assign'})),
          ...(r.intake?.deferredImages??[]).map(row=>({...row,role:'deferred'}))],
        references:[...(r.layout?[{...r.layout,role:'selected'}]:[]),...(r.references??[]).map(row=>({...row,role:'reference'}))],
        policy:[...(r.policy?.fixedStarts??[]),...(r.policy?.reservedPages??[]).map(reservedPage=>({reservedPage})),
          ...r.excludedStories.map(excludedStory=>({excludedStory}))],
        styles:[...(r.overrides?.styles??[]),...(r.overrides?.characterStyles??[])],
      };
      const items=choices[category];
      return bounded({...selection,category,styleHistory:r.styleHistory,parentRunRef:r.parentRunRef,source:r.source.kind,importDigest:r.intake?.digest,
        budget:r.source.kind==='new'?r.source.targetPageBudget:undefined,
        scenario:r.policy?.scenario??'conservative',minimumPpi:r.images?.minimumPpi,
        maximumEmptyPercent:r.images?.maximumEmptyPercent,emphasis:r.overrides?.emphasis,
        typography:r.overrides?.templateTypography,items:items.slice(offset,offset+12),
        total:items.length,nextOffset:offset+12<items.length?offset+12:null});
    } catch(e){return failure(e);}
  });
  server.registerTool('preview_issue_adjustment',{
    description:'Review a replacement recipe for the same approved plan version. Supply a fresh requestKey. Submitted and uncertain work must be resolved first. No content or previous recipe is changed.',
    annotations:readHints,inputSchema:RunAdjustment,
  },async input=>{
    try {return bounded((await previewAdjustment(root,await read(),input)).view);}
    catch(e){return failure(e);}
  });
  server.registerTool('adjust_issue_run',{
    description:'Save a reviewed alternative as a separate run. No prior approval applies to a new proposal. Continue using the new runRef.',
    annotations:proposalHints,inputSchema:RunAdjustment.extend({expectedDigest:ProposalHash}),
  },async ({expectedDigest,...input})=>{
    try {
      const repo=await read();
      const {recipe,view}=await previewAdjustment(root,repo,input);
      if (expectedDigest!==view.expectedDigest) throw new IssueError('RESTART_ADJUSTMENT_PREVIEW');
      return bounded({...await saveRecipe(root,repo,recipe),parentRunRef:input.runRef,next:'resume_issue_run'});
    } catch(e){return failure(e);}
  });
  const activeRuns=new Set<string>();
  server.registerTool('run_controlled_issue',{
    description:'Continue a saved issue through paired editor decisions. Submit only explicitly permitted proposal types. Stop at any unknown outcome, changed version, unsupported content or missing choice. Does not start Adobe or approve publication.',
    annotations:proposalHints,inputSchema:RunSelection.extend({
      allowedStages:z.array(z.enum(['create_issue','bind_stories','plan_images','compose_idml'])).min(1).max(4),
      waitSeconds:z.number().int().min(0).max(40).default(0),
      maxProposals:z.number().int().positive().max(4).default(1),
    }),
  },async ({allowedStages,waitSeconds,maxProposals,...selection},extra)=>{
    if (activeRuns.has(selection.projectId)) return proposalReply('PROJECT_ALREADY_ADVANCING',true);
    activeRuns.add(selection.projectId);
    const end=Date.now()+waitSeconds*1000;
    const proposed=new Set<string>();
    const finish=(view:unknown)=>bounded({...selection,view,submitted:[...proposed],
      resume:'resume_issue_run',editorApprovalRequired:true,publicationApproved:false});
    try {
      let step=await nextRunStep(root,await read(),selection);
      while (!extra.signal.aborted) {
        if (!step.proposal) {
          const view=step.view as Record<string,unknown>;
          if (view.reason!=='await-editor' || typeof view.requestId!=='string' || !view.stage ||
              !waitSeconds || Date.now()>=end) return finish(view);
          const receipt=await proposalStatus(root,view.requestId);
          if (receipt.state==='pending') {
            await new Promise<void>(resolve=>setTimeout(resolve,Math.min(2000,Math.max(0,end-Date.now()))));
            if (Date.now()>=end) return finish({reason:'refresh-editor-decision',requestId:view.requestId});
            continue;
          }
          if (receipt.state!=='applied') return finish({reason:'reconcile-request',receipt});
          step=await nextRunStep(root,await read(),selection);
          continue;
        }
        const {key,action,expectedDigest}=step.proposal;
        if (proposed.size>=maxProposals || proposed.has(action.kind) ||
            !allowedStages.some(stage=>stage===action.kind) || (waitSeconds && Date.now()>=end)) return finish(step.view);
        const fresh=await nextRunStep(root,await read(),selection);
        if (!fresh.proposal || fresh.proposal.expectedDigest!==expectedDigest || fresh.proposal.key!==key)
          return finish({reason:'step-changed',next:'resume_issue_run'});
        if (extra.signal.aborted || (waitSeconds && Date.now()>=end)) return finish(fresh.view);
        const response=await submit(key,fresh.proposal.action);
        if (response.isError) return response;
        proposed.add(action.kind);
        if (!waitSeconds) return finish({stage:action.kind,receipt:JSON.parse(response.content[0].text)});
        step=await nextRunStep(root,await read(),selection);
      }
      return finish({reason:'cancelled-check-receipts'});
    } catch(e){return failure(e);}
    finally {activeRuns.delete(selection.projectId);}
  });
  server.registerTool('resume_issue_run',{
    description:'Read the next action from saved versions, proposal receipts and source hashes. Pass the returned expectedDigest to advance_issue_run only for the intended next step.',
    annotations:readHints,inputSchema:RunSelection,
  },async input=>{
    try {return bounded((await nextRunStep(root,await read(),input)).view);} catch(e){return failure(e);}
  });
  server.registerTool('advance_issue_run',{
    description:'Recompute and queue at most the single reviewed next proposal. Never approves it. Use resume_issue_run after approval, interruption or lost response. No retry of uncertain work.',
    annotations:proposalHints,inputSchema:RunSelection.extend({expectedDigest:ProposalHash}),
  },async ({expectedDigest,...input})=>{
    try {
      const {view,proposal} = await nextRunStep(root,await read(),input);
      if (!proposal) return bounded(view);
      if (proposal.expectedDigest!==expectedDigest) return proposalReply('STEP_CHANGED_RESUME_FIRST',true);
      return await submit(proposal.key,proposal.action);
    } catch(e){return failure(e);}
  });
}
