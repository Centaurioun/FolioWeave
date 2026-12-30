import { StyleHistory, styleConsensus } from './style-consensus.ts';
import { contentLedger } from './content.ts';
import { manuscriptWindow } from './manuscripts.ts';
import { revisionReuse } from './revision-reuse.ts';
import { imagePlanState, imageTargets } from '../issue-image-plan.ts';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { IssueDraft, LayoutSelection, ProposalHash, ProposalId, type ProposalAction } from '../../../packages/contracts/src/agent-proposals.ts';
import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/index.ts';
import { fingerprint, lifetime, loadProposal, lookupRequestKey, interruptedRequests, pendingProposals } from '../agent-proposal-store.ts';
import { buildIssueDraft } from '../agent-proposal-actions.ts';
import { loadLayout, sourceForPlan } from '../agent-layout.ts';
import { reviewSectionPages } from '../section-page-review.ts';
import { reviewIssueSources } from '../issue-source-review.ts';
import { rankIssueTemplates, TemplateComparison } from '../issue-template-ranking.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError, IssueKey } from './issue.ts';
import { ImageBatch, AutomaticStyles, orderedLayout, imageBatch, styleDraft } from './drafts.ts';
import { plannedImageSource } from '../issue-image-plan.ts';
import { PagePolicy, planPages } from './pages.ts';

const template = LayoutSelection.pick({layoutFileId:true,layoutSha256:true});
export const Recipe = z.object({
  requestKey:z.string().uuid(),
  parentRunRef:ProposalHash.optional(),
  intake:z.object({receipts:z.array(ProposalHash).min(1).max(10),digest:ProposalHash,
    deferredImages:z.array(z.object({sourceSha256:ProposalHash,reason:z.enum(['reference-only','alternate','not-for-this-issue'])}).strict()).max(400)}).strict().optional(),
  source:z.discriminatedUnion('kind',[
    IssueKey.extend({kind:z.literal('existing')}),
    IssueDraft.extend({kind:z.literal('new')}),
  ]),
  layout:template.optional(), references:TemplateComparison.shape.references.optional(),
  policy:PagePolicy.optional(), excludedStories:z.array(ProposalHash).max(200).default([]),
  images:ImageBatch.pick({sources:true,allowedFrames:true,minimumPpi:true,maximumEmptyPercent:true}).optional(),
  styleHistory:StyleHistory.optional(),
  overrides:AutomaticStyles.shape.overrides,
}).strict();
type RecipeData = z.infer<typeof Recipe>;
const Saved = z.object({format:z.literal(1),recipe:Recipe,created:z.number().int().positive()}).strict();
export const RunSelection = z.object({projectId:ProposalId,runRef:ProposalHash}).strict();
type Selection = z.infer<typeof RunSelection>;
const maxBytes = 128*1024;
async function directory(root:string) {
  const folder = path.join(await realpath(root),'production-recipes-v1');
  await mkdir(folder,{mode:0o700}).catch(e=>{if (e.code!=='EEXIST') throw e;});
  const stat = await lstat(folder);
  if (!stat.isDirectory() || stat.uid!==process.getuid?.() || (stat.mode & 0o077) || await realpath(folder)!==folder)
    throw new IssueError('RECIPE_DIRECTORY_UNSAFE');
  return folder;
}

export async function savedRecipe(root:string,selection:Selection) {
  const file = path.join(await directory(root),ProposalHash.parse(selection.runRef)+'.json');
  const fd = await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid?.() || stat.size>maxBytes || stat.mode & 0o077)
      throw new IssueError('RECIPE_UNSAFE');
    const bytes = Buffer.alloc(stat.size);
    let offset=0;
    while (offset<bytes.length) {
      const result = await fd.read(bytes,offset,bytes.length-offset,offset);
      if (!result.bytesRead) throw new IssueError('RECIPE_CHANGED');
      offset+=result.bytesRead;
    }
    const saved = Saved.parse(JSON.parse(bytes.toString('utf8')));
    if (saved.recipe.source.projectId!==selection.projectId || fingerprint(saved.recipe)!==selection.runRef)
      throw new IssueError('RECIPE_CHANGED');
    return saved.recipe;
  } finally {await fd.close();}
}

// The immutable recipe is a cursor, never an approval. Live plan versions and proposal receipts determine progress.
export async function saveRecipe(root:string,repo:ProjectRepository,recipe:RecipeData) {
  const projectId = recipe.source.projectId;
  if (repo.getProject(projectId)?.isSampleData!==false) throw new IssueError('REAL_PROJECT_REQUIRED');
  if (!recipe.layout && !recipe.references) throw new IssueError('LAYOUT_OR_REFERENCES_REQUIRED');
  const runRef = fingerprint(recipe);
  const folder = await directory(root);
  const name = path.join(folder,runRef+'.json');
  try {
    await savedRecipe(root,{projectId,runRef});
    return {projectId,runRef,existing:true};
  } catch(e) {if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;}
  const source = recipe.source;
  if (source.kind==='new') {
    const {plan} = buildIssueDraft(repo,{...source,kind:'create_issue'});
    if (recipe.images?.sources.some(s=>s.position>plan.articles.length)) throw new IssueError('IMAGE_POSITION_UNAVAILABLE');
    if (repo.getIssuePlan(plan.planId)) throw new IssueError('USE_EXISTING_PLAN');
    for (const item of plan.articles) sourceForPlan(repo,projectId,item.articleId);
  } else {
    const plan = repo.getIssuePlan(source.planId);
    if (!plan || plan.projectId!==projectId || plan.version!==source.expectedVersion || plan.isSampleData)
      throw new IssueError('STALE_PLAN_VERSION');
  }
  for (const image of recipe.images?.sources??[]) plannedImageSource(repo,projectId,image.fileId,image.sourceSha256);
  const bytes = Buffer.from(JSON.stringify({format:1,recipe,created:Date.now()}));
  if (bytes.length>maxBytes) throw new IssueError('RECIPE_TOO_LARGE');
  const tmp = path.join(folder,'.'+randomUUID());
  const fd = await open(tmp,'wx',0o600);
  try {
    try {await fd.writeFile(bytes);await fd.sync();} finally {await fd.close();}
    await link(tmp,name).catch(e=>{if(e.code!=='EEXIST')throw e;});
  } finally {await unlink(tmp);}
  const dir = await open(folder,'r');
  try {await dir.sync();} finally {await dir.close();}
  await savedRecipe(root,{projectId,runRef});
  return {projectId,runRef,existing:false};
}

function stepKey(runRef:string,stage:string) {
  const h = fingerprint(['production-v1',runRef,stage]);
  return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-');
}

type Step = 'create_issue'|'bind_stories'|'plan_images'|'compose_idml';
async function past(root:string,selection:Selection,kind:Step) {
  const key = stepKey(selection.runRef,kind);
  try {
    const {receipt,operation} = await lookupRequestKey(root,key);
    const {action} = await loadProposal(root,receipt.requestId);
    if (operation!==kind || !('projectId' in action) || action.projectId!==selection.projectId) throw new IssueError('REQUEST_SCOPE_CHANGED');
    return receipt;
  } catch(e) {
    if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;
    // A key without a request indicates an interrupted write. Do not replay it.
    try { await lstat(path.join(root,'agent-proposals-v1',fingerprint(key)+'.key')); }
    catch(missing) {if ((missing as NodeJS.ErrnoException).code==='ENOENT') return null;throw missing;}
    throw new IssueError('RECONCILE_INTERRUPTED_REQUEST');
  }
}

export async function nextRunStep(root:string,repo:ProjectRepository,selection:Selection) {
  const recipe = await savedRecipe(root,selection);
  const {source} = recipe;
  const {projectId,runRef} = selection;
  const stop = (reason:string,details:Record<string,unknown>={})=>({
    view:{...selection,reason,...details,readyToPropose:false,publicationApproved:false},proposal:null,
  });
  const offer = (action:ProposalAction,details:Record<string,unknown>)=>{
    const key = stepKey(runRef,action.kind);
    const expectedDigest = fingerprint([key,action]);
    return {view:{...selection,...details,stage:action.kind,expectedDigest,readyToPropose:true,
      requiresPairedEditor:true,publicationApproved:false},proposal:{action,key,expectedDigest}};
  };
  if (repo.getProject(projectId)?.isSampleData!==false) throw new IssueError('REAL_PROJECT_REQUIRED');
  const steps:Step[] = ['create_issue','bind_stories','plan_images','compose_idml'];
  const receipts = new Map<Step,import('../../../packages/contracts/src/agent-proposals.ts').ProposalReceipt>();
  for (const kind of steps) {
    const receipt = await past(root,selection,kind);
    if (!receipt) continue;
    if (receipt.state!=='applied') return stop(receipt.state==='pending'?'await-editor':'reconcile-request',
      {stage:kind,requestId:receipt.requestId,state:receipt.state});
    if (receipt.projectId!==projectId || !receipt.planId) throw new IssueError('INCOMPLETE_RECEIPT');
    receipts.set(kind,receipt);
  }
  let cursor:string|undefined;
  for (let i=0;i<12;i++) {
    const batch = await interruptedRequests(root,projectId,cursor);
    if (batch.items.length) return stop('reconcile-request',{requestId:batch.items[0].requestId});
    if (!batch.nextCursor) break;
    cursor=batch.nextCursor;
    if (i===11) return stop('inspect-request-history',{cursor});
  }
  const queue=await pendingProposals(root);
  if (queue.length===32) return stop('review-pending-queue');
  const pending = queue.filter(r=>'projectId' in r.proposal.action && r.proposal.action.projectId===projectId);
  if (pending.length) return stop('await-editor',{requestId:pending[0].requestId});
  const creation = receipts.get('create_issue');
  if (source.kind==='new' && !creation) {
    const action = {...source,kind:'create_issue' as const};
    const draft = buildIssueDraft(repo,action);
    if (repo.getIssuePlan(draft.plan.planId)) return stop('existing-issue-requires-selection');
    return offer(action,{articles:draft.plan.articles.length,minPages:draft.minPages,maxPages:draft.maxPages});
  }
  const planId = source.kind==='existing'?source.planId:creation?.planId;
  if (!planId) throw new IssueError('PLAN_REQUIRED');
  const plan = repo.getIssuePlan(planId);
  const version = receipts.get('plan_images')?.planVersion ?? receipts.get('bind_stories')?.planVersion ??
    (source.kind==='existing'?source.expectedVersion:1);
  if (!plan || plan.isSampleData || plan.projectId!==projectId || plan.version!==version ||
      [...receipts.values()].some(r=>r.planId!==planId)) return stop('review-new-plan-version',{planId});
  const key = {projectId,planId,expectedVersion:version};
  const output = receipts.get('compose_idml');
  if (output?.compositionId) {
    const record = repo.getIssueComposition(output.compositionId);
    if (!isIssueCompositionRecordComplete(record) || record.projectId!==projectId || record.planId!==planId ||
        record.planVersion!==version || record.derivativeSha256!==output.derivativeSha256) return stop('reconcile-output',key);
    if (!record.derivativeSha256) return stop('reconcile-output',key);
    let ledger;
    try {
      ledger=await contentLedger(root,repo,{...key,compositionId:record.compositionId,
        derivativeSha256:record.derivativeSha256,offset:0});
    } catch {
      return stop('review-editorial-integrity',{...key,compositionId:record.compositionId,
        derivativeSha256:record.derivativeSha256,next:'get_issue_content_ledger'});
    }
    return stop('paired-editor-native-review',{...key,editorial:{paragraphs:ledger.paragraphs,sourceRuns:ledger.sourceRuns,
      scope:ledger.scope,proofOfVisibleText:false},deferredImages:recipe.intake?.deferredImages.length??0,compositionId:record.compositionId,
      derivativeSha256:record.derivativeSha256,reviewFragment:'#fw-review='+record.requestDigest+'.'+record.derivativeSha256,
      nativeLayoutVerified:false,overset:'not-measured'});
  }
  if (plan.status==='processing' || repo.listIssueCompositions(projectId).some(r=>'planId' in r &&
      r.planId===planId && r.planVersion===version)) return stop('inspect-existing-output',key);
  const rules = recipe.policy ?? PagePolicy.parse({});
  const schedule = planPages(plan,rules);
  if (!schedule.complete) return stop('review-page-schedule',{...key,conflicts:schedule.conflicts.slice(0,8)});
  const rows = reviewIssueSources(repo,plan);
  if (rows.some(r=>r.findings.some(f=>f==='partial_import'||f==='missing_or_changed_manuscript')))
    return stop('review-sources',key);
  if (!receipts.has('bind_stories') && !receipts.has('plan_images')) {
    let snapshot:string|undefined;
    const held:number[]=[], pending:number[]=[], reviewed:number[]=[];
    let firstBlockedOffset=0;
    for (let offset=0;offset<plan.articles.length;offset+=4) {
      const window=await manuscriptWindow(repo,plan,offset,snapshot);
      snapshot=window.snapshot;
      const blocked=window.items.filter(a=>{
        if (!a.requiresSourceReview) return false;
        const typography=recipe.overrides?.templateTypography;
        return !a.templateReview || !typography || (a.templateReview.spacers>0 && !typography.spacerParagraphRef);
      });
      if (blocked.length && !pending.length) firstBlockedOffset=offset;
      for(const row of window.items){
        if(row.editorHold) held.push(row.position);
        if(blocked.includes(row)) pending.push(row.position);
        else reviewed.push(row.position);
      }
    }
    // Finish independent checks without dropping held articles from the issue.
    if(pending.length) return stop('review-sources',{...key,next:'review_issue_manuscripts',
      positions:pending.slice(0,4),offset:firstBlockedOffset,expectedSnapshot:snapshot,
      heldForEditor:held.slice(0,20),heldCount:held.length,pendingCount:pending.length,
      reviewedCount:reviewed.length,trackedChangesPolicy:'hold-for-editor'});
  }
  let layout = recipe.layout;
  const binding = receipts.get('bind_stories');
  if (binding) {
    const {action} = await loadProposal(root,binding.requestId);
    if (action.kind!=='bind_stories' || action.planId!==planId ||
        (layout && (layout.layoutFileId!==action.layoutFileId || layout.layoutSha256!==action.layoutSha256)) ||
        (!layout && !recipe.references?.some(r=>r.fileId===action.layoutFileId && r.sourceSha256===action.layoutSha256)))
      return stop('review-approved-layout',key);
    layout = {layoutFileId:action.layoutFileId,layoutSha256:action.layoutSha256};
  }
  if (!layout && recipe.references) {
    const result = rankIssueTemplates(repo,TemplateComparison.parse({...key,references:recipe.references}));
    const viable = result.items.filter(row=>'fileId' in row && !row.conflicts && !row.exceedsBudget && !row.unpaired);
    const best = viable[0];
    if (!best || !('fileId' in best) || viable.slice(1).some(r=>'fileId' in r &&
        r.sharedSignals===best.sharedSignals && r.pageDistance===best.pageDistance)) return stop('choose-template',key);
    layout = {layoutFileId:best.fileId,layoutSha256:best.layoutSha256};
  }
  if (!layout) return stop('choose-template',key);
  const selected = {...key,...layout};
  const {report} = loadLayout(repo,selected);
  if (report.counts.pages>plan.targetPageBudget || rules.reservedPages.some(p=>p>report.counts.pages))
    return stop('review-template-pages',selected);
  if (plan.derivedFrom?.purpose==='manuscript-revision' &&
      (plan.articles.some(a=>a.bindingStatus==='inferred') ||
        plan.plannedImages?.some(image=>!imagePlanState(plan,report,image)))) {
    const reuse=revisionReuse(repo,selected);
    const proposal=reuse.proposal;
    if (!proposal || receipts.has(proposal.kind) || (recipe.images && proposal.kind==='plan_images'))
      return stop('review-revision-manually',selected);
    return offer(proposal,{...selected,review:'preview_revision_reuse',assignments:proposal.assignments.length,
      changedArticles:reuse.rows.length,priorNativeApprovalCarried:false});
  }
  if (plan.articles.some(a=>a.bindingStatus!=='confirmed')) {
    if (receipts.has('bind_stories') || plan.articles.some(a=>a.bindingStatus==='inferred'))
      return stop('confirm-bindings',selected);
    const result = orderedLayout(repo,{...selected,fixedStarts:rules.fixedStarts,reservedPages:rules.reservedPages,excludedStories:recipe.excludedStories});
    if (!result.draft) return stop('assign-stories',{...selected,unmatched:result.unmatched,conflicts:result.conflicts});
    return offer({kind:'bind_stories',...result.draft},{...selected,assignments:result.draft.assignments.length,
      evidence:'heuristic-unmeasured',review:'preview_ordered_bindings'});
  }
  const pages = reviewSectionPages(plan,report.fileId,report,rules.reservedPages);
  if (pages.collisions.length || pages.unassigned.length || pages.checks.some(c=>c.findings.length))
    return stop('review-frame-pages',selected);
  if (rules.fixedStarts.some(pin=>{
    const item = plan.articles.find(a=>a.position===pin.position);
    const pages = report.spreads.filter(s=>s.spreadType==='document-spread').flatMap(s=>s.pages);
    const ids = new Set(report.textFrames.filter(f=>f.parentStoryId===item?.targetStoryId && f.isVisible).map(f=>f.pageId));
    return pages.findIndex(p=>ids.has(p.pageId))+1!==pin.page;
  })) return stop('review-fixed-starts',selected);
  if (recipe.images && !receipts.has('plan_images')) {
    const result = imageBatch(repo,{...selected,...recipe.images});
    if (!result.draft || !result.digest) return stop('review-images',{...selected,unmatched:result.unmatched,
      items:result.rows.filter(r=>!r.match).slice(0,8),next:'list_image_replacement_options',
      adjust:'preview_issue_adjustment'});
    return offer({kind:'plan_images',...result.draft,digest:result.digest},{...selected,images:result.rows.length,
      review:'preview_issue_images'});
  }
  const frames=imageTargets(report);
  for (const image of plan.plannedImages??[]) {
    const article=imagePlanState(plan,report,image);
    if (!article || !frames.has(image.frameRef) || repo.getArticle(article.articleId)?.sourceSha256!==image.manuscriptSha256)
      return stop('review-images',selected);
    plannedImageSource(repo,plan.projectId,image.fileId,image.sourceSha256);
  }
  const history=recipe.styleHistory?await styleConsensus(root,repo,selected,recipe.styleHistory,recipe.overrides):null;
  if (history && !history.overrides) return stop('review-style-conflicts',{...selected,
    conflicts:history.unresolved.slice(0,8),total:history.unresolved.length,next:'preview_issue_style_history'});
  const prepared = await styleDraft(repo,{...selected,overrides:history?.overrides??recipe.overrides},stepKey(runRef,'compose_idml'));
  if (!prepared.prepared) return stop('review-word-transfer',{...selected,exceptions:prepared.unresolved.slice(0,10),
    missingEmphasis:prepared.missingEmphasis});
  const {draft,digest,review} = prepared.prepared;
  return offer({kind:'compose_idml',...draft,digest},{...selected,articles:review.targets.length,
    fromPreviousIssues:history?.items.filter(row=>row.reason==='consistent-history').length??0,
    mappings:review.mappings.length,requiresTypographyConsent:Boolean(review.typography),
    templateRemainders:review.remainders,nativeLayoutVerified:false});
}

export async function listRuns(root:string,projectId:string,after?:string) {
  const {opendir} = await import('node:fs/promises');
  const dir = await opendir(await directory(root));
  const refs:string[] = [];
  for await (const entry of dir) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const ref = entry.name.slice(0,64);
    if (after && ref<=after) continue;
    refs.push(ref);
    if (refs.length>32) {refs.sort();refs.pop();}
  }
  const rows=[];
  for (const runRef of refs.sort()) {
    try {
      const r=await savedRecipe(root,{runRef,projectId});
      rows.push({runRef,source:r.source.kind,...(r.source.kind==='new'?{untrustedNumber:r.source.issueNumber}:{planId:r.source.planId}),
        referenceCount:r.references?.length??0,images:r.images?.sources.length??0});
    } catch { /* No cross-publication data from inaccessible, corrupt or unrelated recipes. */ }
  }
  return {items:rows,nextCursor:refs.length===32?refs.at(-1):null};
}

export const RunAdjustment=RunSelection.extend({
  requestKey:z.string().uuid(),
  planId:IssueKey.shape.planId,
  expectedVersion:IssueKey.shape.expectedVersion,
  changes:z.object({
    layout:template.optional(),
    policy:PagePolicy.optional(),
    excludedStories:Recipe.shape.excludedStories.optional(),
    styleHistory:StyleHistory.nullable().optional(),
    overrides:Recipe.shape.overrides,
    imageFrames:z.object({allowedFrames:ImageBatch.shape.allowedFrames,
      pinned:z.array(z.object({sourceSha256:ProposalHash,frameRef:ProposalHash}).strict()).max(40).default([])}).strict().optional(),
    imageLimits:ImageBatch.pick({minimumPpi:true,maximumEmptyPercent:true}).optional(),
  }).strict(),
});

// An amendment is a new immutable recipe. It neither edits the plan nor acknowledges an uncertain write.
export async function previewAdjustment(root:string,repo:ProjectRepository,input:z.infer<typeof RunAdjustment>) {
  const {projectId,runRef,planId,expectedVersion,changes,requestKey}=input;
  const selection={projectId,runRef};
  const original=await savedRecipe(root,selection);
  if (requestKey===original.requestKey) throw new IssueError('NEW_REQUEST_KEY_REQUIRED');
  const prior=original.source;
  let base=prior.kind==='existing'?prior.planId:undefined;
  let version=prior.kind==='existing'?prior.expectedVersion:1;
  let layout=original.layout;
  let images=original.images;
  const history=[];
  for (const stage of ['create_issue','bind_stories','plan_images','compose_idml'] as const) {
    const receipt=await past(root,selection,stage);
    if (!receipt) continue;
    history.push({stage,state:receipt.state,requestId:receipt.requestId});
    if (receipt.state==='declined' || receipt.state==='expired' || receipt.state==='stale') continue;
    if (receipt.state!=='applied' || receipt.projectId!==projectId || receipt.planId!==planId ||
        stage==='compose_idml') throw new IssueError('RESOLVE_PREVIOUS_STEP_FIRST');
    if (stage==='create_issue') base=receipt.planId;
    if (stage==='bind_stories' || stage==='plan_images') {
      const {action}=await loadProposal(root,receipt.requestId);
      if ((action.kind!=='bind_stories' && action.kind!=='plan_images') || !receipt.planVersion ||
          action.expectedVersion!==version) throw new IssueError('INCONSISTENT_RUN_HISTORY');
      version=receipt.planVersion;
      layout={layoutFileId:action.layoutFileId,layoutSha256:action.layoutSha256};
      if (action.kind==='plan_images') images=undefined;
    }
  }
  const plan=repo.getIssuePlan(planId);
  if (base!==planId || version!==expectedVersion || !plan || plan.projectId!==projectId ||
      plan.version!==version || plan.isSampleData || plan.status==='processing' ||
      repo.listIssueCompositions(projectId).some(c=>'planId' in c && c.planId===planId && c.planVersion===version))
    throw new IssueError('NEW_PLAN_SELECTION_REQUIRED');
  const waiting=await pendingProposals(root);
  if (waiting.length===32 || waiting.some(r=>'projectId' in r.proposal.action && r.proposal.action.projectId===projectId))
    throw new IssueError('REVIEW_PENDING_PROPOSALS');
  const interrupted=await interruptedRequests(root,projectId);
  if (interrupted.items.length || interrupted.nextCursor) throw new IssueError('REVIEW_INTERRUPTED_REQUESTS');
  const source={kind:'existing' as const,projectId,planId,expectedVersion};
  if (changes.layout) {
    const chosen=changes.layout;
    if (plan.articles.some(a=>a.targetIssueFileId && a.targetIssueFileId!==chosen.layoutFileId))
      throw new IssueError('KEEP_CONFIRMED_LAYOUT');
    loadLayout(repo,{...source,...chosen});
    layout=chosen;
  }
  if (changes.imageFrames) {
    if (!images) throw new IssueError('NO_PENDING_IMAGES');
    const pins=new Map(changes.imageFrames.pinned.map(row=>[row.sourceSha256,row.frameRef]));
    if (pins.size!==changes.imageFrames.pinned.length || new Set(pins.values()).size!==pins.size ||
        [...pins.keys()].some(hash=>!images?.sources.some(source=>source.sourceSha256===hash)))
      throw new IssueError('IMAGE_PIN_CONFLICT');
    images={...images,allowedFrames:changes.imageFrames.allowedFrames,sources:images.sources.map(row=>({
      ...row,frameRef:pins.get(row.sourceSha256)??row.frameRef,
    }))};
  }
  if (changes.imageLimits) {
    if (!images) throw new IssueError('NO_PENDING_IMAGES');
    images={...images,...changes.imageLimits};
  }
  const policy=changes.policy??original.policy;
  const schedule=planPages(plan,policy??PagePolicy.parse({}));
  const recipe=Recipe.parse({...original,parentRunRef:runRef,requestKey,source,layout,images,policy,
    styleHistory:changes.styleHistory===null?undefined:changes.styleHistory??original.styleHistory,
    overrides:changes.overrides??original.overrides,excludedStories:changes.excludedStories??original.excludedStories});
  const digest=fingerprint([recipe,plan,history]);
  return {recipe,view:{projectId,planId,expectedVersion,parentRunRef:runRef,expectedDigest:digest,history,
    pendingImages:images?.sources.length??0,changedFields:Object.keys(changes),
    conflicts:schedule.conflicts.slice(0,8),scheduleComplete:schedule.complete,priorRecipePreserved:true,
    approvalTransferred:false,proposalSubmitted:false}};
}

export async function completedRun(root:string,repo:ProjectRepository,selection:Selection) {
  const recipe=await savedRecipe(root,selection);
  const output=await past(root,selection,'compose_idml');
  if (output?.state!=='applied' || output.projectId!==selection.projectId ||
      !output.compositionId || !output.planId || !output.planVersion || !output.derivativeSha256)
    throw new IssueError('APPLIED_COMPOSITION_REQUIRED');
  const {action}=await loadProposal(root,output.requestId);
  const plan=repo.getIssuePlan(output.planId);
  const record=repo.getIssueComposition(output.compositionId);
  if (action.kind!=='compose_idml' || action.planId!==output.planId || action.expectedVersion!==output.planVersion ||
      !plan || plan.isSampleData || plan.projectId!==selection.projectId || plan.version!==output.planVersion ||
      !isIssueCompositionRecordComplete(record) || record.projectId!==plan.projectId || record.planId!==plan.planId ||
      record.planVersion!==plan.version || record.derivativeSha256!==output.derivativeSha256 ||
      record.idmlSourceFileId!==action.layoutFileId || record.idmlSourceSha256!==action.layoutSha256 ||
      record.articles.length!==plan.articles.length) throw new IssueError('RUN_DELIVERY_CHANGED');
  return {plan,policy:recipe.policy??PagePolicy.parse({}),deferredImages:recipe.intake?.deferredImages.length??0,
    minimumPpi:recipe.images?.minimumPpi??300,selection:{projectId:plan.projectId,planId:plan.planId,
      expectedVersion:plan.version,compositionId:output.compositionId,derivativeSha256:output.derivativeSha256}};
}

// History remains available even if the active plan has moved on or a document was relocated.
export async function runHistory(root:string,selection:Selection) {
  const recipe=await savedRecipe(root,selection);
  const items=[];
  let blocked=false;
  for (const stage of ['create_issue','bind_stories','plan_images','compose_idml'] as const) {
    const receipt=await past(root,selection,stage);
    if (!receipt) continue;
    const {created,action}=await loadProposal(root,receipt.requestId);
    if (action.kind!==stage) throw new IssueError('REQUEST_SCOPE_CHANGED');
    const resolution=receipt.state==='applied'?'recorded':
      receipt.state==='pending'?'await-editor':
      receipt.state==='expired' || receipt.state==='declined' || receipt.state==='stale'?'review-before-new-intent':
      'reconcile-do-not-retry';
    if (resolution!=='recorded') blocked=true;
    items.push({stage,created,requestId:receipt.requestId,state:receipt.state,resolution,
      expiresAt:receipt.state==='pending'?created+lifetime:undefined,
      beforeVersion:'expectedVersion' in action?action.expectedVersion:undefined,
      planId:'planId' in receipt?receipt.planId:undefined,
      afterVersion:'planVersion' in receipt?receipt.planVersion:undefined,
      compositionId:'compositionId' in receipt?receipt.compositionId:undefined});
  }
  return {...selection,parentRunRef:recipe.parentRunRef,items,blocked,
    next:blocked?'inspect-request-outcome':'resume_issue_run',historyOnly:true,publicationApproved:false};
}
