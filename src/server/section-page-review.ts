import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';

type PlanArticle = VersionedIssuePlan['articles'][number];
type SectionConstraint = NonNullable<VersionedIssuePlan['sectionConstraints']>[number];
type StoryFlow = ReturnType<typeof analyzeStoryFlows>[number];
type TextFrame = IdmlInspectionReport['textFrames'][number];
type PageCollision = { position: number; page: number; reason: string };

interface PageCollisionContext {
  blocked: ReadonlySet<number>;
  budget: number;
  sections: readonly SectionConstraint[];
  collisions: PageCollision[];
  occupied: Map<string, Set<number>>;
}

function indexDocumentPages(
  report: IdmlInspectionReport,
  reserved: readonly number[],
): { pageCount: number; indices: Map<string, number> } {
  const pages = report.spreads
    .filter((s) => s.spreadType === 'document-spread')
    .flatMap((s) => s.pages);
  const indices = new Map(pages.map((p, i) => [p.pageId, i + 1]));
  if (!pages.length || indices.size !== pages.length) {
    throw new Error('INVALID_PAGE_RANGE');
  }
  const hasInvalidReserved = reserved.some((n) => n < 1 || n > pages.length);
  if (hasInvalidReserved) {
    throw new Error('INVALID_PAGE_RANGE');
  }
  return { pageCount: pages.length, indices };
}

function isVerifiedArticleFlow(
  article: PlanArticle,
  layoutId: string,
  flow: StoryFlow | undefined,
): flow is StoryFlow {
  if (!flow || article.targetIssueFileId !== layoutId) return false;
  if (article.bindingStatus !== 'confirmed') return false;
  return flow.status === 'verified-structural-chain' && flow.orderedFrameIds.length > 0;
}

function isValidStructuralFrame(
  frame: TextFrame | undefined,
  storyId: string,
  page: number | undefined,
): boolean {
  if (!frame || !page) return false;
  if (frame.parentStoryId !== storyId) return false;
  if (!frame.parentStoryResolved || !frame.isVisible) return false;
  return frame.resolutionConfidence === 'exact' && frame.spreadType === 'document-spread';
}

function collectArticlePages(
  flow: StoryFlow,
  storyId: string,
  frames: ReadonlyMap<string, TextFrame>,
  indices: ReadonlyMap<string, number>,
): { pages: Set<number>; complete: boolean } {
  const articlePages = new Set<number>();
  for (const id of flow.orderedFrameIds) {
    const frame = frames.get(id);
    const page = frame?.pageId ? indices.get(frame.pageId) : undefined;
    if (!isValidStructuralFrame(frame, storyId, page)) {
      return { pages: articlePages, complete: false };
    }
    articlePages.add(page!);
  }
  return { pages: articlePages, complete: true };
}

function hitsOtherFixedSection(
  sections: readonly SectionConstraint[],
  articleSectionId: string | undefined,
  page: number,
): boolean {
  return sections.some((s) => {
    if (s.sectionId === articleSectionId) return false;
    if (!s.lockedStartPage || !s.fixedPageCount) return false;
    return page >= s.lockedStartPage && page < s.lockedStartPage + s.fixedPageCount;
  });
}

function recordArticlePages(
  article: PlanArticle,
  articlePages: ReadonlySet<number>,
  ctx: PageCollisionContext,
): void {
  for (const page of articlePages) {
    if (ctx.blocked.has(page)) {
      ctx.collisions.push({ position: article.position, page, reason: 'reserved-page' });
    }
    if (page > ctx.budget) {
      ctx.collisions.push({ position: article.position, page, reason: 'outside-budget' });
    }
    if (hitsOtherFixedSection(ctx.sections, article.sectionId, page)) {
      ctx.collisions.push({ position: article.position, page, reason: 'another-fixed-section' });
    }
    if (article.sectionId) {
      const set = ctx.occupied.get(article.sectionId) ?? new Set<number>();
      set.add(page);
      ctx.occupied.set(article.sectionId, set);
    }
  }
}

function hasStartParityMismatch(start: number, parity: SectionConstraint['startPageParity']): boolean {
  if (parity === 'recto') return start % 2 === 0;
  if (parity === 'verso') return start % 2 === 1;
  return false;
}

function collectStartFindings(
  section: SectionConstraint,
  start: number | null,
  findings: string[],
): void {
  if (!start) {
    findings.push('no-confirmed-frame');
    return;
  }
  if (section.lockedStartPage && start !== section.lockedStartPage) findings.push('start-page');
  if (hasStartParityMismatch(start, section.startPageParity)) findings.push('page-parity');
}

function collectBudgetSpanFindings(
  section: SectionConstraint,
  span: number,
  findings: string[],
): void {
  if (section.minPageBudget && span < section.minPageBudget) findings.push('below-minimum');
  if (section.maxPageBudget && span > section.maxPageBudget) findings.push('above-maximum');
}

function collectSpanFindings(
  section: SectionConstraint,
  span: number,
  usedCount: number,
  findings: string[],
): void {
  if (!span) return;
  if (section.fixedPageCount && span !== section.fixedPageCount) findings.push('fixed-span');
  collectBudgetSpanFindings(section, span, findings);
  if (span > usedCount) findings.push('nonconsecutive-frames');
}

function evaluateSectionCheck(
  section: SectionConstraint,
  index: number,
  occupied: ReadonlyMap<string, Set<number>>,
) {
  const used = [...(occupied.get(section.sectionId) ?? [])].sort((a, b) => a - b);
  const start = used[0] ?? null;
  const end = used.at(-1) ?? null;
  const span = start && end ? end - start + 1 : 0;
  const findings: string[] = [];
  collectStartFindings(section, start, findings);
  collectSpanFindings(section, span, used.length, findings);
  return { sectionIndex: index, start, end, span, occupiedPages: used.length, findings };
}

export function reviewSectionPages(
  plan: VersionedIssuePlan,
  layoutId: string,
  report: IdmlInspectionReport,
  reserved: readonly number[] = [],
) {
  const { pageCount, indices } = indexDocumentPages(report, reserved);
  const frames = new Map(report.textFrames.map((f) => [f.frameId, f]));
  const flows = new Map(analyzeStoryFlows(report).map((f) => [f.storyId, f]));
  const sections = plan.sectionConstraints ?? [];
  const unassigned: number[] = [];
  const ctx: PageCollisionContext = {
    blocked: new Set(reserved),
    budget: plan.targetPageBudget,
    sections,
    collisions: [],
    occupied: new Map<string, Set<number>>(),
  };

  for (const article of plan.articles) {
    const story = article.targetStoryId;
    const flow = story ? flows.get(story) : undefined;
    if (!story || !isVerifiedArticleFlow(article, layoutId, flow)) {
      unassigned.push(article.position);
      continue;
    }
    const { pages: articlePages, complete } = collectArticlePages(flow, story, frames, indices);
    if (!complete) unassigned.push(article.position);
    recordArticlePages(article, articlePages, ctx);
  }

  const checks = sections.map((section, index) => evaluateSectionCheck(section, index, ctx.occupied));
  return {
    evidence: 'structural-frame-pages',
    nativeLayoutVerified: false,
    pageCount,
    target: plan.targetPageBudget,
    unassigned,
    collisions: ctx.collisions,
    checks,
  };
}
