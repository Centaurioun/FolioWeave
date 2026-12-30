import {
  type CompositionEmphasisStyleMappings,
  ContentSegment,
  IdmlStoryRecord,
  IdmlStyleRecord,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisOverrideState,
  type ArticleEmphasisRequirements,
  type ArticleEmphasisStyleMappingState,
  type BlockDirectEmphasisKey,
  createEmptyIssueEmphasisPalette,
  DIRECT_EMPHASIS_KEYS,
  DIRECT_EMPHASIS_LABELS_TR,
  type DirectEmphasisRequirement,
  extractArticleEmphasisRequirements,
  formatDirectEmphasisLabel,
  getBlockDirectEmphasisKey,
  type IssueEmphasisPaletteState,
  type IssueEmphasisRequirements,
  type NamedCharacterStyleRequirement,
  resolveArticleEmphasisState,
  type ResolvedArticleEmphasisState,
  type ResolvedEmphasisEntry,
  resolveRunDirectEmphasisKey,
  sanitizeEmphasisStyleMappings,
  summarizeIssueEmphasisRequirements,
} from '../components/composerEmphasisPalette.ts';

export {
  type ArticleEmphasisOverrideState,
  type ArticleEmphasisRequirements,
  type ArticleEmphasisStyleMappingState,
  type BlockDirectEmphasisKey,
  createEmptyIssueEmphasisPalette,
  DIRECT_EMPHASIS_KEYS,
  DIRECT_EMPHASIS_LABELS_TR,
  type DirectEmphasisRequirement,
  extractArticleEmphasisRequirements,
  formatDirectEmphasisLabel,
  getBlockDirectEmphasisKey,
  type IssueEmphasisPaletteState,
  type IssueEmphasisRequirements,
  type NamedCharacterStyleRequirement,
  resolveArticleEmphasisState,
  type ResolvedArticleEmphasisState,
  type ResolvedEmphasisEntry,
  resolveRunDirectEmphasisKey,
  sanitizeEmphasisStyleMappings,
  summarizeIssueEmphasisRequirements,
};

export {
  buildIssueCompositionProposal,
  type BuildProposalParams,
  computeArticleReadiness,
  type ComputeArticleReadinessOptions,
} from './issue-composer-readiness.ts';

export interface ComposerMapping {
  articleId: string;
  sourceBlockId: string;
  storyId: string;
  styleId: string | null;
  characterStyleId?: string | null;
}

export type ComposerBlockStatusFilter = 'all' | 'mapped' | 'unmapped' | 'blocked';
export type ComposerPageSize = 25 | 50;

export interface ComposerBlockFilterState {
  role: string;
  status: ComposerBlockStatusFilter;
  search: string;
}

export interface RoleStyleSummary {
  role: string;
  paragraphStyleId: string | null;
  characterStyleId: string | null;
  blockCount: number;
  characterStyleBlockCount: number;
  mixedCharacterStyleBlocks: boolean;
  distinctEmphasisKeys: BlockDirectEmphasisKey[];
  hasAmbiguousDirectEmphasis: boolean;
  consistent: boolean;
}

export interface ArticleReadinessItem {
  article: StructuredArticle;
  blocks: ContentSegment[];
  mappingByBlockId: Map<string, ComposerMapping>;
  roleSummaries: RoleStyleSummary[];
  emphasisRequirements: ArticleEmphasisRequirements;
  resolvedEmphasis: ResolvedArticleEmphasisState;
  targetStoryId: string;
  storyCount: number;
  ready: boolean;
  blockedCount: number;
  unmappedCount: number;
  missingEmphasisCount: number;
  ambiguousEmphasisRolesCount: number;
  roleStylesConsistent: boolean;
}

export interface PaginationSlice<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

const BLOCKED_SEGMENT_ROLES = new Set<string>(['table', 'footnote', 'endnote', 'unsupported']);

function hasBlockedInlineFormatting(block: ContentSegment): boolean {
  return block.inlineFormatting.hasLinks || block.inlineFormatting.hasFootnoteRefs;
}

function hasUnsupportedBlockAnnotations(block: ContentSegment): boolean {
  return block.unsupportedFormattingFlags.length > 0 || block.revisions.length > 0;
}

export function blockIsBlocked(block: ContentSegment): boolean {
  if (block.preservationStatus !== 'preserved') return true;
  if (BLOCKED_SEGMENT_ROLES.has(block.role)) return true;
  if (hasBlockedInlineFormatting(block)) return true;
  return hasUnsupportedBlockAnnotations(block);
}

export function blockNeedsCharacterStyle(block: ContentSegment): boolean {
  return getBlockDirectEmphasisKey(block) !== null;
}

export function isRoleAmbiguityCoveredByEmphasisMappings(
  roleSummary: Pick<RoleStyleSummary, 'hasAmbiguousDirectEmphasis' | 'distinctEmphasisKeys'>,
  emphasisRequirements: ArticleEmphasisRequirements,
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined
): boolean {
  if (!roleSummary.hasAmbiguousDirectEmphasis) return true;
  if (!sanitizedEmphasis) return false;
  if (emphasisRequirements.directEmphasis.length > 0) {
    return emphasisRequirements.directEmphasis.every((item) => Boolean(sanitizedEmphasis[item.key]));
  }
  return roleSummary.distinctEmphasisKeys.every((key) => Boolean(sanitizedEmphasis[key]));
}

export function resolveBlockEffectiveCharacterStyleId(
  block: ContentSegment,
  mapping: ComposerMapping | undefined
): string | null {
  return blockNeedsCharacterStyle(block) ? mapping?.characterStyleId ?? null : null;
}

export function isBlockMapped(
  block: ContentSegment,
  mapping: ComposerMapping | undefined,
  skipPerBlockCharacterStyle = false
): boolean {
  if (!mapping?.storyId) return false;
  if (!mapping.styleId) return false;
  if (skipPerBlockCharacterStyle) return true;
  if (!blockNeedsCharacterStyle(block)) return true;
  return Boolean(mapping.characterStyleId);
}

export function makeMappingKey(articleId: string, sourceBlockId: string): string {
  return `${articleId}\u0000${sourceBlockId}`;
}

export function getSortedArticleBlocks(article: StructuredArticle): ContentSegment[] {
  return [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex);
}

function isActiveEditableStory(story: IdmlStoryRecord): boolean {
  if (!story.isActive) return false;
  if (story.editSafety !== 'safe-editable') return false;
  return story.unsupportedConstructs.length === 0;
}

export function getActiveEditableStories(stories: IdmlStoryRecord[]): IdmlStoryRecord[] {
  return stories.filter(isActiveEditableStory);
}

export function indexMappingsByArticleAndBlock(
  mappings: ComposerMapping[]
): Map<string, ComposerMapping> {
  const index = new Map<string, ComposerMapping>();
  for (const mapping of mappings) {
    index.set(makeMappingKey(mapping.articleId, mapping.sourceBlockId), mapping);
  }
  return index;
}

export function indexStoriesById(stories: IdmlStoryRecord[]): Map<string, IdmlStoryRecord> {
  const index = new Map<string, IdmlStoryRecord>();
  for (const story of stories) {
    index.set(story.storyId, story);
  }
  return index;
}

export function indexStylesById(styles: IdmlStyleRecord[]): Map<string, IdmlStyleRecord> {
  const index = new Map<string, IdmlStyleRecord>();
  for (const style of styles) {
    index.set(style.styleId, style);
  }
  return index;
}

export function buildOtherArticleStoryIds(
  mappings: ComposerMapping[],
  selectedArticleIdSet: Set<string>,
  currentArticleId: string
): Set<string> {
  const used = new Set<string>();
  for (const mapping of mappings) {
    if (!mapping.storyId) continue;
    if (mapping.articleId === currentArticleId) continue;
    if (selectedArticleIdSet.has(mapping.articleId)) {
      used.add(mapping.storyId);
    }
  }
  return used;
}

export interface SeedMappingsFromPlanParams {
  plan: VersionedIssuePlan;
  articles: StructuredArticle[];
  activeEditableStories: IdmlStoryRecord[];
  existingMappings?: ComposerMapping[];
}

function indexRealArticlesById(articles: StructuredArticle[]): Map<string, StructuredArticle> {
  const map = new Map<string, StructuredArticle>();
  for (const article of articles) {
    if (!article.isSampleData) map.set(article.articleId, article);
  }
  return map;
}

function countPlannedStoryClaims(
  plan: VersionedIssuePlan,
  editableStoryIds: Set<string>,
  articlesById: Map<string, StructuredArticle>
): Map<string, number> {
  const claims = new Map<string, number>();
  for (const item of plan.articles) {
    const storyId = item.targetStoryId?.trim() ?? '';
    if (!storyId) continue;
    if (!editableStoryIds.has(storyId)) continue;
    if (!articlesById.has(item.articleId)) continue;
    claims.set(storyId, (claims.get(storyId) ?? 0) + 1);
  }
  return claims;
}

function buildExistingStoryOwners(mappings: ComposerMapping[]): Map<string, Set<string>> {
  const ownersByStory = new Map<string, Set<string>>();
  for (const mapping of mappings) {
    if (!mapping.storyId) continue;
    let owners = ownersByStory.get(mapping.storyId);
    if (!owners) {
      owners = new Set<string>();
      ownersByStory.set(mapping.storyId, owners);
    }
    owners.add(mapping.articleId);
  }
  return ownersByStory;
}

function hasOtherStoryOwner(owners: Set<string> | undefined, articleId: string): boolean {
  if (!owners) return false;
  for (const ownerId of owners) {
    if (ownerId !== articleId) return true;
  }
  return false;
}

function seedArticleBlocksWithStory(
  nextByKey: Map<string, ComposerMapping>,
  article: StructuredArticle,
  storyId: string
): void {
  for (const block of article.segments) {
    const key = makeMappingKey(article.articleId, block.sourceBlockId);
    const current = nextByKey.get(key);
    if (current?.storyId) continue;
    nextByKey.set(key, {
      articleId: article.articleId,
      sourceBlockId: block.sourceBlockId,
      storyId,
      styleId: current?.styleId ?? null,
      characterStyleId: current?.characterStyleId ?? null,
    });
  }
}

function canSeedPlanArticle(
  storyId: string,
  articleId: string,
  editableStoryIds: Set<string>,
  plannedStoryClaims: Map<string, number>
): boolean {
  if (!storyId) return false;
  if (!editableStoryIds.has(storyId)) return false;
  return (plannedStoryClaims.get(storyId) ?? 0) === 1 && Boolean(articleId);
}

/**
 * Seeds per-block `storyId` mappings from `plan.articles[].targetStoryId`.
 * Only seeds Stories that are active, safe-editable (zero unsupported constructs),
 * and non-conflicting across planned articles and existing mappings.
 */
export function seedMappingsFromPlan({
  plan,
  articles,
  activeEditableStories,
  existingMappings = [],
}: SeedMappingsFromPlanParams): ComposerMapping[] {
  const editableStoryIds = new Set(activeEditableStories.map((story) => story.storyId));
  const articlesById = indexRealArticlesById(articles);
  const plannedStoryClaims = countPlannedStoryClaims(plan, editableStoryIds, articlesById);
  const nextByKey = indexMappingsByArticleAndBlock(existingMappings);
  const existingStoryOwner = buildExistingStoryOwners(existingMappings);

  for (const item of plan.articles) {
    const storyId = item.targetStoryId?.trim() ?? '';
    if (!canSeedPlanArticle(storyId, item.articleId, editableStoryIds, plannedStoryClaims)) continue;
    const article = articlesById.get(item.articleId);
    if (!article || hasOtherStoryOwner(existingStoryOwner.get(storyId), article.articleId)) continue;
    seedArticleBlocksWithStory(nextByKey, article, storyId);
  }

  return [...nextByKey.values()];
}

export function applyBulkStoryToArticle(
  mappings: ComposerMapping[],
  article: StructuredArticle,
  storyId: string
): ComposerMapping[] {
  const nextByKey = indexMappingsByArticleAndBlock(mappings);
  for (const block of article.segments) {
    const key = makeMappingKey(article.articleId, block.sourceBlockId);
    const current = nextByKey.get(key);
    nextByKey.set(key, {
      articleId: article.articleId,
      sourceBlockId: block.sourceBlockId,
      storyId,
      styleId: current?.styleId ?? null,
      characterStyleId: current?.characterStyleId ?? null,
    });
  }
  return [...nextByKey.values()];
}

export interface ApplyBulkRoleStyleParams {
  mappings: ComposerMapping[];
  article: StructuredArticle;
  role: string;
  styleId: string | null;
  characterStyleId: string | null;
}

export function applyBulkRoleStyleToArticle(params: ApplyBulkRoleStyleParams): ComposerMapping[] {
  const nextByKey = indexMappingsByArticleAndBlock(params.mappings);
  const normalizedStyleId = params.styleId || null;
  const normalizedCharStyleId = params.characterStyleId || null;
  for (const block of params.article.segments) {
    if (block.role !== params.role) continue;
    const key = makeMappingKey(params.article.articleId, block.sourceBlockId);
    const current = nextByKey.get(key);
    nextByKey.set(key, {
      articleId: params.article.articleId,
      sourceBlockId: block.sourceBlockId,
      storyId: current?.storyId ?? '',
      styleId: normalizedStyleId,
      characterStyleId: blockNeedsCharacterStyle(block) ? normalizedCharStyleId : null,
    });
  }
  return [...nextByKey.values()];
}

export function extractArticleRoleStyles(
  mappingsByArticleAndBlock: Map<string, ComposerMapping>,
  article: StructuredArticle
): Map<string, { styleId: string; characterStyleId: string | null }> {
  const roleStyles = new Map<string, { styleId: string; characterStyleId: string | null }>();
  for (const block of article.segments) {
    const mapping = mappingsByArticleAndBlock.get(
      makeMappingKey(article.articleId, block.sourceBlockId)
    );
    if (!mapping?.styleId) continue;
    const existing = roleStyles.get(block.role);
    const effectiveCharStyle = resolveBlockEffectiveCharacterStyleId(block, mapping);
    if (!existing) {
      roleStyles.set(block.role, {
        styleId: mapping.styleId,
        characterStyleId: effectiveCharStyle,
      });
    } else if (!existing.characterStyleId && effectiveCharStyle) {
      existing.characterStyleId = effectiveCharStyle;
    }
  }
  return roleStyles;
}

export function copyRoleStylesFromArticle(
  mappings: ComposerMapping[],
  sourceArticle: StructuredArticle,
  targetArticle: StructuredArticle
): ComposerMapping[] {
  const nextByKey = indexMappingsByArticleAndBlock(mappings);
  const sourceRoleStyles = extractArticleRoleStyles(nextByKey, sourceArticle);
  if (sourceRoleStyles.size === 0) return mappings;

  for (const block of targetArticle.segments) {
    const inherited = sourceRoleStyles.get(block.role);
    if (!inherited) continue;
    const key = makeMappingKey(targetArticle.articleId, block.sourceBlockId);
    const current = nextByKey.get(key);
    nextByKey.set(key, {
      articleId: targetArticle.articleId,
      sourceBlockId: block.sourceBlockId,
      storyId: current?.storyId ?? '',
      styleId: inherited.styleId,
      characterStyleId: blockNeedsCharacterStyle(block) ? inherited.characterStyleId : null,
    });
  }
  return [...nextByKey.values()];
}

export interface UpdateMappingWithSyncParams {
  mappings: ComposerMapping[];
  article: StructuredArticle;
  block: ContentSegment;
  field: 'storyId' | 'styleId' | 'characterStyleId';
  value: string;
  autoSync: boolean;
}

function resolveSyncTargetBlocks(params: UpdateMappingWithSyncParams): ContentSegment[] {
  if (!params.autoSync) return [params.block];
  if (params.field === 'storyId') return params.article.segments;
  if (params.field === 'characterStyleId') {
    return params.article.segments.filter(
      (candidate) => candidate.role === params.block.role && blockNeedsCharacterStyle(candidate)
    );
  }
  return params.article.segments.filter((candidate) => candidate.role === params.block.role);
}

function buildUpdatedMapping(
  articleId: string,
  candidate: ContentSegment,
  current: ComposerMapping | undefined,
  params: Pick<UpdateMappingWithSyncParams, 'field' | 'value'>
): ComposerMapping {
  const base: ComposerMapping = {
    articleId,
    sourceBlockId: candidate.sourceBlockId,
    storyId: current?.storyId ?? '',
    styleId: current?.styleId ?? null,
    characterStyleId: current?.characterStyleId ?? null,
  };
  if (params.field === 'storyId') {
    return { ...base, storyId: params.value };
  }
  const normalizedValue = params.value || null;
  if (params.field === 'styleId') {
    return { ...base, styleId: normalizedValue };
  }
  return { ...base, characterStyleId: normalizedValue };
}

export function updateMappingWithSync(params: UpdateMappingWithSyncParams): ComposerMapping[] {
  const nextByKey = indexMappingsByArticleAndBlock(params.mappings);
  const targetBlocks = resolveSyncTargetBlocks(params);

  for (const candidate of targetBlocks) {
    const key = makeMappingKey(params.article.articleId, candidate.sourceBlockId);
    const current = nextByKey.get(key);
    nextByKey.set(key, buildUpdatedMapping(params.article.articleId, candidate, current, params));
  }

  return [...nextByKey.values()];
}

function matchesBlockStatus(
  status: ComposerBlockStatusFilter,
  blocked: boolean,
  mapped: boolean
): boolean {
  if (status === 'all') return true;
  if (status === 'blocked') return blocked;
  if (blocked) return false;
  return status === 'mapped' ? mapped : !mapped;
}

function matchesBlockQuery(block: ContentSegment, query: string): boolean {
  if (!query) return true;
  if (block.sourceBlockId.toLocaleLowerCase('tr-TR').includes(query)) return true;
  if (block.text.toLocaleLowerCase('tr-TR').includes(query)) return true;
  return block.role.toLocaleLowerCase('tr-TR').includes(query);
}

export function filterComposerBlocks(
  blocks: ContentSegment[],
  mappingByBlockId: Map<string, ComposerMapping>,
  filters: ComposerBlockFilterState,
  skipPerBlockCharacterStyle = false
): ContentSegment[] {
  const query = filters.search.trim().toLocaleLowerCase('tr-TR');
  return blocks.filter((block) => {
    if (filters.role !== 'all' && block.role !== filters.role) return false;
    const blocked = blockIsBlocked(block);
    const mapped = isBlockMapped(
      block,
      mappingByBlockId.get(block.sourceBlockId),
      skipPerBlockCharacterStyle
    );
    if (!matchesBlockStatus(filters.status, blocked, mapped)) return false;
    return matchesBlockQuery(block, query);
  });
}

export function paginateItems<T>(
  items: T[],
  requestedPage: number,
  pageSize: number
): PaginationSlice<T> {
  const safePageSize = Math.max(1, pageSize);
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const startIndex = (page - 1) * safePageSize;
  const endIndex = Math.min(startIndex + safePageSize, totalItems);
  return {
    items: items.slice(startIndex, endIndex),
    page,
    pageSize: safePageSize,
    totalItems,
    totalPages,
    startIndex,
    endIndex,
  };
}

export function buildComposerProposalInputsKey(input: {
  mode: 'single' | 'issue';
  selectedArticleIds: string[];
  sourceIdmlFileId: string;
  sourceHash: string | undefined;
  projectId: string;
  planId: string;
  planVersion: number;
  articles: Array<{
    article: Pick<StructuredArticle, 'articleId' | 'sourceFileId' | 'sourceSha256'>;
    lossReportDigest: string | null;
    blocks: Pick<ContentSegment, 'sourceBlockId'>[];
    resolvedEmphasis?: ResolvedArticleEmphasisState;
  }>;
  mappings: ComposerMapping[];
  selectedArticleIdSet: ReadonlySet<string>;
  emphasisMappingsByArticleId?: Record<string, ArticleEmphasisStyleMappingState | undefined>;
}): string {
  return JSON.stringify({
    mode: input.mode,
    selectedArticleIds: input.selectedArticleIds,
    sourceIdmlFileId: input.sourceIdmlFileId,
    sourceHash: input.sourceHash,
    projectId: input.projectId,
    planId: input.planId,
    planVersion: input.planVersion,
    articles: input.articles.map(({ article, lossReportDigest, blocks, resolvedEmphasis }) => ({
      id: article.articleId,
      docxId: article.sourceFileId,
      hash: article.sourceSha256,
      lossReportDigest,
      emphasisStyleMappings:
        resolvedEmphasis?.mappings ??
        sanitizeEmphasisStyleMappings(input.emphasisMappingsByArticleId?.[article.articleId]) ??
        null,
      blocks: blocks.map((block) => block.sourceBlockId),
    })),
    mappings: input.mappings
      .filter((mapping) => input.selectedArticleIdSet.has(mapping.articleId))
      .slice()
      .sort((a, b) =>
        `${a.articleId}/${a.sourceBlockId}`.localeCompare(`${b.articleId}/${b.sourceBlockId}`)
      ),
  });
}
