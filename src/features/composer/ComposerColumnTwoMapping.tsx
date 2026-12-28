import React from 'react';
import { AlertTriangle, Layers, Sparkles } from 'lucide-react';
import type {
  ContentSegment,
  IdmlStoryRecord,
  IdmlStyleRecord,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import { ComposerEmphasisPaletteSection } from '../../components/ComposerEmphasisControls.tsx';
import {
  type BlockDirectEmphasisKey,
  type ComposerArticleMappings,
  formatEditorialRoleLabel,
  getMappingForStyleGroup,
  type IssueEmphasisPaletteState,
  isStyleGroupEmphasisResolvedByPalette,
  type summarizeArticleRoles,
  type summarizeArticleStyleGroups,
  type summarizeIssueEmphasisRequirements,
} from '../../components/composerModel.ts';
import {
  composerInputClass,
  composerPanelClass,
  type EnrichedArticleReadiness,
} from './composer-types.ts';

export interface ComposerColumnTwoMappingProps {
  currentArticle?: StructuredArticle;
  currentArticleMapping?: ComposerArticleMappings[string];
  currentArticleReadiness?: EnrichedArticleReadiness;
  currentTargetStoryId: string;
  currentBlocks: ContentSegment[];
  currentRoleSummaries: ReturnType<typeof summarizeArticleRoles>;
  currentStyleGroups: ReturnType<typeof summarizeArticleStyleGroups>;
  activeEditableStories: IdmlStoryRecord[];
  availableStoriesForCurrentArticle: IdmlStoryRecord[];
  paragraphStyles: IdmlStyleRecord[];
  characterStyles: IdmlStyleRecord[];
  stylesById: Map<string, IdmlStyleRecord>;
  hasIssueEmphasisRequirements: boolean;
  issueEmphasisRequirements: ReturnType<typeof summarizeIssueEmphasisRequirements>;
  issueEmphasisPalette: IssueEmphasisPaletteState;
  currentArticleEmphasisRequirements?: ReturnType<typeof summarizeIssueEmphasisRequirements>['byArticleId'] extends Map<
    string,
    infer V
  >
    ? V
    : never;
  onUpdateArticleStory: (articleId: string, targetStoryId: string) => void;
  onUpdateRoleStyle: (
    articleId: string,
    role: string,
    field: 'paragraphStyleId' | 'characterStyleId',
    value: string
  ) => void;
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
  disabled: boolean;
}

export const ComposerColumnTwoMapping: React.FC<ComposerColumnTwoMappingProps> = ({
  currentArticle,
  currentArticleMapping,
  currentArticleReadiness,
  currentTargetStoryId,
  currentBlocks,
  currentRoleSummaries,
  currentStyleGroups,
  activeEditableStories,
  availableStoriesForCurrentArticle,
  paragraphStyles,
  characterStyles,
  stylesById,
  hasIssueEmphasisRequirements,
  issueEmphasisRequirements,
  issueEmphasisPalette,
  currentArticleEmphasisRequirements,
  onUpdateArticleStory,
  onUpdateRoleStyle,
  onUpdateIssueDirectEmphasis,
  onUpdateIssueCharacterStyleEmphasis,
  onToggleArticleDirectEmphasisOverride,
  onUpdateArticleDirectEmphasisOverride,
  onToggleArticleCharacterStyleOverride,
  onUpdateArticleCharacterStyleOverride,
  disabled,
}) => (
  <section className={`${composerPanelClass} space-y-4 p-4`} aria-labelledby="composer-mapping-heading">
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
        inputClass={composerInputClass}
        disabled={disabled}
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
            className={composerInputClass}
            value={currentTargetStoryId}
            onChange={(event) => onUpdateArticleStory(currentArticle.articleId, event.target.value)}
            disabled={disabled}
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
          <div className="flex items-center justify-between text-xs text-[#57534E]">
            <span className="font-semibold">
              {currentStyleGroups.length === currentRoleSummaries.length
                ? `Rol bazlı stil eşlemesi (${currentRoleSummaries.length} benzersiz rol)`
                : `Stil ve rol bazlı eşleme (${currentStyleGroups.length} kaynak stili · ${currentRoleSummaries.length} rol)`}
            </span>
            <span className="font-mono-tabular">{currentBlocks.length} blok</span>
          </div>

          {currentStyleGroups.map((styleGroup, groupIndex) => {
            const groupMapping = getMappingForStyleGroup(currentArticleMapping, styleGroup);
            const resolvedByPalette = currentArticleReadiness
              ? isStyleGroupEmphasisResolvedByPalette(
                  styleGroup,
                  currentArticleReadiness.emphasisRequirements,
                  currentArticleReadiness.resolvedEmphasis
                )
              : false;
            const hasBlocked =
              styleGroup.blockedCount > 0 ||
              (styleGroup.hasAmbiguousDirectEmphasis && !resolvedByPalette);
            const controlSuffix = styleGroup.hasSiblingSourceStyles
              ? `${styleGroup.role}-${groupIndex}`
              : styleGroup.role;
            return (
              <fieldset
                key={styleGroup.groupKey}
                data-role={styleGroup.role}
                data-source-style={styleGroup.sourceStyleName ?? ''}
                className={`space-y-2.5 rounded-md border bg-white p-3.5 ${
                  hasBlocked
                    ? 'border-[#F59E0B] bg-[#FFFBEB]/40'
                    : styleGroup.needsCharacterStyle
                    ? 'border-[#9A3412]/50'
                    : 'border-[#E7E2D8]'
                }`}
                disabled={disabled}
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
                    htmlFor={`style-${currentArticle.articleId}-${controlSuffix}`}
                  >
                    Mevcut paragraf stili
                  </label>
                  <select
                    id={`style-${currentArticle.articleId}-${controlSuffix}`}
                    data-role={styleGroup.role}
                    data-source-style={styleGroup.sourceStyleName ?? ''}
                    className={composerInputClass}
                    value={groupMapping?.paragraphStyleId ?? ''}
                    onChange={(event) =>
                      onUpdateRoleStyle(
                        currentArticle.articleId,
                        styleGroup.groupKey,
                        'paragraphStyleId',
                        event.target.value
                      )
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
                  !styleGroup.hasAmbiguousDirectEmphasis &&
                  !currentArticleEmphasisRequirements?.hasPartialInlineFormatting && (
                    <div className="border-t border-[#E7E2D8]/70 pt-2">
                      <label
                        className="mb-1 block text-xs font-medium text-[#57534E]"
                        htmlFor={`char-${currentArticle.articleId}-${controlSuffix}`}
                      >
                        {styleGroup.mixedCharacterStyleBlocks
                          ? `Mevcut karakter stili (yalnızca vurgulu ${styleGroup.characterStyleBlockCount}/${styleGroup.blockCount} blok)`
                          : 'Mevcut karakter stili (satır içi vurgu)'}
                      </label>
                      <select
                        id={`char-${currentArticle.articleId}-${controlSuffix}`}
                        data-role={styleGroup.role}
                        data-source-style={styleGroup.sourceStyleName ?? ''}
                        className={composerInputClass}
                        value={groupMapping?.characterStyleId ?? ''}
                        onChange={(event) =>
                          onUpdateRoleStyle(
                            currentArticle.articleId,
                            styleGroup.groupKey,
                            'characterStyleId',
                            event.target.value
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

                {styleGroup.hasAmbiguousDirectEmphasis && !resolvedByPalette && (
                  <p className="text-xs font-medium text-[#9A3412]">
                    Aynı rol ve kaynak stilinde birden fazla farklı doğrudan vurgu (
                    {styleGroup.distinctEmphasisKeys.join(', ')}) tek karakter stiline eşlenemez. Yukarıdaki sayı geneli vurgu eşlemelerini tamamlayın.
                  </p>
                )}

                {styleGroup.hasAmbiguousDirectEmphasis && resolvedByPalette && (
                  <p className="text-xs font-medium text-[#15803D]">
                    Karışık doğrudan vurgular ({styleGroup.distinctEmphasisKeys.join(', ')}) sayı geneli vurgu paleti ile eşlendi.
                  </p>
                )}

                {styleGroup.blockedCount > 0 && (
                  <p className="text-xs font-medium text-[#9A3412]">
                    Bu rolde {styleGroup.blockedCount} desteklenmeyen veya inceleme bekleyen blok var. Oluşturma reddedilir.
                  </p>
                )}
              </fieldset>
            );
          })}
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
