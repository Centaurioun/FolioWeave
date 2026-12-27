import {
  type CompiledManuscriptCompositionContract,
  type CompositionEmphasisStyleMappings,
  ContentSegment,
  digestIssueCompositionProposal,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequest,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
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

export function blockIsBlocked(block: ContentSegment): boolean {
  return (
    block.preservationStatus !== 'preserved' ||
    block.unsupportedFormattingFlags.length > 0 ||
    block.inlineFormatting.hasLinks ||
    block.inlineFormatting.hasFootnoteRefs ||
    block.role === 'table' ||
    block.role === 'footnote' ||
    block.role === 'endnote' ||
    block.role === 'unsupported' ||
    block.revisions.length > 0
  );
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
  if (!mapping?.storyId || !mapping.styleId) return false;
  if (!skipPerBlockCharacterStyle && blockNeedsCharacterStyle(block) && !mapping.characterStyleId) {
    return false;
  }
  return true;
}

export function makeMappingKey(articleId: string, sourceBlockId: string): string {
  return `${articleId}\u0000${sourceBlockId}`;
}

export function getSortedArticleBlocks(article: StructuredArticle): ContentSegment[] {
  return [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex);
}

export function getActiveEditableStories(stories: IdmlStoryRecord[]): IdmlStoryRecord[] {
  return stories.filter(
    (story) =>
      story.isActive &&
      story.editSafety === 'safe-editable' &&
      story.unsupportedConstructs.length === 0
  );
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
    if (
      mapping.storyId &&
      mapping.articleId !== currentArticleId &&
      selectedArticleIdSet.has(mapping.articleId)
    ) {
      used.add(mapping.storyId);
    }
  }
  return used;
}

export interface ComputeArticleReadinessOptions {
  compiledContractsByArticleId?: ReadonlyMap<string, CompiledManuscriptCompositionContract | null | undefined>;
  emphasisMappingsByArticleId?: Record<string, ArticleEmphasisStyleMappingState | undefined>;
  issueEmphasisPalette?: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId?: Record<string, ArticleEmphasisOverrideState | undefined>;
}

export function computeArticleReadiness(
  selectedArticles: StructuredArticle[],
  mappingsByArticleAndBlock: Map<string, ComposerMapping>,
  options: ComputeArticleReadinessOptions = {}
): ArticleReadinessItem[] {
  const {
    compiledContractsByArticleId,
    emphasisMappingsByArticleId,
    issueEmphasisPalette,
    emphasisOverridesByArticleId,
  } = options;

  return selectedArticles.map((article) => {
    const blocks = getSortedArticleBlocks(article);
    const mappingByBlockId = new Map<string, ComposerMapping>();
    const storyIds = new Set<string>();
    const roleTracker = new Map<
      string,
      {
        paragraphStyleId: string | null;
        characterStyleId: string | null;
        blockCount: number;
        characterStyleBlockCount: number;
        distinctEmphasisKeys: BlockDirectEmphasisKey[];
        consistent: boolean;
      }
    >();

    const compiledContract = compiledContractsByArticleId?.get(article.articleId) ?? null;

    let blockedCount = 0;
    let roleStylesConsistent = true;

    for (const block of blocks) {
      const mapping = mappingsByArticleAndBlock.get(
        makeMappingKey(article.articleId, block.sourceBlockId)
      );
      if (mapping) {
        mappingByBlockId.set(block.sourceBlockId, mapping);
        if (mapping.storyId) {
          storyIds.add(mapping.storyId);
        }
      }

      const blocked = blockIsBlocked(block);
      if (blocked) {
        blockedCount += 1;
      }

      let tracker = roleTracker.get(block.role);
      if (!tracker) {
        tracker = {
          paragraphStyleId: null,
          characterStyleId: null,
          blockCount: 0,
          characterStyleBlockCount: 0,
          distinctEmphasisKeys: [],
          consistent: true,
        };
        roleTracker.set(block.role, tracker);
      }
      tracker.blockCount += 1;

      if (mapping?.styleId) {
        if (tracker.paragraphStyleId === null) {
          tracker.paragraphStyleId = mapping.styleId;
        } else if (tracker.paragraphStyleId !== mapping.styleId) {
          tracker.consistent = false;
          roleStylesConsistent = false;
        }
      }

      const emphasisKey = getBlockDirectEmphasisKey(block);
      if (emphasisKey !== null) {
        tracker.characterStyleBlockCount += 1;
        if (!tracker.distinctEmphasisKeys.includes(emphasisKey)) {
          tracker.distinctEmphasisKeys.push(emphasisKey);
        }
        const effectiveCharStyleId = mapping?.characterStyleId ?? null;
        if (effectiveCharStyleId) {
          if (tracker.characterStyleId === null) {
            tracker.characterStyleId = effectiveCharStyleId;
          } else if (tracker.characterStyleId !== effectiveCharStyleId) {
            tracker.consistent = false;
            roleStylesConsistent = false;
          }
        }
      }
    }

    const roleSummaries: RoleStyleSummary[] = [];
    for (const [role, tracker] of roleTracker.entries()) {
      const mixedCharacterStyleBlocks =
        tracker.characterStyleBlockCount > 0 &&
        tracker.characterStyleBlockCount < tracker.blockCount;
      const hasAmbiguousDirectEmphasis = tracker.distinctEmphasisKeys.length > 1;
      roleSummaries.push({
        role,
        paragraphStyleId: tracker.paragraphStyleId,
        characterStyleId: tracker.characterStyleId,
        blockCount: tracker.blockCount,
        characterStyleBlockCount: tracker.characterStyleBlockCount,
        mixedCharacterStyleBlocks,
        distinctEmphasisKeys: tracker.distinctEmphasisKeys,
        hasAmbiguousDirectEmphasis,
        consistent: tracker.consistent,
      });
    }

    const emphasisRequirements = extractArticleEmphasisRequirements(
      blocks,
      compiledContract,
      roleSummaries.map((summary) => ({
        groupKey: summary.role,
        distinctEmphasisKeys: summary.distinctEmphasisKeys,
        hasAmbiguousDirectEmphasis: summary.hasAmbiguousDirectEmphasis,
      }))
    );

    const resolvedEmphasis = resolveArticleEmphasisState({
      requirements: emphasisRequirements,
      issuePalette: issueEmphasisPalette,
      articleOverrides: emphasisOverridesByArticleId?.[article.articleId],
      legacyArticleEmphasis: emphasisMappingsByArticleId?.[article.articleId],
    });
    const sanitizedEmphasis = resolvedEmphasis.mappings;

    const missingEmphasisCount =
      resolvedEmphasis.missingDirectKeys.length + resolvedEmphasis.missingCharacterStyles.length;

    let ambiguousEmphasisRolesCount = 0;
    for (const summary of roleSummaries) {
      const ambiguityCovered = isRoleAmbiguityCoveredByEmphasisMappings(
        summary,
        emphasisRequirements,
        sanitizedEmphasis
      );
      if (summary.hasAmbiguousDirectEmphasis && !ambiguityCovered) {
        ambiguousEmphasisRolesCount += 1;
      }
    }

    let unmappedCount = 0;
    for (const block of blocks) {
      const mapping = mappingByBlockId.get(block.sourceBlockId);
      const emphasisKey = getBlockDirectEmphasisKey(block);
      const blockEmphasisCoveredByArticle =
        emphasisRequirements.requiresEmphasisMappings ||
        (emphasisKey !== null && Boolean(sanitizedEmphasis?.[emphasisKey]));
      if (!isBlockMapped(block, mapping, blockEmphasisCoveredByArticle)) {
        unmappedCount += 1;
      }
    }

    const targetStoryId = storyIds.size === 1 ? [...storyIds][0] ?? '' : [...storyIds][0] ?? '';
    const ready =
      blocks.length > 0 &&
      blockedCount === 0 &&
      ambiguousEmphasisRolesCount === 0 &&
      missingEmphasisCount === 0 &&
      storyIds.size === 1 &&
      unmappedCount === 0 &&
      roleStylesConsistent;

    return {
      article,
      blocks,
      mappingByBlockId,
      roleSummaries,
      emphasisRequirements,
      resolvedEmphasis,
      targetStoryId,
      storyCount: storyIds.size,
      ready,
      blockedCount,
      unmappedCount,
      missingEmphasisCount,
      ambiguousEmphasisRolesCount,
      roleStylesConsistent,
    };
  });
}

export interface SeedMappingsFromPlanParams {
  plan: VersionedIssuePlan;
  articles: StructuredArticle[];
  activeEditableStories: IdmlStoryRecord[];
  existingMappings?: ComposerMapping[];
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
  const articlesById = new Map<string, StructuredArticle>();
  for (const article of articles) {
    if (!article.isSampleData) {
      articlesById.set(article.articleId, article);
    }
  }

  // Count planned Story claims across real planned articles to reject conflicting targets.
  const plannedStoryClaims = new Map<string, number>();
  for (const item of plan.articles) {
    const storyId = item.targetStoryId?.trim() ?? '';
    if (!storyId || !editableStoryIds.has(storyId) || !articlesById.has(item.articleId)) {
      continue;
    }
    plannedStoryClaims.set(storyId, (plannedStoryClaims.get(storyId) ?? 0) + 1);
  }

  const nextByKey = indexMappingsByArticleAndBlock(existingMappings);

  // Track Stories already explicitly claimed by other articles in existingMappings.
  const existingStoryOwner = new Map<string, Set<string>>();
  for (const mapping of existingMappings) {
    if (!mapping.storyId) continue;
    let owners = existingStoryOwner.get(mapping.storyId);
    if (!owners) {
      owners = new Set<string>();
      existingStoryOwner.set(mapping.storyId, owners);
    }
    owners.add(mapping.articleId);
  }

  for (const item of plan.articles) {
    const storyId = item.targetStoryId?.trim() ?? '';
    if (!storyId || !editableStoryIds.has(storyId)) continue;
    if ((plannedStoryClaims.get(storyId) ?? 0) !== 1) continue;

    const article = articlesById.get(item.articleId);
    if (!article) continue;

    const owners = existingStoryOwner.get(storyId);
    if (owners && [...owners].some((ownerId) => ownerId !== article.articleId)) {
      continue;
    }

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

export function applyBulkRoleStyleToArticle(
  mappings: ComposerMapping[],
  article: StructuredArticle,
  role: string,
  styleId: string | null,
  characterStyleId: string | null
): ComposerMapping[] {
  const nextByKey = indexMappingsByArticleAndBlock(mappings);
  const normalizedStyleId = styleId || null;
  const normalizedCharStyleId = characterStyleId || null;
  for (const block of article.segments) {
    if (block.role !== role) continue;
    const key = makeMappingKey(article.articleId, block.sourceBlockId);
    const current = nextByKey.get(key);
    nextByKey.set(key, {
      articleId: article.articleId,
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

export function updateMappingWithSync(
  mappings: ComposerMapping[],
  article: StructuredArticle,
  block: ContentSegment,
  field: 'storyId' | 'styleId' | 'characterStyleId',
  value: string,
  autoSync: boolean
): ComposerMapping[] {
  const nextByKey = indexMappingsByArticleAndBlock(mappings);
  const normalizedValue = field === 'storyId' ? value : value || null;

  const targetBlocks = autoSync
    ? field === 'storyId'
      ? article.segments
      : field === 'characterStyleId'
      ? article.segments.filter(
          (candidate) => candidate.role === block.role && blockNeedsCharacterStyle(candidate)
        )
      : article.segments.filter((candidate) => candidate.role === block.role)
    : [block];

  for (const candidate of targetBlocks) {
    const key = makeMappingKey(article.articleId, candidate.sourceBlockId);
    const current = nextByKey.get(key);
    nextByKey.set(key, {
      articleId: article.articleId,
      sourceBlockId: candidate.sourceBlockId,
      storyId: field === 'storyId' ? (normalizedValue as string) : current?.storyId ?? '',
      styleId: field === 'styleId' ? normalizedValue : current?.styleId ?? null,
      characterStyleId:
        field === 'characterStyleId' ? normalizedValue : current?.characterStyleId ?? null,
    });
  }

  return [...nextByKey.values()];
}

export function filterComposerBlocks(
  blocks: ContentSegment[],
  mappingByBlockId: Map<string, ComposerMapping>,
  filters: ComposerBlockFilterState,
  skipPerBlockCharacterStyle = false
): ContentSegment[] {
  const query = filters.search.trim().toLocaleLowerCase('tr-TR');
  return blocks.filter((block) => {
    if (filters.role !== 'all' && block.role !== filters.role) {
      return false;
    }

    const blocked = blockIsBlocked(block);
    const mapped = isBlockMapped(
      block,
      mappingByBlockId.get(block.sourceBlockId),
      skipPerBlockCharacterStyle
    );

    if (filters.status === 'blocked' && !blocked) return false;
    if (filters.status === 'unmapped' && (blocked || mapped)) return false;
    if (filters.status === 'mapped' && (blocked || !mapped)) return false;

    if (query) {
      const idMatch = block.sourceBlockId.toLocaleLowerCase('tr-TR').includes(query);
      const textMatch = block.text.toLocaleLowerCase('tr-TR').includes(query);
      const roleMatch = block.role.toLocaleLowerCase('tr-TR').includes(query);
      if (!idMatch && !textMatch && !roleMatch) return false;
    }

    return true;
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

export interface BuildProposalParams {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord;
  mode: 'single' | 'issue';
  articleReadiness: ArticleReadinessItem[];
  lossReportDigestsByArticleId?: ReadonlyMap<string, string>;
  emphasisMappingsByArticleId?: Record<string, ArticleEmphasisStyleMappingState | undefined>;
  issueEmphasisPalette?: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId?: Record<string, ArticleEmphasisOverrideState | undefined>;
  idempotencyKey?: string;
}

export async function buildIssueCompositionProposal({
  projectId,
  plan,
  sourceIdml,
  mode,
  articleReadiness,
  lossReportDigestsByArticleId,
  emphasisMappingsByArticleId,
  issueEmphasisPalette,
  emphasisOverridesByArticleId,
  idempotencyKey,
}: BuildProposalParams): Promise<{ digest: string; request: IssueCompositionRequest }> {
  const resolvedIdempotencyKey =
    idempotencyKey ??
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  const proposal = {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    idmlSourceFileId: sourceIdml.fileId,
    idmlSourceSha256: sourceIdml.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode,
    articles: articleReadiness.map(
      ({
        article,
        blocks,
        mappingByBlockId,
        roleSummaries,
        emphasisRequirements,
        resolvedEmphasis,
        targetStoryId,
      }) => {
        const effectiveResolved =
          issueEmphasisPalette !== undefined ||
          emphasisOverridesByArticleId !== undefined ||
          emphasisMappingsByArticleId !== undefined
            ? resolveArticleEmphasisState({
                requirements: emphasisRequirements,
                issuePalette: issueEmphasisPalette,
                articleOverrides: emphasisOverridesByArticleId?.[article.articleId],
                legacyArticleEmphasis: emphasisMappingsByArticleId?.[article.articleId],
              })
            : resolvedEmphasis;
        const sanitizedEmphasis = effectiveResolved.mappings;
        const roleSummaryByRole = new Map(roleSummaries.map((summary) => [summary.role, summary]));
        for (const summary of roleSummaries) {
          const ambiguityCovered = isRoleAmbiguityCoveredByEmphasisMappings(
            summary,
            emphasisRequirements,
            sanitizedEmphasis
          );
          if (summary.hasAmbiguousDirectEmphasis && !ambiguityCovered) {
            throw new Error(
              `COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${article.articleId}:${summary.role}`
            );
          }
        }
        if (
          effectiveResolved.missingDirectKeys.length > 0 ||
          effectiveResolved.missingCharacterStyles.length > 0
        ) {
          throw new Error(`COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}`);
        }
        const lossReportDigest = lossReportDigestsByArticleId?.get(article.articleId);
        const roleMappings = new Map<
          string,
          { role: string; paragraphStyleId: string; characterStyleId?: string }
        >();
        for (const block of blocks) {
          const mapping = mappingByBlockId.get(block.sourceBlockId);
          if (!mapping?.styleId) continue;
          const summary = roleSummaryByRole.get(block.role);
          const allowRoleCharStyle =
            !summary?.hasAmbiguousDirectEmphasis && !emphasisRequirements.hasPartialInlineFormatting;
          const effectiveCharStyle = allowRoleCharStyle
            ? resolveBlockEffectiveCharacterStyleId(block, mapping)
            : null;
          const existing = roleMappings.get(block.role);
          if (!existing) {
            roleMappings.set(block.role, {
              role: block.role,
              paragraphStyleId: mapping.styleId,
              ...(effectiveCharStyle ? { characterStyleId: effectiveCharStyle } : {}),
            });
          } else if (!existing.characterStyleId && effectiveCharStyle) {
            existing.characterStyleId = effectiveCharStyle;
          }
        }
        return {
          articleId: article.articleId,
          docxFileId: article.sourceFileId,
          docxSha256: article.sourceSha256,
          targetStoryId,
          ...(lossReportDigest ? { lossReportDigest } : {}),
          roleStyleMappings: [...roleMappings.values()],
          ...(sanitizedEmphasis ? { emphasisStyleMappings: sanitizedEmphasis } : {}),
          blocks: blocks.map((block) => ({
            sourceBlockId: block.sourceBlockId,
            orderIndex: block.orderIndex,
            role: block.role,
            preservationStatus: block.preservationStatus,
          })),
        };
      }
    ),
    idempotencyKey: resolvedIdempotencyKey,
  };

  const digest = await digestIssueCompositionProposal(proposal);
  const request = IssueCompositionRequestSchema.parse({
    ...proposal,
    proposalDigest: digest,
  }) as IssueCompositionRequest;

  return { digest, request };
}
