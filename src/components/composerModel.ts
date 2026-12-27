import {
  type CompiledManuscriptCompositionContract,
  type CompiledManuscriptRunFormatting,
  type CompositionEmphasisStyleMappings,
  type CompositionProfileCatalogItem,
  type CompositionProfileRef,
  type ContentSegment,
  digestIssueCompositionProposal,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IdmlTextFrameRecord,
  type IssueCompositionRequest,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

export const COMPOSER_BLOCKS_PER_PAGE = 50;

export type BlockDirectEmphasisKey =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'boldItalic'
  | 'boldUnderline'
  | 'italicUnderline'
  | 'boldItalicUnderline';

export const DIRECT_EMPHASIS_KEYS: readonly BlockDirectEmphasisKey[] = [
  'bold',
  'italic',
  'underline',
  'boldItalic',
  'boldUnderline',
  'italicUnderline',
  'boldItalicUnderline',
];

export const DIRECT_EMPHASIS_LABELS_TR: Record<BlockDirectEmphasisKey, string> = {
  bold: 'Kalın (bold)',
  italic: 'İtalik (italic)',
  underline: 'Altı çizili (underline)',
  boldItalic: 'Kalın + İtalik (boldItalic)',
  boldUnderline: 'Kalın + Altı çizili (boldUnderline)',
  italicUnderline: 'İtalik + Altı çizili (italicUnderline)',
  boldItalicUnderline: 'Kalın + İtalik + Altı çizili (boldItalicUnderline)',
};

export function formatDirectEmphasisLabel(key: BlockDirectEmphasisKey): string {
  return DIRECT_EMPHASIS_LABELS_TR[key];
}

export interface ArticleEmphasisStyleMappingState {
  bold?: string | null;
  italic?: string | null;
  underline?: string | null;
  boldItalic?: string | null;
  boldUnderline?: string | null;
  italicUnderline?: string | null;
  boldItalicUnderline?: string | null;
  characterStyles?: Record<string, string | null>;
}

export interface RoleStyleMappingState {
  paragraphStyleId: string | null;
  characterStyleId: string | null;
}

export interface ArticleComposerMappingState {
  targetStoryId: string;
  seededFromPlan: boolean;
  roleStyles: Record<string, RoleStyleMappingState>;
  emphasisStyleMappings?: ArticleEmphasisStyleMappingState;
}

export type ComposerArticleMappings = Record<string, ArticleComposerMappingState>;

export interface DirectEmphasisRequirement {
  key: BlockDirectEmphasisKey;
  blockCount: number;
  hasPartialInlineBlocks: boolean;
}

export interface NamedCharacterStyleRequirement {
  styleName: string;
  blockCount: number;
}

export interface ArticleEmphasisRequirements {
  directEmphasis: DirectEmphasisRequirement[];
  namedCharacterStyles: NamedCharacterStyleRequirement[];
  hasPartialInlineFormatting: boolean;
  /** True when article-level emphasisStyleMappings are required (partial inline runs, named character styles, or multi-emphasis groups). */
  requiresEmphasisMappings: boolean;
}

export interface ArticleRoleSummary {
  role: ContentSegment['role'];
  blockCount: number;
  blockedCount: number;
  needsCharacterStyle: boolean;
}

export interface ArticleStyleGroupSummary {
  /** Stable unique key for this (role, sourceStyleName) group within an article. */
  groupKey: string;
  role: ContentSegment['role'];
  /** Exact source DOCX styleName (null when the source block has no named style). */
  sourceStyleName: string | null;
  /** True when more than one distinct sourceStyleName exists for this semantic role in the article. */
  hasSiblingSourceStyles: boolean;
  blockCount: number;
  blockedCount: number;
  needsCharacterStyle: boolean;
  /** Number of blocks in this group that actually carry direct whole-paragraph emphasis. */
  characterStyleBlockCount: number;
  /** True when this group mixes plain blocks with emphasized blocks (character style applies only to emphasized blocks). */
  mixedCharacterStyleBlocks: boolean;
  /** Distinct non-plain direct emphasis keys observed across blocks in this group, in first-seen order. */
  distinctEmphasisKeys: BlockDirectEmphasisKey[];
  /** True when multiple distinct direct emphasis kinds share this (role, sourceStyleName) group and cannot be mapped to one character style. */
  hasAmbiguousDirectEmphasis: boolean;
}

export interface ArticleReadinessSummary {
  article: StructuredArticle;
  blocks: ContentSegment[];
  roleSummaries: ArticleRoleSummary[];
  styleGroups: ArticleStyleGroupSummary[];
  emphasisRequirements: ArticleEmphasisRequirements;
  targetStoryId: string;
  seededFromPlan: boolean;
  ready: boolean;
  blockedCount: number;
  missingRolesCount: number;
  missingEmphasisCount: number;
  ambiguousEmphasisGroupsCount: number;
}

export interface BlockFilterOptions {
  searchQuery: string;
  roleFilter: string;
  blockedOnly: boolean;
}

const ROLE_LABELS_TR: Record<string, string> = {
  headline: 'Ana başlık',
  subtitle: 'Alt başlık',
  byline: 'Yazar satırı',
  lead: 'Spot',
  heading: 'Ara başlık',
  subheading: 'Alt başlık',
  body: 'Gövde metni',
  pullQuote: 'Alıntı',
  quote: 'Alıntı',
  caption: 'Görsel altı',
  table: 'Tablo',
  footnote: 'Dipnot',
  endnote: 'Sonnot',
  unsupported: 'Desteklenmeyen',
};

export function formatEditorialRoleLabel(role: string): string {
  const turkish = ROLE_LABELS_TR[role];
  return turkish ? `${turkish} (${role})` : role;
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

export function resolveRunDirectEmphasisKey(
  formatting: Pick<CompiledManuscriptRunFormatting, 'bold' | 'italic' | 'underline'>
): BlockDirectEmphasisKey | null {
  const { bold, italic, underline } = formatting;
  if (bold && italic && underline) return 'boldItalicUnderline';
  if (bold && italic) return 'boldItalic';
  if (bold && underline) return 'boldUnderline';
  if (italic && underline) return 'italicUnderline';
  if (bold) return 'bold';
  if (italic) return 'italic';
  if (underline) return 'underline';
  return null;
}

function compiledRunFormattingSignature(formatting: CompiledManuscriptRunFormatting): string {
  return `${formatting.bold ? 1 : 0}:${formatting.italic ? 1 : 0}:${formatting.underline ? 1 : 0}:${formatting.characterStyle ?? ''}`;
}

export function getBlockDirectEmphasisKey(block: ContentSegment): BlockDirectEmphasisKey | null {
  const bold = block.inlineFormatting.hasBold || block.paragraphFormatting?.hasParagraphDefaultBold === true;
  const italic = block.inlineFormatting.hasItalic || block.paragraphFormatting?.hasParagraphDefaultItalic === true;
  const underline = block.inlineFormatting.hasUnderline;
  return resolveRunDirectEmphasisKey({ bold, italic, underline });
}

export function blockNeedsCharacterStyle(block: ContentSegment): boolean {
  return getBlockDirectEmphasisKey(block) !== null;
}

/**
 * Strips null/empty values from UI emphasis mapping state so emitted payloads
 * strictly satisfy `CompositionEmphasisStyleMappingsSchema` (`min(1)` on every key and value).
 */
export function sanitizeEmphasisStyleMappings(
  raw: ArticleEmphasisStyleMappingState | CompositionEmphasisStyleMappings | undefined
): CompositionEmphasisStyleMappings | undefined {
  if (!raw) return undefined;
  const next: CompositionEmphasisStyleMappings = {};
  let hasAny = false;

  for (const key of DIRECT_EMPHASIS_KEYS) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      next[key] = value;
      hasAny = true;
    }
  }

  if (raw.characterStyles) {
    const cleanCharacterStyles: Record<string, string> = {};
    const sortedStyleNames = Object.keys(raw.characterStyles).sort();
    for (const styleName of sortedStyleNames) {
      const value = raw.characterStyles[styleName];
      if (styleName.length > 0 && typeof value === 'string' && value.trim().length > 0) {
        cleanCharacterStyles[styleName] = value;
      }
    }
    if (Object.keys(cleanCharacterStyles).length > 0) {
      next.characterStyles = cleanCharacterStyles;
      hasAny = true;
    }
  }

  return hasAny ? next : undefined;
}

/**
 * Extracts all required direct emphasis keys and named DOCX character styles
 * for an article, matching `validateAndResolveCompiledArticle` on the server.
 * When `compiledContract` is provided, inspects exact compiled runs + paragraph defaults;
 * otherwise falls back to `ContentSegment` formatting flags.
 */
export function extractArticleEmphasisRequirements(
  blocks: ContentSegment[],
  compiledContract?: CompiledManuscriptCompositionContract | null,
  styleGroups?: ArticleStyleGroupSummary[]
): ArticleEmphasisRequirements {
  const directBlockCounts = new Map<BlockDirectEmphasisKey, number>();
  const partialDirectKeys = new Set<BlockDirectEmphasisKey>();
  const namedStyleBlockCounts = new Map<string, number>();
  let hasPartialInlineFormatting = false;

  if (compiledContract) {
    const segmentById = new Map(blocks.map((segment) => [segment.sourceBlockId, segment]));
    for (const compiledBlock of compiledContract.blocks) {
      if (compiledBlock.kind !== 'paragraph') continue;
      const segment = segmentById.get(compiledBlock.sourceBlockId) ?? blocks[compiledBlock.orderIndex];
      const distinctSignatures = new Set(
        compiledBlock.runs.map((run) => compiledRunFormattingSignature(run.formatting))
      );
      const blockHasPartialInline = distinctSignatures.size > 1;
      if (blockHasPartialInline) {
        hasPartialInlineFormatting = true;
      }

      const blockDirectKeys = new Set<BlockDirectEmphasisKey>();
      const blockNamedStyles = new Set<string>();

      for (const run of compiledBlock.runs) {
        const namedStyle = run.formatting.characterStyle;
        if (namedStyle !== null && namedStyle.length > 0) {
          blockNamedStyles.add(namedStyle);
        }
        const directKey = resolveRunDirectEmphasisKey(run.formatting);
        if (directKey !== null) {
          blockDirectKeys.add(directKey);
          continue;
        }
        if (
          (namedStyle === null || namedStyle.length === 0) &&
          !blockHasPartialInline &&
          (segment?.paragraphFormatting?.hasParagraphDefaultBold ||
            segment?.paragraphFormatting?.hasParagraphDefaultItalic)
        ) {
          const pBold = Boolean(segment.paragraphFormatting?.hasParagraphDefaultBold);
          const pItalic = Boolean(segment.paragraphFormatting?.hasParagraphDefaultItalic);
          const pKey: BlockDirectEmphasisKey = pBold && pItalic ? 'boldItalic' : pBold ? 'bold' : 'italic';
          blockDirectKeys.add(pKey);
        }
      }

      if (
        compiledBlock.runs.length === 0 &&
        (segment?.paragraphFormatting?.hasParagraphDefaultBold ||
          segment?.paragraphFormatting?.hasParagraphDefaultItalic)
      ) {
        const pBold = Boolean(segment.paragraphFormatting?.hasParagraphDefaultBold);
        const pItalic = Boolean(segment.paragraphFormatting?.hasParagraphDefaultItalic);
        const pKey: BlockDirectEmphasisKey = pBold && pItalic ? 'boldItalic' : pBold ? 'bold' : 'italic';
        blockDirectKeys.add(pKey);
      }

      for (const key of blockDirectKeys) {
        directBlockCounts.set(key, (directBlockCounts.get(key) ?? 0) + 1);
        if (blockHasPartialInline) {
          partialDirectKeys.add(key);
        }
      }
      for (const styleName of blockNamedStyles) {
        namedStyleBlockCounts.set(styleName, (namedStyleBlockCounts.get(styleName) ?? 0) + 1);
      }
    }
  } else {
    for (const block of blocks) {
      const blockHasPartialInline = Boolean(block.inlineFormatting.isPartialRunFormatting);
      if (blockHasPartialInline) {
        hasPartialInlineFormatting = true;
      }

      const blockDirectKeys = new Set<BlockDirectEmphasisKey>();
      if (blockHasPartialInline) {
        if (block.inlineFormatting.hasBold || block.paragraphFormatting?.hasParagraphDefaultBold) {
          blockDirectKeys.add('bold');
        }
        if (block.inlineFormatting.hasItalic || block.paragraphFormatting?.hasParagraphDefaultItalic) {
          blockDirectKeys.add('italic');
        }
        if (block.inlineFormatting.hasUnderline) {
          blockDirectKeys.add('underline');
        }
      } else {
        const directKey = getBlockDirectEmphasisKey(block);
        if (directKey !== null) {
          blockDirectKeys.add(directKey);
        }
      }

      for (const key of blockDirectKeys) {
        directBlockCounts.set(key, (directBlockCounts.get(key) ?? 0) + 1);
        if (blockHasPartialInline) {
          partialDirectKeys.add(key);
        }
      }
    }
  }

  const resolvedGroups = styleGroups ?? summarizeArticleStyleGroups(blocks);
  const hasAmbiguousGroup = resolvedGroups.some((group) => group.hasAmbiguousDirectEmphasis);

  const directEmphasis: DirectEmphasisRequirement[] = DIRECT_EMPHASIS_KEYS
    .filter((key) => (directBlockCounts.get(key) ?? 0) > 0)
    .map((key) => ({
      key,
      blockCount: directBlockCounts.get(key)!,
      hasPartialInlineBlocks: partialDirectKeys.has(key),
    }));

  const namedCharacterStyles: NamedCharacterStyleRequirement[] = [...namedStyleBlockCounts.entries()].map(
    ([styleName, blockCount]) => ({
      styleName,
      blockCount,
    })
  );

  const requiresEmphasisMappings =
    hasPartialInlineFormatting || namedCharacterStyles.length > 0 || hasAmbiguousGroup;

  return {
    directEmphasis,
    namedCharacterStyles,
    hasPartialInlineFormatting,
    requiresEmphasisMappings,
  };
}

export function isStyleGroupAmbiguityCoveredByEmphasisMappings(
  styleGroup: Pick<ArticleStyleGroupSummary, 'hasAmbiguousDirectEmphasis' | 'distinctEmphasisKeys'>,
  emphasisRequirements: ArticleEmphasisRequirements,
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined
): boolean {
  if (!styleGroup.hasAmbiguousDirectEmphasis) return true;
  if (!sanitizedEmphasis) return false;
  if (emphasisRequirements.directEmphasis.length > 0) {
    return emphasisRequirements.directEmphasis.every((item) => Boolean(sanitizedEmphasis[item.key]));
  }
  return styleGroup.distinctEmphasisKeys.every((key) => Boolean(sanitizedEmphasis[key]));
}

/**
 * Resolves the applied paragraph and character style for a single block.
 * Character styles apply ONLY to blocks that actually carry direct emphasis;
 * plain sibling blocks in the same `(role, sourceStyleName)` group inherit
 * only the paragraph style.
 */
export function resolveBlockStyleMapping(
  block: ContentSegment,
  groupMapping: RoleStyleMappingState | undefined
): RoleStyleMappingState {
  return {
    paragraphStyleId: groupMapping?.paragraphStyleId ?? null,
    characterStyleId: blockNeedsCharacterStyle(block)
      ? groupMapping?.characterStyleId ?? null
      : null,
  };
}

export function getActiveEditableStories(stories: IdmlStoryRecord[]): IdmlStoryRecord[] {
  return stories.filter(
    (story) =>
      story.isActive &&
      story.editSafety === 'safe-editable' &&
      story.unsupportedConstructs.length === 0
  );
}

export function normalizeSourceStyleName(styleName: string | null | undefined): string | null {
  return typeof styleName === 'string' && styleName.length > 0 ? styleName : null;
}

export function getStyleGroupKey(role: string, sourceStyleName: string | null | undefined): string {
  const normalized = normalizeSourceStyleName(sourceStyleName);
  return normalized !== null ? `${role}::style:${normalized}` : `${role}::default`;
}

/**
 * Resolves the UI mapping for a `(role, sourceStyleName)` group.
 * Role-level defaults (`roleStyles[group.role]`) are used ONLY when the semantic
 * role is unambiguous (`!group.hasSiblingSourceStyles`) and never silently
 * override distinguishable source styles.
 */
export function getMappingForStyleGroup(
  articleMapping: ArticleComposerMappingState | undefined,
  group: Pick<ArticleStyleGroupSummary, 'groupKey' | 'role' | 'hasSiblingSourceStyles'>
): RoleStyleMappingState | undefined {
  if (!articleMapping) return undefined;
  const exact = articleMapping.roleStyles[group.groupKey];
  if (exact) return exact;
  if (!group.hasSiblingSourceStyles) {
    return articleMapping.roleStyles[group.role];
  }
  return undefined;
}

/**
 * Single O(B) pass over sorted blocks producing distinct editorial roles in
 * first-seen block order along with block counts, blocked counts, and inline
 * character-style requirements. Used for semantic role filtering.
 */
export function summarizeArticleRoles(sortedBlocks: ContentSegment[]): ArticleRoleSummary[] {
  const byRole = new Map<ContentSegment['role'], ArticleRoleSummary>();
  for (const block of sortedBlocks) {
    let summary = byRole.get(block.role);
    if (!summary) {
      summary = {
        role: block.role,
        blockCount: 0,
        blockedCount: 0,
        needsCharacterStyle: false,
      };
      byRole.set(block.role, summary);
    }
    summary.blockCount += 1;
    if (blockIsBlocked(block)) {
      summary.blockedCount += 1;
    }
    if (!summary.needsCharacterStyle && blockNeedsCharacterStyle(block)) {
      summary.needsCharacterStyle = true;
    }
  }
  return [...byRole.values()];
}

/**
 * Single O(B) pass over sorted blocks producing distinct `(role, sourceStyleName)`
 * groups in first-seen block order. Keeps semantic role separate from source DOCX
 * `styleName` identity so same-role source styles (e.g. two distinct `body` styles)
 * are never collapsed into a single style choice.
 */
export function summarizeArticleStyleGroups(sortedBlocks: ContentSegment[]): ArticleStyleGroupSummary[] {
  const byKey = new Map<string, ArticleStyleGroupSummary>();
  const groupKeysByRole = new Map<ContentSegment['role'], Set<string>>();

  for (const block of sortedBlocks) {
    const sourceStyleName = normalizeSourceStyleName(block.styleName);
    const groupKey = getStyleGroupKey(block.role, sourceStyleName);
    let keysForRole = groupKeysByRole.get(block.role);
    if (!keysForRole) {
      keysForRole = new Set<string>();
      groupKeysByRole.set(block.role, keysForRole);
    }
    keysForRole.add(groupKey);

    let summary = byKey.get(groupKey);
    if (!summary) {
      summary = {
        groupKey,
        role: block.role,
        sourceStyleName,
        hasSiblingSourceStyles: false,
        blockCount: 0,
        blockedCount: 0,
        needsCharacterStyle: false,
        characterStyleBlockCount: 0,
        mixedCharacterStyleBlocks: false,
        distinctEmphasisKeys: [],
        hasAmbiguousDirectEmphasis: false,
      };
      byKey.set(groupKey, summary);
    }
    summary.blockCount += 1;
    if (blockIsBlocked(block)) {
      summary.blockedCount += 1;
    }
    const emphasisKey = getBlockDirectEmphasisKey(block);
    if (emphasisKey !== null) {
      summary.needsCharacterStyle = true;
      summary.characterStyleBlockCount += 1;
      if (!summary.distinctEmphasisKeys.includes(emphasisKey)) {
        summary.distinctEmphasisKeys.push(emphasisKey);
      }
    }
  }

  for (const summary of byKey.values()) {
    summary.hasSiblingSourceStyles = (groupKeysByRole.get(summary.role)?.size ?? 0) > 1;
    summary.mixedCharacterStyleBlocks =
      summary.characterStyleBlockCount > 0 && summary.characterStyleBlockCount < summary.blockCount;
    summary.hasAmbiguousDirectEmphasis = summary.distinctEmphasisKeys.length > 1;
  }

  return [...byKey.values()];
}

export function seedArticleMappings(input: {
  selectedArticleIds: string[];
  plan: VersionedIssuePlan;
  sourceIdmlFileId: string;
  activeEditableStoryIds: ReadonlySet<string>;
  existingMappings?: ComposerArticleMappings;
}): ComposerArticleMappings {
  const { selectedArticleIds, plan, sourceIdmlFileId, activeEditableStoryIds, existingMappings } = input;
  const planByArticleId = new Map(plan.articles.map((item) => [item.articleId, item]));
  const next: ComposerArticleMappings = existingMappings ? { ...existingMappings } : {};
  const claimedStoryIds = new Set<string>();

  // First preserve valid stories already assigned to selected articles so we never overwrite user choices.
  for (const articleId of selectedArticleIds) {
    const existing = next[articleId];
    if (existing?.targetStoryId && activeEditableStoryIds.has(existing.targetStoryId)) {
      claimedStoryIds.add(existing.targetStoryId);
    }
  }

  for (const articleId of selectedArticleIds) {
    const existing = next[articleId];
    const hasValidExistingStory = Boolean(
      existing?.targetStoryId && activeEditableStoryIds.has(existing.targetStoryId)
    );
    if (hasValidExistingStory) {
      continue;
    }

    const planItem = planByArticleId.get(articleId);
    const candidateStoryId =
      planItem?.targetStoryId &&
      (!planItem.targetIssueFileId || planItem.targetIssueFileId === sourceIdmlFileId) &&
      activeEditableStoryIds.has(planItem.targetStoryId) &&
      !claimedStoryIds.has(planItem.targetStoryId)
        ? planItem.targetStoryId
        : '';

    if (candidateStoryId) {
      claimedStoryIds.add(candidateStoryId);
    }

    next[articleId] = {
      targetStoryId: candidateStoryId,
      seededFromPlan: Boolean(candidateStoryId),
      roleStyles: existing?.roleStyles ? { ...existing.roleStyles } : {},
      ...(existing?.emphasisStyleMappings
        ? {
            emphasisStyleMappings: {
              ...existing.emphasisStyleMappings,
              ...(existing.emphasisStyleMappings.characterStyles
                ? { characterStyles: { ...existing.emphasisStyleMappings.characterStyles } }
                : {}),
            },
          }
        : {}),
    };
  }

  return next;
}

export function computeOtherArticleStoryIds(
  selectedArticleIds: string[],
  currentArticleId: string | undefined,
  articleMappings: ComposerArticleMappings
): Set<string> {
  const otherStoryIds = new Set<string>();
  for (const articleId of selectedArticleIds) {
    if (articleId === currentArticleId) continue;
    const storyId = articleMappings[articleId]?.targetStoryId;
    if (storyId) {
      otherStoryIds.add(storyId);
    }
  }
  return otherStoryIds;
}

export function evaluateArticleReadiness(input: {
  selectedArticles: StructuredArticle[];
  sortedBlocksByArticleId: ReadonlyMap<string, ContentSegment[]>;
  roleSummariesByArticleId: ReadonlyMap<string, ArticleRoleSummary[]>;
  styleGroupsByArticleId?: ReadonlyMap<string, ArticleStyleGroupSummary[]>;
  compiledContractsByArticleId?: ReadonlyMap<string, CompiledManuscriptCompositionContract | null | undefined>;
  articleMappings: ComposerArticleMappings;
  activeEditableStoryIds: ReadonlySet<string>;
}): ArticleReadinessSummary[] {
  const {
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    compiledContractsByArticleId,
    articleMappings,
    activeEditableStoryIds,
  } = input;

  return selectedArticles.map((article) => {
    const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
    const roleSummaries = roleSummariesByArticleId.get(article.articleId) ?? [];
    const styleGroups =
      styleGroupsByArticleId?.get(article.articleId) ?? summarizeArticleStyleGroups(blocks);
    const compiledContract = compiledContractsByArticleId?.get(article.articleId) ?? null;
    const emphasisRequirements = extractArticleEmphasisRequirements(blocks, compiledContract, styleGroups);
    const mapping = articleMappings[article.articleId];
    const sanitizedEmphasis = sanitizeEmphasisStyleMappings(mapping?.emphasisStyleMappings);
    const rawTargetStoryId = mapping?.targetStoryId ?? '';
    const targetStoryId = activeEditableStoryIds.has(rawTargetStoryId) ? rawTargetStoryId : '';

    let blockedCount = 0;
    let missingRolesCount = 0;
    let missingEmphasisCount = 0;
    let ambiguousEmphasisGroupsCount = 0;

    if (emphasisRequirements.requiresEmphasisMappings) {
      for (const item of emphasisRequirements.directEmphasis) {
        if (!sanitizedEmphasis?.[item.key]) {
          missingEmphasisCount += 1;
        }
      }
      for (const item of emphasisRequirements.namedCharacterStyles) {
        if (!sanitizedEmphasis?.characterStyles?.[item.styleName]) {
          missingEmphasisCount += 1;
        }
      }
    }

    for (const styleGroup of styleGroups) {
      blockedCount += styleGroup.blockedCount;
      const ambiguityCovered = isStyleGroupAmbiguityCoveredByEmphasisMappings(
        styleGroup,
        emphasisRequirements,
        sanitizedEmphasis
      );
      if (styleGroup.hasAmbiguousDirectEmphasis && !ambiguityCovered) {
        ambiguousEmphasisGroupsCount += 1;
      }
      const groupMapping = getMappingForStyleGroup(mapping, styleGroup);
      const hasParagraphStyle = Boolean(groupMapping?.paragraphStyleId);
      const groupDirectEmphasisMapped =
        styleGroup.distinctEmphasisKeys.length > 0 &&
        styleGroup.distinctEmphasisKeys.every((key) => Boolean(sanitizedEmphasis?.[key]));
      const hasCharacterStyle = emphasisRequirements.requiresEmphasisMappings
        ? true
        : !styleGroup.needsCharacterStyle ||
          Boolean(groupMapping?.characterStyleId) ||
          groupDirectEmphasisMapped;
      if (!hasParagraphStyle || !hasCharacterStyle) {
        missingRolesCount += 1;
      }
    }

    const ready =
      blocks.length > 0 &&
      blockedCount === 0 &&
      ambiguousEmphasisGroupsCount === 0 &&
      missingEmphasisCount === 0 &&
      Boolean(targetStoryId) &&
      styleGroups.length > 0 &&
      missingRolesCount === 0;

    return {
      article,
      blocks,
      roleSummaries,
      styleGroups,
      emphasisRequirements,
      targetStoryId,
      seededFromPlan: Boolean(mapping?.seededFromPlan && targetStoryId),
      ready,
      blockedCount,
      missingRolesCount,
      missingEmphasisCount,
      ambiguousEmphasisGroupsCount,
    };
  });
}

export function filterArticleBlocks(
  blocks: ContentSegment[],
  options: BlockFilterOptions
): ContentSegment[] {
  const { searchQuery, roleFilter, blockedOnly } = options;
  const trimmed = searchQuery.trim();
  const normalizedQuery = trimmed ? trimmed.toLocaleLowerCase('tr-TR') : '';

  if (!normalizedQuery && roleFilter === 'all' && !blockedOnly) {
    return blocks;
  }

  return blocks.filter((block) => {
    if (roleFilter !== 'all' && block.role !== roleFilter) return false;
    if (blockedOnly && !blockIsBlocked(block)) return false;
    if (!normalizedQuery) return true;
    return (
      block.sourceBlockId.toLocaleLowerCase('tr-TR').includes(normalizedQuery) ||
      block.text.toLocaleLowerCase('tr-TR').includes(normalizedQuery) ||
      (block.styleName ?? '').toLocaleLowerCase('tr-TR').includes(normalizedQuery)
    );
  });
}

export interface OverflowTypographyPreview {
  articleId: string;
  articleTitle: string;
  bodyStyleName: string | null;
  fontSizePt: number;
  leadingPt: number;
  fontSizeFromIdml: boolean;
  leadingFromIdml: boolean;
  frameCount: number;
  columnCount: number;
  columnGutterPt: number;
  fallbackWarnings: string[];
}

export interface OverflowPreflightIssue {
  code:
    | 'PLAN_PROFILE_UNBOUND'
    | 'SINGLE_ARTICLE_PROFILE_ONLY'
    | 'UNSUPPORTED_DOCX_TABLE'
    | 'UNSUPPORTED_DOCX_ENDNOTE'
    | 'UNSUPPORTED_DOCX_CONSTRUCT';
  articleId?: string;
  messageTr: string;
}

export interface OverflowPreflightSummary {
  eligible: boolean;
  planProfileMatches: boolean;
  issues: OverflowPreflightIssue[];
  typographyPreviews: OverflowTypographyPreview[];
}

function resolveStyleTypographyFromList(
  styles: readonly IdmlStyleRecord[],
  startStyleId: string | null
): { styleName: string | null; pointSize: number | null; leadingPt: number | null } {
  if (!startStyleId) return { styleName: null, pointSize: null, leadingPt: null };
  const byId = new Map(styles.filter((s) => s.kind === 'paragraph').map((s) => [s.styleId, s]));
  const visited = new Set<string>();
  let currentId: string | null = startStyleId;
  let styleName: string | null = null;
  let pointSize: number | null = null;
  let leadingPt: number | null = null;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const style = byId.get(currentId);
    if (!style) break;
    if (styleName === null) styleName = style.name;
    if (pointSize === null && typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0) {
      pointSize = style.pointSize;
    }
    if (leadingPt === null && typeof style.leading === 'string') {
      const trimmed = style.leading.trim();
      if (trimmed.length > 0 && trimmed.toLowerCase() !== 'auto') {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) leadingPt = parsed;
      }
    }
    if (pointSize !== null && leadingPt !== null) break;
    currentId = style.basedOn;
  }
  return { styleName, pointSize, leadingPt };
}

export function evaluateOverflowPreflight(input: {
  producer: 'existing-story-v1' | 'overflow-safe-v1';
  selectedProfile: CompositionProfileCatalogItem | null;
  plan: Pick<VersionedIssuePlan, 'compositionProfileRef'>;
  mode: 'single' | 'issue';
  articleReadiness: Array<
    ArticleReadinessSummary & {
      lossReportSummary?: {
        tableCount: number;
        endnoteCount: number;
        unsupportedBlocks: number;
      } | null;
    }
  >;
  articleMappings: ComposerArticleMappings;
  styles: readonly IdmlStyleRecord[];
  textFrames?: readonly IdmlTextFrameRecord[];
}): OverflowPreflightSummary {
  const { producer, selectedProfile, plan, mode, articleReadiness, articleMappings, styles, textFrames = [] } = input;
  if (producer !== 'overflow-safe-v1' || !selectedProfile) {
    return {
      eligible: true,
      planProfileMatches: true,
      issues: [],
      typographyPreviews: [],
    };
  }

  const issues: OverflowPreflightIssue[] = [];
  const planRef = plan.compositionProfileRef;
  const profileRef = selectedProfile.profileRef;
  const planProfileMatches = Boolean(
    planRef &&
      planRef.profileId === profileRef.profileId &&
      planRef.profileVersion === profileRef.profileVersion &&
      planRef.profileContentSha256 === profileRef.profileContentSha256
  );
  if (!planProfileMatches) {
    issues.push({
      code: 'PLAN_PROFILE_UNBOUND',
      messageTr:
        'Seçili taşma profili henüz güncel sayı planına bağlı değil. Onaylamadan önce "Profili sayı planına bağla" düğmesiyle planı güncelleyin.',
    });
  }

  if (!selectedProfile.supportsMultiArticleIssue && (mode !== 'single' || articleReadiness.length !== 1)) {
    issues.push({
      code: 'SINGLE_ARTICLE_PROFILE_ONLY',
      messageTr:
        'overflow-safe-v1 uyumluluk profili yalnızca tek makale modunu destekler. Çoklu makale sayısı için IDML tipografi türetimli v2 profilini seçin.',
    });
  }

  const typographyPreviews: OverflowTypographyPreview[] = [];

  for (const item of articleReadiness) {
    const { article, blocks, styleGroups, targetStoryId, lossReportSummary } = item;
    const hasTable =
      (lossReportSummary?.tableCount ?? 0) > 0 ||
      blocks.some((block) => block.role === 'table') ||
      article.lossAccounting.tablesDetected > 0;
    const hasEndnote =
      (lossReportSummary?.endnoteCount ?? 0) > 0 ||
      blocks.some(
        (block) =>
          block.role === 'endnote' ||
          block.noteKind === 'endnote' ||
          block.inlineFormatting.hasEndnoteRefs ||
          (block.referencedEndnoteIds?.length ?? 0) > 0
      ) ||
      (article.lossAccounting.endnotesDetected ?? 0) > 0 ||
      (article.lossAccounting.unlinkedEndnotesCount ?? 0) > 0;

    if (hasTable) {
      issues.push({
        code: 'UNSUPPORTED_DOCX_TABLE',
        articleId: article.articleId,
        messageTr: `"${article.title}" DOCX kaynağında tablo tespit edildi. Taşma güvenli oluşturucu tabloları reddeder; bu makale için existing-story-v1 veya yerel Adobe InDesign doğrulaması gerekir.`,
      });
    }
    if (hasEndnote) {
      issues.push({
        code: 'UNSUPPORTED_DOCX_ENDNOTE',
        articleId: article.articleId,
        messageTr: `"${article.title}" DOCX kaynağında sonnot (endnote) tespit edildi. Taşma güvenli oluşturucu sonnotları reddeder; bu makale için existing-story-v1 veya yerel Adobe InDesign doğrulaması gerekir.`,
      });
    }
    if (!hasTable && !hasEndnote && (lossReportSummary?.unsupportedBlocks ?? 0) > 0) {
      issues.push({
        code: 'UNSUPPORTED_DOCX_CONSTRUCT',
        articleId: article.articleId,
        messageTr: `"${article.title}" desteklenmeyen DOCX blokları içeriyor; taşma güvenli oluşturucu sessiz içerik kaybını önlemek için bu makaleyi reddeder.`,
      });
    }

    const articleMapping = articleMappings[article.articleId];
    const bodyGroup = styleGroups.find((group) => group.role === 'body') ?? styleGroups[0];
    const bodyMapping = bodyGroup ? getMappingForStyleGroup(articleMapping, bodyGroup) : undefined;
    const storyFrames = targetStoryId
      ? textFrames.filter(
          (frame) =>
            frame.parentStoryId === targetStoryId &&
            frame.isVisible &&
            frame.spreadType === 'document-spread'
        )
      : [];
    const lastFrame = storyFrames[storyFrames.length - 1];
    const columnCount = lastFrame?.columnCount ?? 1;

    if (selectedProfile.typographySource === 'fixed-v1') {
      typographyPreviews.push({
        articleId: article.articleId,
        articleTitle: article.title,
        bodyStyleName: null,
        fontSizePt: 10,
        leadingPt: 14,
        fontSizeFromIdml: false,
        leadingFromIdml: false,
        frameCount: storyFrames.length,
        columnCount,
        columnGutterPt: 0,
        fallbackWarnings: [],
      });
    } else {
      const resolved = resolveStyleTypographyFromList(styles, bodyMapping?.paragraphStyleId ?? null);
      const fallbackWarnings: string[] = [];
      const fontSizePt = resolved.pointSize ?? 10;
      const leadingPt = resolved.leadingPt ?? 14;
      if (resolved.pointSize === null) {
        fallbackWarnings.push('IDML gövde stilinde punto yok; varsayılan 10pt kullanılacak.');
      }
      if (resolved.leadingPt === null) {
        fallbackWarnings.push('IDML gövde stilinde sayısal satır aralığı yok; varsayılan 14pt kullanılacak.');
      }
      let columnGutterPt = 0;
      if (columnCount > 1) {
        if (typeof lastFrame?.columnGutterPt === 'number' && Number.isFinite(lastFrame.columnGutterPt)) {
          columnGutterPt = lastFrame.columnGutterPt;
        } else {
          columnGutterPt = 12;
          fallbackWarnings.push('Çok sütunlu çerçevede TextColumnGutter bulunamadı; varsayılan 12pt kullanılacak.');
        }
      }
      typographyPreviews.push({
        articleId: article.articleId,
        articleTitle: article.title,
        bodyStyleName: resolved.styleName,
        fontSizePt,
        leadingPt,
        fontSizeFromIdml: resolved.pointSize !== null,
        leadingFromIdml: resolved.leadingPt !== null,
        frameCount: storyFrames.length,
        columnCount,
        columnGutterPt,
        fallbackWarnings,
      });
    }
  }

  return {
    eligible: issues.length === 0,
    planProfileMatches,
    issues,
    typographyPreviews,
  };
}

export function buildProposalInputsKey(input: {
  mode: 'single' | 'issue';
  producer?: 'existing-story-v1' | 'overflow-safe-v1';
  profileRef?: CompositionProfileRef | null;
  planProfileRef?: CompositionProfileRef | null;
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
    styleGroups: ArticleStyleGroupSummary[];
    targetStoryId: string;
  }>;
  articleMappings: ComposerArticleMappings;
}): string {
  return JSON.stringify({
    mode: input.mode,
    ...(input.producer !== undefined ? { producer: input.producer } : {}),
    ...(input.profileRef !== undefined ? { profileRef: input.profileRef } : {}),
    ...(input.planProfileRef !== undefined ? { planProfileRef: input.planProfileRef } : {}),
    selectedArticleIds: input.selectedArticleIds,
    sourceIdmlFileId: input.sourceIdmlFileId,
    sourceHash: input.sourceHash,
    projectId: input.projectId,
    planId: input.planId,
    planVersion: input.planVersion,
    articles: input.articles.map(({ article, lossReportDigest, blocks, styleGroups, targetStoryId }) => {
      const articleMapping = input.articleMappings[article.articleId];
      return {
        id: article.articleId,
        docxId: article.sourceFileId,
        hash: article.sourceSha256,
        lossReportDigest,
        targetStoryId,
        styles: styleGroups.map((styleGroup) => {
          const mapped = getMappingForStyleGroup(articleMapping, styleGroup);
          return {
            role: styleGroup.role,
            sourceStyleName: styleGroup.hasSiblingSourceStyles ? styleGroup.sourceStyleName : null,
            p: mapped?.paragraphStyleId ?? null,
            c: styleGroup.needsCharacterStyle ? mapped?.characterStyleId ?? null : null,
          };
        }),
        emphasisStyleMappings: sanitizeEmphasisStyleMappings(articleMapping?.emphasisStyleMappings) ?? null,
        blocks: blocks.map((block) => block.sourceBlockId),
      };
    }),
  });
}

export function buildIssueCompositionProposal(input: {
  projectId: string;
  sourceIdml: Pick<UploadedFileRecord, 'fileId' | 'sha256'>;
  plan: Pick<VersionedIssuePlan, 'planId' | 'version'>;
  mode: 'single' | 'issue';
  producer?: 'existing-story-v1' | 'overflow-safe-v1';
  profileRef?: CompositionProfileRef;
  articleReadiness: ArticleReadinessSummary[];
  articleMappings: ComposerArticleMappings;
  lossReportDigestsByArticleId?: ReadonlyMap<string, string>;
  idempotencyKey: string;
}) {
  const {
    projectId,
    sourceIdml,
    plan,
    mode,
    producer,
    profileRef,
    articleReadiness,
    articleMappings,
    lossReportDigestsByArticleId,
    idempotencyKey,
  } = input;
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    idmlSourceFileId: sourceIdml.fileId,
    idmlSourceSha256: sourceIdml.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode,
    ...(producer ? { producer } : {}),
    ...(producer === 'overflow-safe-v1' && profileRef ? { profileRef } : {}),
    articles: articleReadiness.map(({ article, blocks, styleGroups, emphasisRequirements, targetStoryId }) => {
      const articleMapping = articleMappings[article.articleId];
      const sanitizedEmphasis = sanitizeEmphasisStyleMappings(articleMapping?.emphasisStyleMappings);
      const lossReportDigest = lossReportDigestsByArticleId?.get(article.articleId);
      const roleStyleMappings = styleGroups.map((styleGroup) => {
        const ambiguityCovered = isStyleGroupAmbiguityCoveredByEmphasisMappings(
          styleGroup,
          emphasisRequirements,
          sanitizedEmphasis
        );
        if (styleGroup.hasAmbiguousDirectEmphasis && !ambiguityCovered) {
          throw new Error(
            `COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${article.articleId}:${styleGroup.role}`
          );
        }
        const mapped = getMappingForStyleGroup(articleMapping, styleGroup);
        const characterStyleId =
          styleGroup.needsCharacterStyle &&
          !styleGroup.hasAmbiguousDirectEmphasis &&
          !emphasisRequirements.hasPartialInlineFormatting
            ? mapped?.characterStyleId
            : null;
        const includeSourceStyleName =
          styleGroup.hasSiblingSourceStyles && styleGroup.sourceStyleName !== null;
        return {
          role: styleGroup.role,
          ...(includeSourceStyleName ? { sourceStyleName: styleGroup.sourceStyleName! } : {}),
          paragraphStyleId: mapped!.paragraphStyleId!,
          ...(characterStyleId ? { characterStyleId } : {}),
        };
      });

      if (emphasisRequirements.requiresEmphasisMappings) {
        const missingDirect = emphasisRequirements.directEmphasis.some(
          (item) => !sanitizedEmphasis?.[item.key]
        );
        const missingNamed = emphasisRequirements.namedCharacterStyles.some(
          (item) => !sanitizedEmphasis?.characterStyles?.[item.styleName]
        );
        if (missingDirect || missingNamed) {
          throw new Error(`COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}`);
        }
      }

      return {
        articleId: article.articleId,
        docxFileId: article.sourceFileId,
        docxSha256: article.sourceSha256,
        targetStoryId,
        ...(lossReportDigest ? { lossReportDigest } : {}),
        roleStyleMappings,
        ...(sanitizedEmphasis ? { emphasisStyleMappings: sanitizedEmphasis } : {}),
        blocks: blocks.map((block) => ({
          sourceBlockId: block.sourceBlockId,
          orderIndex: block.orderIndex,
          role: block.role,
          preservationStatus: block.preservationStatus,
        })),
      };
    }),
    idempotencyKey,
  };
}

export async function createSignedIssueCompositionRequest(input: {
  projectId: string;
  sourceIdml: Pick<UploadedFileRecord, 'fileId' | 'sha256'>;
  plan: Pick<VersionedIssuePlan, 'planId' | 'version'>;
  mode: 'single' | 'issue';
  producer?: 'existing-story-v1' | 'overflow-safe-v1';
  profileRef?: CompositionProfileRef;
  articleReadiness: ArticleReadinessSummary[];
  articleMappings: ComposerArticleMappings;
  lossReportDigestsByArticleId?: ReadonlyMap<string, string>;
  idempotencyKey?: string;
}): Promise<{ digest: string; request: IssueCompositionRequest }> {
  const idempotencyKey =
    input.idempotencyKey ??
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const proposal = buildIssueCompositionProposal({ ...input, idempotencyKey });
  const digest = await digestIssueCompositionProposal(proposal);
  const request = IssueCompositionRequestSchema.parse({
    ...proposal,
    proposalDigest: digest,
  }) as IssueCompositionRequest;
  return { digest, request };
}
