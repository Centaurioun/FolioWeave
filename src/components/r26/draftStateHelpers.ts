import {
  type IdmlStyleRecord,
  type IssuePlanArticleItem,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisRequirements,
  type ArticleStyleGroupSummary,
  type BlockDirectEmphasisKey,
  COMPOSER_BLOCKS_PER_PAGE,
  type ComposerArticleMappings,
  isStyleGroupEmphasisResolvedByPalette,
  type ResolvedArticleEmphasisState,
  type RoleStyleMappingState,
} from '../composerModel.ts';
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
  value: string,
  syncEmphasisKey?: BlockDirectEmphasisKey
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
  let nextEmphasis = current.emphasisStyleMappings;
  if (field === 'characterStyleId' && syncEmphasisKey && current.emphasisStyleMappings?.[syncEmphasisKey]) {
    nextEmphasis = { ...current.emphasisStyleMappings };
    if (value) {
      nextEmphasis[syncEmphasisKey] = value;
    } else {
      delete nextEmphasis[syncEmphasisKey];
    }
  }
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
      ...(nextEmphasis ? { emphasisStyleMappings: nextEmphasis } : {}),
    },
  };
}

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
