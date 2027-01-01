import type { IdmlStyleRecord } from '../../packages/contracts/src/index.ts';
import type {
  ArticleEmphasisRequirements, BlockDirectEmphasisKey, IssueEmphasisPaletteState,
} from './composerEmphasisPalette.ts';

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

function styleCandidates(styles: Parameters<typeof suggestEmphasisStyleMappings>[0]['characterStyles']) {
  return styles
    .filter((style) => style.kind === undefined || style.kind === 'character')
    .map((style) => ({
      styleId: style.styleId,
      name: normalizeSuggestionName(style.name),
      idSuffix: normalizeSuggestionName(style.styleId.split('/').at(-1) ?? style.styleId),
    }));
}

/** Suggest only unique exact name matches; suggestions never modify the palette themselves. */
export function suggestEmphasisStyleMappings(input: {
  requirements: Pick<ArticleEmphasisRequirements, 'directEmphasisKeys' | 'characterStyles'> &
    Partial<Pick<ArticleEmphasisRequirements, 'combinedRunKeys'>>;
  characterStyles: readonly (Pick<IdmlStyleRecord, 'styleId' | 'name'> & Partial<Pick<IdmlStyleRecord, 'kind'>>)[];
  existing: IssueEmphasisPaletteState;
}): EmphasisStyleSuggestion {
  const suggestion: EmphasisStyleSuggestion = { direct: {}, characterStyles: {}, ambiguous: [], basis: {} };
  const candidates = styleCandidates(input.characterStyles);
  for (const key of input.requirements.directEmphasisKeys) {
    if (input.existing.direct[key] || input.requirements.combinedRunKeys?.has(`direct:${key}`)) continue;
    addExactStyleSuggestion(suggestion, candidates, { kind: 'direct', key }, EXACT_DIRECT_STYLE_NAMES[key]);
  }

  suggestNamedStyles(input, candidates, suggestion);
  return suggestion;
}

function suggestNamedStyles(
  input: Parameters<typeof suggestEmphasisStyleMappings>[0],
  candidates: ReturnType<typeof styleCandidates>,
  suggestion: EmphasisStyleSuggestion,
) {
  for (const sourceName of input.requirements.characterStyles) {
    if (input.existing.characterStyles[sourceName] || input.requirements.combinedRunKeys?.has(`character:${sourceName}`)) continue;
    const target = normalizeSuggestionName(sourceName);
    if (!target) continue;
    addExactStyleSuggestion(suggestion, candidates, { kind: 'character', key: sourceName }, new Set([target]));
  }
}
