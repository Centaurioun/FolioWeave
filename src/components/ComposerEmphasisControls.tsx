import React from 'react';
import { type IdmlStyleRecord, type StructuredArticle } from '../../packages/contracts/src/index.ts';
import {
  type ArticleComposerMappingState,
  type ArticleEmphasisRequirements,
  type BlockDirectEmphasisKey,
  suggestEmphasisStyleMappings,
  type EmphasisStyleSuggestion,
  formatDirectEmphasisLabel,
  type IssueEmphasisPaletteState,
  type IssueEmphasisRequirements,
  type ResolvedArticleEmphasisState,
} from './composerEmphasisPalette.ts';

export interface ComposerEmphasisPaletteSectionProps {
  issueEmphasisRequirements: IssueEmphasisRequirements;
  issueEmphasisPalette: IssueEmphasisPaletteState;
  characterStyles: IdmlStyleRecord[];
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
  inputClass: string;
  disabled: boolean;
  currentArticle: StructuredArticle | undefined;
  currentArticleEmphasisRequirements: ArticleEmphasisRequirements | undefined;
  currentArticleMapping: ArticleComposerMappingState | undefined;
  currentArticleOverrideCount: number;
  onUpdateIssueDirectEmphasis: (key: BlockDirectEmphasisKey, styleId: string) => void;
  onUpdateIssueCharacterStyleEmphasis: (styleName: string, styleId: string) => void;
  onApplyEmphasisSuggestions: (articleId: string, suggestions: EmphasisStyleSuggestion) => void;
  onToggleArticleDirectEmphasisOverride: (articleId: string, key: BlockDirectEmphasisKey, enabled: boolean) => void;
  onUpdateArticleDirectEmphasisOverride: (articleId: string, key: BlockDirectEmphasisKey, styleId: string) => void;
  onToggleArticleCharacterStyleOverride: (articleId: string, styleName: string, enabled: boolean) => void;
  onUpdateArticleCharacterStyleOverride: (articleId: string, styleName: string, styleId: string) => void;
}

export function ComposerEmphasisPaletteSection(props: ComposerEmphasisPaletteSectionProps) {
  const [suggestionFeedback, setSuggestionFeedback] = React.useState<{ articleId: string; text: string } | null>(null);
  const {
    issueEmphasisRequirements,
    issueEmphasisPalette,
    characterStyles,
    stylesById,
    inputClass,
    disabled,
    currentArticle,
    currentArticleEmphasisRequirements,
    currentArticleMapping,
    currentArticleOverrideCount,
    onUpdateIssueDirectEmphasis,
    onUpdateIssueCharacterStyleEmphasis,
    onApplyEmphasisSuggestions,
    onToggleArticleDirectEmphasisOverride,
    onUpdateArticleDirectEmphasisOverride,
    onToggleArticleCharacterStyleOverride,
    onUpdateArticleCharacterStyleOverride,
  } = props;

  return (
    <section
      className="space-y-3 rounded-md border border-[#E7E2D8] bg-white p-3.5"
      aria-labelledby="composer-issue-emphasis-heading"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2">
        <h4 id="composer-issue-emphasis-heading" className="text-xs font-semibold text-[#1C1917]">
          Sayı geneli vurgu eşlemeleri
        </h4>
        <span className="font-mono-tabular text-[11px] text-[#625C56]">
          {issueEmphasisRequirements.directEmphasisKeys.length} doğrudan ·{' '}
          {issueEmphasisRequirements.characterStyles.length} karakter stili
        </span>
      </div>
      <p className="text-xs leading-5 text-[#57534E]">
        Seçili makalelerde gözlenen satır içi vurgular ve adlandırılmış DOCX karakter stilleri burada sayı genelinde bir kez eşlenir; etkin makale için isteğe bağlı geçersiz kılma tanımlanabilir.
      </p>

      <fieldset className="space-y-2.5" disabled={disabled}>
        <legend className="sr-only">Sayı geneli paylaşılan vurgu paleti</legend>
        {issueEmphasisRequirements.directEmphasisKeys.map((key) => {
          const articleCount = issueEmphasisRequirements.directArticleCounts[key] ?? 0;
          return (
            <div key={key} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  className="text-xs font-medium text-[#1C1917]"
                  htmlFor={`issue-emphasis-direct-${key}`}
                >
                  {formatDirectEmphasisLabel(key)}
                </label>
                <span className="font-mono-tabular text-[11px] text-[#625C56]">
                  {articleCount} makale
                </span>
              </div>
              <select
                id={`issue-emphasis-direct-${key}`}
                className={inputClass}
                value={issueEmphasisPalette.direct[key] ?? ''}
                onChange={(event) => onUpdateIssueDirectEmphasis(key, event.target.value)}
              >
                <option value="">Stil seçilmedi</option>
                {characterStyles.map((style) => (
                  <option key={style.styleId} value={style.styleId}>
                    {style.name}
                  </option>
                ))}
              </select>
            </div>
          );
        })}

        {issueEmphasisRequirements.characterStyles.map((styleName, styleIndex) => {
          const articleCount = issueEmphasisRequirements.characterStyleArticleCounts[styleName] ?? 0;
          return (
            <div key={styleName} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  className="text-xs font-medium text-[#1C1917]"
                  htmlFor={`issue-emphasis-charstyle-${styleIndex}`}
                >
                  DOCX karakter stili: <code className="font-mono-tabular">{styleName}</code>
                </label>
                <span className="font-mono-tabular text-[11px] text-[#625C56]">
                  {articleCount} makale
                </span>
              </div>
              <select
                id={`issue-emphasis-charstyle-${styleIndex}`}
                className={inputClass}
                value={issueEmphasisPalette.characterStyles[styleName] ?? ''}
                onChange={(event) => onUpdateIssueCharacterStyleEmphasis(styleName, event.target.value)}
              >
                <option value="">Stil seçilmedi</option>
                {characterStyles.map((style) => (
                  <option key={style.styleId} value={style.styleId}>
                    {style.name}
                  </option>
                ))}
              </select>
            </div>
          );
        })}
      </fieldset>

      {currentArticle &&
        currentArticleEmphasisRequirements &&
        (currentArticleEmphasisRequirements.directEmphasisKeys.length > 0 ||
          currentArticleEmphasisRequirements.characterStyles.length > 0) && (
          <div className="space-y-2.5 border-t border-[#E7E2D8] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-[#1C1917]">
                Etkin makale geçersiz kılmaları
              </p>
              <span className="font-mono-tabular text-[11px] text-[#625C56]">
                {currentArticleOverrideCount} özel geçersiz kılma
              </span>
            </div>
            <p className="text-[11px] leading-4 text-[#625C56]">
              Öneriler yalnızca eşsiz, tam stil adı veya stil kimliği son eki eşleşmelerine dayanır. Mevcut eşlemeler ve makale özel geçersiz kılmaları korunur.
            </p>
            <button
              type="button"
              disabled={disabled || characterStyles.length === 0}
              onClick={() => {
                const suggestions = suggestEmphasisStyleMappings({
                  requirements: currentArticleEmphasisRequirements,
                  characterStyles,
                  existing: issueEmphasisPalette,
                });
                onApplyEmphasisSuggestions(currentArticle.articleId, suggestions);
                const count = Object.keys(suggestions.direct).length + Object.keys(suggestions.characterStyles).length;
                const nameCount = Object.values(suggestions.basis).filter((basis) => basis === 'exact-style-name').length;
                const idCount = count - nameCount;
                setSuggestionFeedback({
                  articleId: currentArticle.articleId,
                  text: `${count} boş eşleme önerisi uygulandı (${nameCount} tam stil adı, ${idCount} tam stil kimliği son eki); ${suggestions.ambiguous.length} belirsiz eşleşme atlandı.`,
                });
              }}
              className="inline-flex items-center gap-1 rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#9A3412] transition-colors hover:bg-[#FFF7ED] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
            >
              Stil adlarına göre boş eşlemeleri öner
            </button>
            {suggestionFeedback?.articleId === currentArticle.articleId && (
              <p role="status" className="text-[11px] leading-4 text-[#625C56]">{suggestionFeedback.text}</p>
            )}

            {currentArticleEmphasisRequirements.directEmphasisKeys.map((key) => {
              const hasOverride =
                currentArticleMapping?.emphasisOverrides?.direct !== undefined &&
                Object.prototype.hasOwnProperty.call(
                  currentArticleMapping.emphasisOverrides.direct,
                  key
                );
              const inheritedId = issueEmphasisPalette.direct[key] ?? null;
              const inheritedName = inheritedId
                ? stylesById.get(inheritedId)?.name ?? inheritedId
                : 'atanmadı';
              return (
                <div
                  key={`override-direct-${key}`}
                  className={`space-y-1.5 rounded border p-2.5 ${
                    hasOverride
                      ? 'border-[#9A3412]/50 bg-[#FFF7ED]/60'
                      : 'border-[#E7E2D8] bg-[#FBF9F5]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[#1C1917]">
                      {formatDirectEmphasisLabel(key)}
                    </span>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-[#57534E]">
                      <input
                        type="checkbox"
                        className="accent-[#9A3412]"
                        checked={hasOverride}
                        disabled={disabled}
                        onChange={(event) =>
                          onToggleArticleDirectEmphasisOverride(
                            currentArticle.articleId,
                            key,
                            event.target.checked
                          )
                        }
                      />
                      <span>Bu makale için geçersiz kıl</span>
                    </label>
                  </div>
                  {hasOverride ? (
                    <div>
                      <label
                        className="mb-1 block text-[11px] font-medium text-[#9A3412]"
                        htmlFor={`override-direct-${currentArticle.articleId}-${key}`}
                      >
                        Makale özel karakter stili
                      </label>
                      <select
                        id={`override-direct-${currentArticle.articleId}-${key}`}
                        className={inputClass}
                        value={currentArticleMapping?.emphasisOverrides?.direct[key] ?? ''}
                        disabled={disabled}
                        onChange={(event) =>
                          onUpdateArticleDirectEmphasisOverride(
                            currentArticle.articleId,
                            key,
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
                  ) : (
                    <p className="font-mono-tabular text-[11px] text-[#625C56]">
                      Sayı paletinden devralınan: {inheritedName}
                    </p>
                  )}
                </div>
              );
            })}

            {currentArticleEmphasisRequirements.characterStyles.map((styleName, styleIndex) => {
              const hasOverride =
                currentArticleMapping?.emphasisOverrides?.characterStyles !== undefined &&
                Object.prototype.hasOwnProperty.call(
                  currentArticleMapping.emphasisOverrides.characterStyles,
                  styleName
                );
              const inheritedId = issueEmphasisPalette.characterStyles[styleName] ?? null;
              const inheritedName = inheritedId
                ? stylesById.get(inheritedId)?.name ?? inheritedId
                : 'atanmadı';
              return (
                <div
                  key={`override-charstyle-${styleName}`}
                  className={`space-y-1.5 rounded border p-2.5 ${
                    hasOverride
                      ? 'border-[#9A3412]/50 bg-[#FFF7ED]/60'
                      : 'border-[#E7E2D8] bg-[#FBF9F5]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono-tabular text-xs font-medium text-[#1C1917]">
                      {styleName}
                    </span>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-[#57534E]">
                      <input
                        type="checkbox"
                        className="accent-[#9A3412]"
                        checked={hasOverride}
                        disabled={disabled}
                        onChange={(event) =>
                          onToggleArticleCharacterStyleOverride(
                            currentArticle.articleId,
                            styleName,
                            event.target.checked
                          )
                        }
                      />
                      <span>Bu makale için geçersiz kıl</span>
                    </label>
                  </div>
                  {hasOverride ? (
                    <div>
                      <label
                        className="mb-1 block text-[11px] font-medium text-[#9A3412]"
                        htmlFor={`override-charstyle-${currentArticle.articleId}-${styleIndex}`}
                      >
                        Makale özel karakter stili
                      </label>
                      <select
                        id={`override-charstyle-${currentArticle.articleId}-${styleIndex}`}
                        className={inputClass}
                        value={
                          currentArticleMapping?.emphasisOverrides?.characterStyles[styleName] ?? ''
                        }
                        disabled={disabled}
                        onChange={(event) =>
                          onUpdateArticleCharacterStyleOverride(
                            currentArticle.articleId,
                            styleName,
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
                  ) : (
                    <p className="font-mono-tabular text-[11px] text-[#625C56]">
                      Sayı paletinden devralınan: {inheritedName}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
    </section>
  );
}

export interface ComposerEffectiveEmphasisSummaryProps {
  articleTitle: string;
  emphasisRequirements: ArticleEmphasisRequirements;
  resolvedEmphasis: ResolvedArticleEmphasisState;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
}

export function ComposerEffectiveEmphasisSummary(props: ComposerEffectiveEmphasisSummaryProps) {
  const { articleTitle, emphasisRequirements, resolvedEmphasis, stylesById } = props;

  if (
    emphasisRequirements.directEmphasisKeys.length === 0 &&
    emphasisRequirements.characterStyles.length === 0
  ) {
    return null;
  }

  return (
    <div
      className="space-y-1.5 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5 text-xs"
      aria-label={`${articleTitle} vurgu eşlemeleri`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[#1C1917]">Etkin vurgu eşlemeleri</span>
        {resolvedEmphasis.overrideCount > 0 && (
          <span className="rounded border border-[#9A3412]/40 bg-[#FFEDD5] px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-[#9A3412]">
            {resolvedEmphasis.overrideCount} özel geçersiz kılma
          </span>
        )}
      </div>
      <ul className="space-y-1 font-mono-tabular">
        {emphasisRequirements.directEmphasisKeys.map((key) => {
          const entry = resolvedEmphasis.direct[key];
          const resolvedStyle = entry?.characterStyleId
            ? stylesById.get(entry.characterStyleId)?.name ?? entry.characterStyleId
            : 'atanmadı';
          const sourceLabel =
            entry?.source === 'override'
              ? 'Özel geçersiz kılma'
              : entry?.source === 'shared'
              ? 'Sayı paleti'
              : 'Eksik';
          const badgeClass =
            entry?.source === 'override'
              ? 'border border-[#9A3412]/40 bg-[#FFEDD5] text-[#9A3412]'
              : entry?.source === 'shared'
              ? 'bg-[#DCFCE7] text-[#15803D]'
              : 'border border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]';
          return (
            <li
              key={`review-direct-${key}`}
              className="flex flex-wrap items-center justify-between gap-2 text-[#1C1917]"
            >
              <span className="min-w-0 break-words">
                {key} → {resolvedStyle}
              </span>
              <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold ${badgeClass}`}>
                {sourceLabel}
              </span>
            </li>
          );
        })}
        {emphasisRequirements.characterStyles.map((styleName) => {
          const entry = resolvedEmphasis.characterStyles[styleName];
          const resolvedStyle = entry?.characterStyleId
            ? stylesById.get(entry.characterStyleId)?.name ?? entry.characterStyleId
            : 'atanmadı';
          const sourceLabel =
            entry?.source === 'override'
              ? 'Özel geçersiz kılma'
              : entry?.source === 'shared'
              ? 'Sayı paleti'
              : 'Eksik';
          const badgeClass =
            entry?.source === 'override'
              ? 'border border-[#9A3412]/40 bg-[#FFEDD5] text-[#9A3412]'
              : entry?.source === 'shared'
              ? 'bg-[#DCFCE7] text-[#15803D]'
              : 'border border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]';
          return (
            <li
              key={`review-charstyle-${styleName}`}
              className="flex flex-wrap items-center justify-between gap-2 text-[#1C1917]"
            >
              <span className="min-w-0 break-words">
                stil:{styleName} → {resolvedStyle}
              </span>
              <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold ${badgeClass}`}>
                {sourceLabel}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
