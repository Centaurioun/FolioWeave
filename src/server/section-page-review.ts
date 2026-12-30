import type { IdmlInspectionReport, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';

export function reviewSectionPages(plan: VersionedIssuePlan, layoutId: string, report: IdmlInspectionReport,
  reserved: readonly number[] = []) {
  const pages = report.spreads.filter(s => s.spreadType === 'document-spread').flatMap(s => s.pages);
  const indices = new Map(pages.map((p, i) => [p.pageId, i + 1]));
  if (indices.size !== pages.length || !pages.length || reserved.some(n => n < 1 || n > pages.length)) {
    throw new Error('INVALID_PAGE_RANGE');
  }
  const blocked = new Set(reserved);
  const frames = new Map(report.textFrames.map(f => [f.frameId, f]));
  const flows = new Map(analyzeStoryFlows(report).map(f => [f.storyId, f]));
  const sections = plan.sectionConstraints ?? [];
  const unassigned: number[] = [];
  const collisions: Array<{ position: number; page: number; reason: string }> = [];
  const occupied = new Map<string, Set<number>>();
  for (const article of plan.articles) {
    const story = article.targetStoryId;
    const flow = story && flows.get(story);
    if (!flow || article.targetIssueFileId !== layoutId || article.bindingStatus !== 'confirmed' ||
        flow.status !== 'verified-structural-chain' || !flow.orderedFrameIds.length) {
      unassigned.push(article.position);
      continue;
    }
    const articlePages = new Set<number>();
    for (const id of flow.orderedFrameIds) {
      const frame = frames.get(id);
      const page = frame?.pageId && indices.get(frame.pageId);
      if (!frame || !page || frame.parentStoryId !== story || !frame.parentStoryResolved || !frame.isVisible ||
          frame.resolutionConfidence !== 'exact' || frame.spreadType !== 'document-spread') {
        unassigned.push(article.position);
        break;
      }
      articlePages.add(page);
    }
    for (const page of articlePages) {
      if (blocked.has(page)) collisions.push({ position: article.position, page, reason: 'reserved-page' });
      if (page > plan.targetPageBudget) collisions.push({ position: article.position, page, reason: 'outside-budget' });
      if (sections.some(s => s.sectionId !== article.sectionId && s.lockedStartPage && s.fixedPageCount &&
          page >= s.lockedStartPage && page < s.lockedStartPage + s.fixedPageCount)) {
        collisions.push({ position: article.position, page, reason: 'another-fixed-section' });
      }
      if (article.sectionId) {
        const set = occupied.get(article.sectionId) ?? new Set<number>();
        set.add(page);
        occupied.set(article.sectionId, set);
      }
    }
  }
  const checks = sections.map((section, index) => {
    const used = [...(occupied.get(section.sectionId) ?? [])].sort((a, b) => a - b);
    const start = used[0] ?? null, end = used.at(-1) ?? null;
    const span = start && end ? end - start + 1 : 0;
    const findings: string[] = [];
    if (!start) findings.push('no-confirmed-frame');
    if (start && section.lockedStartPage && start !== section.lockedStartPage) findings.push('start-page');
    if (start && ((section.startPageParity === 'recto' && start % 2 === 0) ||
      (section.startPageParity === 'verso' && start % 2 === 1))) findings.push('page-parity');
    if (span && section.fixedPageCount && span !== section.fixedPageCount) findings.push('fixed-span');
    if (span && section.minPageBudget && span < section.minPageBudget) findings.push('below-minimum');
    if (span && section.maxPageBudget && span > section.maxPageBudget) findings.push('above-maximum');
    if (span > used.length) findings.push('nonconsecutive-frames');
    return { sectionIndex: index, start, end, span, occupiedPages: used.length, findings };
  });
  return { evidence: 'structural-frame-pages', nativeLayoutVerified: false, pageCount: pages.length,
    target: plan.targetPageBudget, unassigned, collisions, checks };
}
