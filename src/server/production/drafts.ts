import { replaceableFrames } from './linked-frames.ts';
import { z } from 'zod';
import {
  CompositionDraft,
  ImagePlanDraft,
  LayoutSelection,
  ProposalHash,
  ProposalId,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { loadLayout, prepareComposition, storyRef } from '../agent-layout.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { templateRemainders } from '../template-remainders.ts';
import { previewTransfer } from '../issue-transfer-preview.ts';
import { prepareImagePlan } from '../issue-image-plan.ts';
import type { ProjectRepository } from '../repository.ts';
import { PagePolicy } from './pages.ts';
import { IssueError } from './issue.ts';
import {
  assignAugmentingFrames,
  buildAllowedStoriesMap,
  buildImageCandidates,
  checkProjectedBindingsConflicts,
  collectAllocatedItems,
  collectConfirmedArticlePages,
  collectOrderedStorySlots,
} from './neon106/drafts-helpers.ts';

export const AutomaticStyles = LayoutSelection.extend({
  overrides: CompositionDraft.pick({ styles: true, characterStyles: true, templateTypography: true, emphasis: true })
    .partial()
    .optional(),
});

interface StyleMappingEntry {
  sourceRef: string;
  kind: string;
  target: string | null;
  count: number;
}

function mergeArticleStyleTransfer(ctx: {
  position: number;
  transfer: Awaited<ReturnType<typeof previewTransfer>>;
  para: Map<string, string>;
  chars: Map<string, string>;
  mappings: Map<string, StyleMappingEntry>;
  required: Set<string>;
  unresolved: Array<{ position: number; reason: string; reference?: string }>;
}): void {
  const { position, transfer, para, chars, mappings, required, unresolved } = ctx;
  if (!transfer.bindingConfirmed) unresolved.push({ position, reason: 'CONFIRM_STORY' });
  if (transfer.transfer !== 'reviewable') unresolved.push({ position, reason: transfer.transfer });
  for (const emphasis of transfer.emphasis) required.add(emphasis);
  for (const row of transfer.styles) {
    const override = (row.kind === 'paragraph' ? para : chars).get(row.sourceRef);
    const target = override ?? row.reference;
    const prior = mappings.get(row.sourceRef);
    if (prior && (prior.target !== target || prior.kind !== row.kind)) {
      throw new IssueError('INCONSISTENT_STYLE_TARGET');
    }
    if (!prior && !target) unresolved.push({ position, reason: row.match, reference: row.sourceRef });
    mappings.set(row.sourceRef, {
      sourceRef: row.sourceRef,
      kind: row.kind,
      target,
      count: (prior?.count ?? 0) + row.occurrences,
    });
  }
}

export async function styleDraft(repo: ProjectRepository, input: z.infer<typeof AutomaticStyles>, key: string) {
  const { overrides, ...selection } = input;
  const layout = loadLayout(repo, selection);
  const mappings = new Map<string, StyleMappingEntry>();
  const unresolved: { position: number; reason: string; reference?: string }[] = [];
  const para = new Map(overrides?.styles?.map((v) => [v.sourceRef, v.paragraphRef] as const));
  const chars = new Map(overrides?.characterStyles?.map((v) => [v.sourceRef, v.characterRef] as const));
  if (para.size !== (overrides?.styles?.length ?? 0) || chars.size !== (overrides?.characterStyles?.length ?? 0)) {
    throw new IssueError('DUPLICATE_OVERRIDE');
  }
  const required = new Set<string>();
  const ordered = [...layout.plan.articles].sort((a, b) => a.position - b.position);
  for (const { position } of ordered) {
    const transfer = await previewTransfer(
      repo,
      selection,
      position,
      overrides?.templateTypography?.spacerParagraphRef,
      layout,
    );
    mergeArticleStyleTransfer({ position, transfer, para, chars, mappings, required, unresolved });
  }
  for (const ref of para.keys()) if (mappings.get(ref)?.kind !== 'paragraph') throw new IssueError('UNUSED_OVERRIDE');
  for (const ref of chars.keys()) if (mappings.get(ref)?.kind !== 'character') throw new IssueError('UNUSED_OVERRIDE');

  const rows = [...mappings.values()];
  const missingEmphasis = [...required].filter((k) => !Object.hasOwn(overrides?.emphasis ?? {}, k));
  const snapshot = fingerprint([layout.plan, selection, rows, unresolved, overrides ?? null]);
  const review = { snapshot, rows, unresolved, missingEmphasis, articleCount: ordered.length };
  if (missingEmphasis.length || unresolved.length) return { ...review, prepared: null };

  const draft = CompositionDraft.parse({
    ...selection,
    styles: rows.filter((r) => r.kind === 'paragraph').map((r) => ({ sourceRef: r.sourceRef, paragraphRef: r.target })),
    characterStyles: rows
      .filter((r) => r.kind === 'character')
      .map((r) => ({ sourceRef: r.sourceRef, characterRef: r.target })),
    ...(overrides?.emphasis ? { emphasis: overrides.emphasis } : {}),
    ...(overrides?.templateTypography ? { templateTypography: overrides.templateTypography } : {}),
  });
  const prepared = await prepareComposition(repo, draft, key);
  return { ...review, prepared: { draft, digest: prepared.digest, review: prepared.review } };
}

export const ImageBatch = LayoutSelection.extend({
  sources: z
    .array(
      z
        .object({
          frameRef: ProposalHash.optional(),
          position: z.number().int().positive(),
          fileId: ProposalId,
          sourceSha256: ProposalHash,
          editorial: ImagePlanDraft.shape.assignments.element.shape.editorial,
        })
        .strict(),
    )
    .min(1)
    .max(500),
  minimumPpi: z.number().int().min(1).max(2400).default(240),
  allowedFrames: z.array(ProposalHash).max(1000).optional(),
  maximumEmptyPercent: z.number().min(0).max(100).default(30),
});

export function imageBatch(repo: ProjectRepository, input: z.infer<typeof ImageBatch>) {
  const { sources, minimumPpi, maximumEmptyPercent, allowedFrames, ...selection } = input;
  const { report, plan } = loadLayout(repo, selection);
  const frames = replaceableFrames(plan, report);
  const pool = new Set(allowedFrames ?? []);
  if (pool.size !== (allowedFrames?.length ?? 0) || [...pool].some((ref) => !frames.some((f) => f.frameRef === ref))) {
    throw new IssueError('REVIEW_REPLACEMENT_FRAME_POOL');
  }
  const selected = new Set(sources.flatMap((source) => (source.frameRef ? [source.frameRef] : [])));
  if (selected.size !== sources.filter((s) => s.frameRef).length) {
    throw new IssueError('DUPLICATE_FRAME_SELECTION');
  }

  const candidates = buildImageCandidates({
    repo,
    plan,
    report,
    sources,
    frames,
    pool,
    selected,
    minimumPpi,
    maximumEmptyPercent,
  });
  const owner = assignAugmentingFrames(candidates);
  const rows = candidates.map(({ row, fits }, index) => {
    const fit = fits.find((f) => owner.get(f.frameRef) === index);
    const { editorial, ...source } = row;
    return {
      ...source,
      ...(editorial ? { rightsStatus: editorial.rightsStatus ?? 'unreported',
        hasCaption: !!editorial.captionText, hasCredit: !!editorial.creditText } : {}),
      match: fit ?? null,
      eligibleFrames: fits.length,
      reason: fit ? null : !row.frameRef && !pool.size ? 'SELECT_REPLACEMENT_FRAME' : 'REVIEW_FRAME_OR_FIT',
    };
  });
  const assignments = rows.flatMap(({ match }, index) =>
    match ? [{ ...candidates[index].row, frameRef: match.frameRef, fit: 'contain' as const }] : [],
  );
  const draft = assignments.length === sources.length ? ImagePlanDraft.parse({ ...selection, assignments, remove: [] }) : null;
  const digest = draft ? prepareImagePlan(repo, draft).digest : null;
  return { rows, draft, digest, unmatched: sources.length - assignments.length };
}

export const OrderedLayout = LayoutSelection.extend({
  fixedStarts: PagePolicy.shape.fixedStarts,
  reservedPages: z.array(z.number().int().min(1).max(2000)).max(500).default([]),
  excludedStories: z.array(ProposalHash).max(200).default([]),
});

function layoutPins(
  { fixedStarts, reservedPages }: z.infer<typeof OrderedLayout>,
  plan: ReturnType<typeof loadLayout>['plan'],
  pageCount: number,
) {
  const pins = new Map(fixedStarts.map((p) => [p.position, p.page]));
  if (pins.size !== fixedStarts.length || new Set(reservedPages).size !== reservedPages.length || reservedPages.some((p) => p > pageCount)) {
    throw new IssueError('INVALID_PAGE_RULES');
  }
  for (const [position, page] of pins) {
    if (reservedPages.includes(page) || page > pageCount || !plan.articles.some((a) => a.position === position)) {
      throw new IssueError('INVALID_FIXED_START');
    }
  }

  return pins;
}

function projectedRemainderConflicts(
  layout: ReturnType<typeof loadLayout>,
  assignments: { storyRef: string }[],
) {
  const { plan, report } = layout;
  const refs = new Set(assignments.map(row => row.storyRef));
  const existing = plan.articles.flatMap(item =>
    item.targetIssueFileId === report.fileId && item.bindingStatus === 'confirmed' && item.targetStoryId
      ? [item.targetStoryId] : []);
  const projected = report.stories.filter(story => refs.has(storyRef(report, story.storyId)));
  const inventory = templateRemainders(report, [...existing, ...projected.map(story => story.storyId)]);
  // Eligible linked images may still be replaced by the next image planning step.
  const conflicts = inventory.summary.blockingReasons.filter(code => !code.startsWith('UNEXPLAINED_IMAGE_LEFTOVERS:'));
  if (inventory.imageRemainders.some(image => image.requiresReview && !image.assignable)) {
    conflicts.push('UNASSIGNABLE_IMAGE_LEFTOVERS');
  }
  return conflicts;
}

export function orderedLayout(repo: ProjectRepository, input: z.infer<typeof OrderedLayout>) {
  const { reservedPages, excludedStories, fixedStarts, ...selection } = input;
  const layout = loadLayout(repo, selection);
  const { report, plan } = layout;
  const pages = report.spreads.filter((s) => s.spreadType === 'document-spread').flatMap((s) => s.pages);
  const pageIndex = new Map(pages.map((p, i) => [p.pageId, i + 1]));
  if (pageIndex.size !== pages.length) throw new IssueError('AMBIGUOUS_LAYOUT_PAGES');

  const reserved = new Set(reservedPages);
  const excluded = new Set(excludedStories);
  for (const a of plan.articles) {
    if (a.targetIssueFileId === report.fileId && a.targetStoryId) {
      excluded.add(storyRef(report, a.targetStoryId));
    }
  }

  const slots = collectOrderedStorySlots({ report, plan, pageIndex, reserved, excluded });
  if (slots.length > 200) throw new IssueError('SELECT_STORY_SUBSET');

  const pins = layoutPins(input, plan, pages.length);
  const existing = collectConfirmedArticlePages(plan, report, pageIndex, pins);
  const allowed = buildAllowedStoriesMap(plan, slots, pins, existing);
  const { first, items } = collectAllocatedItems({
    repo,
    selection,
    orderedStoryRefs: slots.map((s) => s.ref),
    allowed,
  });

  const assignments = items.flatMap((i) => (i.assignment ? [i.assignment] : []));
  const candidate = { ...selection, assignments };
  const conflicts =
    !first.unmatched && assignments.length
      ? [...checkProjectedBindingsConflicts({ repo, report, candidate, reservedPages }),
          ...projectedRemainderConflicts(layout, assignments)]
      : [...new Set(items.flatMap(item => item.reason ? [item.reason] : []))];
  return {
    items,
    snapshot: first.snapshot,
    unmatched: first.unmatched,
    omitted: first.omittedPlanItems,
    conflicts,
    draft: first.unmatched || !assignments.length || conflicts.length ? null : candidate,
  };
}
