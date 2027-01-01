import { pageCoverage, physical, validSpreads, type Evidence, type Finding } from './proof-page-coverage.ts';

function articleFindings(receipt: Evidence, findings: Finding[]) {
  const positions = new Set<number>();
  const changes = new Map(receipt.fitChanges?.map(change => [change.position, change]));
  for (const article of receipt.articles) {
    const {position,emptyFrameCount,unmeasuredFrameCount} = article;
    const page=physical(article.firstComposedPageIndex, receipt.pages);
    const through=physical(article.lastComposedPageIndex, receipt.pages);
    if (positions.has(position)) throw new Error('AMBIGUOUS_ARTICLE_RANGE');
    if (page && through && through < page) throw new Error('AMBIGUOUS_ARTICLE_RANGE');
    positions.add(position);
    const range = {position,page,through};
    if (!page || !through) findings.push({...range,priority:'inspect',code:'ARTICLE_RANGE_UNKNOWN'});
    if (unmeasuredFrameCount) findings.push({...range,priority:'inspect',code:'UNMEASURED_FRAMES',count:unmeasuredFrameCount});
    if (emptyFrameCount) findings.push({...range,priority:'notice',code:'EMPTY_FRAMES',count:emptyFrameCount});
    for (const index of new Set(article.singleLineFramePageIndices))
      findings.push({position,page:physical(index, receipt.pages),priority:'notice',code:'SINGLE_LINE_FRAME'});
    const change = changes.get(position);
    if (change) findings.push({...range,priority:'inspect',code:'TRACKING_ADJUSTED',tracking:change.tracking});
  }
}

function documentFindings(receipt: Evidence, findings: Finding[]) {
  const repairs = receipt.linkRepairs;
  if (repairs?.restored) findings.push({priority:'notice',code:'STAGED_LINKS_RESTORED',count:repairs.restored});
  if (repairs?.datesReset) findings.push({priority:'notice',code:'STAGED_LINK_DATES_RESET',count:repairs.datesReset});
  const roots = receipt.reopenedLinkRoots;
  if (!roots) findings.push({priority:'inspect',code:'LINK_ROOTS_UNMEASURED'});
  if (roots?.outside) findings.push({priority:'inspect',code:'EXTERNAL_LINK_TARGETS',count:roots.outside});
  if (roots?.unresolved) findings.push({priority:'inspect',code:'UNRESOLVED_LINK_TARGETS',count:roots.unresolved});
  if (receipt.flowAdjustments?.rolledBack) findings.push({priority:'inspect',code:'PARAGRAPH_FLOW_ROLLED_BACK'});
}

function validateGraphicCounts({ total, measured, lowestResolutions }: NonNullable<Evidence['graphicReview']>) {
  const correctLength = lowestResolutions.length === Math.min(12, measured);
  const unordered = lowestResolutions.some((g, i, all) => i > 0 && g.minimumPpi < all[i-1].minimumPpi);
  if (measured > total || !correctLength || unordered) throw new Error('INCONSISTENT_GRAPHIC_MEASUREMENTS');
}

function graphicFindings(receipt: Evidence, findings: Finding[], minimumPpi: number) {
  const graphics = receipt.graphicReview;
  if (!graphics) {
    findings.push({ priority: 'inspect', code: 'GRAPHICS_NOT_MEASURED' });
    return;
  }
  validateGraphicCounts(graphics);
  const { total, measured, lowestResolutions } = graphics;
  if (measured < total) findings.push({ priority: 'inspect', code: 'UNKNOWN_RESOLUTION', count: total - measured });
  for (const image of lowestResolutions) {
    const page = physical(image.pageIndex, receipt.pages);
    const ppi = image.minimumPpi;
    if (page === undefined) findings.push({ priority: 'inspect', code: 'GRAPHIC_PAGE_UNKNOWN', ppi });
    if (ppi < minimumPpi) findings.push({ priority: 'inspect', code: 'BELOW_REVIEW_PPI', page, ppi });
  }
  if (measured > lowestResolutions.length && lowestResolutions.every(g => g.minimumPpi < minimumPpi)) {
    findings.push({ priority: 'inspect', code: 'FULL_RESOLUTION_LIST_UNAVAILABLE' });
  }
}

// Only report measured facts. Single lines and empty frames may be intentional.
export function proofReview(receipt: Evidence, offset: number, minimumPpi: number) {
  if (!Number.isSafeInteger(receipt.pages) || receipt.pages < 1) throw new Error('INVALID_PROOF_WINDOW');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('INVALID_PROOF_WINDOW');
  const findings: Finding[] = [];
  articleFindings(receipt, findings);
  documentFindings(receipt, findings);
  graphicFindings(receipt, findings, minimumPpi);
  findings.sort((a,b)=>Number(a.priority==='notice')-Number(b.priority==='notice') ||
    (a.page??Infinity)-(b.page??Infinity) || (a.position??0)-(b.position??0));
  return {proof:'native-app-verified',pdfSha256:receipt.pdf.sha256,pages:receipt.pages,
    minimumPpi,thresholdPurpose:'editorial-review-only',total:findings.length,
    pageCoverage: pageCoverage(receipt, findings, offset),
    items:findings.slice(offset,offset+12),nextOffset:offset+12<findings.length?offset+12:null,
    pagesAreOneBased:true,visualApprovalRequired:true,printReady:false,publicationApproved:false};
}

export function proofSpreads(receipt:Evidence,offset:number) {
  const groups = receipt.spreadPages;
  if (!validSpreads(groups, receipt.pages)) throw new Error('SPREAD_MAP_UNAVAILABLE');
  const items = groups.slice(offset,offset+8).map((pages,i)=>({
    spread:offset+i+1,pageCount:pages.length,pages:pages.slice(0,16),truncated:pages.length>16,
  }));
  return {pdfSha256:receipt.pdf.sha256,items,total:groups.length,
    nextOffset:offset+items.length<groups.length?offset+items.length:null};
}
