import {
  CompiledManuscriptBlock,
  CompiledManuscriptRunFormatting,
  CompositionEmphasisStyleMappings,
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

export const COMPOSER_BLOCKS_PER_PAGE = 50;

export interface RoleStyleMappingState {
  paragraphStyleId: string | null;
  characterStyleId: string | null;
}

export interface ArticleComposerMappingState {
  targetStoryId: string;
  seededFromPlan: boolean;
  roleStyles: Record<string, RoleStyleMappingState>;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
}

export type ComposerArticleMappings = Record<string, ArticleComposerMappingState>;

export interface ArticleRoleSummary {
  role: ContentSegment['role'];
  blockCount: number;
  blockedCount: number;
  needsCharacterStyle: boolean;
}

export type BlockDirectEmphasisKey =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'boldItalic'
  | 'boldUnderline'
  | 'italicUnderline'
  | 'boldItalicUnderline';

export const BLOCK_DIRECT_EMPHASIS_KEYS: readonly BlockDirectEmphasisKey[] = [
  'bold',
  'italic',
  'underline',
  'boldItalic',
  'boldUnderline',
  'italicUnderline',
  'boldItalicUnderline',
] as const;

const EMPHASIS_KEY_LABELS_TR: Record<BlockDirectEmphasisKey, string> = {
  bold: 'Kalın',
  italic: 'İtalik',
  underline: 'Altı çizili',
  boldItalic: 'Kalın İtalik',
  boldUnderline: 'Kalın Altı çizili',
  italicUnderline: 'İtalik Altı çizili',
  boldItalicUnderline: 'Kalın İtalik Altı çizili',
};

export function formatEmphasisKeyLabel(key: BlockDirectEmphasisKey): string {
  return `${EMPHASIS_KEY_LABELS_TR[key]} (${key})`;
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
  observedEmphasisKeys: BlockDirectEmphasisKey[];
  observedCharacterStyleNames: string[];
  targetStoryId: string;
  seededFromPlan: boolean;
  ready: boolean;
  blockedCount: number;
  missingRolesCount: number;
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
 * Resolves the applied paragraph and character style for a single block.
 * Character styles apply ONLY to blocks that actually carry direct emphasis;
 * plain sibling blocks in the same `(role, sourceStyleName)` group inherit
 * only the paragraph style.
 */
export function resolveBlockStyleMapping(
  block: ContentSegment,
  groupMapping: RoleStyleMappingState | undefined,
  emphasisStyleMappings?: CompositionEmphasisStyleMappings
): RoleStyleMappingState {
  const emphasisKey = getBlockDirectEmphasisKey(block);
  const emphasisMapped = emphasisKey ? emphasisStyleMappings?.[emphasisKey] ?? null : null;
  return {
    paragraphStyleId: groupMapping?.paragraphStyleId ?? null,
    characterStyleId: emphasisKey !== null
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
 * `characterStyle` identifiers per style group.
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
        compiledBlock.runs.map(
          (run) =>
            `${run.formatting.bold ? 1 : 0}:${run.formatting.italic ? 1 : 0}:${run.formatting.underline ? 1 : 0}:${run.formatting.characterStyle ?? ''}`
        )
      );
      const blockHasPartialRuns = signatures.size > 1 || block.inlineFormatting.isPartialRunFormatting;
      if (blockHasPartialRuns) {
        summary.hasPartialInlineFormatting = true;
      }

      for (const run of compiledBlock.runs) {
        if (run.formatting.characterStyle !== null && run.formatting.characterStyle.length > 0) {
          blockHasEmphasisOrCharStyle = true;
          if (!summary.distinctCharacterStyleNames.includes(run.formatting.characterStyle)) {
            summary.distinctCharacterStyleNames.push(run.formatting.characterStyle);
          }
          continue;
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
      if (block.inlineFormatting.isPartialRunFormatting) {
        summary.hasPartialInlineFormatting = true;
      }
      const emphasisKey = getBlockDirectEmphasisKey(block);
      if (emphasisKey !== null) {
        blockHasEmphasisOrCharStyle = true;
        if (!summary.distinctEmphasisKeys.includes(emphasisKey)) {
          summary.distinctEmphasisKeys.push(emphasisKey);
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

const EMPHASIS_FLAG_MAP: Record<BlockDirectEmphasisKey, { bold: boolean; italic: boolean; underline: boolean }> = {
  bold: { bold: true, italic: false, underline: false },
  italic: { bold: false, italic: true, underline: false },
  underline: { bold: false, italic: false, underline: true },
  boldItalic: { bold: true, italic: true, underline: false },
  boldUnderline: { bold: true, italic: false, underline: true },
  italicUnderline: { bold: false, italic: true, underline: true },
  boldItalicUnderline: { bold: true, italic: true, underline: true },
};

const BOLD_TOKENS = new Set(['bold', 'kalın', 'kalin', 'koyu', 'strong', 'güçlü', 'guclu']);
const ITALIC_TOKENS = new Set([
  'italic',
  'ıtalic',
  'ıtalıc',
  'italik',
  'ıtalık',
  'ıtalik',
  'italık',
  'eğik',
  'egik',
  'oblique',
]);
const UNDERLINE_TOKENS = new Set([
  'underline',
  'underlıne',
  'underlined',
  'underlıned',
  'çizili',
  'cizili',
  'altıçizili',
  'alticizili',
]);

const EXACT_EMPHASIS_NAMES: Record<BlockDirectEmphasisKey, ReadonlySet<string>> = {
  bold: new Set(['bold', 'kalın', 'kalin', 'koyu', 'strong']),
  italic: new Set(['italic', 'ıtalic', 'ıtalıc', 'italik', 'ıtalık', 'ıtalik', 'italık', 'eğik', 'egik']),
  underline: new Set(['underline', 'underlıne', 'altı çizili', 'alti cizili', 'altıçizili', 'alticizili']),
  boldItalic: new Set([
    'bold italic',
    'bold ıtalic',
    'bold ıtalıc',
    'kalın italik',
    'kalin italik',
    'kalın ıtalik',
    'kalın eğik',
  ]),
  boldUnderline: new Set([
    'bold underline',
    'bold underlıne',
    'kalın altı çizili',
    'kalin alti cizili',
  ]),
  italicUnderline: new Set([
    'italic underline',
    'ıtalic underline',
    'ıtalıc underlıne',
    'italik altı çizili',
    'italik alti cizili',
  ]),
  boldItalicUnderline: new Set([
    'bold italic underline',
    'bold ıtalic underline',
    'bold ıtalıc underlıne',
    'kalın italik altı çizili',
    'kalin italik alti cizili',
  ]),
};

function normalizeTrStyleName(value: string): string {
  return value
    .normalize('NFC')
    .replace(/([\p{Ll}\p{Nd}])([\p{Lu}])/gu, '$1 $2')
    .toLocaleLowerCase('tr-TR')
    .replace(/[_/\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyStyleNameEmphasis(normalizedName: string): {
  bold: boolean;
  italic: boolean;
  underline: boolean;
} {
  const tokens = normalizedName.split(' ').filter(Boolean);
  let bold = false;
  let italic = false;
  let underline = false;
  for (const token of tokens) {
    if (BOLD_TOKENS.has(token)) bold = true;
    if (ITALIC_TOKENS.has(token)) italic = true;
    if (UNDERLINE_TOKENS.has(token)) underline = true;
  }
  return { bold, italic, underline };
}

/**
 * Pure, deterministic helper that suggests IDML character styles for observed
 * direct emphasis keys and named DOCX character styles using explicit
 * `toLocaleLowerCase('tr-TR')` normalization. Existing non-empty user
 * selections in `existing` are always preserved and never overwritten.
 */
export function suggestEmphasisStyleMappings(input: {
  observedEmphasisKeys: readonly BlockDirectEmphasisKey[];
  observedCharacterStyleNames?: readonly string[];
  characterStyles: readonly Pick<IdmlStyleRecord, 'styleId' | 'name'>[];
  existing?: CompositionEmphasisStyleMappings;
}): CompositionEmphasisStyleMappings {
  const { observedEmphasisKeys, observedCharacterStyleNames = [], characterStyles, existing } = input;
  const next: CompositionEmphasisStyleMappings = {};

  // Preserve all existing non-empty direct emphasis selections.
  for (const key of BLOCK_DIRECT_EMPHASIS_KEYS) {
    const current = existing?.[key];
    if (typeof current === 'string' && current.length > 0) {
      next[key] = current;
    }
  }

  const nextCharacterStyles: Record<string, string> = {};
  if (existing?.characterStyles) {
    for (const [name, styleId] of Object.entries(existing.characterStyles)) {
      if (name.length > 0 && typeof styleId === 'string' && styleId.length > 0) {
        nextCharacterStyles[name] = styleId;
      }
    }
  }

  const normalizedCandidates = characterStyles.map((style) => {
    const normalizedName = normalizeTrStyleName(style.name);
    const idSuffix = style.styleId.includes('/')
      ? style.styleId.slice(style.styleId.lastIndexOf('/') + 1)
      : style.styleId;
    const normalizedIdSuffix = normalizeTrStyleName(idSuffix);
    return {
      style,
      normalizedName,
      normalizedIdSuffix,
      flags: classifyStyleNameEmphasis(normalizedName),
    };
  });

  for (const key of observedEmphasisKeys) {
    if (next[key]) continue;
    const want = EMPHASIS_FLAG_MAP[key];
    const exactSet = EXACT_EMPHASIS_NAMES[key];

    let bestStyleId: string | null = null;
    let bestScore = 0;

    for (const candidate of normalizedCandidates) {
      if (
        candidate.flags.bold !== want.bold ||
        candidate.flags.italic !== want.italic ||
        candidate.flags.underline !== want.underline
      ) {
        continue;
      }
      const score = exactSet.has(candidate.normalizedName) ? 2 : 1;
      if (score > bestScore) {
        bestScore = score;
        bestStyleId = candidate.style.styleId;
        if (score === 2) break;
      }
    }

    if (bestStyleId) {
      next[key] = bestStyleId;
    }
  }

  for (const docxStyleName of observedCharacterStyleNames) {
    if (!docxStyleName || nextCharacterStyles[docxStyleName]) continue;
    const targetNormalized = normalizeTrStyleName(docxStyleName);
    if (!targetNormalized) continue;

    const exactNameMatch = normalizedCandidates.find(
      (candidate) => candidate.normalizedName === targetNormalized
    );
    if (exactNameMatch) {
      nextCharacterStyles[docxStyleName] = exactNameMatch.style.styleId;
      continue;
    }

    const exactIdMatch = normalizedCandidates.find(
      (candidate) => candidate.normalizedIdSuffix === targetNormalized
    );
    if (exactIdMatch) {
      nextCharacterStyles[docxStyleName] = exactIdMatch.style.styleId;
    }
  }

  if (Object.keys(nextCharacterStyles).length > 0) {
    next.characterStyles = nextCharacterStyles;
  }

  return next;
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
  articleMappings: ComposerArticleMappings;
  activeEditableStoryIds: ReadonlySet<string>;
}): ArticleReadinessSummary[] {
  const {
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    articleMappings,
    activeEditableStoryIds,
  } = input;

  return selectedArticles.map((article) => {
    const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
    const roleSummaries = roleSummariesByArticleId.get(article.articleId) ?? [];
    const styleGroups =
      styleGroupsByArticleId?.get(article.articleId) ?? summarizeArticleStyleGroups(blocks);
    const mapping = articleMappings[article.articleId];
    const rawTargetStoryId = mapping?.targetStoryId ?? '';
    const targetStoryId = activeEditableStoryIds.has(rawTargetStoryId) ? rawTargetStoryId : '';

    let blockedCount = 0;
    let missingRolesCount = 0;
    let ambiguousEmphasisGroupsCount = 0;
    const observedEmphasisKeys: BlockDirectEmphasisKey[] = [];
    const observedCharacterStyleNames: string[] = [];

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

      const groupMapping = getMappingForStyleGroup(mapping, styleGroup);
      const hasParagraphStyle = Boolean(groupMapping?.paragraphStyleId);

      const hasAllNamedCharacterStyles = styleGroup.distinctCharacterStyleNames.every((name) =>
        Boolean(mapping?.emphasisStyleMappings?.characterStyles?.[name])
      );
      const hasAllDirectEmphasisKeys = styleGroup.distinctEmphasisKeys.every((key) =>
        Boolean(mapping?.emphasisStyleMappings?.[key])
      );

      if (styleGroup.hasAmbiguousDirectEmphasis && !hasAllDirectEmphasisKeys) {
        ambiguousEmphasisGroupsCount += 1;
      }

      let hasCharacterStyle = true;
      if (styleGroup.requiresEmphasisMappings) {
        hasCharacterStyle = hasAllDirectEmphasisKeys && hasAllNamedCharacterStyles;
      } else if (styleGroup.needsCharacterStyle) {
        const onlyKey = styleGroup.distinctEmphasisKeys[0];
        hasCharacterStyle =
          Boolean(groupMapping?.characterStyleId) ||
          Boolean(onlyKey && mapping?.emphasisStyleMappings?.[onlyKey]);
      }

      if (!hasParagraphStyle || !hasCharacterStyle) {
        missingRolesCount += 1;
      }
    }

    const ready =
      blocks.length > 0 &&
      blockedCount === 0 &&
      ambiguousEmphasisGroupsCount === 0 &&
      Boolean(targetStoryId) &&
      styleGroups.length > 0 &&
      missingRolesCount === 0;

    return {
      article,
      blocks,
      roleSummaries,
      styleGroups,
      observedEmphasisKeys,
      observedCharacterStyleNames,
      targetStoryId,
      seededFromPlan: Boolean(mapping?.seededFromPlan && targetStoryId),
      ready,
      blockedCount,
      missingRolesCount,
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
    articles: articleReadiness.map(({ article, blocks, styleGroups, targetStoryId }) => {
      const articleMapping = articleMappings[article.articleId];
      const lossReportDigest = lossReportDigestsByArticleId?.get(article.articleId);

      const observedEmphasisSet = new Set<BlockDirectEmphasisKey>();
      const observedCharStyleSet = new Set<string>();
      for (const styleGroup of styleGroups) {
        for (const key of styleGroup.distinctEmphasisKeys) {
          observedEmphasisSet.add(key);
        }
        for (const styleName of styleGroup.distinctCharacterStyleNames) {
          observedCharStyleSet.add(styleName);
        }
      }

      const rawEmphasis = articleMapping?.emphasisStyleMappings;
      const sanitizedEmphasis: CompositionEmphasisStyleMappings = {};
      if (rawEmphasis) {
        for (const key of BLOCK_DIRECT_EMPHASIS_KEYS) {
          const val = rawEmphasis[key];
          if (observedEmphasisSet.has(key) && typeof val === 'string' && val.length > 0) {
            sanitizedEmphasis[key] = val;
          }
        }
        if (rawEmphasis.characterStyles) {
          const filteredCharStyles: Record<string, string> = {};
          for (const [name, styleId] of Object.entries(rawEmphasis.characterStyles)) {
            if (observedCharStyleSet.has(name) && typeof styleId === 'string' && styleId.length > 0) {
              filteredCharStyles[name] = styleId;
            }
          }
          if (Object.keys(filteredCharStyles).length > 0) {
            sanitizedEmphasis.characterStyles = filteredCharStyles;
          }
        }
      }
      const hasSanitizedEmphasis =
        BLOCK_DIRECT_EMPHASIS_KEYS.some((key) => Boolean(sanitizedEmphasis[key])) ||
        Boolean(sanitizedEmphasis.characterStyles && Object.keys(sanitizedEmphasis.characterStyles).length > 0);

      const roleStyleMappings = styleGroups.map((styleGroup) => {
        if (styleGroup.hasAmbiguousDirectEmphasis) {
          const missingEmphasis = styleGroup.distinctEmphasisKeys.some((key) => !sanitizedEmphasis[key]);
          if (missingEmphasis) {
            throw new Error(
              `COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${article.articleId}:${styleGroup.role}`
            );
          }
        }
        if (styleGroup.hasPartialInlineFormatting) {
          const missingPartialEmphasis = styleGroup.distinctEmphasisKeys.some((key) => !sanitizedEmphasis[key]);
          if (missingPartialEmphasis) {
            throw new Error(
              `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}:${styleGroup.role}`
            );
          }
        }
        for (const charStyleName of styleGroup.distinctCharacterStyleNames) {
          if (!sanitizedEmphasis.characterStyles?.[charStyleName]) {
            throw new Error(
              `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}:${styleGroup.role}`
            );
          }
        }

        const mapped = getMappingForStyleGroup(articleMapping, styleGroup);
        const characterStyleId =
          styleGroup.needsCharacterStyle && !styleGroup.requiresEmphasisMappings
            ? mapped?.characterStyleId ?? null
            : null;
        if (
          styleGroup.needsCharacterStyle &&
          !styleGroup.requiresEmphasisMappings &&
          !characterStyleId
        ) {
          const onlyKey = styleGroup.distinctEmphasisKeys[0];
          if (!onlyKey || !sanitizedEmphasis[onlyKey]) {
            throw new Error(
              `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}:${styleGroup.role}`
            );
          }
        }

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
        ...(hasSanitizedEmphasis ? { emphasisStyleMappings: sanitizedEmphasis } : {}),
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
