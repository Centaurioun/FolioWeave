import type React from 'react';
import {
  type CompiledManuscriptCompositionContract,
  type IdmlStoryRecord,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { CompiledManuscriptResponse } from '../lib/api.ts';
import {
  type ArticleEmphasisOverrideState,
  type ArticleReadinessItem,
  type BlockDirectEmphasisKey,
  type IssueEmphasisPaletteState,
} from '../lib/issue-composer.ts';
import type { EnrichedArticleReadinessItem } from './ComposerReviewColumn.tsx';

export function buildArticleCacheKey(projectId: string, article: StructuredArticle): string {
  return `${projectId}:${article.articleId}:${article.sourceSha256}`;
}

export function indexArticlesById(articles: StructuredArticle[]): Map<string, StructuredArticle> {
  const map = new Map<string, StructuredArticle>();
  for (const article of articles) {
    map.set(article.articleId, article);
  }
  return map;
}

function isRealArticleId(articleId: string, articlesById: Map<string, StructuredArticle>): boolean {
  const article = articlesById.get(articleId);
  return Boolean(article && !article.isSampleData);
}

export function resolveDefaultArticleIds(
  plan: VersionedIssuePlan,
  articlesById: Map<string, StructuredArticle>
): string[] {
  const eligible = plan.articles
    .filter((item) => !item.reviewRequired)
    .map((item) => item.articleId)
    .filter((id) => isRealArticleId(id, articlesById));
  if (eligible.length > 0) return eligible;

  return plan.articles
    .map((item) => item.articleId)
    .filter((id) => isRealArticleId(id, articlesById))
    .slice(0, 1);
}

export function collectCompiledContracts(
  selectedArticles: StructuredArticle[],
  projectId: string,
  compiledReportsByKey: Record<string, CompiledManuscriptResponse>
): Map<string, CompiledManuscriptCompositionContract | null> {
  const map = new Map<string, CompiledManuscriptCompositionContract | null>();
  for (const article of selectedArticles) {
    const cacheKey = buildArticleCacheKey(projectId, article);
    map.set(article.articleId, compiledReportsByKey[cacheKey]?.contract ?? null);
  }
  return map;
}

export function enrichReadinessItem(
  item: ArticleReadinessItem,
  projectId: string,
  compiledReportsByKey: Record<string, CompiledManuscriptResponse>,
  compiledErrorsByKey: Record<string, string>
): EnrichedArticleReadinessItem {
  const cacheKey = buildArticleCacheKey(projectId, item.article);
  const compiledEntry = compiledReportsByKey[cacheKey];
  const compiledError = compiledErrorsByKey[cacheKey];
  const lossReportUnsupported = compiledEntry?.lossReport.overallDisposition === 'unsupported';
  const isReady = item.ready && !lossReportUnsupported && Boolean(compiledEntry);
  return {
    ...item,
    compiledEntry,
    compiledError,
    lossReportUnsupported,
    ready: isReady,
  };
}

export function collectRoleStyleDescriptors(articleReadiness: EnrichedArticleReadinessItem[]) {
  const map = new Map<
    string,
    Array<{
      groupKey: string;
      distinctEmphasisKeys: BlockDirectEmphasisKey[];
      hasAmbiguousDirectEmphasis: boolean;
    }>
  >();
  for (const item of articleReadiness) {
    map.set(
      item.article.articleId,
      item.roleSummaries.map((summary) => ({
        groupKey: summary.role,
        distinctEmphasisKeys: summary.distinctEmphasisKeys,
        hasAmbiguousDirectEmphasis: summary.hasAmbiguousDirectEmphasis,
      }))
    );
  }
  return map;
}

export function collectAllReviewRoles(articleReadiness: EnrichedArticleReadinessItem[]): string[] {
  const roles = new Set<string>();
  for (const item of articleReadiness) {
    for (const summary of item.roleSummaries) {
      roles.add(summary.role);
    }
  }
  return [...roles];
}

export function countPlannedSeedableStories(
  plan: VersionedIssuePlan,
  activeEditableStories: IdmlStoryRecord[]
): number {
  const editableIds = new Set(activeEditableStories.map((story) => story.storyId));
  let count = 0;
  for (const item of plan.articles) {
    if (item.targetStoryId && editableIds.has(item.targetStoryId)) {
      count += 1;
    }
  }
  return count;
}

export function collectLossReportDigests(
  articleReadiness: EnrichedArticleReadinessItem[]
): Map<string, string> {
  const digests = new Map<string, string>();
  for (const { article, compiledEntry } of articleReadiness) {
    if (!compiledEntry?.lossReportDigest) {
      throw new Error('Kayıp muhasebesi raporu görüntülenmeden onaylanamaz.');
    }
    digests.set(article.articleId, compiledEntry.lossReportDigest);
  }
  return digests;
}

export function computeNextBulkStoryId(
  currentStoryId: string,
  existingStory: string,
  availableStories: IdmlStoryRecord[]
): string {
  const availableIds = new Set(availableStories.map((story) => story.storyId));
  if (existingStory && availableIds.has(existingStory)) {
    return existingStory;
  }
  if (currentStoryId && availableIds.has(currentStoryId)) {
    return currentStoryId;
  }
  return availableStories[0]?.storyId ?? '';
}

export function toggleDirectOverrideMap(params: {
  previous: Record<string, ArticleEmphasisOverrideState>;
  articleId: string;
  key: BlockDirectEmphasisKey;
  enabled: boolean;
  issueEmphasisPalette: IssueEmphasisPaletteState;
}): Record<string, ArticleEmphasisOverrideState> {
  const { previous, articleId, key, enabled, issueEmphasisPalette } = params;
  const current = previous[articleId] ?? { direct: {}, characterStyles: {} };
  if (enabled) {
    const direct = { ...current.direct, [key]: issueEmphasisPalette.direct[key] ?? null };
    return { ...previous, [articleId]: { ...current, direct } };
  }
  const nextDirect = { ...current.direct };
  delete nextDirect[key];
  return { ...previous, [articleId]: { ...current, direct: nextDirect } };
}

export function updateDirectOverrideMap(
  previous: Record<string, ArticleEmphasisOverrideState>,
  articleId: string,
  key: BlockDirectEmphasisKey,
  value: string
): Record<string, ArticleEmphasisOverrideState> {
  const current = previous[articleId] ?? { direct: {}, characterStyles: {} };
  const direct = { ...current.direct, [key]: value || null };
  return { ...previous, [articleId]: { ...current, direct } };
}

export function toggleCharStyleOverrideMap(params: {
  previous: Record<string, ArticleEmphasisOverrideState>;
  articleId: string;
  styleName: string;
  enabled: boolean;
  issueEmphasisPalette: IssueEmphasisPaletteState;
}): Record<string, ArticleEmphasisOverrideState> {
  const { previous, articleId, styleName, enabled, issueEmphasisPalette } = params;
  const current = previous[articleId] ?? { direct: {}, characterStyles: {} };
  if (enabled) {
    const characterStyles = {
      ...current.characterStyles,
      [styleName]: issueEmphasisPalette.characterStyles[styleName] ?? null,
    };
    return { ...previous, [articleId]: { ...current, characterStyles } };
  }
  const nextCharacterStyles = { ...current.characterStyles };
  delete nextCharacterStyles[styleName];
  return { ...previous, [articleId]: { ...current, characterStyles: nextCharacterStyles } };
}

export function updateCharStyleOverrideMap(
  previous: Record<string, ArticleEmphasisOverrideState>,
  articleId: string,
  styleName: string,
  value: string
): Record<string, ArticleEmphasisOverrideState> {
  const current = previous[articleId] ?? { direct: {}, characterStyles: {} };
  const characterStyles = { ...current.characterStyles, [styleName]: value || null };
  return { ...previous, [articleId]: { ...current, characterStyles } };
}

export function computeNextBulkRole(currentRole: string, availableRoles: string[]): string {
  if (availableRoles.length === 0) return '';
  if (currentRole && availableRoles.includes(currentRole)) return currentRole;
  return availableRoles[0] ?? '';
}

export function computeNextCopySourceId(
  currentId: string,
  copyableArticles: StructuredArticle[]
): string {
  if (copyableArticles.length === 0) return '';
  if (copyableArticles.some((article) => article.articleId === currentId)) return currentId;
  return copyableArticles[0]!.articleId;
}

export function toggleSelectedArticleList(
  selectedArticleIds: string[],
  articleId: string,
  checked: boolean
): string[] {
  if (!checked) {
    return selectedArticleIds.filter((id) => id !== articleId);
  }
  if (selectedArticleIds.includes(articleId)) {
    return selectedArticleIds;
  }
  return [...selectedArticleIds, articleId];
}

export function isComposerReadinessComplete(
  articleReadiness: EnrichedArticleReadinessItem[],
  allTargetsDistinct: boolean
): boolean {
  if (articleReadiness.length === 0) return false;
  if (!allTargetsDistinct) return false;
  if (!articleReadiness.every((item) => Boolean(item.compiledEntry))) return false;
  return articleReadiness.every((item) => item.ready);
}

export function canExecuteComposition(flags: {
  hasSourceIdml: boolean;
  modeCountValid: boolean;
  allReady: boolean;
  confirmed: boolean;
  hasDigest: boolean;
  inputsMatched: boolean;
  digestPending: boolean;
  busy: boolean;
  disabled: boolean;
}): boolean {
  return [
    flags.hasSourceIdml,
    flags.modeCountValid,
    flags.allReady,
    flags.confirmed,
    flags.hasDigest,
    flags.inputsMatched,
    !flags.digestPending,
    !flags.busy,
    !flags.disabled,
  ].every(Boolean);
}

const SCROLL_NAVIGATION_KEYS = new Set(['PageDown', 'PageUp', 'Home', 'End', ' ']);

export function handleDetailScrollKeys(event: React.KeyboardEvent<HTMLDivElement>): void {
  if (!SCROLL_NAVIGATION_KEYS.has(event.key)) return;
  event.preventDefault();
  const element = event.currentTarget;
  if (event.key === 'Home') {
    element.scrollTop = 0;
    return;
  }
  if (event.key === 'End') {
    element.scrollTop = element.scrollHeight;
    return;
  }
  const pageStep = Math.max(1, element.clientHeight - 32);
  const isUp = event.key === 'PageUp' || (event.key === ' ' && event.shiftKey);
  element.scrollTop += isUp ? -pageStep : pageStep;
}
