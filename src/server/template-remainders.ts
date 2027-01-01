import type { IdmlInspectionReport } from '../../packages/contracts/src/index.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { imageTargets } from './issue-image-plan.ts';
import { isContentsPlaceholder } from './production/native-contents-target.ts';
import { articlePlaceholder, verifiedStoryFrames } from './template-targets.ts';

export interface TemplateRemaindersOptions {
  confirmedImageFrameRefs?: Iterable<string>;
}

function collectLeftoverImageFrames(
  report: IdmlInspectionReport,
  confirmedImageFrameRefs: ReadonlySet<string>,
) {
  // The assignment pool deliberately omits hidden, parent, ambiguous and
  // unlocated images. All of them can survive in a derivative.
  const eligible = imageTargets(report);
  const imageRemainders = report.imageFrames.flatMap((frame, index) => {
    const frameRef = fingerprint([report.sha256, 'image-frame', index, frame.frameId]);
    const assignable = eligible.has(frameRef);
    if (assignable && confirmedImageFrameRefs.has(frameRef)) return [];
    return [{
      frameRef,
      frameId: frame.frameId,
      pageId: frame.pageId ?? null,
      untrustedUri: (frame.linkedResourceUri ?? '').slice(0, 160),
      linked: Boolean(frame.linkedResourceUri),
      isVisible: frame.isVisible,
      spreadType: frame.spreadType,
      assignable,
      requiresReview: Boolean(frame.linkedResourceUri) || !frame.emptyGraphicRectangle,
    }];
  });
  return imageRemainders.sort((a, b) => a.frameRef.localeCompare(b.frameRef));
}

export function templateRemainders(
  report: IdmlInspectionReport,
  confirmed: Iterable<string>,
  options?: TemplateRemaindersOptions,
) {
  const storyClaims = [...confirmed];
  const assigned = new Set(storyClaims);
  const duplicateClaims = storyClaims.length - assigned.size;
  const verified = verifiedStoryFrames(report);
  const contents = report.stories.filter(isContentsPlaceholder);
  const numbered = report.stories.map(articlePlaceholder).filter(position => position !== null);
  const invalidArticleMarkers = numbered.length - new Set(numbered.filter(position => position > 0)).size;
  const confirmedImages = new Set(options?.confirmedImageFrameRefs ?? []);
  const counts = new Map<string, number>();
  for (const story of report.stories) counts.set(story.storyId, (counts.get(story.storyId) ?? 0) + 1);

  const frames = new Map<string, IdmlInspectionReport['textFrames']>();
  let unresolvedFrames = 0;
  for (const frame of report.textFrames) {
    const resolvedUnique =
      Boolean(frame.parentStoryId) &&
      frame.parentStoryResolved &&
      frame.resolutionConfidence === 'exact' &&
      counts.get(frame.parentStoryId!) === 1;
    if (!resolvedUnique) {
      unresolvedFrames++;
      continue;
    }
    const list = frames.get(frame.parentStoryId!) ?? [];
    list.push(frame);
    frames.set(frame.parentStoryId!, list);
  }

  const rows = report.stories.flatMap((story, index) => {
    const unique = counts.get(story.storyId) === 1;
    const linked = unique ? frames.get(story.storyId) ?? [] : [];
    const visible = linked.filter((frame) => frame.isVisible && frame.spreadType === 'document-spread');
    const isContents = isContentsPlaceholder(story);
    const reserved = isContents && contents.length === 1 && !assigned.has(story.storyId) &&
      story.referencedByFrameIds.length === 1 && !story.referencedByMasterFrameIds.length;
    const cleanlyAssigned =
      unique &&
      (reserved || (!isContents && assigned.has(story.storyId))) &&
      verified.has(story.storyId) &&
      verified.get(story.storyId)!.length === story.referencedByFrameIds.length &&
      visible.length > 0 &&
      story.isActive &&
      story.storyContext === 'document-active' &&
      story.editSafety === 'safe-editable' &&
      story.unsupportedConstructs.length === 0;
    if (cleanlyAssigned) return [];
    const pages = [...new Set(visible.map((frame) => (frame.pageName || frame.pageId || '?').slice(0, 64)))];
    return [
      {
        reference: fingerprint([report.sha256, 'remainder', index, story.storyId]),
        storyId: story.storyId,
        context: story.storyContext,
        characters: story.characterCount,
        visibleFrames: visible.length,
        ambiguousIdentity: !unique,
        pageCount: pages.length,
        untrustedPages: pages.slice(0, 8),
        untrustedStyles: story.appliedParagraphStyles.slice(0, 3).map((s) => s.slice(0, 80)),
        unsupported: story.unsupportedConstructs.length > 0,
        requiresReview: story.characterCount > 0 || !unique || story.unsupportedConstructs.length > 0,
      },
    ];
  });

  rows.sort(
    (a, b) =>
      Number(b.requiresReview) - Number(a.requiresReview) ||
      Number(b.visibleFrames > 0) - Number(a.visibleFrames > 0) ||
      b.characters - a.characters,
  );

  const imageRemainders = collectLeftoverImageFrames(report, confirmedImages);
  const visibleWithText = rows.filter((row) => row.visibleFrames > 0 && row.characters > 0).length;
  const otherWithText = rows.filter((row) => !row.visibleFrames && row.characters > 0).length;
  const ambiguousStories = rows.filter((row) => row.ambiguousIdentity).length;
  const unexplainedImageLeftovers = imageRemainders.filter((img) => img.requiresReview).length;

  const unsupportedEmpty = rows.filter(row => row.unsupported && !row.characters).length;
  const blockingReasons: string[] = [];
  if (invalidArticleMarkers > 0) blockingReasons.push(`INVALID_ARTICLE_PLACEHOLDERS:${invalidArticleMarkers}`);
  if (duplicateClaims > 0) blockingReasons.push(`DUPLICATE_STORY_CLAIMS:${duplicateClaims}`);
  if (unsupportedEmpty > 0) blockingReasons.push(`UNSUPPORTED_EMPTY_STORIES:${unsupportedEmpty}`);
  if (visibleWithText > 0) blockingReasons.push(`UNEXPLAINED_VISIBLE_TEXT:${visibleWithText}`);
  if (otherWithText > 0) blockingReasons.push(`UNEXPLAINED_OTHER_TEXT:${otherWithText}`);
  if (unexplainedImageLeftovers > 0) blockingReasons.push(`UNEXPLAINED_IMAGE_LEFTOVERS:${unexplainedImageLeftovers}`);
  if (unresolvedFrames > 0) blockingReasons.push(`UNRESOLVED_TEXT_FRAMES:${unresolvedFrames}`);
  if (ambiguousStories > 0) blockingReasons.push(`AMBIGUOUS_STORIES:${ambiguousStories}`);

  const summary = {
    total: rows.length,
    unresolvedFrames,
    duplicateClaims,
    reviewCount: rows.filter((row) => row.requiresReview).length,
    visibleWithText,
    otherWithText,
    ambiguousStories,
    unexplainedImageLeftovers,
    placementBlocked: blockingReasons.length > 0,
    blockingReasons,
  };
  return { summary, rows, imageRemainders };
}

export function assertNoUnexplainedTemplateLeftovers(
  report: IdmlInspectionReport,
  confirmed: Iterable<string>,
  options?: TemplateRemaindersOptions,
) {
  const result = templateRemainders(report, confirmed, options);
  if (result.summary.placementBlocked) {
    throw new Error(
      `UNEXPLAINED_TEMPLATE_LEFTOVERS: ${result.summary.blockingReasons.join(', ')}`,
    );
  }
  return result;
}
