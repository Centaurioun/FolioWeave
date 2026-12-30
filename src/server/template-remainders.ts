import type { IdmlInspectionReport } from '../../packages/contracts/src/index.ts';
import { fingerprint } from './agent-proposal-store.ts';

export function templateRemainders(report: IdmlInspectionReport, confirmed: Iterable<string>) {
  const assigned = new Set(confirmed);
  const counts = new Map<string, number>();
  for (const story of report.stories) counts.set(story.storyId, (counts.get(story.storyId) ?? 0) + 1);
  const frames = new Map<string, IdmlInspectionReport['textFrames']>();
  let unresolvedFrames = 0;
  for (const frame of report.textFrames) {
    if (!frame.parentStoryId || !frame.parentStoryResolved || frame.resolutionConfidence === 'ambiguous' ||
        counts.get(frame.parentStoryId) !== 1) {
      unresolvedFrames++;
      continue;
    }
    const list = frames.get(frame.parentStoryId) ?? [];
    list.push(frame);
    frames.set(frame.parentStoryId, list);
  }
  const rows = report.stories.flatMap((story, index) => {
    const unique = counts.get(story.storyId) === 1;
    const linked = unique ? frames.get(story.storyId) ?? [] : [];
    const visible = linked.filter(frame => frame.isVisible && frame.spreadType === 'document-spread');
    if (unique && assigned.has(story.storyId) && visible.length && story.isActive &&
        story.storyContext === 'document-active' && story.editSafety === 'safe-editable' &&
        !story.unsupportedConstructs.length) return [];
    const pages = [...new Set(visible.map(frame => (frame.pageName || frame.pageId || '?').slice(0, 64)))];
    return [{
      reference: fingerprint([report.sha256, 'remainder', index, story.storyId]),
      context: story.storyContext, characters: story.characterCount, visibleFrames: visible.length,
      ambiguousIdentity: !unique, pageCount: pages.length, untrustedPages: pages.slice(0, 8),
      untrustedStyles: story.appliedParagraphStyles.slice(0, 3).map(s => s.slice(0, 80)),
      requiresReview: story.characterCount > 0 || !unique || story.unsupportedConstructs.length > 0,
    }];
  });
  rows.sort((a, b) => Number(b.requiresReview) - Number(a.requiresReview) ||
    Number(b.visibleFrames > 0) - Number(a.visibleFrames > 0) || b.characters - a.characters);
  const summary = {
    total: rows.length, unresolvedFrames, reviewCount: rows.filter(row => row.requiresReview).length,
    visibleWithText: rows.filter(row => row.visibleFrames && row.characters).length,
    otherWithText: rows.filter(row => !row.visibleFrames && row.characters).length,
    ambiguousStories: rows.filter(row => row.ambiguousIdentity).length,
  };
  return { summary, rows };
}
