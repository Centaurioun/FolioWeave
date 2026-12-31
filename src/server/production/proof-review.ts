import type { readNativeDelivery } from '../native-issue-delivery.ts';

type Evidence = Awaited<ReturnType<typeof readNativeDelivery>>['receipt'];
type Finding = {
  code:string; priority:'inspect'|'notice'; position?:number; page?:number; through?:number;
  count?:number; tracking?:number; ppi?:number;
};

// Only report measured facts. Single lines and empty frames may be intentional.
export function proofReview(receipt:Evidence,offset:number,minimumPpi:number) {
  const findings:Finding[] = [];
  const positions = new Set<number>();
  function physical(index:number|null) {
    if (index===null) return undefined;
    if (index<0 || index>=receipt.pages) throw new Error('PAGE_OUTSIDE_PROOF');
    return index+1;
  }
  for (const article of receipt.articles) {
    const {position,emptyFrameCount,unmeasuredFrameCount} = article;
    const page=physical(article.firstComposedPageIndex);
    const through=physical(article.lastComposedPageIndex);
    if (positions.has(position) || (page && through && through<page)) throw new Error('AMBIGUOUS_ARTICLE_RANGE');
    positions.add(position);
    const range = {position,page,through};
    if (!page || !through) findings.push({...range,priority:'inspect',code:'ARTICLE_RANGE_UNKNOWN'});
    if (unmeasuredFrameCount) findings.push({...range,priority:'inspect',code:'UNMEASURED_FRAMES',count:unmeasuredFrameCount});
    if (emptyFrameCount) findings.push({...range,priority:'notice',code:'EMPTY_FRAMES',count:emptyFrameCount});
    for (const index of new Set(article.singleLineFramePageIndices))
      findings.push({position,page:physical(index),priority:'notice',code:'SINGLE_LINE_FRAME'});
    const change = receipt.fitChanges.find(c=>c.position===position);
    if (change) findings.push({...range,priority:'inspect',code:'TRACKING_ADJUSTED',tracking:change.tracking});
  }
  const repairs = receipt.linkRepairs;
  if (repairs?.restored) findings.push({priority:'notice',code:'STAGED_LINKS_RESTORED',count:repairs.restored});
  if (repairs?.datesReset) findings.push({priority:'notice',code:'STAGED_LINK_DATES_RESET',count:repairs.datesReset});
  const roots = receipt.reopenedLinkRoots;
  if (!roots) findings.push({priority:'inspect',code:'LINK_ROOTS_UNMEASURED'});
  if (roots?.outside) findings.push({priority:'inspect',code:'EXTERNAL_LINK_TARGETS',count:roots.outside});
  if (roots?.unresolved) findings.push({priority:'inspect',code:'UNRESOLVED_LINK_TARGETS',count:roots.unresolved});
  if (receipt.flowAdjustments?.rolledBack) findings.push({priority:'inspect',code:'PARAGRAPH_FLOW_ROLLED_BACK'});
  const graphics = receipt.graphicReview;
  if (!graphics) findings.push({priority:'inspect',code:'GRAPHICS_NOT_MEASURED'});
  else {
    if (graphics.measured > graphics.total || graphics.lowestResolutions.length !== Math.min(12,graphics.measured) ||
        graphics.lowestResolutions.some((g,i,all) => i > 0 && g.minimumPpi < all[i-1].minimumPpi)) {
      throw new Error('INCONSISTENT_GRAPHIC_MEASUREMENTS');
    }
    if (graphics.measured<graphics.total) findings.push({priority:'inspect',code:'UNKNOWN_RESOLUTION',
      count:graphics.total-graphics.measured});
    for (const image of graphics.lowestResolutions) {
      const page = physical(image.pageIndex);
      if (page === undefined) findings.push({priority:'inspect',code:'GRAPHIC_PAGE_UNKNOWN',ppi:image.minimumPpi});
      if (image.minimumPpi<minimumPpi) findings.push({priority:'inspect',code:'BELOW_REVIEW_PPI',
        page,ppi:image.minimumPpi});
    }
    if (graphics.measured>graphics.lowestResolutions.length &&
        graphics.lowestResolutions.every(g=>g.minimumPpi<minimumPpi))
      findings.push({priority:'inspect',code:'FULL_RESOLUTION_LIST_UNAVAILABLE'});
  }
  findings.sort((a,b)=>Number(a.priority==='notice')-Number(b.priority==='notice') ||
    (a.page??Infinity)-(b.page??Infinity) || (a.position??0)-(b.position??0));
  return {proof:'native-app-verified',pdfSha256:receipt.pdf.sha256,pages:receipt.pages,
    minimumPpi,thresholdPurpose:'editorial-review-only',total:findings.length,
    items:findings.slice(offset,offset+12),nextOffset:offset+12<findings.length?offset+12:null,
    pagesAreOneBased:true,visualApprovalRequired:true,printReady:false,publicationApproved:false};
}

export function proofSpreads(receipt:Evidence,offset:number) {
  const groups = receipt.spreadPages;
  if (!groups?.length || groups.some(g=>!g.length) || groups.flat().length!==receipt.pages ||
      groups.flat().some((p,i)=>p!==i+1)) throw new Error('SPREAD_MAP_UNAVAILABLE');
  const items = groups.slice(offset,offset+8).map((pages,i)=>({
    spread:offset+i+1,pageCount:pages.length,pages:pages.slice(0,16),truncated:pages.length>16,
  }));
  return {pdfSha256:receipt.pdf.sha256,items,total:groups.length,
    nextOffset:offset+items.length<groups.length?offset+items.length:null};
}
