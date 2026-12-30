import { replaceableFrames } from '../production/linked-frames.ts';
import { imageFitEstimator } from '../image-fit-review.ts';
import { plannedImageSource } from '../issue-image-plan.ts';
import { loadLayout } from '../agent-layout.ts';
import { revisionReuse } from '../production/revision-reuse.ts';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BindingDraft, LayoutSelection, ProfileSelection, ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import type { ProjectRepository } from '../repository.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { sourceForPlan, storyRef } from '../agent-layout.ts';
import { profileSummary } from '../publication-template.ts';
import { returnedIdmlReview } from '../returned-idml-review.ts';
import { AutomaticStyles, ImageBatch, OrderedLayout, imageBatch, orderedLayout, styleDraft } from '../production/drafts.ts';
import { Window, windowOf, issue, IssueError } from '../production/issue.ts';
import { proposalHints, proposalReply, requestKey, type registerAgentProposals } from './agent-proposals.ts';
import { bounded, failure, readHints } from './production-responses.ts';

export function registerProductionDrafts(server:McpServer,read:()=>Promise<ProjectRepository>,
  submit?:ReturnType<typeof registerAgentProposals>) {
  server.registerTool('recommend_issue_template',{
    description:'Use saved design era and approved profile evidence. Surface ties instead of choosing by filename. Never carries approval between issues.',
    annotations:readHints,inputSchema:ProfileSelection,
  },async input=>{
    try {
      const result = profileSummary(await read(),input);
      const eligible = result.items.filter(row=>row.selectable && !row.hard && !row.unknown && !row.conflicts &&
        !row.exceedsBudget && !row.unpaired && !row.suggestions.some(s=>s.roleReview));
      const top = eligible[0];
      const tied = top && eligible.slice(1).some(row=>row.matched===top.matched && row.soft===top.soft &&
        row.sharedSignals===top.sharedSignals);
      const recommended = result.provenanceVerified && top && !tied ?
        {...input,layoutSha256:top.layoutSha256,expectedDigest:top.draftDigest}:null;
      return bounded({snapshot:result.snapshot,eligible:eligible.length,recommended,requiresEditorApproval:true,
        next:recommended && submit?'propose_profile_template':'compare_publication_templates',
        nativeFitMeasured:false});
    } catch(e){return failure(e);}
  });
  server.registerTool('preview_ordered_bindings',{
    description:'Order eligible active stories by physical page and geometry. Match unlocked articles by length without reordering. Prior content, recurring elements and editorial role require human review. No text returned.',
    annotations:readHints,inputSchema:OrderedLayout.extend(Window),
  },async input=>{
    try {
      const {offset,expectedSnapshot,...selection} = input;
      const result = orderedLayout(await read(),selection);
      const rows = result.items.map(a=>({position:a.position,sourceSha256:a.sourceSha256,
        storyRef:a.assignment?.storyRef??null,characters:a.characters}));
      return bounded({...windowOf(rows,{offset,expectedSnapshot},[selection,result.snapshot]),
        expectedDigest:result.draft?fingerprint([selection,result.draft]):null,unmatched:result.unmatched,
        conflicts:result.conflicts,outsideSelection:result.omitted,editorialRoleVerified:false,nativeFitMeasured:false,requiresEditorApproval:true});
    } catch(e){return failure(e);}
  });
  server.registerTool('preview_issue_styles',{
    description:'Collect exact unique style-name matches across all selected Word files. Supply manual overrides for exceptions. Use the same requestKey for preview and proposal. Requires confirmed bindings. Style names do not authorize typography changes.',
    annotations:readHints,inputSchema:AutomaticStyles.extend({...Window,requestKey,view:z.enum(['mappings','exceptions']).default('exceptions')}),
  },async input=>{
    try {
      const {offset,expectedSnapshot,view,requestKey:key,...selection} = input;
      const result = await styleDraft(await read(),selection,key);
      const rows:unknown[] = view==='exceptions'?result.unresolved:result.rows;
      return bounded({...windowOf(rows,{offset,expectedSnapshot},[result.snapshot,view,key]),
        articles:result.articleCount,unresolved:result.unresolved.length,missingEmphasis:result.missingEmphasis,
        mappings:result.rows.length,expectedDigest:result.prepared?.digest??null,
        requiresTypographyConsent:Boolean(result.prepared?.review.typography),requiresEditorApproval:true,
        next:result.prepared && submit?'propose_styled_issue':'review_issue_mappings'});
    } catch(e){return failure(e);}
  });
  server.registerTool('list_image_replacement_options',{
    description:'List candidate empty graphic rectangles and linked JPEG or PNG frames for a specific article image. Existing links are never read. Choose a frameRef explicitly before requesting replacement in a working copy. File labels are untrusted.',
    annotations:readHints,inputSchema:LayoutSelection.extend({...Window,position:z.number().int().positive(),
      fileId:ImageBatch.shape.sources.element.shape.fileId,sourceSha256:ProposalHash}),
  },async ({offset,expectedSnapshot,position,fileId,sourceSha256,...selection})=>{
    try {
      const repo=await read();
      const {plan,report}=loadLayout(repo,selection);
      const file=plannedImageSource(repo,plan.projectId,fileId,sourceSha256);
      const estimate=imageFitEstimator(repo.getFileBuffer(file.fileId)!);
      const rows=replaceableFrames(plan,report).filter(row=>row.positions.includes(position)).map(row=>{
        const fit=estimate(row.frame,'contain');
        return {frameRef:row.frameRef,page:row.page,untrustedName:row.untrustedName,
          emptyFrame:!!row.frame.emptyGraphicRectangle,sharedPage:row.positions.length>1,estimatedPpi:fit?.estimatedPpi??null,emptyPercent:fit?.emptyPercent??null};
      }).sort((a,b)=>(a.emptyPercent??101)-(b.emptyPercent??101) || a.page-b.page || a.frameRef.localeCompare(b.frameRef));
      return bounded({...windowOf(rows,{offset,expectedSnapshot},[plan,selection,position,fileId,sourceSha256]),
        evidence:'approximate-structural-idml',placementVerified:false,requiresRightsConfirmation:true});
    } catch(e){return failure(e);}
  });
  server.registerTool('preview_issue_images',{
    description:'Match each image to an explicitly selected linked frame on the same article page. A paired editor must authorize replacement in the working copy. Estimate PPI and empty area. No proposal if any selected image remains unmatched.',
    annotations:readHints,inputSchema:ImageBatch.extend(Window),
  },async input=>{
    try {
      const {offset,expectedSnapshot,...selection} = input;
      const result = imageBatch(await read(),selection);
      return bounded({...windowOf(result.rows,{offset,expectedSnapshot},selection),unmatched:result.unmatched,
        expectedDigest:result.digest,fit:'contain',evidence:'approximate-structural-idml',placementVerified:false,
        requiresEditorApproval:true,next:result.draft && submit?'propose_issue_images':'list_image_replacement_options'});
    } catch(e){return failure(e);}
  });
  server.registerTool('reconcile_issue_text',{
    description:'Compare an imported derivative IDML with confirmed Word assignments using stable Story IDs. Returns paragraph-level exceptions without manuscript prose. Read all pages. No native, visual or formatting equivalence implied.',
    annotations:readHints,inputSchema:LayoutSelection.extend(Window),
  },async input=>{
    try {
      const repo = await read();
      const plan = issue(repo,input);
      const report = repo.getIdmlReport(input.layoutFileId);
      const derivative = repo.getFile(input.layoutFileId);
      if (!report || report.fileId!==input.layoutFileId || report.status!=='parsed' || report.isSampleData ||
          report.sha256!==input.layoutSha256 || derivative?.projectId!==plan.projectId || derivative.isSampleData ||
          derivative.kind!=='idml' || derivative.sha256!==input.layoutSha256) throw new IssueError('RETURNED_LAYOUT_CHANGED');
      const ordered = [...plan.articles].sort((a,b)=>a.position-b.position);
      const sourceLayout = new Set(ordered.map(a=>a.targetIssueFileId));
      const stories = new Set(ordered.map(a=>a.targetStoryId));
      if (sourceLayout.size!==1 || sourceLayout.has(report.fileId) || stories.size!==ordered.length ||
          ordered.some(a=>!a.targetStoryId || !a.targetIssueFileId || a.bindingStatus!=='confirmed'))
        throw new IssueError('DISTINCT_DERIVATIVE_AND_CONFIRMED_STORIES_REQUIRED');
      const snapshot = fingerprint([plan,report.sha256,ordered.map(a=>repo.getArticle(a.articleId)?.sourceSha256)]);
      if ((input.offset || input.expectedSnapshot) && snapshot!==input.expectedSnapshot) throw new IssueError('RESTART_PAGINATION');
      const items = [];
      for (const item of ordered.slice(input.offset,input.offset+4)) {
        try {
          const {file} = sourceForPlan(repo,plan.projectId,item.articleId);
          const ref = storyRef(report,item.targetStoryId!);
          const result = await returnedIdmlReview(repo,{projectId:plan.projectId,planId:plan.planId,expectedVersion:plan.version,
            position:item.position,layoutFileId:report.fileId,layoutSha256:report.sha256,sourceSha256:file.sha256,storyRef:ref});
          items.push({position:item.position,sourceSha256:file.sha256,storyRef:ref,sourceBlocks:result.sourceBlocks,
            paragraphs:result.outputParagraphs,paragraphTextMatches:result.paragraphTextMatches,
            sourceFindingGroups:result.sourceFindingGroups,differenceCount:result.differences.length,
            firstDifferences:result.differences.slice(0,5)});
        } catch {items.push({position:item.position,paragraphTextMatches:false,reason:'SOURCE_OR_RETURNED_STORY_UNRESOLVED'});}
      }
      const end = input.offset+items.length;
      return bounded({snapshot,total:ordered.length,items,nextOffset:end<ordered.length?end:null,
        evidence:'structural-paragraph-text',lineBreaks:'normalized-to-U+2028',styleEquivalenceVerified:false,
        otherStoriesChecked:false,nativeLayoutVerified:false,next:'compare_returned_idml'});
    } catch(e){return failure(e);}
  });
  server.registerTool('preview_revision_reuse',{
    description:'Inspect previous confirmed story targets or retained images for a revised plan. Only unchanged target choices are eligible. Proposals need fresh approval and new composition. No manual INDD edits are imported.',
    annotations:readHints,inputSchema:LayoutSelection.extend(Window),
  },async ({offset,expectedSnapshot,...selection})=>{
    try {
      const {rows,proposal}=revisionReuse(await read(),selection);
      return bounded({...windowOf(rows,{offset,expectedSnapshot},[selection,proposal]),stage:proposal?.kind??null,
        expectedDigest:proposal?fingerprint([selection,proposal,rows]):null,manualInddEditsCompared:false,
        next:proposal?'propose_revision_reuse':'preview_issue_styles'});
    } catch(e){return failure(e);}
  });
  if (!submit) return;
  const acceptance = {requestKey,expectedDigest:ProposalHash};
  server.registerTool('propose_revision_reuse',{
    description:'Submit the reviewed revision target choices to the paired editor. After approval reload the plan version and preview again for images.',
    annotations:proposalHints,inputSchema:LayoutSelection.extend(acceptance),
  },async ({requestKey:key,expectedDigest,...selection})=>{
    try {
      const {rows,proposal}=revisionReuse(await read(),selection);
      if (!proposal || fingerprint([selection,proposal,rows])!==expectedDigest) throw new IssueError('RESTART_REVISION_REVIEW');
      return await submit(key,proposal);
    } catch(e){return failure(e);}
  });
  server.registerTool('propose_ordered_bindings',{
    description:'Recompute preview_ordered_bindings and submit exact assignments for paired review only. No partial match submission.',
    annotations:proposalHints,inputSchema:OrderedLayout.extend(acceptance),
  },async ({requestKey:key,expectedDigest,...selection})=>{
    try {
      const {draft} = orderedLayout(await read(),selection);
      if (!draft || fingerprint([selection,draft])!==expectedDigest) throw new IssueError('RESTART_BINDING_PREVIEW');
      return await submit(key,{kind:'bind_stories',...BindingDraft.parse(draft)});
    } catch(e){return failure(e);}
  });
  server.registerTool('propose_styled_issue',{
    description:'Regenerate the exact style preview and request paired editor approval for a structural IDML copy. Never launches InDesign.',
    annotations:proposalHints,inputSchema:AutomaticStyles.extend(acceptance),
  },async ({requestKey:key,expectedDigest,...selection})=>{
    try {
      const {prepared} = await styleDraft(await read(),selection,key);
      if (!prepared || prepared.digest!==expectedDigest) throw new IssueError('RESTART_STYLE_PREVIEW');
      return await submit(key,{kind:'compose_idml',...prepared.draft,digest:prepared.digest});
    } catch(e){return failure(e);}
  });
  server.registerTool('propose_issue_images',{
    description:'Recompute preview_issue_images and submit the complete assignment set to the editor. No image bytes are modified.',
    annotations:proposalHints,inputSchema:ImageBatch.extend(acceptance),
  },async ({requestKey:key,expectedDigest,...selection})=>{
    try {
      const result = imageBatch(await read(),selection);
      if (!result.draft || result.digest!==expectedDigest) throw new IssueError('RESTART_IMAGE_PREVIEW');
      return await submit(key,{kind:'plan_images',...result.draft,digest:result.digest});
    } catch(e){return failure(e);}
  });
}
