import type {
  CompositionProfileCatalogItem,
  CompositionProfileRef,
  ContentSegment,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type {
  ArticleReadinessSummary,
  ComposerArticleMappings,
} from './composerModel.ts';
import { getMappingForStyleGroup } from './composerModel.ts';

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

export type ArticleReadinessWithLossSummary = ArticleReadinessSummary & {
  lossReportSummary?: {
    tableCount: number;
    endnoteCount: number;
    unsupportedBlocks: number;
  } | null;
};

function parsePositivePointSize(value: unknown): number | null {
  if (typeof value !== 'number') return null;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function parseNumericLeading(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'auto') return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function resolveStyleTypographyFromList(
  styles: readonly IdmlStyleRecord[],
  startStyleId: string | null,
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
    styleName ??= style.name;
    pointSize ??= parsePositivePointSize(style.pointSize);
    leadingPt ??= parseNumericLeading(style.leading);
    if (pointSize !== null && leadingPt !== null) break;
    currentId = style.basedOn;
  }
  return { styleName, pointSize, leadingPt };
}

function planMatchesProfileRef(
  planRef: CompositionProfileRef | null | undefined,
  profileRef: CompositionProfileRef,
): boolean {
  if (!planRef) return false;
  return (
    planRef.profileId === profileRef.profileId &&
    planRef.profileVersion === profileRef.profileVersion &&
    planRef.profileContentSha256 === profileRef.profileContentSha256
  );
}

function blockHasEndnote(block: ContentSegment): boolean {
  if (block.role === 'endnote' || block.noteKind === 'endnote') return true;
  if (block.inlineFormatting.hasEndnoteRefs) return true;
  return (block.referencedEndnoteIds?.length ?? 0) > 0;
}

function articleHasTable(item: ArticleReadinessWithLossSummary): boolean {
  if ((item.lossReportSummary?.tableCount ?? 0) > 0) return true;
  if (item.article.lossAccounting.tablesDetected > 0) return true;
  return item.blocks.some((block) => block.role === 'table');
}

function articleHasEndnote(item: ArticleReadinessWithLossSummary): boolean {
  if ((item.lossReportSummary?.endnoteCount ?? 0) > 0) return true;
  if ((item.article.lossAccounting.endnotesDetected ?? 0) > 0) return true;
  if ((item.article.lossAccounting.unlinkedEndnotesCount ?? 0) > 0) return true;
  return item.blocks.some(blockHasEndnote);
}

function collectArticleDocxIssues(item: ArticleReadinessWithLossSummary): OverflowPreflightIssue[] {
  const issues: OverflowPreflightIssue[] = [];
  const hasTable = articleHasTable(item);
  const hasEndnote = articleHasEndnote(item);
  const { articleId, title } = item.article;

  if (hasTable) {
    issues.push({
      code: 'UNSUPPORTED_DOCX_TABLE',
      articleId,
      messageTr: `"${title}" DOCX kaynağında tablo tespit edildi. Taşma güvenli oluşturucu tabloları reddeder; bu makale için existing-story-v1 veya yerel Adobe InDesign doğrulaması gerekir.`,
    });
  }
  if (hasEndnote) {
    issues.push({
      code: 'UNSUPPORTED_DOCX_ENDNOTE',
      articleId,
      messageTr: `"${title}" DOCX kaynağında sonnot (endnote) tespit edildi. Taşma güvenli oluşturucu sonnotları reddeder; bu makale için existing-story-v1 veya yerel Adobe InDesign doğrulaması gerekir.`,
    });
  }
  const hasOtherUnsupported = !hasTable && !hasEndnote && (item.lossReportSummary?.unsupportedBlocks ?? 0) > 0;
  if (hasOtherUnsupported) {
    issues.push({
      code: 'UNSUPPORTED_DOCX_CONSTRUCT',
      articleId,
      messageTr: `"${title}" desteklenmeyen DOCX blokları içeriyor; taşma güvenli oluşturucu sessiz içerik kaybını önlemek için bu makaleyi reddeder.`,
    });
  }
  return issues;
}

function resolveStoryDocumentFrames(
  textFrames: readonly IdmlTextFrameRecord[],
  targetStoryId: string,
): IdmlTextFrameRecord[] {
  if (!targetStoryId) return [];
  return textFrames.filter(
    (frame) =>
      frame.parentStoryId === targetStoryId &&
      frame.isVisible &&
      frame.spreadType === 'document-spread',
  );
}

function resolveColumnGutterPreview(
  columnCount: number,
  lastFrame: IdmlTextFrameRecord | undefined,
  fallbackWarnings: string[],
): number {
  if (columnCount <= 1) return 0;
  const rawGutter = lastFrame?.columnGutterPt;
  if (typeof rawGutter === 'number' && Number.isFinite(rawGutter)) {
    return rawGutter;
  }
  fallbackWarnings.push('Çok sütunlu çerçevede TextColumnGutter bulunamadı; varsayılan 12pt kullanılacak.');
  return 12;
}

function buildFixedV1TypographyPreview(
  item: ArticleReadinessWithLossSummary,
  frameCount: number,
  columnCount: number,
): OverflowTypographyPreview {
  return {
    articleId: item.article.articleId,
    articleTitle: item.article.title,
    bodyStyleName: null,
    fontSizePt: 10,
    leadingPt: 14,
    fontSizeFromIdml: false,
    leadingFromIdml: false,
    frameCount,
    columnCount,
    columnGutterPt: 0,
    fallbackWarnings: [],
  };
}

function buildArticleTypographyPreview(input: {
  item: ArticleReadinessWithLossSummary;
  selectedProfile: CompositionProfileCatalogItem;
  articleMappings: ComposerArticleMappings;
  styles: readonly IdmlStyleRecord[];
  textFrames: readonly IdmlTextFrameRecord[];
}): OverflowTypographyPreview {
  const { item, selectedProfile, articleMappings, styles, textFrames } = input;
  const storyFrames = resolveStoryDocumentFrames(textFrames, item.targetStoryId);
  const lastFrame = storyFrames[storyFrames.length - 1];
  const columnCount = lastFrame?.columnCount ?? 1;

  if (selectedProfile.typographySource === 'fixed-v1') {
    return buildFixedV1TypographyPreview(item, storyFrames.length, columnCount);
  }

  const articleMapping = articleMappings[item.article.articleId];
  const bodyGroup = item.styleGroups.find((group) => group.role === 'body') ?? item.styleGroups[0];
  const bodyMapping = bodyGroup ? getMappingForStyleGroup(articleMapping, bodyGroup) : undefined;
  const resolved = resolveStyleTypographyFromList(styles, bodyMapping?.paragraphStyleId ?? null);
  const fallbackWarnings: string[] = [];

  if (resolved.pointSize === null) {
    fallbackWarnings.push('IDML gövde stilinde punto yok; varsayılan 10pt kullanılacak.');
  }
  if (resolved.leadingPt === null) {
    fallbackWarnings.push('IDML gövde stilinde sayısal satır aralığı yok; varsayılan 14pt kullanılacak.');
  }

  return {
    articleId: item.article.articleId,
    articleTitle: item.article.title,
    bodyStyleName: resolved.styleName,
    fontSizePt: resolved.pointSize ?? 10,
    leadingPt: resolved.leadingPt ?? 14,
    fontSizeFromIdml: resolved.pointSize !== null,
    leadingFromIdml: resolved.leadingPt !== null,
    frameCount: storyFrames.length,
    columnCount,
    columnGutterPt: resolveColumnGutterPreview(columnCount, lastFrame, fallbackWarnings),
    fallbackWarnings,
  };
}

export function evaluateOverflowPreflight(input: {
  producer: 'existing-story-v1' | 'overflow-safe-v1';
  selectedProfile: CompositionProfileCatalogItem | null;
  plan: Pick<VersionedIssuePlan, 'compositionProfileRef'>;
  mode: 'single' | 'issue';
  articleReadiness: ArticleReadinessWithLossSummary[];
  articleMappings: ComposerArticleMappings;
  styles: readonly IdmlStyleRecord[];
  textFrames?: readonly IdmlTextFrameRecord[];
}): OverflowPreflightSummary {
  const { producer, selectedProfile, plan, mode, articleReadiness, articleMappings, styles, textFrames = [] } = input;
  if (producer !== 'overflow-safe-v1' || !selectedProfile) {
    return { eligible: true, planProfileMatches: true, issues: [], typographyPreviews: [] };
  }

  const issues: OverflowPreflightIssue[] = [];
  const planProfileMatches = planMatchesProfileRef(plan.compositionProfileRef, selectedProfile.profileRef);
  if (!planProfileMatches) {
    issues.push({
      code: 'PLAN_PROFILE_UNBOUND',
      messageTr:
        'Seçili taşma profili henüz güncel sayı planına bağlı değil. Onaylamadan önce "Profili sayı planına bağla" düğmesiyle planı güncelleyin.',
    });
  }

  const violatesSingleArticleLimit =
    !selectedProfile.supportsMultiArticleIssue && (mode !== 'single' || articleReadiness.length !== 1);
  if (violatesSingleArticleLimit) {
    issues.push({
      code: 'SINGLE_ARTICLE_PROFILE_ONLY',
      messageTr:
        'overflow-safe-v1 uyumluluk profili yalnızca tek makale modunu destekler. Çoklu makale sayısı için IDML tipografi türetimli v2 profilini seçin.',
    });
  }

  const typographyPreviews: OverflowTypographyPreview[] = [];
  for (const item of articleReadiness) {
    issues.push(...collectArticleDocxIssues(item));
    typographyPreviews.push(
      buildArticleTypographyPreview({ item, selectedProfile, articleMappings, styles, textFrames }),
    );
  }

  return { eligible: issues.length === 0, planProfileMatches, issues, typographyPreviews };
}
