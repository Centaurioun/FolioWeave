import {
  type CompiledManuscriptRunFormatting,
  type CompositionEmphasisStyleMappings,
  type ContentSegment,
  type IdmlStyleRecord,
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

export const BLOCK_DIRECT_EMPHASIS_KEYS: readonly BlockDirectEmphasisKey[] = DIRECT_EMPHASIS_KEYS;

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

export function formatEmphasisKeyLabel(key: BlockDirectEmphasisKey): string {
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

export function compiledRunFormattingSignature(formatting: CompiledManuscriptRunFormatting): string {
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
  existing?: ArticleEmphasisStyleMappingState | CompositionEmphasisStyleMappings;
}): CompositionEmphasisStyleMappings {
  const { observedEmphasisKeys, observedCharacterStyleNames = [], characterStyles, existing } = input;
  const next: CompositionEmphasisStyleMappings = {};

  // Preserve all existing non-empty direct emphasis selections.
  for (const key of DIRECT_EMPHASIS_KEYS) {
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

export function updateArticleEmphasisStyleMapping<
  T extends {
    targetStoryId: string;
    seededFromPlan: boolean;
    roleStyles: Record<string, { paragraphStyleId: string | null; characterStyleId: string | null }>;
    emphasisStyleMappings?: ArticleEmphasisStyleMappingState;
  },
>(
  previous: Record<string, T>,
  articleId: string,
  emphasisKey: BlockDirectEmphasisKey,
  value: string
): Record<string, T> {
  const current =
    previous[articleId] ??
    ({
      targetStoryId: '',
      seededFromPlan: false,
      roleStyles: {},
    } as T);
  const nextEmphasis = { ...(current.emphasisStyleMappings ?? {}) };
  if (value) {
    nextEmphasis[emphasisKey] = value;
  } else {
    delete nextEmphasis[emphasisKey];
  }
  return {
    ...previous,
    [articleId]: {
      ...current,
      emphasisStyleMappings: nextEmphasis,
    },
  };
}

export function updateArticleNamedCharacterStyleMapping<
  T extends {
    targetStoryId: string;
    seededFromPlan: boolean;
    roleStyles: Record<string, { paragraphStyleId: string | null; characterStyleId: string | null }>;
    emphasisStyleMappings?: ArticleEmphasisStyleMappingState;
  },
>(
  previous: Record<string, T>,
  articleId: string,
  docxStyleName: string,
  value: string
): Record<string, T> {
  const current =
    previous[articleId] ??
    ({
      targetStoryId: '',
      seededFromPlan: false,
      roleStyles: {},
    } as T);
  const nextCharStyles = { ...(current.emphasisStyleMappings?.characterStyles ?? {}) };
  if (value) {
    nextCharStyles[docxStyleName] = value;
  } else {
    delete nextCharStyles[docxStyleName];
  }
  const nextEmphasis = { ...(current.emphasisStyleMappings ?? {}) };
  if (Object.keys(nextCharStyles).length > 0) {
    nextEmphasis.characterStyles = nextCharStyles;
  } else {
    delete nextEmphasis.characterStyles;
  }
  return {
    ...previous,
    [articleId]: {
      ...current,
      emphasisStyleMappings: nextEmphasis,
    },
  };
}

export function applyArticleEmphasisSuggestionsToMappings<
  T extends {
    targetStoryId: string;
    seededFromPlan: boolean;
    roleStyles: Record<string, { paragraphStyleId: string | null; characterStyleId: string | null }>;
    emphasisStyleMappings?: ArticleEmphasisStyleMappingState;
  },
>(input: {
  previous: Record<string, T>;
  articleId: string;
  groups: ReadonlyArray<{
    distinctEmphasisKeys: readonly BlockDirectEmphasisKey[];
    distinctCharacterStyleNames: readonly string[];
  }>;
  characterStyles: readonly Pick<IdmlStyleRecord, 'styleId' | 'name'>[];
}): Record<string, T> {
  const { previous, articleId, groups, characterStyles } = input;
  const observedEmphasisKeys: BlockDirectEmphasisKey[] = [];
  const observedCharacterStyleNames: string[] = [];
  for (const group of groups) {
    for (const key of group.distinctEmphasisKeys) {
      if (!observedEmphasisKeys.includes(key)) observedEmphasisKeys.push(key);
    }
    for (const name of group.distinctCharacterStyleNames) {
      if (!observedCharacterStyleNames.includes(name)) observedCharacterStyleNames.push(name);
    }
  }
  if (observedEmphasisKeys.length === 0 && observedCharacterStyleNames.length === 0) {
    return previous;
  }
  const current =
    previous[articleId] ??
    ({
      targetStoryId: '',
      seededFromPlan: false,
      roleStyles: {},
    } as T);
  const suggested = suggestEmphasisStyleMappings({
    observedEmphasisKeys,
    observedCharacterStyleNames,
    characterStyles,
    existing: current.emphasisStyleMappings,
  });
  return {
    ...previous,
    [articleId]: {
      ...current,
      emphasisStyleMappings: suggested,
    },
  };
}
