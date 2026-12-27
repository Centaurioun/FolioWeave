import {
  type CompiledManuscriptCompositionContract,
  type CompiledManuscriptRunFormatting,
  type CompositionEmphasisStyleMappings,
  ContentSegment,
  digestIssueCompositionProposal,
  IdmlStoryRecord,
  IssueCompositionRequest,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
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
] as const;

export interface IssueEmphasisPaletteState {
  direct: Partial<Record<BlockDirectEmphasisKey, string | null>>;
  characterStyles: Record<string, string | null>;
}

export interface ArticleEmphasisOverrideState {
  direct: Partial<Record<BlockDirectEmphasisKey, string | null>>;
  characterStyles: Record<string, string | null>;
}

export interface ArticleEmphasisRequirements {
  /** All distinct direct emphasis keys observed across the article, in canonical order. */
  directEmphasisKeys: BlockDirectEmphasisKey[];
  /** Direct emphasis keys that require emphasisStyleMappings (partial inline runs or ambiguous style groups). */
  strictDirectEmphasisKeys: BlockDirectEmphasisKey[];
  /** All distinct named DOCX character styles observed across compiled runs, in first-seen order. */
  characterStyles: string[];
  /** Per-(role, sourceStyleName) group direct emphasis keys observed in compiled runs (when available). */
  directKeysByStyleGroup: Record<string, BlockDirectEmphasisKey[]>;
  /** Whether any block in the article contains partial inline run formatting. */
  hasPartialInlineRuns: boolean;
}

export interface IssueEmphasisRequirements {
  directEmphasisKeys: BlockDirectEmphasisKey[];
  characterStyles: string[];
  directArticleCounts: Partial<Record<BlockDirectEmphasisKey, number>>;
  characterStyleArticleCounts: Record<string, number>;
  byArticleId: Map<string, ArticleEmphasisRequirements>;
}

export interface ResolvedEmphasisEntry {
  characterStyleId: string | null;
  source: 'override' | 'shared' | 'unmapped';
}

export interface ResolvedArticleEmphasisState {
  /** Clean per-article CompositionEmphasisStyleMappings filtered strictly to keys required by this article. */
  mappings: CompositionEmphasisStyleMappings | undefined;
  /** Effective resolution per direct emphasis key required by this article. */
  direct: Partial<Record<BlockDirectEmphasisKey, ResolvedEmphasisEntry>>;
  /** Effective resolution per named DOCX character style required by this article. */
  characterStyles: Record<string, ResolvedEmphasisEntry>;
  /** Strictly required direct emphasis keys (partial runs / ambiguous groups) that are currently unmapped. */
  missingDirectKeys: BlockDirectEmphasisKey[];
  /** Named DOCX character styles required by this article that are currently unmapped. */
  missingCharacterStyles: string[];
  /** Count of active per-article overrides for keys required by this article. */
  overrideCount: number;
}

export interface RoleStyleMappingState {
  paragraphStyleId: string | null;
  characterStyleId: string | null;
}

export interface ArticleComposerMappingState {
  targetStoryId: string;
  seededFromPlan: boolean;
  roleStyles: Record<string, RoleStyleMappingState>;
  emphasisOverrides?: ArticleEmphasisOverrideState;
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
  resolvedEmphasis: ResolvedArticleEmphasisState;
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

const DIRECT_EMPHASIS_LABELS_TR: Record<BlockDirectEmphasisKey, string> = {
  bold: 'Kalın (bold)',
  italic: 'İtalik (italic)',
  underline: 'Altı çizili (underline)',
  boldItalic: 'Kalın + İtalik (boldItalic)',
  boldUnderline: 'Kalın + Altı çizili (boldUnderline)',
  italicUnderline: 'İtalik + Altı çizili (italicUnderline)',
  boldItalicUnderline: 'Kalın + İtalik + Altı çizili (boldItalicUnderline)',
};

export function createEmptyIssueEmphasisPalette(): IssueEmphasisPaletteState {
  return {
    direct: {},
    characterStyles: {},
  };
}

export function formatEditorialRoleLabel(role: string): string {
  const turkish = ROLE_LABELS_TR[role];
  return turkish ? `${turkish} (${role})` : role;
}

export function formatDirectEmphasisLabel(key: BlockDirectEmphasisKey): string {
  return DIRECT_EMPHASIS_LABELS_TR[key];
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

export function getBlockDirectEmphasisKey(block: ContentSegment): BlockDirectEmphasisKey | null {
  const bold = block.inlineFormatting.hasBold || block.paragraphFormatting?.hasParagraphDefaultBold === true;
  const italic = block.inlineFormatting.hasItalic || block.paragraphFormatting?.hasParagraphDefaultItalic === true;
  const underline = block.inlineFormatting.hasUnderline;
  return resolveRunDirectEmphasisKey({ bold, italic, underline });
}

function getParagraphDefaultEmphasisKey(block: ContentSegment | undefined): BlockDirectEmphasisKey | null {
  if (!block?.paragraphFormatting) return null;
  const bold = block.paragraphFormatting.hasParagraphDefaultBold === true;
  const italic = block.paragraphFormatting.hasParagraphDefaultItalic === true;
  if (bold && italic) return 'boldItalic';
  if (bold) return 'bold';
  if (italic) return 'italic';
  return null;
}

function normalizeStyleIdValue(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function runFormattingSignature(formatting: CompiledManuscriptRunFormatting): string {
  return `${formatting.bold ? 1 : 0}:${formatting.italic ? 1 : 0}:${formatting.underline ? 1 : 0}:${formatting.characterStyle ?? ''}`;
}

/**
 * Extracts per-article direct emphasis keys and named DOCX character styles
 * from compiled manuscript runs (when available), with a deterministic fallback
 * to ContentSegment flags when no compiled contract is provided.
 */
export function extractArticleEmphasisRequirements(
  blocks: ContentSegment[],
  compiledContract?: CompiledManuscriptCompositionContract | null,
  styleGroups?: ArticleStyleGroupSummary[]
): ArticleEmphasisRequirements {
  const directSet = new Set<BlockDirectEmphasisKey>();
  const strictDirectSet = new Set<BlockDirectEmphasisKey>();
  const characterStyleSet = new Set<string>();
  const groupKeysMap = new Map<string, Set<BlockDirectEmphasisKey>>();
  let hasPartialInlineRuns = false;

  const segmentByBlockId = new Map(blocks.map((block) => [block.sourceBlockId, block]));
  const addGroupKey = (groupKey: string, key: BlockDirectEmphasisKey) => {
    let set = groupKeysMap.get(groupKey);
    if (!set) {
      set = new Set<BlockDirectEmphasisKey>();
      groupKeysMap.set(groupKey, set);
    }
    set.add(key);
  };

  if (compiledContract) {
    for (const compiledBlock of compiledContract.blocks) {
      const segment = segmentByBlockId.get(compiledBlock.sourceBlockId);
      const groupKey = segment
        ? getStyleGroupKey(segment.role, normalizeSourceStyleName(segment.styleName))
        : getStyleGroupKey(compiledBlock.role, null);
      const runs = compiledBlock.runs;
      const distinctSignatures = new Set(runs.map((run) => runFormattingSignature(run.formatting)));
      const blockHasPartialRuns = distinctSignatures.size > 1;
      if (blockHasPartialRuns) {
        hasPartialInlineRuns = true;
      }

      if (runs.length > 0) {
        for (const run of runs) {
          if (run.formatting.characterStyle !== null && run.formatting.characterStyle.length > 0) {
            characterStyleSet.add(run.formatting.characterStyle);
            continue;
          }
          const emphasisKey = resolveRunDirectEmphasisKey(run.formatting);
          if (emphasisKey !== null) {
            directSet.add(emphasisKey);
            addGroupKey(groupKey, emphasisKey);
            if (blockHasPartialRuns) {
              strictDirectSet.add(emphasisKey);
            }
            continue;
          }
          if (!blockHasPartialRuns) {
            const pKey = getParagraphDefaultEmphasisKey(segment);
            if (pKey !== null) {
              directSet.add(pKey);
              addGroupKey(groupKey, pKey);
            }
          }
        }
      } else {
        const pKey = getParagraphDefaultEmphasisKey(segment);
        if (pKey !== null) {
          directSet.add(pKey);
          addGroupKey(groupKey, pKey);
        }
      }
    }
  } else {
    for (const block of blocks) {
      const groupKey = getStyleGroupKey(block.role, normalizeSourceStyleName(block.styleName));
      const emphasisKey = getBlockDirectEmphasisKey(block);
      if (block.inlineFormatting.isPartialRunFormatting) {
        hasPartialInlineRuns = true;
      }
      if (emphasisKey !== null) {
        directSet.add(emphasisKey);
        addGroupKey(groupKey, emphasisKey);
        if (block.inlineFormatting.isPartialRunFormatting) {
          strictDirectSet.add(emphasisKey);
        }
      }
    }
  }

  // Any style group with multiple distinct direct emphasis keys cannot be mapped to a single
  // role-level character style, so those keys require emphasisStyleMappings unless resolved.
  const groups = styleGroups ?? summarizeArticleStyleGroups(blocks);
  for (const group of groups) {
    const observedKeys = groupKeysMap.get(group.groupKey);
    const effectiveGroupKeys = observedKeys ? [...observedKeys] : group.distinctEmphasisKeys;
    if (effectiveGroupKeys.length > 1) {
      for (const key of effectiveGroupKeys) {
        directSet.add(key);
        strictDirectSet.add(key);
      }
    }
  }

  const directEmphasisKeys = DIRECT_EMPHASIS_KEYS.filter((key) => directSet.has(key));
  const strictDirectEmphasisKeys = DIRECT_EMPHASIS_KEYS.filter((key) => strictDirectSet.has(key));
  const directKeysByStyleGroup: Record<string, BlockDirectEmphasisKey[]> = {};
  for (const [groupKey, keys] of groupKeysMap.entries()) {
    directKeysByStyleGroup[groupKey] = DIRECT_EMPHASIS_KEYS.filter((key) => keys.has(key));
  }

  return {
    directEmphasisKeys,
    strictDirectEmphasisKeys,
    characterStyles: [...characterStyleSet],
    directKeysByStyleGroup,
    hasPartialInlineRuns,
  };
}

/**
 * Computes the union of direct emphasis keys and named DOCX character styles
 * across all selected articles, along with per-article requirements and usage counts.
 */
export function summarizeIssueEmphasisRequirements(input: {
  selectedArticles: StructuredArticle[];
  sortedBlocksByArticleId: ReadonlyMap<string, ContentSegment[]>;
  styleGroupsByArticleId?: ReadonlyMap<string, ArticleStyleGroupSummary[]>;
  compiledContractsByArticleId?: ReadonlyMap<string, CompiledManuscriptCompositionContract>;
}): IssueEmphasisRequirements {
  const { selectedArticles, sortedBlocksByArticleId, styleGroupsByArticleId, compiledContractsByArticleId } = input;
  const byArticleId = new Map<string, ArticleEmphasisRequirements>();
  const directArticleCounts: Partial<Record<BlockDirectEmphasisKey, number>> = {};
  const characterStyleArticleCounts: Record<string, number> = {};
  const characterStyleOrder: string[] = [];
  const characterStyleSeen = new Set<string>();

  for (const article of selectedArticles) {
    const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
    const styleGroups = styleGroupsByArticleId?.get(article.articleId);
    const compiledContract = compiledContractsByArticleId?.get(article.articleId) ?? null;
    const req = extractArticleEmphasisRequirements(blocks, compiledContract, styleGroups);
    byArticleId.set(article.articleId, req);

    for (const key of req.directEmphasisKeys) {
      directArticleCounts[key] = (directArticleCounts[key] ?? 0) + 1;
    }
    for (const styleName of req.characterStyles) {
      if (!characterStyleSeen.has(styleName)) {
        characterStyleSeen.add(styleName);
        characterStyleOrder.push(styleName);
      }
      characterStyleArticleCounts[styleName] = (characterStyleArticleCounts[styleName] ?? 0) + 1;
    }
  }

  return {
    directEmphasisKeys: DIRECT_EMPHASIS_KEYS.filter((key) => (directArticleCounts[key] ?? 0) > 0),
    characterStyles: characterStyleOrder,
    directArticleCounts,
    characterStyleArticleCounts,
    byArticleId,
  };
}

/**
 * Deterministically resolves an article's effective CompositionEmphasisStyleMappings
 * from the shared issue palette and optional per-article overrides, filtered strictly
 * to the emphasis keys and named character styles required by that article.
 */
export function resolveArticleEmphasisState(input: {
  requirements: ArticleEmphasisRequirements;
  issuePalette?: IssueEmphasisPaletteState;
  articleOverrides?: ArticleEmphasisOverrideState;
}): ResolvedArticleEmphasisState {
  const { requirements, issuePalette, articleOverrides } = input;
  const direct: Partial<Record<BlockDirectEmphasisKey, ResolvedEmphasisEntry>> = {};
  const characterStyles: Record<string, ResolvedEmphasisEntry> = {};
  const mappedDirect: Partial<Record<BlockDirectEmphasisKey, string>> = {};
  const mappedCharacterStyles: Record<string, string> = {};
  let overrideCount = 0;

  for (const key of requirements.directEmphasisKeys) {
    const hasOverride =
      articleOverrides?.direct !== undefined &&
      Object.prototype.hasOwnProperty.call(articleOverrides.direct, key);
    if (hasOverride) {
      overrideCount += 1;
      const styleId = normalizeStyleIdValue(articleOverrides.direct[key]);
      direct[key] = { characterStyleId: styleId, source: 'override' };
      if (styleId) {
        mappedDirect[key] = styleId;
      }
    } else {
      const styleId = normalizeStyleIdValue(issuePalette?.direct[key]);
      direct[key] = {
        characterStyleId: styleId,
        source: styleId ? 'shared' : 'unmapped',
      };
      if (styleId) {
        mappedDirect[key] = styleId;
      }
    }
  }

  const sortedCharacterStyles = [...requirements.characterStyles].sort((a, b) => a.localeCompare(b));
  for (const styleName of sortedCharacterStyles) {
    const hasOverride =
      articleOverrides?.characterStyles !== undefined &&
      Object.prototype.hasOwnProperty.call(articleOverrides.characterStyles, styleName);
    if (hasOverride) {
      overrideCount += 1;
      const styleId = normalizeStyleIdValue(articleOverrides.characterStyles[styleName]);
      characterStyles[styleName] = { characterStyleId: styleId, source: 'override' };
      if (styleId) {
        mappedCharacterStyles[styleName] = styleId;
      }
    } else {
      const styleId = normalizeStyleIdValue(issuePalette?.characterStyles[styleName]);
      characterStyles[styleName] = {
        characterStyleId: styleId,
        source: styleId ? 'shared' : 'unmapped',
      };
      if (styleId) {
        mappedCharacterStyles[styleName] = styleId;
      }
    }
  }

  const missingDirectKeys = requirements.strictDirectEmphasisKeys.filter((key) => !mappedDirect[key]);
  const missingCharacterStyles = requirements.characterStyles.filter((styleName) => !mappedCharacterStyles[styleName]);

  const hasDirectMappings = Object.keys(mappedDirect).length > 0;
  const hasCharacterStyleMappings = Object.keys(mappedCharacterStyles).length > 0;
  const mappings: CompositionEmphasisStyleMappings | undefined =
    hasDirectMappings || hasCharacterStyleMappings
      ? {
          ...mappedDirect,
          ...(hasCharacterStyleMappings ? { characterStyles: mappedCharacterStyles } : {}),
        }
      : undefined;

  return {
    mappings,
    direct,
    characterStyles,
    missingDirectKeys,
    missingCharacterStyles,
    overrideCount,
  };
}

export function setArticleDirectEmphasisOverride(
  articleMappings: ComposerArticleMappings,
  articleId: string,
  key: BlockDirectEmphasisKey,
  characterStyleId: string | null
): ComposerArticleMappings {
  const current = articleMappings[articleId] ?? {
    targetStoryId: '',
    seededFromPlan: false,
    roleStyles: {},
  };
  return {
    ...articleMappings,
    [articleId]: {
      ...current,
      emphasisOverrides: {
        direct: {
          ...(current.emphasisOverrides?.direct ?? {}),
          [key]: normalizeStyleIdValue(characterStyleId),
        },
        characterStyles: {
          ...(current.emphasisOverrides?.characterStyles ?? {}),
        },
      },
    },
  };
}

export function clearArticleDirectEmphasisOverride(
  articleMappings: ComposerArticleMappings,
  articleId: string,
  key: BlockDirectEmphasisKey
): ComposerArticleMappings {
  const current = articleMappings[articleId];
  if (!current?.emphasisOverrides || !Object.prototype.hasOwnProperty.call(current.emphasisOverrides.direct, key)) {
    return articleMappings;
  }
  const nextDirect = { ...current.emphasisOverrides.direct };
  delete nextDirect[key];
  const nextCharStyles = { ...current.emphasisOverrides.characterStyles };
  const hasRemaining = Object.keys(nextDirect).length > 0 || Object.keys(nextCharStyles).length > 0;
  const nextEntry: ArticleComposerMappingState = {
    targetStoryId: current.targetStoryId,
    seededFromPlan: current.seededFromPlan,
    roleStyles: current.roleStyles,
    ...(hasRemaining ? { emphasisOverrides: { direct: nextDirect, characterStyles: nextCharStyles } } : {}),
  };
  return {
    ...articleMappings,
    [articleId]: nextEntry,
  };
}

export function setArticleCharacterStyleOverride(
  articleMappings: ComposerArticleMappings,
  articleId: string,
  styleName: string,
  characterStyleId: string | null
): ComposerArticleMappings {
  const current = articleMappings[articleId] ?? {
    targetStoryId: '',
    seededFromPlan: false,
    roleStyles: {},
  };
  return {
    ...articleMappings,
    [articleId]: {
      ...current,
      emphasisOverrides: {
        direct: {
          ...(current.emphasisOverrides?.direct ?? {}),
        },
        characterStyles: {
          ...(current.emphasisOverrides?.characterStyles ?? {}),
          [styleName]: normalizeStyleIdValue(characterStyleId),
        },
      },
    },
  };
}

export function clearArticleCharacterStyleOverride(
  articleMappings: ComposerArticleMappings,
  articleId: string,
  styleName: string
): ComposerArticleMappings {
  const current = articleMappings[articleId];
  if (
    !current?.emphasisOverrides ||
    !Object.prototype.hasOwnProperty.call(current.emphasisOverrides.characterStyles, styleName)
  ) {
    return articleMappings;
  }
  const nextDirect = { ...current.emphasisOverrides.direct };
  const nextCharStyles = { ...current.emphasisOverrides.characterStyles };
  delete nextCharStyles[styleName];
  const hasRemaining = Object.keys(nextDirect).length > 0 || Object.keys(nextCharStyles).length > 0;
  const nextEntry: ArticleComposerMappingState = {
    targetStoryId: current.targetStoryId,
    seededFromPlan: current.seededFromPlan,
    roleStyles: current.roleStyles,
    ...(hasRemaining ? { emphasisOverrides: { direct: nextDirect, characterStyles: nextCharStyles } } : {}),
  };
  return {
    ...articleMappings,
    [articleId]: nextEntry,
  };
}

export function blockNeedsCharacterStyle(block: ContentSegment): boolean {
  return getBlockDirectEmphasisKey(block) !== null;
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
      ...(existing?.emphasisOverrides
        ? {
            emphasisOverrides: {
              direct: { ...existing.emphasisOverrides.direct },
              characterStyles: { ...existing.emphasisOverrides.characterStyles },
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

export function isStyleGroupEmphasisResolvedByPalette(
  styleGroup: Pick<ArticleStyleGroupSummary, 'groupKey' | 'distinctEmphasisKeys'>,
  emphasisRequirements: ArticleEmphasisRequirements,
  resolvedEmphasis: ResolvedArticleEmphasisState
): boolean {
  const keys =
    emphasisRequirements.directKeysByStyleGroup[styleGroup.groupKey] ?? styleGroup.distinctEmphasisKeys;
  if (keys.length === 0) return true;
  return keys.every((key) => Boolean(resolvedEmphasis.mappings?.[key]));
}

export function evaluateArticleReadiness(input: {
  selectedArticles: StructuredArticle[];
  sortedBlocksByArticleId: ReadonlyMap<string, ContentSegment[]>;
  roleSummariesByArticleId: ReadonlyMap<string, ArticleRoleSummary[]>;
  styleGroupsByArticleId?: ReadonlyMap<string, ArticleStyleGroupSummary[]>;
  compiledContractsByArticleId?: ReadonlyMap<string, CompiledManuscriptCompositionContract>;
  issueEmphasisPalette?: IssueEmphasisPaletteState;
  articleMappings: ComposerArticleMappings;
  activeEditableStoryIds: ReadonlySet<string>;
}): ArticleReadinessSummary[] {
  const {
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    compiledContractsByArticleId,
    issueEmphasisPalette,
    articleMappings,
    activeEditableStoryIds,
  } = input;

  return selectedArticles.map((article) => {
    const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
    const roleSummaries = roleSummariesByArticleId.get(article.articleId) ?? [];
    const styleGroups =
      styleGroupsByArticleId?.get(article.articleId) ?? summarizeArticleStyleGroups(blocks);
    const compiledContract = compiledContractsByArticleId?.get(article.articleId) ?? null;
    const mapping = articleMappings[article.articleId];
    const emphasisRequirements = extractArticleEmphasisRequirements(blocks, compiledContract, styleGroups);
    const resolvedEmphasis = resolveArticleEmphasisState({
      requirements: emphasisRequirements,
      issuePalette: issueEmphasisPalette,
      articleOverrides: mapping?.emphasisOverrides,
    });
    const rawTargetStoryId = mapping?.targetStoryId ?? '';
    const targetStoryId = activeEditableStoryIds.has(rawTargetStoryId) ? rawTargetStoryId : '';

    let blockedCount = 0;
    let missingRolesCount = 0;
    let ambiguousEmphasisGroupsCount = 0;

    for (const styleGroup of styleGroups) {
      blockedCount += styleGroup.blockedCount;
      const resolvedByPalette = isStyleGroupEmphasisResolvedByPalette(
        styleGroup,
        emphasisRequirements,
        resolvedEmphasis
      );
      if (styleGroup.hasAmbiguousDirectEmphasis && !resolvedByPalette) {
        ambiguousEmphasisGroupsCount += 1;
      }
      const groupMapping = getMappingForStyleGroup(mapping, styleGroup);
      const hasParagraphStyle = Boolean(groupMapping?.paragraphStyleId);
      const hasCharacterStyle =
        !styleGroup.needsCharacterStyle ||
        resolvedByPalette ||
        (!styleGroup.hasAmbiguousDirectEmphasis && Boolean(groupMapping?.characterStyleId));
      if (!hasParagraphStyle || !hasCharacterStyle) {
        missingRolesCount += 1;
      }
    }

    const missingEmphasisCount =
      resolvedEmphasis.missingDirectKeys.length + resolvedEmphasis.missingCharacterStyles.length;

    const ready =
      blocks.length > 0 &&
      blockedCount === 0 &&
      ambiguousEmphasisGroupsCount === 0 &&
      Boolean(targetStoryId) &&
      styleGroups.length > 0 &&
      missingRolesCount === 0 &&
      missingEmphasisCount === 0;

    return {
      article,
      blocks,
      roleSummaries,
      styleGroups,
      emphasisRequirements,
      resolvedEmphasis,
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

export function buildIssueCompositionProposal(input: {
  projectId: string;
  sourceIdml: Pick<UploadedFileRecord, 'fileId' | 'sha256'>;
  plan: Pick<VersionedIssuePlan, 'planId' | 'version'>;
  mode: 'single' | 'issue';
  articleReadiness: ArticleReadinessSummary[];
  articleMappings: ComposerArticleMappings;
  issueEmphasisPalette?: IssueEmphasisPaletteState;
  compiledContractsByArticleId?: ReadonlyMap<string, CompiledManuscriptCompositionContract>;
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
    issueEmphasisPalette,
    compiledContractsByArticleId,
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
    articles: articleReadiness.map((readinessItem) => {
      const { article, blocks, styleGroups, targetStoryId } = readinessItem;
      const articleMapping = articleMappings[article.articleId];
      const lossReportDigest = lossReportDigestsByArticleId?.get(article.articleId);
      const emphasisRequirements =
        compiledContractsByArticleId !== undefined
          ? extractArticleEmphasisRequirements(
              blocks,
              compiledContractsByArticleId.get(article.articleId) ?? null,
              styleGroups
            )
          : readinessItem.emphasisRequirements;
      const resolvedEmphasis =
        issueEmphasisPalette !== undefined || compiledContractsByArticleId !== undefined
          ? resolveArticleEmphasisState({
              requirements: emphasisRequirements,
              issuePalette: issueEmphasisPalette,
              articleOverrides: articleMapping?.emphasisOverrides,
            })
          : readinessItem.resolvedEmphasis;
      const roleStyleMappings = styleGroups.map((styleGroup) => {
        const resolvedByPalette = isStyleGroupEmphasisResolvedByPalette(
          styleGroup,
          emphasisRequirements,
          resolvedEmphasis
        );
        if (styleGroup.hasAmbiguousDirectEmphasis && !resolvedByPalette) {
          throw new Error(
            `COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${article.articleId}:${styleGroup.role}`
          );
        }
        const mapped = getMappingForStyleGroup(articleMapping, styleGroup);
        const characterStyleId =
          styleGroup.needsCharacterStyle && !styleGroup.hasAmbiguousDirectEmphasis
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
      return {
        articleId: article.articleId,
        docxFileId: article.sourceFileId,
        docxSha256: article.sourceSha256,
        targetStoryId,
        ...(lossReportDigest ? { lossReportDigest } : {}),
        roleStyleMappings,
        ...(resolvedEmphasis.mappings ? { emphasisStyleMappings: resolvedEmphasis.mappings } : {}),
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
  issueEmphasisPalette?: IssueEmphasisPaletteState;
  compiledContractsByArticleId?: ReadonlyMap<string, CompiledManuscriptCompositionContract>;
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
