import {
  type CompiledManuscriptCompositionContract,
  type IdmlStyleRecord,
  type IssuePlanArticleItem,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisRequirements,
  type ArticleStyleGroupSummary,
  COMPOSER_BLOCKS_PER_PAGE,
  type ComposerArticleMappings,
  type BlockDirectEmphasisKey,
  type IssueEmphasisPaletteState,
  extractArticleEmphasisRequirements,
  getMappingForStyleGroup,
  resolveArticleEmphasisState,
  summarizeArticleStyleGroups,
  isStyleGroupEmphasisResolvedByPalette,
  type ResolvedArticleEmphasisState,
  type RoleStyleMappingState,
} from '../composerModel.ts';
import { suggestEmphasisStyleMappings } from '../composerEmphasisPalette.ts';
import { type ArticleReadinessWithCompiled } from './composerTypes.ts';

export function getInitialSelectedArticleIds(
  articles: StructuredArticle[],
  plan: VersionedIssuePlan
): string[] {
  const nonSampleIds = new Set(
    articles.filter((article) => !article.isSampleData).map((article) => article.articleId)
  );
  const planned = plan.articles
    .filter((item) => !item.reviewRequired && nonSampleIds.has(item.articleId))
    .map((item) => item.articleId);
  if (planned.length > 0) return planned;
  return plan.articles
    .map((item) => item.articleId)
    .filter((id) => nonSampleIds.has(id))
    .slice(0, 1);
}

export function needsArticleMappingReseed(
  selectedArticleIds: readonly string[],
  previous: ComposerArticleMappings,
  activeEditableStoryIds: ReadonlySet<string>
): boolean {
  for (const articleId of selectedArticleIds) {
    const entry = previous[articleId];
    if (!entry) return true;
    if (entry.targetStoryId && !activeEditableStoryIds.has(entry.targetStoryId)) {
      return true;
    }
  }
  return false;
}

export function applyArticleStoryUpdate(
  previous: ComposerArticleMappings,
  articleId: string,
  targetStoryId: string,
  planByArticleId: ReadonlyMap<string, IssuePlanArticleItem>
): ComposerArticleMappings {
  const planStoryId = planByArticleId.get(articleId)?.targetStoryId ?? '';
  const current = previous[articleId];
  return {
    ...previous,
    [articleId]: {
      targetStoryId,
      seededFromPlan: Boolean(targetStoryId && targetStoryId === planStoryId && current?.seededFromPlan),
      roleStyles: current?.roleStyles ?? {},
      ...(current?.emphasisOverrides ? { emphasisOverrides: current.emphasisOverrides } : {}),
      ...(current?.emphasisStyleMappings ? { emphasisStyleMappings: current.emphasisStyleMappings } : {}),
    },
  };
}

export function applyRoleStyleUpdate(
  previous: ComposerArticleMappings,
  articleId: string,
  role: string,
  field: 'paragraphStyleId' | 'characterStyleId',
  value: string
): ComposerArticleMappings {
  const current = previous[articleId] ?? {
    targetStoryId: '',
    seededFromPlan: false,
    roleStyles: {},
  };
  const currentRole = current.roleStyles[role] ?? {
    paragraphStyleId: null,
    characterStyleId: null,
  };
  return {
    ...previous,
    [articleId]: {
      ...current,
      roleStyles: {
        ...current.roleStyles,
        [role]: {
          ...currentRole,
          [field]: value || null,
        },
      },
    },
  };
}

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

/** A shared default takes precedence over a role fallback in the compiled manuscript. */
function collectSharedEmphasisGuards(input: SharedEmphasisInputs) {
  const selected = new Set(input.selectedArticleIds);
  const protectedKeys = new Set<BlockDirectEmphasisKey>();
  const combined = new Set<string>();
  let current: ArticleEmphasisRequirements | undefined;
  for (const article of input.articles) {
    const id = article.articleId;
    const mapping = input.articleMappings[id];
    const contract = input.contractFor(article);
    // Selections may change while the shared palette and earlier role choices remain in memory.
    const hasRoleChoice = Object.values(mapping?.roleStyles ?? {}).some((entry) => entry.characterStyleId);
    if (!selected.has(id) && !contract && !hasRoleChoice) continue;
    if (!contract || contract.articleId !== id || contract.docxFileId !== article.sourceFileId ||
        contract.docxSha256 !== article.sourceSha256) return null;
    const groups = summarizeArticleStyleGroups(article.segments);
    const requirements = extractArticleEmphasisRequirements(article.segments, contract, groups);
    if (id === input.currentArticleId && selected.has(id)) current = requirements;
    for (const group of groups) {
      if (!getMappingForStyleGroup(mapping, group)?.characterStyleId) continue;
      for (const key of requirements.directKeysByStyleGroup[group.groupKey] ?? group.distinctEmphasisKeys) {
        protectedKeys.add(key);
      }
    }
    for (const key of requirements.combinedRunKeys) combined.add(key);
  }
  return current && { current, protectedKeys, combined };
}

export function createSharedEmphasisAction(input: SharedEmphasisInputs) {
  const guards = collectSharedEmphasisGuards(input);
  if (!guards || !input.currentArticleId) return null;
  const { current, protectedKeys, combined } = guards;
  const mapping = input.articleMappings[input.currentArticleId];
  const resolved = resolveArticleEmphasisState({
    requirements: current,
    issuePalette: input.palette,
    articleOverrides: mapping?.emphasisOverrides,
    legacyArticleEmphasis: mapping?.emphasisStyleMappings,
  });
  const direct = current.directEmphasisKeys.filter((key) => resolved.direct[key]?.source === 'unmapped');
  const named = current.characterStyles.filter((name) => resolved.characterStyles[name]?.source === 'unmapped');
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

export function toggleExpandedArticleLimit(
  previous: Record<string, number>,
  articleId: string
): Record<string, number> {
  if (previous[articleId]) {
    const next = { ...previous };
    delete next[articleId];
    return next;
  }
  return {
    ...previous,
    [articleId]: COMPOSER_BLOCKS_PER_PAGE,
  };
}

export function incrementExpandedArticleLimit(
  previous: Record<string, number>,
  articleId: string
): Record<string, number> {
  return {
    ...previous,
    [articleId]: (previous[articleId] ?? COMPOSER_BLOCKS_PER_PAGE) + COMPOSER_BLOCKS_PER_PAGE,
  };
}

export function formatArticleReadinessLabel(item: ArticleReadinessWithCompiled): string {
  if (item.ready) return 'Eşleme hazır';
  if (item.lossReportUnsupported) return 'Desteklenmeyen DOCX yapısı';
  if (!item.compiledEntry) return 'Kayıp raporu bekleniyor';
  if (item.blockedCount > 0) return `${item.blockedCount} engelli blok`;
  if (item.resolvedEmphasis.conflictingRunPairs.length > 0) return 'Çakışan vurgu eşlemeleri';
  if (item.missingRolesCount > 0 && item.missingEmphasisCount > 0) {
    return `${item.missingRolesCount} eksik rol · ${item.missingEmphasisCount} eksik vurgu`;
  }
  if (item.missingEmphasisCount > 0) return `${item.missingEmphasisCount} eksik vurgu eşlemesi`;
  return `${item.missingRolesCount} eksik rol eşlemesi`;
}

export function formatStyleGroupSummaryText(input: {
  styleGroup: ArticleStyleGroupSummary;
  mapped: RoleStyleMappingState | undefined;
  emphasisRequirements: ArticleEmphasisRequirements;
  resolvedEmphasis: ResolvedArticleEmphasisState;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
}): string {
  const { styleGroup, mapped, emphasisRequirements, resolvedEmphasis, stylesById } = input;
  const paragraphStyle = mapped?.paragraphStyleId ? stylesById.get(mapped.paragraphStyleId) : undefined;
  const characterStyle = mapped?.characterStyleId ? stylesById.get(mapped.characterStyleId) : undefined;
  const paragraphName = paragraphStyle?.name ?? 'atanmadı';
  const resolvedByPalette = isStyleGroupEmphasisResolvedByPalette(
    styleGroup,
    emphasisRequirements,
    resolvedEmphasis
  );

  if (styleGroup.hasAmbiguousDirectEmphasis) {
    return resolvedByPalette
      ? `${paragraphName} · vurgu paleti (${styleGroup.distinctEmphasisKeys.join(', ')})`
      : `${paragraphName} · desteklenmeyen karışık vurgu (${styleGroup.distinctEmphasisKeys.join(', ')})`;
  }
  if (emphasisRequirements.hasPartialInlineFormatting && styleGroup.needsCharacterStyle) {
    return `${paragraphName} · vurgu paleti`;
  }
  if (styleGroup.mixedCharacterStyleBlocks) {
    const plainCount = styleGroup.blockCount - styleGroup.characterStyleBlockCount;
    const emphasisName = characterStyle?.name ?? (resolvedByPalette ? 'vurgu paleti' : 'atanmadı');
    return `${paragraphName} (düz ${plainCount} · vurgulu ${styleGroup.characterStyleBlockCount}: + ${emphasisName})`;
  }
  if (styleGroup.needsCharacterStyle) {
    const emphasisName = characterStyle?.name ?? (resolvedByPalette ? 'vurgu paleti' : 'atanmadı');
    return `${paragraphName} + ${emphasisName}`;
  }
  return paragraphName;
}
