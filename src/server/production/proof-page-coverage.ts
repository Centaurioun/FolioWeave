import type { readNativeDelivery } from '../native-issue-delivery.ts';
import type { PdfInspectionRawResult } from '../../../packages/native-bridge/src/r05/contracts.ts';

export type Evidence = Awaited<ReturnType<typeof readNativeDelivery>>['receipt'];
export type Finding = {
  code:string; priority:'inspect'|'notice'; position?:number; page?:number; through?:number;
  count?:number; tracking?:number; ppi?:number;
};

// A PDF with no extractable text can be an image page. Never call it blank,
// and never echo the extracted text through an inspection response.
export function summarizeProofText(pdf: PdfInspectionRawResult | null, expected: number) {
  const texts = pdf?.pageCount === expected && pdf.pagesText.length === expected ? pdf.pagesText : [];
  const noText = texts.flatMap((text, i) => typeof text === 'string' && !text.trim() ? [i + 1] : []);
  const withText = texts.filter(text => typeof text === 'string' && text.trim()).length;
  return { withText, withoutText: noText.length, unassessed: expected - withText - noText.length,
    noTextPages: noText.slice(0, 12), truncated: noText.length > 12 };
}

export function validSpreads(groups: Evidence['spreadPages'], count: number): groups is number[][] {
  if (!groups?.length) return false;
  let current = 0;
  return groups.every(group => group.length &&
    group.every(page => page === ++current)) && current === count;
}

export function physical(index: number | null, count: number) {
  if (index === null) return undefined;
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error('PAGE_OUTSIDE_PROOF');
  return index + 1;
}

function articlePages(article: Evidence['articles'][number]) {
  const indices = new Set(article.occupiedPageIndices);
  if (article.firstComposedPageIndex !== null) indices.add(article.firstComposedPageIndex);
  if (article.lastComposedPageIndex !== null) indices.add(article.lastComposedPageIndex);
  return indices;
}

function recordOccupancy(receipt: Evidence, mark: (page: number, reason: string) => void) {
  const adjusted = new Set<number>();
  const changed = new Set(receipt.fitChanges?.map(change => change.position));
  for (const article of receipt.articles) {
    const first = article.firstComposedPageIndex;
    const changedArticle = changed.has(article.position);
    for (const index of articlePages(article)) {
      const page = physical(index, receipt.pages)!;
      const role = index === first ? 'opening' : 'continuation';
      mark(page, first === null ? 'article' : role);
      if (changedArticle) adjusted.add(page);
    }
  }
  for (const image of receipt.images ?? []) mark(physical(image.pageIndex, receipt.pages)!, 'image');
  return adjusted;
}

// Occupancy is a measurement of frames and placements. It cannot establish
// that a PDF was rendered correctly. In particular, do not fill range gaps.
export function pageCoverage(receipt: Evidence, findings: Finding[], offset: number) {
  const reasons = new Map<number, Set<string>>();
  function mark(page: number, reason: string) {
    const entry = reasons.get(page) ?? new Set<string>();
    entry.add(reason);
    reasons.set(page, entry);
  }
  const adjusted = recordOccupancy(receipt, mark);
  const occupied = new Set(reasons.keys());
  for (const finding of findings) if (finding.page) mark(finding.page, finding.code);
  const groups = receipt.spreadPages;
  const mapped = validSpreads(groups, receipt.pages);
  for (const group of mapped ? groups : []) {
    if (!group.some(page => adjusted.has(page))) continue;
    group.forEach(page => mark(page, 'adjusted-spread'));
  }
  const items = [];
  const end = Math.min(receipt.pages, offset + 12);
  for (let page = offset + 1; page <= end; page++) {
    items.push({ page, occupancy: occupied.has(page) ? 'observed' : 'unassessed',
      reasons: [...(reasons.get(page) ?? [])] });
  }
  return { observed: occupied.size, unassessed: receipt.pages - occupied.size,
    spreadMapAvailable: mapped, visualReview: 'required', items, nextOffset: end < receipt.pages ? end : null };
}
