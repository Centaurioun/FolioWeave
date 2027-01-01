import {
  type CompiledManuscriptCompositionContract,
  type CompiledManuscriptRunFormatting,
  type CompositionEmphasisStyleMappings,
  type ContentSegment,
  type IdmlStyleRecord,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';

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

export interface IssueEmphasisPaletteState {
  direct: Partial<Record<BlockDirectEmphasisKey, string | null>>;
  characterStyles: Record<string, string | null>;
}

export interface EmphasisStyleSuggestion {
  direct: Partial<Record<BlockDirectEmphasisKey, string>>;
  characterStyles: Record<string, string>;
  ambiguous: string[];
  basis: Record<string, 'exact-style-name' | 'exact-style-id-suffix'>;
}

const EXACT_DIRECT_STYLE_NAMES: Record<BlockDirectEmphasisKey, ReadonlySet<string>> = {
  bold: new Set(['bold', 'kalın', 'kalin', 'koyu', 'strong']),
  italic: new Set(['italic', 'ıtalic', 'italik', 'eğik', 'egik', 'oblique']),
  underline: new Set(['underline', 'underlıne', 'altı çizili', 'alti cizili', 'altıçizili', 'alticizili']),
  boldItalic: new Set(['bold italic', 'bold ıtalic', 'kalın italik', 'kalin italik', 'kalın eğik']),
  boldUnderline: new Set(['bold underline', 'bold underlıne', 'kalın altı çizili', 'kalin alti cizili']),
  italicUnderline: new Set(['italic underline', 'ıtalic underline', 'italik altı çizili', 'italik alti cizili']),
  boldItalicUnderline: new Set(['bold italic underline', 'bold ıtalic underline', 'kalın italik altı çizili', 'kalin italik alti cizili']),
};

function normalizeSuggestionName(value: string): string {
  return value.normalize('NFC')
    .replace(/([\p{Ll}\p{Nd}])([\p{Lu}])/gu, '$1 $2')
    .toLocaleLowerCase('tr-TR')
    .replace(/[_/.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

type EmphasisSuggestionTarget =
  | { kind: 'direct'; key: BlockDirectEmphasisKey }
  | { kind: 'character'; key: string };

function addExactStyleSuggestion(
  suggestion: EmphasisStyleSuggestion,
  candidates: readonly { styleId: string; name: string; idSuffix: string }[],
  target: EmphasisSuggestionTarget,
  aliases: ReadonlySet<string>,
): void {
  const nameMatches = candidates.filter((item) => aliases.has(item.name));
  const matches = nameMatches.length > 0 ? nameMatches : candidates.filter((item) => aliases.has(item.idSuffix));
  const ids = [...new Set(matches.map((item) => item.styleId))];
  const requirementKey = `${target.kind}:${target.key}`;
  if (ids.length > 1) suggestion.ambiguous.push(requirementKey);
  if (ids.length !== 1) return;

  if (target.kind === 'direct') suggestion.direct[target.key] = ids[0]!;
  else suggestion.characterStyles[target.key] = ids[0]!;
  suggestion.basis[requirementKey] = nameMatches.length > 0 ? 'exact-style-name' : 'exact-style-id-suffix';
}

/** Suggest only unique exact name matches; suggestions never modify the palette themselves. */
export function suggestEmphasisStyleMappings(input: {
  requirements: Pick<ArticleEmphasisRequirements, 'directEmphasisKeys' | 'characterStyles'> &
    Partial<Pick<ArticleEmphasisRequirements, 'combinedRunKeys'>>;
  characterStyles: readonly (Pick<IdmlStyleRecord, 'styleId' | 'name'> & Partial<Pick<IdmlStyleRecord, 'kind'>>)[];
  existing: IssueEmphasisPaletteState;
}): EmphasisStyleSuggestion {
  const suggestion: EmphasisStyleSuggestion = { direct: {}, characterStyles: {}, ambiguous: [], basis: {} };
  const candidates = input.characterStyles
    .filter((style) => style.kind === undefined || style.kind === 'character')
    .map((style) => ({
      styleId: style.styleId,
      name: normalizeSuggestionName(style.name),
      idSuffix: normalizeSuggestionName(style.styleId.split('/').at(-1) ?? style.styleId),
    }));

  for (const key of input.requirements.directEmphasisKeys) {
    if (input.existing.direct[key] || input.requirements.combinedRunKeys?.has(`direct:${key}`)) continue;
    addExactStyleSuggestion(suggestion, candidates, { kind: 'direct', key }, EXACT_DIRECT_STYLE_NAMES[key]);
  }

  for (const sourceName of input.requirements.characterStyles) {
    if (input.existing.characterStyles[sourceName] || input.requirements.combinedRunKeys?.has(`character:${sourceName}`)) continue;
    const target = normalizeSuggestionName(sourceName);
    if (!target) continue;
    addExactStyleSuggestion(suggestion, candidates, { kind: 'character', key: sourceName }, new Set([target]));
  }
  return suggestion;
}

/**
 * Identifies the transient Composer mapping context so palette defaults cannot
 * leak between projects, issue plans, or source IDML files.
 */
export function buildComposerMappingContextKey(
  projectId: string,
  planId: string,
  sourceIdmlFileId: string
): string {
  return JSON.stringify([projectId, planId, sourceIdmlFileId]);
}

export interface ArticleEmphasisOverrideState {
  direct: Partial<Record<BlockDirectEmphasisKey, string | null>>;
  characterStyles: Record<string, string | null>;
}

export interface DirectEmphasisRequirement {
  key: BlockDirectEmphasisKey;
  blockCount: number;
  hasPartialInlineBlocks: boolean;
}

export interface NamedCharacterStyleRequirement {
  styleName: string;
  blockCount: number;
}

interface CombinedRunPair {
  key: BlockDirectEmphasisKey;
  styleName: string;
}

export interface ArticleEmphasisRequirements {
  directEmphasis: DirectEmphasisRequirement[];
  namedCharacterStyles: NamedCharacterStyleRequirement[];
  hasPartialInlineFormatting: boolean;
  /** True when article-level emphasisStyleMappings are required (partial inline runs, named character styles, or multi-emphasis groups). */
  requiresEmphasisMappings: boolean;
  /** All distinct direct emphasis keys observed across the article, in canonical order. */
  directEmphasisKeys: BlockDirectEmphasisKey[];
  /** Direct emphasis keys that require emphasisStyleMappings (partial inline runs, combined named-style runs, or ambiguous style groups). */
  strictDirectEmphasisKeys: BlockDirectEmphasisKey[];
  /** All distinct named DOCX character styles observed across compiled runs, in first-seen order. */
  characterStyles: string[];
  /** The server needs a single explicit target for named and direct emphasis on the same run. */
  combinedRunKeys: ReadonlySet<string>;
  /** Only pairs actually observed on a run must share a target. */
  combinedRunPairs: CombinedRunPair[];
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
  /** Strictly required direct emphasis keys (partial runs / combined runs / ambiguous groups) that are currently unmapped. */
  missingDirectKeys: BlockDirectEmphasisKey[];
  /** Named DOCX character styles required by this article that are currently unmapped. */
  missingCharacterStyles: string[];
  conflictingRunPairs: CombinedRunPair[];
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
  emphasisStyleMappings?: ArticleEmphasisStyleMappingState;
}

export type ComposerArticleMappings = Record<string, ArticleComposerMappingState>;

export interface StyleGroupEmphasisDescriptor {
  groupKey: string;
  distinctEmphasisKeys: BlockDirectEmphasisKey[];
  hasAmbiguousDirectEmphasis: boolean;
}

export function createEmptyIssueEmphasisPalette(): IssueEmphasisPaletteState {
  return {
    direct: {},
    characterStyles: {},
  };
}

export function normalizeSourceStyleName(styleName: string | null | undefined): string | null {
  return typeof styleName === 'string' && styleName.length > 0 ? styleName : null;
}

export function getStyleGroupKey(role: string, sourceStyleName: string | null | undefined): string {
  const normalized = normalizeSourceStyleName(sourceStyleName);
  return normalized !== null ? `${role}::style:${normalized}` : `${role}::default`;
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
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function collectStyleGroupEmphasisDescriptors(blocks: ContentSegment[]): StyleGroupEmphasisDescriptor[] {
  const byKey = new Map<string, BlockDirectEmphasisKey[]>();
  for (const block of blocks) {
    const groupKey = getStyleGroupKey(block.role, normalizeSourceStyleName(block.styleName));
    let keys = byKey.get(groupKey);
    if (!keys) {
      keys = [];
      byKey.set(groupKey, keys);
    }
    const emphasisKey = getBlockDirectEmphasisKey(block);
    if (emphasisKey !== null && !keys.includes(emphasisKey)) {
      keys.push(emphasisKey);
    }
  }
  return [...byKey.entries()].map(([groupKey, distinctEmphasisKeys]) => ({
    groupKey,
    distinctEmphasisKeys,
    hasAmbiguousDirectEmphasis: distinctEmphasisKeys.length > 1,
  }));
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
 * Extracts per-article direct emphasis keys and named DOCX character styles
 * from compiled manuscript runs (when available), with a deterministic fallback
 * to ContentSegment flags when no compiled contract is provided.
 */
export function extractArticleEmphasisRequirements(
  blocks: ContentSegment[],
  compiledContract?: CompiledManuscriptCompositionContract | null,
  styleGroups?: readonly StyleGroupEmphasisDescriptor[]
): ArticleEmphasisRequirements {
  const directBlockCounts = new Map<BlockDirectEmphasisKey, number>();
  const partialDirectKeys = new Set<BlockDirectEmphasisKey>();
  const strictDirectSet = new Set<BlockDirectEmphasisKey>();
  const namedStyleBlockCounts = new Map<string, number>();
  const combinedRunKeys = new Set<string>();
  const combinedRunPairs = new Map<string, CombinedRunPair>();
  const groupKeysMap = new Map<string, Set<BlockDirectEmphasisKey>>();
  let hasPartialInlineFormatting = false;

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
      if (compiledBlock.kind !== 'paragraph') continue;
      const segment = segmentByBlockId.get(compiledBlock.sourceBlockId) ?? blocks[compiledBlock.orderIndex];
      const groupKey = segment
        ? getStyleGroupKey(segment.role, normalizeSourceStyleName(segment.styleName))
        : getStyleGroupKey(compiledBlock.role, null);
      const runs = compiledBlock.runs;
      const distinctSignatures = new Set(runs.map((run) => compiledRunFormattingSignature(run.formatting)));
      const blockHasPartialRuns = distinctSignatures.size > 1;
      if (blockHasPartialRuns) {
        hasPartialInlineFormatting = true;
      }

      const blockDirectKeys = new Set<BlockDirectEmphasisKey>();
      const blockNamedStyles = new Set<string>();

      if (runs.length > 0) {
        for (const run of runs) {
          const namedStyle = run.formatting.characterStyle;
          const hasNamedStyle = namedStyle !== null && namedStyle.length > 0;
          if (hasNamedStyle) {
            blockNamedStyles.add(namedStyle);
          }
          const emphasisKey = resolveRunDirectEmphasisKey(run.formatting);
          if (emphasisKey !== null) {
            blockDirectKeys.add(emphasisKey);
            addGroupKey(groupKey, emphasisKey);
            if (hasNamedStyle) {
              combinedRunKeys.add(`direct:${emphasisKey}`);
              combinedRunKeys.add(`character:${namedStyle}`);
              combinedRunPairs.set(`${emphasisKey}:${namedStyle}`, { key: emphasisKey, styleName: namedStyle });
            }
            if (blockHasPartialRuns || hasNamedStyle) {
              strictDirectSet.add(emphasisKey);
            }
            continue;
          }
          if (!hasNamedStyle && !blockHasPartialRuns) {
            const pKey = getParagraphDefaultEmphasisKey(segment);
            if (pKey !== null) {
              blockDirectKeys.add(pKey);
              addGroupKey(groupKey, pKey);
            }
          }
        }
      } else {
        const pKey = getParagraphDefaultEmphasisKey(segment);
        if (pKey !== null) {
          blockDirectKeys.add(pKey);
          addGroupKey(groupKey, pKey);
        }
      }

      for (const key of blockDirectKeys) {
        directBlockCounts.set(key, (directBlockCounts.get(key) ?? 0) + 1);
        if (blockHasPartialRuns) {
          partialDirectKeys.add(key);
        }
      }
      for (const styleName of blockNamedStyles) {
        namedStyleBlockCounts.set(styleName, (namedStyleBlockCounts.get(styleName) ?? 0) + 1);
      }
    }
  } else {
    for (const block of blocks) {
      const groupKey = getStyleGroupKey(block.role, normalizeSourceStyleName(block.styleName));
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
        addGroupKey(groupKey, key);
        if (blockHasPartialInline) {
          partialDirectKeys.add(key);
          strictDirectSet.add(key);
        }
      }
    }
  }

  // Any style group with multiple distinct direct emphasis keys cannot be mapped to a single
  // role-level character style, so those keys require emphasisStyleMappings unless resolved.
  const groups = styleGroups ?? collectStyleGroupEmphasisDescriptors(blocks);
  let hasAmbiguousGroup = false;
  for (const group of groups) {
    if (group.hasAmbiguousDirectEmphasis) {
      hasAmbiguousGroup = true;
    }
    const observedKeys = groupKeysMap.get(group.groupKey);
    const effectiveGroupKeys = observedKeys ? [...observedKeys] : group.distinctEmphasisKeys;
    if (effectiveGroupKeys.length > 1) {
      hasAmbiguousGroup = true;
      for (const key of effectiveGroupKeys) {
        if (!directBlockCounts.has(key)) {
          directBlockCounts.set(key, 1);
        }
        strictDirectSet.add(key);
      }
    }
  }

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

  const directEmphasisKeys = directEmphasis.map((item) => item.key);
  const strictDirectEmphasisKeys = DIRECT_EMPHASIS_KEYS.filter((key) => strictDirectSet.has(key));
  const characterStyles = namedCharacterStyles.map((item) => item.styleName);
  const directKeysByStyleGroup: Record<string, BlockDirectEmphasisKey[]> = {};
  for (const [groupKey, keys] of groupKeysMap.entries()) {
    directKeysByStyleGroup[groupKey] = DIRECT_EMPHASIS_KEYS.filter((key) => keys.has(key));
  }

  const requiresEmphasisMappings =
    hasPartialInlineFormatting || namedCharacterStyles.length > 0 || hasAmbiguousGroup;

  return {
    directEmphasis,
    namedCharacterStyles,
    hasPartialInlineFormatting,
    requiresEmphasisMappings,
    directEmphasisKeys,
    strictDirectEmphasisKeys,
    characterStyles,
    directKeysByStyleGroup,
    combinedRunKeys,
    combinedRunPairs: [...combinedRunPairs.values()],
    hasPartialInlineRuns: hasPartialInlineFormatting,
  };
}

export function isStyleGroupAmbiguityCoveredByEmphasisMappings(
  styleGroup: Pick<StyleGroupEmphasisDescriptor, 'hasAmbiguousDirectEmphasis' | 'distinctEmphasisKeys'>,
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

export function isStyleGroupEmphasisResolvedByPalette(
  styleGroup: Pick<StyleGroupEmphasisDescriptor, 'groupKey' | 'distinctEmphasisKeys'>,
  emphasisRequirements: ArticleEmphasisRequirements,
  resolvedEmphasis: ResolvedArticleEmphasisState
): boolean {
  const keys =
    emphasisRequirements.directKeysByStyleGroup[styleGroup.groupKey] ?? styleGroup.distinctEmphasisKeys;
  if (keys.length === 0) return true;
  return keys.every((key) => Boolean(resolvedEmphasis.mappings?.[key]));
}

/**
 * Computes the union of direct emphasis keys and named DOCX character styles
 * across all selected articles, along with per-article requirements and usage counts.
 */
export function summarizeIssueEmphasisRequirements(input: {
  selectedArticles: StructuredArticle[];
  sortedBlocksByArticleId: ReadonlyMap<string, ContentSegment[]>;
  styleGroupsByArticleId?: ReadonlyMap<string, readonly StyleGroupEmphasisDescriptor[]>;
  compiledContractsByArticleId?: ReadonlyMap<string, CompiledManuscriptCompositionContract | null | undefined>;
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
  legacyArticleEmphasis?: ArticleEmphasisStyleMappingState;
}): ResolvedArticleEmphasisState {
  const { requirements, issuePalette, articleOverrides, legacyArticleEmphasis } = input;
  const sanitizedLegacy = sanitizeEmphasisStyleMappings(legacyArticleEmphasis);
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
    } else if (sanitizedLegacy?.[key]) {
      overrideCount += 1;
      const styleId = sanitizedLegacy[key]!;
      direct[key] = { characterStyleId: styleId, source: 'override' };
      mappedDirect[key] = styleId;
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
    } else if (sanitizedLegacy?.characterStyles?.[styleName]) {
      overrideCount += 1;
      const styleId = sanitizedLegacy.characterStyles[styleName]!;
      characterStyles[styleName] = { characterStyleId: styleId, source: 'override' };
      mappedCharacterStyles[styleName] = styleId;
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

  const requiredDirectKeys = requirements.requiresEmphasisMappings
    ? requirements.directEmphasisKeys
    : requirements.strictDirectEmphasisKeys;
  const missingDirectKeys = requiredDirectKeys.filter((key) => !mappedDirect[key]);
  const missingCharacterStyles = requirements.characterStyles.filter((styleName) => !mappedCharacterStyles[styleName]);

  const conflictingRunPairs = requirements.combinedRunPairs.filter(({ key, styleName }) => {
    const directId = mappedDirect[key];
    const namedId = mappedCharacterStyles[styleName];
    return directId && namedId && directId !== namedId;
  });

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
    conflictingRunPairs,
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
    ...(current.emphasisStyleMappings ? { emphasisStyleMappings: current.emphasisStyleMappings } : {}),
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
    ...(current.emphasisStyleMappings ? { emphasisStyleMappings: current.emphasisStyleMappings } : {}),
    ...(hasRemaining ? { emphasisOverrides: { direct: nextDirect, characterStyles: nextCharStyles } } : {}),
  };
  return {
    ...articleMappings,
    [articleId]: nextEntry,
  };
}
