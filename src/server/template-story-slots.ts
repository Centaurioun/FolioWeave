import {
  normalizeStyleName,
  type IdmlInspectionReport,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { articlePlaceholder, verifiedStoryFrames } from './template-targets.ts';
import { eligibleStories } from './agent-layout.ts';
import { countEditorialRoleSlots, type EditorialSlotRole } from './design-slot-mapping.ts';
import { imageTargets } from './issue-image-plan.ts';

type Role = StructuredArticle['editorialType'];

const families: [Role, RegExp][] = [
  ['poetry', /\b(poem|poetry|verse|siir|dize|kita)\b/],
  ['interview', /\b(interview|roportaj|soylesi|soru|cevap|konusmaci)\b/],
  ['review', /\b(review|inceleme|elestiri)\b/],
  ['photo-essay', /\b(photo essay|foto oyku)\b/],
  ['essay', /\b(essay|deneme|makale)\b/],
  ['column', /\b(kose yazisi|columnist)\b/],
  ['dossier', /\b(dossier|dosya)\b/],
];

function styleFamily(names: string[]) {
  const text = names.map(normalizeStyleName).join(' ');
  return families.find(([, pattern]) => pattern.test(text))?.[0];
}

function nonArticleRole(roles: EditorialSlotRole[]) {
  if (roles.some(role => role === 'ad' || role === 'fixed' || role === 'folio')) return true;
  return roles.length > 0 && !roles.includes('body') && roles.every(role =>
    role === 'byline' || role === 'credit' || role === 'caption' || role === 'title' || role === 'kicker' || role === 'spot');
}

export function templateStorySlots(report: IdmlInspectionReport) {
  const pages = report.spreads.filter(s => s.spreadType === 'document-spread').flatMap(s => s.pages);
  const pageNumbers = new Map(pages.map((page, index) => [page.pageId, index + 1]));
  const frames = verifiedStoryFrames(report);
  const styles = new Map(report.styles.map(style => [style.styleId, style.name]));
  const styleName = (id: string) => styles.get(id) ?? id.split('/').at(-1)!;
  const imagesByPage = new Map<string, number>();
  for (const image of imageTargets(report).values()) {
    const key = JSON.stringify([image.spreadId, image.pageId]);
    imagesByPage.set(key, (imagesByPage.get(key) ?? 0) + 1);
  }
  const targets = [...eligibleStories(report)].flatMap(([ref, { story, pages: labels }]) => {
    const chain = frames.get(story.storyId);
    if (!chain?.length || chain.length !== story.referencedByFrameIds.length) return [];
    const first = chain[0];
    const page = pageNumbers.get(first.pageId!)!;
    const pageKeys = new Set(chain.map(frame => JSON.stringify([frame.spreadId, frame.pageId])));
    const imageFrames = [...pageKeys].reduce((sum, key) => sum + (imagesByPage.get(key) ?? 0), 0);
    const names = story.appliedParagraphStyles.map(styleName);
    const objects = chain.flatMap(frame => frame.objectStyle ? [styleName(frame.objectStyle)] : []);
    const roles = countEditorialRoleSlots(names).map(row => row.role);
    const objectRoles = countEditorialRoleSlots(objects).map(row => row.role);
    const family = styleFamily([...names, ...objects]);
    const reserved = nonArticleRole(roles) || nonArticleRole(objectRoles);
    return [{
      ref, story, pages: labels, page, top: first.worldBounds!.top, left: first.worldBounds!.left,
      imageFrames, roles, family, reserved, position: articlePlaceholder(story),
      pageCount: pageKeys.size,
    }];
  });
  return targets.sort((a, b) => a.page - b.page || a.top - b.top || a.left - b.left || a.ref.localeCompare(b.ref));
}

export type TemplateStorySlot = ReturnType<typeof templateStorySlots>[number];
