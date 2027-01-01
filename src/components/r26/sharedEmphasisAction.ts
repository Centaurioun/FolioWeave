import type {
  CompiledManuscriptCompositionContract, IdmlStyleRecord, StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisRequirements, type ComposerArticleMappings, type BlockDirectEmphasisKey,
  type IssueEmphasisPaletteState, extractArticleEmphasisRequirements, getMappingForStyleGroup,
  resolveArticleEmphasisState, summarizeArticleStyleGroups,
} from '../composerModel.ts';
import { suggestEmphasisStyleMappings } from '../composerStyleSuggestions.ts';

interface SharedEmphasisInputs {
  currentArticleId: string | undefined;
  articles: readonly StructuredArticle[];
  selectedArticleIds: readonly string[];
  contractFor: (article: StructuredArticle) => CompiledManuscriptCompositionContract | null;
  articleMappings: ComposerArticleMappings;
  characterStyles: readonly IdmlStyleRecord[];
  palette: IssueEmphasisPaletteState;
  setPalette: (update: (previous: IssueEmphasisPaletteState) => IssueEmphasisPaletteState) => void;
}

function readArticleEmphasis(input: SharedEmphasisInputs, article: StructuredArticle, selected: ReadonlySet<string>) {
  const id = article.articleId;
  const mapping = input.articleMappings[id];
  const contract = input.contractFor(article);
  const retained = Object.values(mapping?.roleStyles ?? {}).some(entry => entry.characterStyleId);
  if (!selected.has(id) && !contract && !retained) return undefined;
  if (!matchesArticle(contract, article)) return null;
  const groups = summarizeArticleStyleGroups(article.segments);
  const requirements = extractArticleEmphasisRequirements(article.segments, contract, groups);
  return { id, mapping, groups, requirements };
}

function matchesArticle(contract: CompiledManuscriptCompositionContract | null, article: StructuredArticle) {
  return contract !== null && contract.articleId === article.articleId &&
    contract.docxFileId === article.sourceFileId && contract.docxSha256 === article.sourceSha256;
}

function protectRoleOverrides(
  { groups, mapping, requirements }: NonNullable<ReturnType<typeof readArticleEmphasis>>,
  protectedKeys: Set<BlockDirectEmphasisKey>,
) {
  for (const group of groups) {
    if (!getMappingForStyleGroup(mapping, group)?.characterStyleId) continue;
    for (const key of requirements.directKeysByStyleGroup[group.groupKey] ?? group.distinctEmphasisKeys) {
      protectedKeys.add(key);
    }
  }
}

/** A shared default takes precedence over a role fallback in the compiled manuscript. */
function collectSharedEmphasisGuards(input: SharedEmphasisInputs) {
  const selected = new Set(input.selectedArticleIds);
  const protectedKeys = new Set<BlockDirectEmphasisKey>();
  const combined = new Set<string>();
  let current: ArticleEmphasisRequirements | undefined;
  for (const article of input.articles) {
    const item = readArticleEmphasis(input, article, selected);
    if (item === null) return null;
    if (!item) continue;
    const { id, requirements } = item;
    if (id === input.currentArticleId && selected.has(id)) current = requirements;
    protectRoleOverrides(item, protectedKeys);
    for (const key of requirements.combinedRunKeys) combined.add(key);
  }
  return current && { current, protectedKeys, combined };
}

function unmappedEmphasis(input: SharedEmphasisInputs, id: string, current: ArticleEmphasisRequirements) {
  const mapping = input.articleMappings[id];
  const resolved = resolveArticleEmphasisState({
    requirements: current,
    issuePalette: input.palette,
    articleOverrides: mapping?.emphasisOverrides,
    legacyArticleEmphasis: mapping?.emphasisStyleMappings,
  });
  const direct = current.directEmphasisKeys.filter((key) => resolved.direct[key]?.source === 'unmapped');
  const named = current.characterStyles.filter((name) => resolved.characterStyles[name]?.source === 'unmapped');
  return { direct, named };
}

export function createSharedEmphasisAction(input: SharedEmphasisInputs) {
  const guards = collectSharedEmphasisGuards(input);
  if (!guards || !input.currentArticleId) return null;
  const { current, protectedKeys, combined } = guards;
  const { direct, named } = unmappedEmphasis(input, input.currentArticleId, current);
  const suggestions = suggestEmphasisStyleMappings({
    requirements: {
      directEmphasisKeys: direct.filter((key) => !protectedKeys.has(key)),
      characterStyles: named,
      combinedRunKeys: combined,
    },
    characterStyles: input.characterStyles,
    existing: input.palette,
  });
  const count = Object.keys(suggestions.basis).length;
  return {
    ...suggestions,
    count,
    protectedKeys: direct.filter((key) => protectedKeys.has(key)),
    combined: [...direct.map((key) => `direct:${key}`), ...named.map((name) => `character:${name}`)]
      .filter((key) => combined.has(key)),
    apply: () => {
      if (!count) return null;
      const next = {
        direct: { ...input.palette.direct, ...suggestions.direct },
        characterStyles: { ...input.palette.characterStyles, ...suggestions.characterStyles },
      };
      // Only the exact palette reviewed by the user may be updated.
      input.setPalette((previous) => previous === input.palette ? next : previous);
      return next;
    },
  };
}

export type SharedEmphasisAction = ReturnType<typeof createSharedEmphasisAction>;
