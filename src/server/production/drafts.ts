import { replaceableFrames } from './linked-frames.ts';
import { z } from 'zod';
import {
  CompositionDraft, ImagePlanDraft, LayoutSelection, ProposalHash, ProposalId,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { eligibleStories, loadLayout, prepareComposition, prepareBindings, storyRef } from '../agent-layout.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { previewTransfer } from '../issue-transfer-preview.ts';
import { imageTargets, plannedImageSource, prepareImagePlan } from '../issue-image-plan.ts';
import { imageFitEstimator } from '../image-fit-review.ts';
import { allocateStories } from '../story-allocation.ts';
import type { ProjectRepository } from '../repository.ts';
import { reviewSectionPages } from '../section-page-review.ts';
import { PagePolicy } from './pages.ts';
import { IssueError } from './issue.ts';

export const AutomaticStyles = LayoutSelection.extend({
  overrides: CompositionDraft.pick({styles:true,characterStyles:true,templateTypography:true,emphasis:true}).partial().optional(),
});

export async function styleDraft(repo:ProjectRepository,input:z.infer<typeof AutomaticStyles>,key:string) {
  const {overrides,...selection} = input;
  const layout = loadLayout(repo,selection);
  const mappings = new Map<string,{sourceRef:string;kind:string;target:string|null;count:number}>();
  const unresolved: {position:number;reason:string;reference?:string}[] = [];
  const para = new Map(overrides?.styles?.map(v=>[v.sourceRef,v.paragraphRef] as const));
  const chars = new Map(overrides?.characterStyles?.map(v=>[v.sourceRef,v.characterRef] as const));
  if (para.size!==(overrides?.styles?.length??0) || chars.size!==(overrides?.characterStyles?.length??0))
    throw new IssueError('DUPLICATE_OVERRIDE');
  const required = new Set<string>();
  const ordered = [...layout.plan.articles].sort((a,b)=>a.position-b.position);
  for (const {position} of ordered) {
    const transfer = await previewTransfer(repo,selection,position,overrides?.templateTypography?.spacerParagraphRef,layout);
    if (!transfer.bindingConfirmed) unresolved.push({position,reason:'CONFIRM_STORY'});
    if (transfer.transfer!=='reviewable') unresolved.push({position,reason:transfer.transfer});
    for (const emphasis of transfer.emphasis) required.add(emphasis);
    for (const row of transfer.styles) {
      const override = (row.kind==='paragraph'?para:chars).get(row.sourceRef);
      const target = override ?? row.reference;
      const prior = mappings.get(row.sourceRef);
      if (prior && (prior.target!==target || prior.kind!==row.kind)) throw new IssueError('INCONSISTENT_STYLE_TARGET');
      if (!prior && !target) unresolved.push({position,reason:row.match,reference:row.sourceRef});
      mappings.set(row.sourceRef,{sourceRef:row.sourceRef,kind:row.kind,target,count:(prior?.count??0)+row.occurrences});
    }
  }
  for (const ref of para.keys()) if (mappings.get(ref)?.kind!=='paragraph') throw new IssueError('UNUSED_OVERRIDE');
  for (const ref of chars.keys()) if (mappings.get(ref)?.kind!=='character') throw new IssueError('UNUSED_OVERRIDE');
  const rows = [...mappings.values()];
  const missingEmphasis = [...required].filter(k=>!Object.hasOwn(overrides?.emphasis??{},k));
  const snapshot = fingerprint([layout.plan,selection,rows,unresolved,overrides??null]);
  const review = {snapshot,rows,unresolved,missingEmphasis,articleCount:ordered.length};
  if (missingEmphasis.length || unresolved.length) return {...review,prepared:null};
  const draft = CompositionDraft.parse({...selection,
    styles:rows.filter(r=>r.kind==='paragraph').map(r=>({sourceRef:r.sourceRef,paragraphRef:r.target})),
    characterStyles:rows.filter(r=>r.kind==='character').map(r=>({sourceRef:r.sourceRef,characterRef:r.target})),
    ...(overrides?.emphasis?{emphasis:overrides.emphasis}:{}),
    ...(overrides?.templateTypography?{templateTypography:overrides.templateTypography}:{})});
  const prepared = await prepareComposition(repo,draft,key);
  return {...review,prepared:{draft,digest:prepared.digest,review:prepared.review}};
}

export const ImageBatch = LayoutSelection.extend({
  sources:z.array(z.object({frameRef:ProposalHash.optional(),position:z.number().int().positive(),fileId:ProposalId,sourceSha256:ProposalHash}).strict()).min(1).max(40),
  minimumPpi:z.number().int().min(1).max(2400).default(240),
  allowedFrames:z.array(ProposalHash).max(100).optional(),
  maximumEmptyPercent:z.number().min(0).max(100).default(30),
});
export function imageBatch(repo:ProjectRepository,input:z.infer<typeof ImageBatch>) {
  const {sources,minimumPpi,maximumEmptyPercent,allowedFrames,...selection} = input;
  const {report,plan} = loadLayout(repo,selection);
  const prior = plan.plannedImages ?? [];
  const used = new Set(prior.map(a=>a.frameRef));
  const hashes = new Set(prior.map(a=>a.sourceSha256));
  const frames=replaceableFrames(plan,report);
  const pool=new Set(allowedFrames??[]);
  if (pool.size!==(allowedFrames?.length??0) || [...pool].some(ref=>!frames.some(f=>f.frameRef===ref)))
    throw new IssueError('REVIEW_REPLACEMENT_FRAME_POOL');
  const selected=new Set(sources.flatMap(source=>source.frameRef?[source.frameRef]:[]));
  if (selected.size!==sources.filter(s=>s.frameRef).length) throw new IssueError('DUPLICATE_FRAME_SELECTION');
  let totalBytes=0;
  for (const image of prior) totalBytes+=plannedImageSource(repo,plan.projectId,image.fileId,image.sourceSha256).sizeBytes;
  const candidates = sources.map(row=>{
    if (hashes.has(row.sourceSha256)) throw new IssueError('DUPLICATE_IMAGE_REVIEW_REQUIRED');
    hashes.add(row.sourceSha256);
    const item = plan.articles.find(a=>a.position===row.position);
    if (!item?.targetStoryId || item.targetIssueFileId!==report.fileId || item.bindingStatus!=='confirmed' ||
        item.locked || plan.sectionConstraints?.some(s=>s.sectionId===item.sectionId && s.locked))
      throw new IssueError('CONFIRMED_UNLOCKED_TARGET_REQUIRED');
    const file = plannedImageSource(repo,plan.projectId,row.fileId,row.sourceSha256);
    totalBytes+=file.sizeBytes;
    if (totalBytes>128*1024*1024 || prior.length+sources.length>100) throw new IssueError('NATIVE_IMAGE_LIMIT');
    const estimate = imageFitEstimator(repo.getFileBuffer(file.fileId)!);
    const pages = new Set(report.textFrames.filter(f=>f.parentStoryId===item.targetStoryId && f.isVisible &&
      f.parentStoryResolved && f.pageId && f.spreadType==='document-spread' && f.resolutionConfidence==='exact')
      .map(f=>JSON.stringify([f.spreadId,f.pageId])));
    const fits = frames.flatMap(({frameRef,frame,page,positions})=>{
      if (!positions.includes(row.position)) return [];
      if (row.frameRef?row.frameRef!==frameRef:!pool.has(frameRef) || selected.has(frameRef) || positions.length!==1)
        return [];
      if (!pages.has(JSON.stringify([frame.spreadId,frame.pageId]))) return [];
      const fit = estimate(frame,'contain');
      if (!fit || fit.estimatedPpi<minimumPpi || fit.emptyPercent>maximumEmptyPercent) return [];
      return [{frameRef,page,replacesLink:Boolean(frame.linkedResourceUri),ppi:fit.estimatedPpi,empty:fit.emptyPercent}];
    }).sort((a,b)=>a.empty-b.empty || b.ppi-a.ppi || a.frameRef.localeCompare(b.frameRef));
    return {row,fits};
  }).sort((a,b)=>a.fits.length-b.fits.length || a.row.position-b.row.position || a.row.fileId.localeCompare(b.row.fileId));
  // Augmenting paths preserve scarce slots when another image has multiple choices.
  const owner = new Map<string,number>();
  function assign(index:number,seen:Set<string>):boolean {
    for (const fit of candidates[index].fits) {
      if (seen.has(fit.frameRef)) continue;
      seen.add(fit.frameRef);
      const priorOwner = owner.get(fit.frameRef);
      if (priorOwner!==undefined && !assign(priorOwner,seen)) continue;
      owner.set(fit.frameRef,index);
      return true;
    }
    return false;
  }
  candidates.forEach((_,i)=>assign(i,new Set()));
  const rows = candidates.map(({row,fits},index)=>{
    const fit = fits.find(f=>owner.get(f.frameRef)===index);
    return {...row,match:fit??null,eligibleFrames:fits.length,
      reason:fit?null:!row.frameRef && !pool.size?'SELECT_REPLACEMENT_FRAME':'REVIEW_FRAME_OR_FIT'};
  });
  const assignments = rows.flatMap(({position,fileId,sourceSha256,match})=>match?
    [{position,fileId,sourceSha256,frameRef:match.frameRef,fit:'contain' as const}]:[]);
  const draft = assignments.length===sources.length ? ImagePlanDraft.parse({...selection,assignments,remove:[]}) : null;
  const digest = draft ? prepareImagePlan(repo,draft).digest : null;
  return {rows,draft,digest,unmatched:sources.length-assignments.length};
}

export const OrderedLayout = LayoutSelection.extend({
  fixedStarts:PagePolicy.shape.fixedStarts,
  reservedPages:z.array(z.number().int().min(1).max(2000)).max(500).default([]),
  excludedStories:z.array(ProposalHash).max(200).default([]),
});
export function orderedLayout(repo:ProjectRepository,input:z.infer<typeof OrderedLayout>) {
  const {reservedPages,excludedStories,fixedStarts,...selection} = input;
  const {report,plan} = loadLayout(repo,selection);
  const pages = report.spreads.filter(s=>s.spreadType==='document-spread').flatMap(s=>s.pages);
  const index = new Map(pages.map((p,i)=>[p.pageId,i+1]));
  if (index.size!==pages.length) throw new IssueError('AMBIGUOUS_LAYOUT_PAGES');
  const reserved = new Set(reservedPages);
  const excluded = new Set(excludedStories);
  for (const a of plan.articles) if (a.targetIssueFileId===report.fileId && a.targetStoryId)
    excluded.add(storyRef(report,a.targetStoryId));
  const frames = new Map(report.textFrames.map(f=>[f.frameId,f]));
  const slots = [...eligibleStories(report)].flatMap(([ref,{story}])=>{
    if (excluded.has(ref) || !story.characterCount) return [];
    const chain = story.referencedByFrameIds.map(id=>frames.get(id));
    const coords = chain.flatMap(frame=>{
      const page = frame?.pageId && index.get(frame.pageId);
      if (!frame || !page || reserved.has(page) || page>plan.targetPageBudget || !frame.worldBounds ||
          frame.parentStoryId!==story.storyId || !frame.isVisible || !frame.parentStoryResolved ||
          frame.resolutionConfidence!=='exact' || frame.spreadType!=='document-spread') return [];
      return [{page,top:frame.worldBounds.top,left:frame.worldBounds.left}];
    }).sort((a,b)=>a.page-b.page||a.top-b.top||a.left-b.left);
    return coords.length && coords.length===chain.length?[{ref,...coords[0]}]:[];
  }).sort((a,b)=>a.page-b.page||a.top-b.top||a.left-b.left||a.ref.localeCompare(b.ref));
  if (!slots.length || slots.length>200) throw new IssueError('SELECT_STORY_SUBSET');
  const orderedStoryRefs = slots.map(s=>s.ref);
  const pins = new Map(fixedStarts.map(p=>[p.position,p.page]));
  if (pins.size!==fixedStarts.length || reserved.size!==reservedPages.length ||
      reservedPages.some(p=>p>pages.length)) throw new IssueError('INVALID_PAGE_RULES');
  const allowed = new Map<number,Set<string>>();
  for (const [position,page] of pins) {
    if (reserved.has(page) || page>pages.length || !plan.articles.some(a=>a.position===position))
      throw new IssueError('INVALID_FIXED_START');
  }
  const existing = new Map<number,number>();
  for (const item of plan.articles) {
    if (item.bindingStatus!=='confirmed') continue;
    if (!item.targetStoryId || item.targetIssueFileId!==report.fileId) throw new IssueError('EXISTING_TARGET_CHANGED');
    const framePages = report.textFrames.filter(f=>f.parentStoryId===item.targetStoryId && f.isVisible)
      .flatMap(f=>f.pageId && index.has(f.pageId)?[index.get(f.pageId)!]:[]);
    if (!framePages.length) throw new IssueError('EXISTING_TARGET_CHANGED');
    const firstPage=Math.min(...framePages);
    if (pins.has(item.position) && pins.get(item.position)!==firstPage) throw new IssueError('FIXED_START_CONFLICT');
    existing.set(item.position,firstPage);
  }
  for (const item of plan.articles) {
    if (item.bindingStatus!=='unassigned') continue;
    const section=plan.sectionConstraints?.find(s=>s.sectionId===item.sectionId);
    const pin=pins.get(item.position);
    const choices=slots.filter(slot=>{
      if (pin!==undefined && pin!==slot.page) return false;
      if (section?.lockedStartPage && (slot.page<section.lockedStartPage ||
        (section.fixedPageCount && slot.page>=section.lockedStartPage+section.fixedPageCount))) return false;
      for (const [pos,page] of existing) if (pos<item.position?slot.page<page:slot.page>page) return false;
      return true;
    });
    allowed.set(item.position,new Set(choices.map(c=>c.ref)));
  }
  const first = allocateStories(repo,{...selection,orderedStoryRefs,offset:0},allowed);
  const items = [...first.items];
  for (let offset=first.nextOffset;offset!==null;) {
    const page = allocateStories(repo,{...selection,orderedStoryRefs,offset,expectedSnapshot:first.snapshot},allowed);
    items.push(...page.items);
    offset = page.nextOffset;
  }
  const assignments = items.flatMap(i=>i.assignment?[i.assignment]:[]);
  const candidate={...selection,assignments};
  const conflicts:string[]=[];
  if (!first.unmatched && assignments.length) {
    const projected=prepareBindings(repo,candidate).plan;
    const newTargets=new Set(assignments.map(a=>a.storyRef));
    // Simulate the proposed frame occupancy only. Do not persist confirmation.
    const articles=projected.articles.map(a=>a.targetStoryId && a.targetIssueFileId===report.fileId &&
      newTargets.has(storyRef(report,a.targetStoryId))?{...a,bindingStatus:'confirmed' as const}:a);
    const check=reviewSectionPages({...projected,articles},report.fileId,report,reservedPages);
    if (check.unassigned.length) conflicts.push('UNRESOLVED_ARTICLE_FRAMES');
    if (check.collisions.length) conflicts.push('RESERVED_OR_FIXED_SECTION');
    if (check.checks.some(c=>c.findings.length)) conflicts.push('SECTION_CONSTRAINTS');
  }
  return {items,snapshot:first.snapshot,unmatched:first.unmatched,omitted:first.omittedPlanItems,conflicts,
    draft:first.unmatched || !assignments.length || conflicts.length ? null : candidate};
}
