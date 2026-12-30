import React from 'react';
import { AlertTriangle, Layers, Sparkles } from 'lucide-react';
import {
  type ContentSegment,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import { ComposerEmphasisPaletteSection } from '../ComposerEmphasisControls.tsx';
import { ComposerStyleGroupEmphasisSelectors } from '../ComposerEmphasisSelectors.tsx';
import {
  type ArticleComposerMappingState,
  type ArticleEmphasisRequirements,
  type ArticleRoleSummary,
  type ArticleStyleGroupSummary,
  type BlockDirectEmphasisKey,
  formatEditorialRoleLabel,
  getMappingForStyleGroup,
  type IssueEmphasisPaletteState,
  type IssueEmphasisRequirements,
} from '../composerModel.ts';
import {
  type ArticleReadinessWithCompiled,
  COMPOSER_INPUT_CLASS,
  COMPOSER_PANEL_CLASS,
} from './composerTypes.ts';

export interface ComposerDraftMappingSectionProps {
  hasIssueEmphasisRequirements: boolean;
  issueEmphasisRequirements: IssueEmphasisRequirements;
  issueEmphasisPalette: IssueEmphasisPaletteState;
  paragraphStyles: IdmlStyleRecord[];
  characterStyles: IdmlStyleRecord[];
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
  activeEditableStories: IdmlStoryRecord[];
  availableStoriesForCurrentArticle: IdmlStoryRecord[];
  currentArticle: StructuredArticle | undefined;
  currentArticleMapping: ArticleComposerMappingState | undefined;
  currentArticleReadiness: ArticleReadinessWithCompiled | undefined;
  currentArticleEmphasisRequirements: ArticleEmphasisRequirements | undefined;
  currentTargetStoryId: string;
  currentBlocks: ContentSegment[];
  currentRoleSummaries: ArticleRoleSummary[];
  currentStyleGroups: ArticleStyleGroupSummary[];
  currentObservedEmphasisKeys: BlockDirectEmphasisKey[];
  currentObservedCharacterStyleNames: string[];
  controlsDisabled: boolean;
  onUpdateArticleStory: (articleId: string, targetStoryId: string) => void;
  onUpdateRoleStyle: (
    articleId: string,
    role: string,
    field: 'paragraphStyleId' | 'characterStyleId',
    value: string,
    syncEmphasisKey?: BlockDirectEmphasisKey
  ) => void;
  onUpdateArticleEmphasisStyle: (
    articleId: string,
    key: BlockDirectEmphasisKey,
    value: string
  ) => void;
  onUpdateArticleNamedCharacterStyle: (
    articleId: string,
    styleName: string,
    value: string
  ) => void;
  onApplyEmphasisSuggestions: (articleId: string) => void;
  onUpdateIssueDirectEmphasis: (key: BlockDirectEmphasisKey, value: string) => void;
  onUpdateIssueCharacterStyleEmphasis: (styleName: string, value: string) => void;
  onToggleArticleDirectEmphasisOverride: (
    articleId: string,
    key: BlockDirectEmphasisKey,
    enabled: boolean
  ) => void;
  onUpdateArticleDirectEmphasisOverride: (
    articleId: string,
    key: BlockDirectEmphasisKey,
    value: string
  ) => void;
  onToggleArticleCharacterStyleOverride: (
    articleId: string,
    styleName: string,
    enabled: boolean
  ) => void;
  onUpdateArticleCharacterStyleOverride: (
    articleId: string,
    styleName: string,
    value: string
  ) => void;
}

interface StyleGroupMappingCardProps {
  articleId: string;
  styleGroup: ArticleStyleGroupSummary;
  groupIndex: number;
  currentArticleMapping: ArticleComposerMappingState | undefined;
  currentArticleReadiness: ArticleReadinessWithCompiled | undefined;
  currentArticleEmphasisRequirements: ArticleEmphasisRequirements | undefined;
  paragraphStyles: IdmlStyleRecord[];
  characterStyles: IdmlStyleRecord[];
  controlsDisabled: boolean;
  onUpdateRoleStyle: (
    articleId: string,
    role: string,
    field: 'paragraphStyleId' | 'characterStyleId',
    value: string,
    syncEmphasisKey?: BlockDirectEmphasisKey
  ) => void;
  onUpdateArticleEmphasisStyle: (
    articleId: string,
    key: BlockDirectEmphasisKey,
    value: string
  ) => void;
  onUpdateArticleNamedCharacterStyle: (
    articleId: string,
    styleName: string,
    value: string
  ) => void;
}

function StyleGroupMappingCard(props: StyleGroupMappingCardProps) {
  const {
    articleId,
    styleGroup,
    groupIndex,
    currentArticleMapping,
    currentArticleReadiness,
    currentArticleEmphasisRequirements,
    paragraphStyles,
    characterStyles,
    controlsDisabled,
    onUpdateRoleStyle,
    onUpdateArticleEmphasisStyle,
    onUpdateArticleNamedCharacterStyle,
  } = props;

  const groupMapping = getMappingForStyleGroup(currentArticleMapping, styleGroup);
  const hasBlocked = styleGroup.blockedCount > 0;
  const controlSuffix = styleGroup.hasSiblingSourceStyles
    ? `${styleGroup.role}-${groupIndex}`
    : styleGroup.role;
  const onlyEmphasisKey =
    !styleGroup.requiresEmphasisMappings && styleGroup.distinctEmphasisKeys.length === 1
      ? styleGroup.distinctEmphasisKeys[0]
      : undefined;
  const singleCharacterStyleValue =
    groupMapping?.characterStyleId ??
    (onlyEmphasisKey ? currentArticleMapping?.emphasisStyleMappings?.[onlyEmphasisKey] ?? '' : '');

  return (
    <fieldset
      data-role={styleGroup.role}
      data-source-style={styleGroup.sourceStyleName ?? ''}
      className={`space-y-2.5 rounded-md border bg-white p-3.5 ${
        hasBlocked
          ? 'border-[#F59E0B] bg-[#FFFBEB]/40'
          : styleGroup.needsCharacterStyle || styleGroup.requiresEmphasisMappings
          ? 'border-[#9A3412]/50'
          : 'border-[#E7E2D8]'
      }`}
      disabled={controlsDisabled}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <legend className="text-sm font-semibold text-[#1C1917]">
            {formatEditorialRoleLabel(styleGroup.role)}
          </legend>
          {styleGroup.hasSiblingSourceStyles ? (
            <span className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-0.5 font-mono-tabular text-xs font-medium text-[#1C1917]">
              Kaynak stili: {styleGroup.sourceStyleName ?? 'Adsız (varsayılan)'}
            </span>
          ) : styleGroup.sourceStyleName ? (
            <span className="rounded bg-[#F3EFE6] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[#625C56]">
              {styleGroup.sourceStyleName}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <span className="rounded bg-[#F3EFE6] px-2 py-0.5 font-mono-tabular text-xs text-[#57534E]">
            {styleGroup.blockCount} blok
          </span>
          {hasBlocked && (
            <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B] bg-[#FEF3C7] px-2 py-0.5 font-mono-tabular text-xs font-semibold text-[#92400E]">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              {styleGroup.blockedCount} engelli
            </span>
          )}
        </div>
      </div>

      <div>
        <label
          className="mb-1 block text-xs font-medium text-[#57534E]"
          htmlFor={`style-${articleId}-${controlSuffix}`}
        >
          Mevcut paragraf stili
        </label>
        <select
          id={`style-${articleId}-${controlSuffix}`}
          data-role={styleGroup.role}
          data-source-style={styleGroup.sourceStyleName ?? ''}
          className={COMPOSER_INPUT_CLASS}
          value={groupMapping?.paragraphStyleId ?? ''}
          onChange={(event) =>
            onUpdateRoleStyle(articleId, styleGroup.groupKey, 'paragraphStyleId', event.target.value)
          }
        >
          <option value="">Stil seçilmedi</option>
          {paragraphStyles.map((style) => (
            <option key={style.styleId} value={style.styleId}>
              {style.name}
            </option>
          ))}
        </select>
      </div>

      {styleGroup.needsCharacterStyle &&
        !styleGroup.requiresEmphasisMappings &&
        !currentArticleEmphasisRequirements?.hasPartialInlineFormatting && (
          <div className="border-t border-[#E7E2D8]/70 pt-2">
            <label
              className="mb-1 block text-xs font-medium text-[#57534E]"
              htmlFor={`char-${articleId}-${controlSuffix}`}
            >
              {styleGroup.mixedCharacterStyleBlocks
                ? `Mevcut karakter stili (yalnızca vurgulu ${styleGroup.characterStyleBlockCount}/${styleGroup.blockCount} blok)`
                : 'Mevcut karakter stili (satır içi vurgu)'}
            </label>
            <select
              id={`char-${articleId}-${controlSuffix}`}
              data-role={styleGroup.role}
              data-source-style={styleGroup.sourceStyleName ?? ''}
              className={COMPOSER_INPUT_CLASS}
              value={singleCharacterStyleValue}
              onChange={(event) =>
                onUpdateRoleStyle(
                  articleId,
                  styleGroup.groupKey,
                  'characterStyleId',
                  event.target.value,
                  onlyEmphasisKey
                )
              }
            >
              <option value="">Stil seçilmedi</option>
              {characterStyles.map((style) => (
                <option key={style.styleId} value={style.styleId}>
                  {style.name}
                </option>
              ))}
            </select>
          </div>
        )}

      {styleGroup.requiresEmphasisMappings &&
        (styleGroup.distinctEmphasisKeys.length > 0 ||
          styleGroup.distinctCharacterStyleNames.length > 0) && (
          <ComposerStyleGroupEmphasisSelectors
            articleId={articleId}
            controlSuffix={controlSuffix}
            styleGroup={styleGroup}
            emphasisStyleMappings={
              currentArticleReadiness?.resolvedEmphasis.mappings ??
              currentArticleMapping?.emphasisStyleMappings
            }
            characterStyles={characterStyles}
            inputClass={COMPOSER_INPUT_CLASS}
            onEmphasisStyleChange={onUpdateArticleEmphasisStyle}
            onNamedCharacterStyleChange={onUpdateArticleNamedCharacterStyle}
          />
        )}

      {styleGroup.blockedCount > 0 && (
        <p className="text-xs font-medium text-[#9A3412]">
          Bu rolde {styleGroup.blockedCount} desteklenmeyen veya inceleme bekleyen blok var. Oluşturma reddedilir.
        </p>
      )}
    </fieldset>
  );
}

export function ComposerDraftMappingSection(props: ComposerDraftMappingSectionProps) {
  const {
    hasIssueEmphasisRequirements,
    issueEmphasisRequirements,
    issueEmphasisPalette,
    paragraphStyles,
    characterStyles,
    stylesById,
    activeEditableStories,
    availableStoriesForCurrentArticle,
    currentArticle,
    currentArticleMapping,
    currentArticleReadiness,
    currentArticleEmphasisRequirements,
    currentTargetStoryId,
    currentBlocks,
    currentRoleSummaries,
    currentStyleGroups,
    currentObservedEmphasisKeys,
    currentObservedCharacterStyleNames,
    controlsDisabled,
    onUpdateArticleStory,
    onUpdateRoleStyle,
    onUpdateArticleEmphasisStyle,
    onUpdateArticleNamedCharacterStyle,
    onApplyEmphasisSuggestions,
    onUpdateIssueDirectEmphasis,
    onUpdateIssueCharacterStyleEmphasis,
    onToggleArticleDirectEmphasisOverride,
    onUpdateArticleDirectEmphasisOverride,
    onToggleArticleCharacterStyleOverride,
    onUpdateArticleCharacterStyleOverride,
  } = props;

  return (
    <section className={`${COMPOSER_PANEL_CLASS} space-y-4 p-4`} aria-labelledby="composer-mapping-heading">
      <div className="flex items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2.5">
        <h3 id="composer-mapping-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]">
          <Layers className="h-4 w-4 text-[#9A3412]" />
          2. Story ve stil eşlemeleri
        </h3>
        {currentArticle && (
          <span className="max-w-[12rem] truncate rounded bg-[#FFEDD5] px-2 py-0.5 text-xs font-semibold text-[#9A3412]">
            {currentArticle.title}
          </span>
        )}
      </div>

      <p className="text-xs leading-5 text-[#57534E]">
        Her makale tek bir etkin Story&apos;ye atanır; iki makale aynı Story&apos;yi paylaşamaz. Her benzersiz editoryal rol için stili bir kez seçin.
      </p>

      {hasIssueEmphasisRequirements && (
        <ComposerEmphasisPaletteSection
          issueEmphasisRequirements={issueEmphasisRequirements}
          issueEmphasisPalette={issueEmphasisPalette}
          characterStyles={characterStyles}
          stylesById={stylesById}
          inputClass={COMPOSER_INPUT_CLASS}
          disabled={controlsDisabled}
          currentArticle={currentArticle}
          currentArticleEmphasisRequirements={currentArticleEmphasisRequirements}
          currentArticleMapping={currentArticleMapping}
          currentArticleOverrideCount={currentArticleReadiness?.resolvedEmphasis.overrideCount ?? 0}
          onUpdateIssueDirectEmphasis={onUpdateIssueDirectEmphasis}
          onUpdateIssueCharacterStyleEmphasis={onUpdateIssueCharacterStyleEmphasis}
          onToggleArticleDirectEmphasisOverride={onToggleArticleDirectEmphasisOverride}
          onUpdateArticleDirectEmphasisOverride={onUpdateArticleDirectEmphasisOverride}
          onToggleArticleCharacterStyleOverride={onToggleArticleCharacterStyleOverride}
          onUpdateArticleCharacterStyleOverride={onUpdateArticleCharacterStyleOverride}
        />
      )}

      {currentArticle && (
        <>
          <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                className="text-xs font-semibold text-[#1C1917]"
                htmlFor={`story-${currentArticle.articleId}`}
              >
                Etkin Story
              </label>
              {currentArticleMapping?.seededFromPlan && currentTargetStoryId && (
                <span className="inline-flex items-center gap-1 rounded bg-[#DCFCE7] px-2 py-0.5 text-[11px] font-semibold text-[#15803D]">
                  <Sparkles className="h-3 w-3" aria-hidden="true" />
                  Plandan dolduruldu
                </span>
              )}
            </div>
            <select
              id={`story-${currentArticle.articleId}`}
              className={COMPOSER_INPUT_CLASS}
              value={currentTargetStoryId}
              onChange={(event) => onUpdateArticleStory(currentArticle.articleId, event.target.value)}
              disabled={controlsDisabled}
            >
              <option value="">Öykü seçin</option>
              {availableStoriesForCurrentArticle.map((story) => (
                <option key={story.storyId} value={story.storyId}>
                  {story.storyTitle || story.storyId} ({story.storyId})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#57534E]">
              <span className="font-semibold">
                {currentStyleGroups.length === currentRoleSummaries.length
                  ? `Rol bazlı stil eşlemesi (${currentRoleSummaries.length} benzersiz rol)`
                  : `Stil ve rol bazlı eşleme (${currentStyleGroups.length} kaynak stili · ${currentRoleSummaries.length} rol)`}
              </span>
              <div className="flex items-center gap-2">
                {(currentObservedEmphasisKeys.length > 0 ||
                  currentObservedCharacterStyleNames.length > 0) && (
                  <button
                    type="button"
                    onClick={() => onApplyEmphasisSuggestions(currentArticle.articleId)}
                    disabled={controlsDisabled || characterStyles.length === 0}
                    className="inline-flex items-center gap-1 rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#9A3412] transition-colors hover:bg-[#FFF7ED] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    Stil adlarına göre öner
                  </button>
                )}
                <span className="font-mono-tabular">{currentBlocks.length} blok</span>
              </div>
            </div>

            {currentStyleGroups.map((styleGroup, groupIndex) => (
              <StyleGroupMappingCard
                key={styleGroup.groupKey}
                articleId={currentArticle.articleId}
                styleGroup={styleGroup}
                groupIndex={groupIndex}
                currentArticleMapping={currentArticleMapping}
                currentArticleReadiness={currentArticleReadiness}
                currentArticleEmphasisRequirements={currentArticleEmphasisRequirements}
                paragraphStyles={paragraphStyles}
                characterStyles={characterStyles}
                controlsDisabled={controlsDisabled}
                onUpdateRoleStyle={onUpdateRoleStyle}
                onUpdateArticleEmphasisStyle={onUpdateArticleEmphasisStyle}
                onUpdateArticleNamedCharacterStyle={onUpdateArticleNamedCharacterStyle}
              />
            ))}
          </div>
        </>
      )}

      {!activeEditableStories.length && (
        <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] p-3 text-sm text-[#57534E]">
          Etkin, güvenle düzenlenebilir Story bulunamadı.
        </p>
      )}
    </section>
  );
}
