import {
  type CompiledManuscriptBlock,
  type CompiledManuscriptCompositionContract,
  type CompositionEmphasisStyleMappings,
  type ContentSegment,
  digestIssueCompositionProposal,
  type IdmlStoryRecord,
  type IssueCompositionRequest,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisRequirements,
  type ArticleEmphasisStyleMappingState,
  type BlockDirectEmphasisKey,
  blockNeedsCharacterStyle,
  compiledRunFormattingSignature,
  DIRECT_EMPHASIS_KEYS,
  type DirectEmphasisRequirement,
  getBlockDirectEmphasisKey,
  type NamedCharacterStyleRequirement,
  resolveRunDirectEmphasisKey,
  sanitizeEmphasisStyleMappings,
} from './composerEmphasis.ts';

export {
  type ArticleEmphasisRequirements,
  type ArticleEmphasisStyleMappingState,
  BLOCK_DIRECT_EMPHASIS_KEYS,
  type BlockDirectEmphasisKey,
  blockNeedsCharacterStyle,
  DIRECT_EMPHASIS_KEYS,
  DIRECT_EMPHASIS_LABELS_TR,
  type DirectEmphasisRequirement,
  formatDirectEmphasisLabel,
  formatEmphasisKeyLabel,
  getBlockDirectEmphasisKey,
  type NamedCharacterStyleRequirement,
  resolveRunDirectEmphasisKey,
  sanitizeEmphasisStyleMappings,
  suggestEmphasisStyleMappings,
} from './composerEmphasis.ts';

export const COMPOSER_BLOCKS_PER_PAGE = 50;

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
  /** Number of blocks in this group that actually carry direct emphasis or named character styles. */
  characterStyleBlockCount: number;
  /** True when this group mixes plain blocks with emphasized blocks (character style applies only to emphasized blocks). */
  mixedCharacterStyleBlocks: boolean;
  /** Distinct non-plain direct emphasis keys observed across blocks/runs in this group, in first-seen order. */
  distinctEmphasisKeys: BlockDirectEmphasisKey[];
  /** Distinct named DOCX character styles observed in compiled runs for this group, in first-seen order. */
  distinctCharacterStyleNames: string[];
  /** True when at least one block in this group carries partial inline run formatting. */
  hasPartialInlineFormatting: boolean;
  /** True when multiple distinct direct emphasis kinds share this (role, sourceStyleName) group and cannot be mapped to one role-level character style. */
  hasAmbiguousDirectEmphasis: boolean;
  /** True when this group requires per-emphasis / named-character-style mappings instead of a single role-level character style. */
  requiresEmphasisMappings: boolean;
}

export interface ArticleReadinessSummary {
  article: StructuredArticle;
  blocks: ContentSegment[];
  roleSummaries: ArticleRoleSummary[];
  styleGroups: ArticleStyleGroupSummary[];
  emphasisRequirements: ArticleEmphasisRequirements;
  observedEmphasisKeys: BlockDirectEmphasisKey[];
  observedCharacterStyleNames: string[];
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

/**
 * Extracts all required direct emphasis keys and named DOCX character styles
 * for an article, matching `validateAndResolveCompiledArticle` on the server.
 * When `compiledContract` is provided, inspects exact compiled runs + paragraph defaults;
 * otherwise falls back to `ContentSegment` formatting flags and pre-summarized style groups.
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

  const resolvedGroups = styleGroups ?? summarizeArticleStyleGroups(blocks, compiledContract?.blocks);

  // Merge any named DOCX character styles or direct emphasis keys already collected on styleGroups
  // (e.g., when callers pass pre-summarized styleGroups from compiledBlocks without compiledContract).
  for (const group of resolvedGroups) {
    if (group.hasPartialInlineFormatting) {
      hasPartialInlineFormatting = true;
    }
    for (const styleName of group.distinctCharacterStyleNames) {
      if (!namedStyleBlockCounts.has(styleName)) {
        namedStyleBlockCounts.set(styleName, group.characterStyleBlockCount || 1);
      }
    }
    for (const key of group.distinctEmphasisKeys) {
      if (!directBlockCounts.has(key)) {
        directBlockCounts.set(key, group.characterStyleBlockCount || 1);
        if (group.hasPartialInlineFormatting) {
          partialDirectKeys.add(key);
        }
      }
    }
  }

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
  groupMapping: RoleStyleMappingState | undefined,
  emphasisStyleMappings?: ArticleEmphasisStyleMappingState | CompositionEmphasisStyleMappings
): RoleStyleMappingState {
  const emphasisKey = getBlockDirectEmphasisKey(block);
  const emphasisMapped = emphasisKey ? emphasisStyleMappings?.[emphasisKey] ?? null : null;
  return {
    paragraphStyleId: groupMapping?.paragraphStyleId ?? null,
    characterStyleId:
      emphasisKey !== null
        ? emphasisMapped ?? groupMapping?.characterStyleId ?? null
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
 *
 * When `compiledBlocks` from the compiled manuscript contract is supplied, inspects
 * per-run formatting to collect exact direct emphasis keys and named DOCX
 * `characterStyle` identifiers per style group (including combined runs that carry
 * both a named character style and direct emphasis).
 */
export function summarizeArticleStyleGroups(
  sortedBlocks: ContentSegment[],
  compiledBlocks?: readonly CompiledManuscriptBlock[]
): ArticleStyleGroupSummary[] {
  const byKey = new Map<string, ArticleStyleGroupSummary>();
  const groupKeysByRole = new Map<ContentSegment['role'], Set<string>>();
  const compiledByBlockId = compiledBlocks
    ? new Map(compiledBlocks.map((block) => [block.sourceBlockId, block]))
    : null;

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
        distinctCharacterStyleNames: [],
        hasPartialInlineFormatting: false,
        hasAmbiguousDirectEmphasis: false,
        requiresEmphasisMappings: false,
      };
      byKey.set(groupKey, summary);
    }
    summary.blockCount += 1;
    if (blockIsBlocked(block)) {
      summary.blockedCount += 1;
    }

    const compiledBlock = compiledByBlockId?.get(block.sourceBlockId);
    let blockHasEmphasisOrCharStyle = false;

    if (compiledBlock && compiledBlock.runs.length > 0) {
      const signatures = new Set(
        compiledBlock.runs.map((run) => compiledRunFormattingSignature(run.formatting))
      );
      const blockHasPartialRuns = signatures.size > 1 || block.inlineFormatting.isPartialRunFormatting;
      if (blockHasPartialRuns) {
        summary.hasPartialInlineFormatting = true;
      }

      for (const run of compiledBlock.runs) {
        const namedStyle = run.formatting.characterStyle;
        if (namedStyle !== null && namedStyle.length > 0) {
          blockHasEmphasisOrCharStyle = true;
          if (!summary.distinctCharacterStyleNames.includes(namedStyle)) {
            summary.distinctCharacterStyleNames.push(namedStyle);
          }
        }
        const runKey = resolveRunDirectEmphasisKey(run.formatting);
        if (runKey !== null) {
          blockHasEmphasisOrCharStyle = true;
          if (!summary.distinctEmphasisKeys.includes(runKey)) {
            summary.distinctEmphasisKeys.push(runKey);
          }
        }
      }

      // Check uniform paragraph-level default bold/italic when runs themselves are plain
      if (
        !blockHasPartialRuns &&
        !blockHasEmphasisOrCharStyle &&
        (block.paragraphFormatting?.hasParagraphDefaultBold ||
          block.paragraphFormatting?.hasParagraphDefaultItalic)
      ) {
        const pKey = resolveRunDirectEmphasisKey({
          bold: Boolean(block.paragraphFormatting?.hasParagraphDefaultBold),
          italic: Boolean(block.paragraphFormatting?.hasParagraphDefaultItalic),
          underline: false,
        });
        if (pKey !== null) {
          blockHasEmphasisOrCharStyle = true;
          if (!summary.distinctEmphasisKeys.includes(pKey)) {
            summary.distinctEmphasisKeys.push(pKey);
          }
        }
      }
    } else {
      const blockHasPartialInline = Boolean(block.inlineFormatting.isPartialRunFormatting);
      if (blockHasPartialInline) {
        summary.hasPartialInlineFormatting = true;
        const partialKeys: BlockDirectEmphasisKey[] = [];
        if (block.inlineFormatting.hasBold || block.paragraphFormatting?.hasParagraphDefaultBold) {
          partialKeys.push('bold');
        }
        if (block.inlineFormatting.hasItalic || block.paragraphFormatting?.hasParagraphDefaultItalic) {
          partialKeys.push('italic');
        }
        if (block.inlineFormatting.hasUnderline) {
          partialKeys.push('underline');
        }
        for (const emphasisKey of partialKeys) {
          blockHasEmphasisOrCharStyle = true;
          if (!summary.distinctEmphasisKeys.includes(emphasisKey)) {
            summary.distinctEmphasisKeys.push(emphasisKey);
          }
        }
      } else {
        const emphasisKey = getBlockDirectEmphasisKey(block);
        if (emphasisKey !== null) {
          blockHasEmphasisOrCharStyle = true;
          if (!summary.distinctEmphasisKeys.includes(emphasisKey)) {
            summary.distinctEmphasisKeys.push(emphasisKey);
          }
        }
      }
    }

    if (blockHasEmphasisOrCharStyle) {
      summary.needsCharacterStyle = true;
      summary.characterStyleBlockCount += 1;
    }
  }

  for (const summary of byKey.values()) {
    summary.hasSiblingSourceStyles = (groupKeysByRole.get(summary.role)?.size ?? 0) > 1;
    summary.mixedCharacterStyleBlocks =
      summary.characterStyleBlockCount > 0 && summary.characterStyleBlockCount < summary.blockCount;
    summary.hasAmbiguousDirectEmphasis = summary.distinctEmphasisKeys.length > 1;
    summary.requiresEmphasisMappings =
      summary.hasAmbiguousDirectEmphasis ||
      summary.hasPartialInlineFormatting ||
      summary.distinctCharacterStyleNames.length > 0;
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
    const compiledContract = compiledContractsByArticleId?.get(article.articleId) ?? null;
    const styleGroups =
      styleGroupsByArticleId?.get(article.articleId) ??
      summarizeArticleStyleGroups(blocks, compiledContract?.blocks);
    const emphasisRequirements = extractArticleEmphasisRequirements(blocks, compiledContract, styleGroups);
    const mapping = articleMappings[article.articleId];
    const sanitizedEmphasis = sanitizeEmphasisStyleMappings(mapping?.emphasisStyleMappings);
    const rawTargetStoryId = mapping?.targetStoryId ?? '';
    const targetStoryId = activeEditableStoryIds.has(rawTargetStoryId) ? rawTargetStoryId : '';

    let blockedCount = 0;
    let missingRolesCount = 0;
    let missingEmphasisCount = 0;
    let ambiguousEmphasisGroupsCount = 0;
    const observedEmphasisKeys: BlockDirectEmphasisKey[] = [];
    const observedCharacterStyleNames: string[] = [];

    for (const item of emphasisRequirements.directEmphasis) {
      if (!observedEmphasisKeys.includes(item.key)) {
        observedEmphasisKeys.push(item.key);
      }
    }
    for (const item of emphasisRequirements.namedCharacterStyles) {
      if (!observedCharacterStyleNames.includes(item.styleName)) {
        observedCharacterStyleNames.push(item.styleName);
      }
    }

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
      for (const key of styleGroup.distinctEmphasisKeys) {
        if (!observedEmphasisKeys.includes(key)) {
          observedEmphasisKeys.push(key);
        }
      }
      for (const styleName of styleGroup.distinctCharacterStyleNames) {
        if (!observedCharacterStyleNames.includes(styleName)) {
          observedCharacterStyleNames.push(styleName);
        }
      }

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
      const hasAllNamedCharacterStyles = styleGroup.distinctCharacterStyleNames.every((name) =>
        Boolean(sanitizedEmphasis?.characterStyles?.[name])
      );
      const hasAllDirectEmphasisKeys = styleGroup.distinctEmphasisKeys.every((key) =>
        Boolean(sanitizedEmphasis?.[key])
      );

      let hasCharacterStyle = true;
      if (styleGroup.requiresEmphasisMappings) {
        hasCharacterStyle = hasAllDirectEmphasisKeys && hasAllNamedCharacterStyles;
      } else if (emphasisRequirements.requiresEmphasisMappings) {
        hasCharacterStyle = true;
      } else if (styleGroup.needsCharacterStyle) {
        const onlyKey = styleGroup.distinctEmphasisKeys[0];
        hasCharacterStyle =
          Boolean(groupMapping?.characterStyleId) ||
          Boolean(onlyKey && sanitizedEmphasis?.[onlyKey]);
      }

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
      observedEmphasisKeys,
      observedCharacterStyleNames,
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

export function buildProposalInputsKey(input: {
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
    styleGroups: ArticleStyleGroupSummary[];
    targetStoryId: string;
  }>;
  articleMappings: ComposerArticleMappings;
}): string {
  return JSON.stringify({
    mode: input.mode,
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
    articles: articleReadiness.map(({ article, blocks, styleGroups, emphasisRequirements, targetStoryId }) => {
      const articleMapping = articleMappings[article.articleId];
      const sanitizedEmphasis = sanitizeEmphasisStyleMappings(articleMapping?.emphasisStyleMappings);
      const lossReportDigest = lossReportDigestsByArticleId?.get(article.articleId);
      const roleStyleMappings = styleGroups.map((styleGroup) => {
        if (styleGroup.hasPartialInlineFormatting) {
          const missingPartialEmphasis = styleGroup.distinctEmphasisKeys.some(
            (key) => !sanitizedEmphasis?.[key]
          );
          if (missingPartialEmphasis) {
            throw new Error(
              `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}:${styleGroup.role}`
            );
          }
        }
        for (const charStyleName of styleGroup.distinctCharacterStyleNames) {
          if (!sanitizedEmphasis?.characterStyles?.[charStyleName]) {
            throw new Error(
              `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}:${styleGroup.role}`
            );
          }
        }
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
          !styleGroup.requiresEmphasisMappings &&
          !emphasisRequirements.hasPartialInlineFormatting
            ? mapped?.characterStyleId ?? null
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
