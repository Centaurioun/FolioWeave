import type { StructuredArticle } from '../../packages/contracts/src/index.ts';
import type { EditorialSlotRole } from './design-slot-mapping.ts';
import type { TemplateStorySlot } from './template-story-slots.ts';

const segmentRoles: Partial<Record<StructuredArticle['segments'][number]['role'], EditorialSlotRole>> = {
  headline: 'title', subtitle: 'spot', lead: 'spot', byline: 'byline', body: 'body', caption: 'caption',
};

export function manuscriptRequirements(article: StructuredArticle, position: number) {
  const roles = new Set<EditorialSlotRole>();
  let characters = 0;
  let bylines = 0;
  for (const segment of article.segments) {
    characters += segment.text.length;
    const role = segmentRoles[segment.role];
    if (role) roles.add(role);
    if (role === 'byline') bylines++;
  }
  return {
    position, characters, bylines, roles: [...roles], family: article.editorialType,
    images: Math.max(article.images.length, article.lossAccounting.embeddedMediaCount, roles.has('caption') ? 1 : 0),
    sourceSha256: article.sourceSha256,
  };
}

type Requirements = ReturnType<typeof manuscriptRequirements>;

export function storyCompatibility(article: Requirements, slot: TemplateStorySlot) {
  if (slot.reserved) return 'RESERVED_EDITORIAL_ROLE';
  if (slot.position !== null && slot.position !== article.position) return 'ARTICLE_POSITION_MISMATCH';
  if (slot.family && slot.family !== article.family) return 'EDITORIAL_ROLE_MISMATCH';
  if (article.images > slot.imageFrames) return 'IMAGE_FRAME_SHORTAGE';
  return null;
}

function matchScore(article: Requirements, slot: TemplateStorySlot) {
  if (storyCompatibility(article, slot)) return 0;
  const old = slot.story.characterCount;
  const length = Math.min(old, article.characters) / Math.max(old, article.characters);
  if (slot.position !== null) return 4000; // Explicit numbered slots carry no estimate of measured capacity.
  if (length < 0.5 || !Number.isFinite(length)) return 0;
  const sharedRoles = article.roles.filter(role => slot.roles.includes(role)).length;
  return Math.round(length * 1000) + (slot.family ? 1000 : 0) + 100 * sharedRoles;
}

function duplicates<T>(values: T[]) {
  const seen = new Set<T>();
  const repeated = new Set<T>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

function articleRestrictions(articles: Requirements[], positions: (number | null)[]) {
  const sources = duplicates(articles.map(article => article.sourceSha256));
  const numbered = positions.filter((position): position is number => position !== null);
  const repeated = duplicates(numbered);
  const claimed = new Set(numbered);
  return articles.map(article => ({
    numbered: claimed.has(article.position),
    hold: sources.has(article.sourceSha256) ? 'DUPLICATE_MANUSCRIPT'
      : repeated.has(article.position) ? 'DUPLICATE_ARTICLE_PLACEHOLDER'
      : !article.characters ? 'NO_PROJECTED_TEXT' : null,
  }));
}

// Maximize the number of distinct ordered pairs first. Quality cannot outweigh one
// missing article (at most 100 manuscripts and 4,000 points per match).
const PAIR = 1_000_000;

function suffixScores(pairScores: Uint16Array[], m: number) {
  const n = pairScores.length;
  const scores = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const score = pairScores[i][j];
      const pair = score ? PAIR + score + scores[i + 1][j + 1] : 0;
      scores[i][j] = Math.max(pair, scores[i][j + 1], scores[i + 1][j]);
    }
  }

  return scores;
}

// Trace every optimal path. Multiple paths that skip different unused slots
// are harmless unless they actually disagree on a manuscript assignment.
function optimalChoices(reachable: Uint8Array, row: Int32Array, following: Int32Array, pairs: Uint16Array) {
  const m = pairs.length;
  const next = new Uint8Array(m + 1);
  const options: number[] = [];
  let canSkip = false;
  for (let j = 0; j <= m; j++) {
    if (!reachable[j]) continue;
    const best = row[j];
    if (best === following[j]) {
      next[j] = 1;
      canSkip = true;
    }
    if (j === m) continue;
    if (best === row[j + 1]) reachable[j + 1] = 1;
    const score = pairs[j];
    if (score && best === PAIR + score + following[j + 1]) {
      next[j + 1] = 1;
      options.push(j);
    }
  }
  return { next, options, canSkip };
}

function noMatchReason(article: Requirements, slots: TemplateStorySlot[], numbered: boolean) {
  const candidates = numbered ? slots.filter(slot => slot.position === article.position) : slots;
  if (numbered && !candidates.length) return 'ARTICLE_PLACEHOLDER_UNAVAILABLE';
  const reasons = new Set(candidates.map(slot => storyCompatibility(article, slot)));
  if (reasons.size === 1 && !reasons.has(null)) return [...reasons][0];
  return 'NO_ORDERED_LENGTH_MATCH';
}

export function alignTemplateStories(
  articles: Requirements[],
  slots: TemplateStorySlot[],
  allowed: ReadonlyMap<number, ReadonlySet<string>> | undefined,
  positions: (number | null)[],
) {
  const restrictions = articleRestrictions(articles, positions);
  const pairScores = articles.map((article, index) => {
    const { numbered, hold } = restrictions[index];
    const permitted = allowed?.get(article.position);
    return Uint16Array.from(slots, slot => {
      if (hold) return 0;
      if (permitted && !permitted.has(slot.ref)) return 0;
      if (numbered && slot.position !== article.position) return 0;
      return matchScore(article, slot);
    });
  });
  const scores = suffixScores(pairScores, slots.length);
  let reachable = new Uint8Array(slots.length + 1);
  reachable[0] = 1;
  return articles.map((article, i) => {
    const { next, options, canSkip } = optimalChoices(reachable, scores[i], scores[i + 1], pairScores[i]);
    reachable = next;
    const chosen = options.length === 1 && !canSkip ? options[0] : undefined;
    const { hold, numbered } = restrictions[i];
    const reason = hold ?? (options.length > 1 ? 'EQUAL_SCORE'
      : options.length && canSkip ? 'STORY_CONFLICT'
      : chosen === undefined ? noMatchReason(article, slots, numbered) : null);
    return {
      reason, alternativeCount: options.length,
      slot: chosen === undefined ? null : slots[chosen],
      score: chosen === undefined ? 0 : pairScores[i][chosen],
    };
  });
}
