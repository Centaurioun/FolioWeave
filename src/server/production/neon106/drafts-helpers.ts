import { eligibleStories, loadLayout, prepareBindings, storyRef } from '../../agent-layout.ts';
import { imageFitEstimator } from '../../image-fit-review.ts';
import { plannedImageSource } from '../../issue-image-plan.ts';
import { reviewSectionPages } from '../../section-page-review.ts';
import { allocateStories } from '../../story-allocation.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue.ts';
import { replaceableFrames } from '../linked-frames.ts';

type LoadedLayout = ReturnType<typeof loadLayout>;
type LayoutReport = LoadedLayout['report'];
type IssuePlan = LoadedLayout['plan'];
type PlanArticle = IssuePlan['articles'][number];
type SectionConstraint = NonNullable<IssuePlan['sectionConstraints']>[number];
type ReplaceableFrame = ReturnType<typeof replaceableFrames>[number];

export interface ImageBatchSource {
  frameRef?: string;
  position: number;
  fileId: string;
  sourceSha256: string;
  editorial?: NonNullable<IssuePlan['plannedImages']>[number]['editorial'];
}

export interface ImageFitChoice {
  frameRef: string;
  page: number;
  replacesLink: boolean;
  ppi: number | null;
  empty: number | null;
  requiresNativeFit?: true;
}

export interface ImageCandidate {
  row: ImageBatchSource;
  fits: ImageFitChoice[];
}

function isSectionLocked(plan: IssuePlan, sectionId: string | undefined): boolean {
  return Boolean(plan.sectionConstraints?.some((s) => s.sectionId === sectionId && s.locked));
}

function isConfirmedUnlockedArticle(plan: IssuePlan, report: LayoutReport, position: number) {
  const item = plan.articles.find((a) => a.position === position);
  if (!item?.targetStoryId || item.targetIssueFileId !== report.fileId) return null;
  if (item.bindingStatus !== 'confirmed' || item.locked) return null;
  if (isSectionLocked(plan, item.sectionId)) return null;
  return item;
}

function isExactVisibleStoryFrame(frame: LayoutReport['textFrames'][number], targetStoryId: string): boolean {
  if (frame.parentStoryId !== targetStoryId || !frame.isVisible) return false;
  if (!frame.parentStoryResolved || !frame.pageId) return false;
  return frame.spreadType === 'document-spread' && frame.resolutionConfidence === 'exact';
}

function collectArticlePages(report: LayoutReport, targetStoryId: string): Set<string> {
  return new Set(
    report.textFrames
      .filter((f) => isExactVisibleStoryFrame(f, targetStoryId))
      .map((f) => JSON.stringify([f.spreadId, f.pageId])),
  );
}

function isUnpinnedFrameAvailable(entry: ReplaceableFrame, pool: Set<string>, selected: Set<string>): boolean {
  return pool.has(entry.frameRef) && !selected.has(entry.frameRef) && entry.positions.length === 1;
}

function isFrameEligibleForRow(ctx: {
  row: ImageBatchSource;
  entry: ReplaceableFrame;
  pool: Set<string>;
  selected: Set<string>;
  pages: Set<string>;
}): boolean {
  const { row, entry, pool, selected, pages } = ctx;
  if (!entry.positions.includes(row.position)) return false;
  const targetMatches = row.frameRef ? row.frameRef === entry.frameRef : isUnpinnedFrameAvailable(entry, pool, selected);
  if (!targetMatches) return false;
  return pages.has(JSON.stringify([entry.frame.spreadId, entry.frame.pageId]));
}

type ImageSource = Pick<ImageBatchSource, 'fileId' | 'sourceSha256' | 'frameRef'>;

function explicitReuse(existing: ImageSource, row: ImageSource) {
  if (existing.fileId !== row.fileId) return false;
  return !!row.frameRef && !!existing.frameRef;
}

function indexImageAssets(repo: ProjectRepository, projectId: string, rows: ImageSource[]) {
  if (rows.length > 4997) throw new IssueError('NATIVE_IMAGE_LIMIT');
  const seen = new Map<string, ImageSource>();
  const assets = new Map<string, ReturnType<typeof imageFitEstimator>>();
  let totalBytes = 0;
  for (const row of rows) {
    const existing = seen.get(row.sourceSha256);
    if (existing) {
      if (!explicitReuse(existing, row)) throw new IssueError('DUPLICATE_IMAGE_REVIEW_REQUIRED');
      continue;
    }
    const file = plannedImageSource(repo, projectId, row.fileId, row.sourceSha256);
    totalBytes += file.sizeBytes;
    if (totalBytes > 256 * 1024 * 1024) throw new IssueError('NATIVE_IMAGE_LIMIT');
    assets.set(row.sourceSha256, imageFitEstimator(repo.getFileBuffer(file.fileId)!));
    seen.set(row.sourceSha256, row);
  }
  return assets;
}

function isFitAcceptable(
  fit: ReturnType<ReturnType<typeof imageFitEstimator>>,
  minimumPpi: number,
  maximumEmptyPercent: number,
): fit is NonNullable<ReturnType<ReturnType<typeof imageFitEstimator>>> {
  if (!fit) return false;
  return fit.estimatedPpi >= minimumPpi && fit.emptyPercent <= maximumEmptyPercent;
}

function scoreEligibleFits(ctx: {
  row: ImageBatchSource;
  frames: ReplaceableFrame[];
  pool: Set<string>;
  selected: Set<string>;
  pages: Set<string>;
  estimate: ReturnType<typeof imageFitEstimator>;
  minimumPpi: number;
  maximumEmptyPercent: number;
}): ImageFitChoice[] {
  const { row, frames, pool, selected, pages, estimate, minimumPpi, maximumEmptyPercent } = ctx;
  return frames
    .flatMap((entry) => {
      if (!isFrameEligibleForRow({ row, entry, pool, selected, pages })) return [];
      const fit = estimate(entry.frame, 'contain');
      if (!isFitAcceptable(fit, minimumPpi, maximumEmptyPercent)) return [];
      return [
        {
          frameRef: entry.frameRef,
          page: entry.page,
          replacesLink: Boolean(entry.frame.linkedResourceUri),
          ppi: fit.estimatedPpi,
          empty: fit.emptyPercent,
        },
      ];
    })
    .sort((a, b) => a.empty - b.empty || b.ppi - a.ppi || a.frameRef.localeCompare(b.frameRef));
}

// A vector has no reliable raster PPI. Only accept an explicitly selected
// frame and no empty-area constraint. Never rank it by fabricated dimensions.
function pinnedVector(ctx:Parameters<typeof scoreEligibleFits>[0]):ImageFitChoice[] {
  if(!ctx.row.frameRef || ctx.maximumEmptyPercent!==100) return [];
  const entry=ctx.frames.find(frame=>frame.frameRef===ctx.row.frameRef);
  if(!entry || !isFrameEligibleForRow({...ctx,entry})) return [];
  return [{frameRef:entry.frameRef,page:entry.page,replacesLink:Boolean(entry.frame.linkedResourceUri),
    ppi:null,empty:null,requiresNativeFit:true}];
}

export function buildImageCandidates(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  report: LayoutReport;
  sources: ImageBatchSource[];
  frames: ReplaceableFrame[];
  pool: Set<string>;
  selected: Set<string>;
  minimumPpi: number;
  maximumEmptyPercent: number;
}): ImageCandidate[] {
  const { repo, plan, report, sources, frames, pool, selected, minimumPpi, maximumEmptyPercent } = ctx;
  const prior = plan.plannedImages ?? [];
  const assets = indexImageAssets(repo, plan.projectId, [...prior, ...sources]);

  return sources
    .map((row) => {
      const item = isConfirmedUnlockedArticle(plan, report, row.position);
      if (!item) throw new IssueError('CONFIRMED_UNLOCKED_TARGET_REQUIRED');

      const estimate = assets.get(row.sourceSha256)!;
      const pages = collectArticlePages(report, item.targetStoryId!);
      const fitInput={row,frames,pool,selected,pages,estimate,minimumPpi,maximumEmptyPercent};
      const mime=repo.getFile(row.fileId)?.mimeType;
      const vector=mime==='application/illustrator' || mime==='image/x-eps';
      const fits=vector?pinnedVector(fitInput):scoreEligibleFits(fitInput);
      return { row, fits };
    })
    .sort(
      (a, b) =>
        a.fits.length - b.fits.length ||
        a.row.position - b.row.position ||
        a.row.fileId.localeCompare(b.row.fileId),
    );
}

export function assignAugmentingFrames(candidates: ImageCandidate[]): Map<string, number> {
  // Augmenting paths preserve scarce slots when another image has multiple choices.
  const owner = new Map<string, number>();
  function assign(index: number, seen: Set<string>): boolean {
    for (const fit of candidates[index].fits) {
      if (seen.has(fit.frameRef)) continue;
      seen.add(fit.frameRef);
      const priorOwner = owner.get(fit.frameRef);
      if (priorOwner !== undefined && !assign(priorOwner, seen)) continue;
      owner.set(fit.frameRef, index);
      return true;
    }
    return false;
  }
  candidates.forEach((_, i) => assign(i, new Set()));
  return owner;
}

export interface StorySlot {
  ref: string;
  page: number;
  top: number;
  left: number;
}

function isEligibleSlotFrame(ctx: {
  frame: LayoutReport['textFrames'][number] | undefined;
  page: number | undefined;
  storyId: string;
  reserved: Set<number>;
  budget: number;
}): boolean {
  const { frame, page, storyId, reserved, budget } = ctx;
  if (!frame || !frame.worldBounds) return false;
  if (!page) return false;
  if (reserved.has(page) || page > budget) return false;
  if (frame.parentStoryId !== storyId || !frame.isVisible) return false;
  return frame.parentStoryResolved && frame.resolutionConfidence === 'exact' && frame.spreadType === 'document-spread';
}

function resolveStorySlot(ctx: {
  ref: string;
  story: ReturnType<typeof eligibleStories> extends Map<string, infer V extends { story: unknown }> ? V['story'] : never;
  frames: Map<string, LayoutReport['textFrames'][number]>;
  pageIndex: Map<string, number>;
  reserved: Set<number>;
  budget: number;
}): StorySlot | null {
  const { ref, story, frames, pageIndex, reserved, budget } = ctx;
  const chain = story.referencedByFrameIds.map((id) => frames.get(id));
  const coords = chain
    .flatMap((frame) => {
      const page = frame?.pageId ? pageIndex.get(frame.pageId) : undefined;
      if (!isEligibleSlotFrame({ frame, page, storyId: story.storyId, reserved, budget })) return [];
      return [{ page: page!, top: frame!.worldBounds!.top, left: frame!.worldBounds!.left }];
    })
    .sort((a, b) => a.page - b.page || a.top - b.top || a.left - b.left);
  if (!coords.length || coords.length !== chain.length) return null;
  return { ref, ...coords[0] };
}

export function collectOrderedStorySlots(ctx: {
  report: LayoutReport;
  plan: IssuePlan;
  pageIndex: Map<string, number>;
  reserved: Set<number>;
  excluded: Set<string>;
}): StorySlot[] {
  const { report, plan, pageIndex, reserved, excluded } = ctx;
  const frames = new Map(report.textFrames.map((f) => [f.frameId, f]));
  return [...eligibleStories(report)]
    .flatMap(([ref, { story }]) => {
      if (excluded.has(ref) || !story.characterCount) return [];
      const slot = resolveStorySlot({ ref, story, frames, pageIndex, reserved, budget: plan.targetPageBudget });
      return slot ? [slot] : [];
    })
    .sort((a, b) => a.page - b.page || a.top - b.top || a.left - b.left || a.ref.localeCompare(b.ref));
}

function resolveConfirmedFirstPage(
  item: PlanArticle,
  report: LayoutReport,
  pageIndex: Map<string, number>,
): number {
  if (!item.targetStoryId || item.targetIssueFileId !== report.fileId) {
    throw new IssueError('EXISTING_TARGET_CHANGED');
  }
  const framePages = report.textFrames
    .filter((f) => f.parentStoryId === item.targetStoryId && f.isVisible)
    .flatMap((f) => (f.pageId && pageIndex.has(f.pageId) ? [pageIndex.get(f.pageId)!] : []));
  if (!framePages.length) throw new IssueError('EXISTING_TARGET_CHANGED');
  return Math.min(...framePages);
}

export function collectConfirmedArticlePages(
  plan: IssuePlan,
  report: LayoutReport,
  pageIndex: Map<string, number>,
  pins: Map<number, number>,
): Map<number, number> {
  const existing = new Map<number, number>();
  for (const item of plan.articles) {
    if (item.bindingStatus !== 'confirmed') continue;
    const firstPage = resolveConfirmedFirstPage(item, report, pageIndex);
    if (pins.has(item.position) && pins.get(item.position) !== firstPage) {
      throw new IssueError('FIXED_START_CONFLICT');
    }
    existing.set(item.position, firstPage);
  }
  return existing;
}

function isPageOutsideSectionWindow(page: number, section: SectionConstraint | undefined): boolean {
  if (!section?.lockedStartPage) return false;
  if (page < section.lockedStartPage) return true;
  return Boolean(section.fixedPageCount && page >= section.lockedStartPage + section.fixedPageCount);
}

function violatesExistingOrder(slotPage: number, position: number, existing: Map<number, number>): boolean {
  for (const [pos, page] of existing) {
    if (pos < position ? slotPage < page : slotPage > page) return true;
  }
  return false;
}

function isSlotAllowedForArticle(ctx: {
  slot: StorySlot;
  position: number;
  pin: number | undefined;
  section: SectionConstraint | undefined;
  existing: Map<number, number>;
}): boolean {
  const { slot, position, pin, section, existing } = ctx;
  if (pin !== undefined && pin !== slot.page) return false;
  if (isPageOutsideSectionWindow(slot.page, section)) return false;
  return !violatesExistingOrder(slot.page, position, existing);
}

export function buildAllowedStoriesMap(
  plan: IssuePlan,
  slots: StorySlot[],
  pins: Map<number, number>,
  existing: Map<number, number>,
): Map<number, Set<string>> {
  const allowed = new Map<number, Set<string>>();
  for (const item of plan.articles) {
    if (item.bindingStatus !== 'unassigned') continue;
    const section = plan.sectionConstraints?.find((s) => s.sectionId === item.sectionId);
    const pin = pins.get(item.position);
    const choices = slots.filter((slot) =>
      isSlotAllowedForArticle({ slot, position: item.position, pin, section, existing }),
    );
    allowed.set(item.position, new Set(choices.map((c) => c.ref)));
  }
  return allowed;
}

export function collectAllocatedItems(ctx: {
  repo: ProjectRepository;
  selection: Parameters<typeof loadLayout>[1];
  orderedStoryRefs: string[];
  allowed: Map<number, Set<string>>;
}) {
  const { repo, selection, orderedStoryRefs, allowed } = ctx;
  const first = allocateStories(repo, { ...selection, orderedStoryRefs, offset: 0 }, allowed);
  const items = [...first.items];
  for (let offset = first.nextOffset; offset !== null; ) {
    const page = allocateStories(
      repo,
      { ...selection, orderedStoryRefs, offset, expectedSnapshot: first.snapshot },
      allowed,
    );
    items.push(...page.items);
    offset = page.nextOffset;
  }
  return { first, items };
}

export function checkProjectedBindingsConflicts(ctx: {
  repo: ProjectRepository;
  report: LayoutReport;
  candidate: Parameters<typeof prepareBindings>[1];
  reservedPages: number[];
}): string[] {
  const { repo, report, candidate, reservedPages } = ctx;
  const conflicts: string[] = [];
  const projected = prepareBindings(repo, candidate).plan;
  const newTargets = new Set(candidate.assignments.map((a) => a.storyRef));
  // Simulate the proposed frame occupancy only. Do not persist confirmation.
  const articles = projected.articles.map((a) =>
    a.targetStoryId && a.targetIssueFileId === report.fileId && newTargets.has(storyRef(report, a.targetStoryId))
      ? { ...a, bindingStatus: 'confirmed' as const }
      : a,
  );
  const check = reviewSectionPages({ ...projected, articles }, report.fileId, report, reservedPages);
  if (check.unassigned.length) conflicts.push('UNRESOLVED_ARTICLE_FRAMES');
  if (check.collisions.length) conflicts.push('RESERVED_OR_FIXED_SECTION');
  if (check.checks.some((c) => c.findings.length)) conflicts.push('SECTION_CONSTRAINTS');
  return conflicts;
}
