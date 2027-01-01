import React from 'react';
import type { SharedEmphasisAction } from './r26/draftStateHelpers.ts';
import { type IdmlStyleRecord, type StructuredArticle } from '../../packages/contracts/src/index.ts';
import {
  type ArticleComposerMappingState,
  type ArticleEmphasisRequirements,
  type BlockDirectEmphasisKey,
  formatDirectEmphasisLabel,
  type IssueEmphasisPaletteState,
  type IssueEmphasisRequirements,
  type ResolvedArticleEmphasisState,
} from './composerEmphasisPalette.ts';

export function ComposerStyleOptions({ styles }: { styles: readonly IdmlStyleRecord[] }) {
  const counts = new Map<string, number>();
  for (const { name } of styles) counts.set(name, (counts.get(name) ?? 0) + 1);
  return styles.map(({ styleId, name }) => (
    <option key={styleId} value={styleId}>
      {counts.get(name)! > 1 ? `${name} · ${styleId}` : name}
    </option>
  ));
}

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
  emphasisAction: SharedEmphasisAction;
  onToggleArticleDirectEmphasisOverride: (articleId: string, key: BlockDirectEmphasisKey, enabled: boolean) => void;
  onUpdateArticleDirectEmphasisOverride: (articleId: string, key: BlockDirectEmphasisKey, styleId: string) => void;
  onToggleArticleCharacterStyleOverride: (articleId: string, styleName: string, enabled: boolean) => void;
  onUpdateArticleCharacterStyleOverride: (articleId: string, styleName: string, styleId: string) => void;
}

function suggestionSource(key: string) {
  return key.startsWith('direct:')
    ? formatDirectEmphasisLabel(key.slice('direct:'.length) as BlockDirectEmphasisKey)
    : key.slice('character:'.length);
}

function SuggestionSummary({ action }: { action: NonNullable<SharedEmphasisAction> }) {
  return (
    <div role="status" className="space-y-1 break-words">
      {Object.entries(action.basis).map(([key, basis]) => {
        const styleId = key.startsWith('direct:')
          ? action.direct[key.slice('direct:'.length) as BlockDirectEmphasisKey]
          : action.characterStyles[key.slice('character:'.length)];
        return (
          <p key={key}>
            {suggestionSource(key)} → {styleId} ({basis === 'exact-style-name' ? 'tam stil adı' : 'tam stil kimliği son eki'})
          </p>
        );
      })}
      {action.ambiguous.length > 0 && <p>Belirsiz eşleşmeler atlandı — {action.ambiguous.map(suggestionSource).join(', ')}</p>}
      {action.protectedKeys.length > 0 && <p>Mevcut karakter stili korundu — {action.protectedKeys.map(formatDirectEmphasisLabel).join(', ')}</p>}
      {action.combined.length > 0 && (
        <p>Birlikte kullanılan vurgular için aynı karakter stilini elle seçin — {action.combined.map(suggestionSource).join(', ')}</p>
      )}
      {!action.count && <p>Uygulanabilecek başka öneri yok.</p>}
    </div>
  );
}

export function ComposerEmphasisSuggestions({ action, disabled, onApplied }: {
  action: SharedEmphasisAction;
  disabled: boolean;
  onApplied?: (palette: IssueEmphasisPaletteState, message: string) => void;
}) {
  return (
    <div className="space-y-1.5 border-t border-[#E7E2D8] pt-3 text-xs leading-5 text-[#57534E]">
      <p className="font-semibold text-[#1C1917]">Stil adlarına göre boş eşlemeleri öner</p>
      <p>Etkin makaleden gelen öneriler, aynı vurguyu kullanan tüm makalelerin ortak paletine eklenir. Mevcut seçimler korunur.</p>
      {!action && <p>Öneriler için seçili makalelerin biçim raporları gerekiyor.</p>}
      {action && (
        <SuggestionSummary action={action} />
      )}
      <button
        type="button"
        disabled={disabled || !action?.count}
        onClick={() => {
          if (disabled || !action?.count) return;
          const palette = action.apply();
          const names = Object.values(action.basis).filter((basis) => basis === 'exact-style-name').length;
          if (palette) onApplied?.(palette,
            `Ortak palete ${action.count} eşleme eklendi (${names} tam stil adı, ${action.count - names} tam stil kimliği son eki).`
          );
        }}
        className="inline-flex items-center rounded border border-[#D6CEBE] bg-white px-2 py-1 font-semibold text-[#9A3412] hover:bg-[#FFF7ED] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
      >
        Önerileri ortak palete uygula
      </button>
    </div>
  );
}

export function ComposerEmphasisPaletteSection(props: ComposerEmphasisPaletteSectionProps) {
  const [feedback, setFeedback] = React.useState<{
    articleId: string;
    palette: IssueEmphasisPaletteState;
    message: string;
  } | null>(null);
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
    emphasisAction,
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
                <ComposerStyleOptions styles={characterStyles} />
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
                <ComposerStyleOptions styles={characterStyles} />
              </select>
            </div>
          );
        })}
      </fieldset>

      {currentArticle &&
        currentArticleEmphasisRequirements &&
        (currentArticleEmphasisRequirements.directEmphasisKeys.length > 0 ||
          currentArticleEmphasisRequirements.characterStyles.length > 0) && (
          <div className="space-y-2.5">
            <ComposerEmphasisSuggestions
              action={emphasisAction}
              disabled={disabled}
              onApplied={(palette, message) => setFeedback({ articleId: currentArticle.articleId, palette, message })}
            />
            {feedback?.articleId === currentArticle.articleId && feedback.palette === issueEmphasisPalette && (
              <p role="status" className="text-xs text-[#57534E]">{feedback.message}</p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E7E2D8] pt-3">
              <p className="text-xs font-semibold text-[#1C1917]">
                Etkin makale geçersiz kılmaları
              </p>
              <span className="font-mono-tabular text-[11px] text-[#625C56]">
                {currentArticleOverrideCount} özel geçersiz kılma
              </span>
            </div>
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
                        <ComposerStyleOptions styles={characterStyles} />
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
                        <ComposerStyleOptions styles={characterStyles} />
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
      {resolvedEmphasis.conflictingRunPairs.map(({ key, styleName }) => (
        <p key={`${key}:${styleName}`} role="alert" className="break-words font-semibold text-[#9A3412]">
          {formatDirectEmphasisLabel(key)} ile {styleName} aynı metinde farklı stillere eşlenmiş. Bu makalede ikisi için aynı karakter stilini elle seçin.
        </p>
      ))}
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
