import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { z } from 'zod';
import { PagePolicy, planPages } from './pages.ts';

const index=z.number().int().nonnegative();
export const NativePageEvidence=z.object({
  pdfSha256:z.string().regex(/^[0-9a-f]{64}$/),pages:z.number().int().positive().max(10000),
  pageLabels:z.array(z.string().max(128).nullable()).max(10000).optional(),
  articles:z.array(z.object({
    position:z.number().int().positive(),firstComposedPageIndex:index.nullable(),
    lastComposedPageIndex:index.nullable(),occupiedPageIndices:z.array(index).max(10000).optional(),
    unmeasuredFrameCount:index,
  })).min(1).max(100),
  imagePageIndices:z.array(index).max(100),
});

export function measuredPagePlan(plan:VersionedIssuePlan,policy:z.infer<typeof PagePolicy>,data:unknown) {
  const proof=NativePageEvidence.parse(data);
  const actual=new Map(proof.articles.map(a=>[a.position,a]));
  if (actual.size!==proof.articles.length || actual.size!==plan.articles.length)
    throw new Error('ARTICLE_COUNT_CHANGED');
  const schedule=planPages(plan,policy);
  const reserved=new Set(policy.reservedPages);
  const fixed=new Map(policy.fixedStarts.map(p=>[p.position,p.page]));
  const occupied=new Map<string,Set<number>>();
  const issues:string[]=[];
  const labels=proof.pageLabels?.length===proof.pages?proof.pageLabels:undefined;
  const known=labels?.filter((v):v is string=>!!v?.trim())??[];
  if (known.length!==proof.pages) issues.push('PAGE_LABELS_INCOMPLETE');
  if (new Set(known).size!==known.length) issues.push('REPEATED_PAGE_LABELS');
  if (!schedule.complete) issues.push('INCOMPLETE_ESTIMATE');
  if (proof.pages>plan.targetPageBudget) issues.push('PAGE_BUDGET_EXCEEDED');
  if (policy.reservedPages.some(p=>p>proof.pages)) issues.push('RESERVED_PAGE_ABSENT');
  const physical=(value:number)=>{
    if (value>=proof.pages) throw new Error('PAGE_OUTSIDE_PROOF');
    return value+1;
  };
  const imageConflicts=proof.imagePageIndices.map(physical).filter(page=>reserved.has(page));
  if (imageConflicts.length) issues.push('IMAGE_ON_RESERVED_PAGE');
  let previous=0;
  const articles=[...plan.articles].sort((a,b)=>a.position-b.position).map(item=>{
    const a=actual.get(item.position);
    if (!a) throw new Error('ARTICLE_NOT_MEASURED');
    const estimate=schedule.placements.find(p=>p.position===item.position);
    const start=a.firstComposedPageIndex===null?null:physical(a.firstComposedPageIndex);
    const end=a.lastComposedPageIndex===null?null:physical(a.lastComposedPageIndex);
    const pages=a.occupiedPageIndices?.map(physical);
    const findings:string[]=[];
    if (start===null || end===null || !pages?.length || a.unmeasuredFrameCount) findings.push('INCOMPLETE_MEASUREMENT');
    if (start!==null && end!==null) {
      if (start<previous || end<start || pages?.some((p,i)=>i>0 && p<pages[i-1])) findings.push('CHECK_READING_ORDER');
      if (fixed.has(item.position) && fixed.get(item.position)!==start) findings.push('PINNED_START_MOVED');
      previous=start;
    }
    const collisions=pages?.filter(p=>reserved.has(p))??[];
    if (collisions.length) findings.push('RESERVED_PAGE_USED');
    for (const page of pages??[]) {
      if (plan.sectionConstraints?.some(s=>s.sectionId!==item.sectionId && s.lockedStartPage && s.fixedPageCount &&
        page>=s.lockedStartPage && page<s.lockedStartPage+s.fixedPageCount)) {
        if (!findings.includes('FIXED_SECTION_USED')) findings.push('FIXED_SECTION_USED');
      }
      if (!item.sectionId) continue;
      const set=occupied.get(item.sectionId)??new Set<number>();
      set.add(page);
      occupied.set(item.sectionId,set);
    }
    return {kind:'article',position:item.position,start,end,
      untrustedStartLabel:start?labels?.[start-1]??null:null,untrustedEndLabel:end?labels?.[end-1]??null:null,estimatedStart:estimate?.start,estimatedEnd:estimate?.end,
      shifted:estimate && start && end?estimate.start!==start || estimate.end!==end:null,
      firstReservedPages:collisions.slice(0,8),reservedCount:collisions.length,findings};
  });
  const sections=(plan.sectionConstraints??[]).map((section,i)=>{
    const rows=[...(occupied.get(section.sectionId)??[])].sort((a,b)=>a-b);
    const start=rows[0]??null,end=rows.at(-1)??null;
    const span=start && end?end-start+1:0;
    const findings:string[]=[];
    if (!span) findings.push('SECTION_NOT_MEASURED');
    if (section.lockedStartPage && section.lockedStartPage!==start) findings.push('SECTION_START_MOVED');
    if (start && (section.startPageParity==='recto' && start%2===0 ||
        section.startPageParity==='verso' && start%2===1)) findings.push('SECTION_PARITY');
    if (section.fixedPageCount && span!==section.fixedPageCount ||
        section.minPageBudget && span<section.minPageBudget ||
        section.maxPageBudget && span>section.maxPageBudget) findings.push('SECTION_SPAN');
    return {kind:'section',sectionIndex:i,start,end,findings};
  });
  const rows=[...articles,...sections];
  return {rows,summary:{pdfSha256:proof.pdfSha256,physicalPages:proof.pages,budget:plan.targetPageBudget,
    pageNumbers:'one-based-physical',printedFoliosVerified:false,issues,conflictingImagePages:imageConflicts,
    articlesShifted:articles.filter(a=>a.shifted).length,rowsNeedingReview:rows.filter(r=>r.findings.length).length,
    evidence:'native-composition',visualApprovalRequired:true,printReady:false}};
}
