import React from 'react';
import { Copy, SlidersHorizontal, Sparkles } from 'lucide-react';
import type {
  IdmlStoryRecord,
  IdmlStyleRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';

export interface ComposerBulkMappingToolbarProps {
  compactInputClass: string;
  busy: boolean;
  disabled: boolean;
  plannedStorySeedCount: number;
  bulkStoryId: string;
  onBulkStoryIdChange: (storyId: string) => void;
  availableStoriesForCurrentArticle: IdmlStoryRecord[];
  onSeedFromPlan: () => void;
  onBulkApplyStory: () => void;
  bulkRole: string;
  onBulkRoleChange: (role: string) => void;
  currentRoles: string[];
  currentRoleCounts: ReadonlyMap<string, number>;
  bulkParagraphStyleId: string;
  onBulkParagraphStyleIdChange: (styleId: string) => void;
  paragraphStyles: IdmlStyleRecord[];
  bulkCharacterStyleId: string;
  onBulkCharacterStyleIdChange: (styleId: string) => void;
  characterStyles: IdmlStyleRecord[];
  onBulkApplyRoleStyle: () => void;
  copySourceArticleId: string;
  onCopySourceArticleIdChange: (articleId: string) => void;
  copyableSourceArticles: StructuredArticle[];
  onCopyRoleStyles: () => void;
  autoSyncSiblings: boolean;
  onToggleAutoSyncSiblings: () => void;
  bulkFeedback: string;
}

export function ComposerBulkMappingToolbar(props: ComposerBulkMappingToolbarProps) {
  const {
    compactInputClass,
    busy,
    disabled,
    plannedStorySeedCount,
    bulkStoryId,
    onBulkStoryIdChange,
    availableStoriesForCurrentArticle,
    onSeedFromPlan,
    onBulkApplyStory,
    bulkRole,
    onBulkRoleChange,
    currentRoles,
    currentRoleCounts,
    bulkParagraphStyleId,
    onBulkParagraphStyleIdChange,
    paragraphStyles,
    bulkCharacterStyleId,
    onBulkCharacterStyleIdChange,
    characterStyles,
    onBulkApplyRoleStyle,
    copySourceArticleId,
    onCopySourceArticleIdChange,
    copyableSourceArticles,
    onCopyRoleStyles,
    autoSyncSiblings,
    onToggleAutoSyncSiblings,
    bulkFeedback,
  } = props;

  return (
    <div
      className="space-y-3 rounded-lg border border-[#9A3412]/35 bg-white p-3.5 ring-1 ring-[#9A3412]/10"
      aria-label="Toplu Eşleme Araç Çubuğu"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <SlidersHorizontal className="h-4 w-4 text-[#9A3412]" />
          <h4 className="text-xs font-semibold text-[#1C1917]">Toplu Eşleme Araç Çubuğu</h4>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onSeedFromPlan}
            disabled={busy || disabled || plannedStorySeedCount === 0}
            className="inline-flex items-center gap-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-[11px] font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-50"
          >
            <Sparkles className="h-3 w-3 text-[#9A3412]" />
            Plandan Story'leri doldur
          </button>
          <span className="rounded bg-[#FFF1EB] px-2 py-0.5 text-[11px] font-semibold text-[#9A3412]">
            Hızlı İşlem
          </span>
        </div>
      </div>

      {/* Bulk Control 1: Apply Story to all blocks of currentArticle */}
      <div className="space-y-1">
        <label
          htmlFor="bulk-story-select"
          className="block text-xs font-medium text-[#57534E]"
        >
          Tüm bloklara Story uygula
        </label>
        <div className="flex items-center gap-2">
          <select
            id="bulk-story-select"
            className={`${compactInputClass} flex-1 font-mono-tabular`}
            value={bulkStoryId}
            onChange={(event) => onBulkStoryIdChange(event.target.value)}
            disabled={busy || disabled || availableStoriesForCurrentArticle.length === 0}
          >
            <option value="">Öykü seçin</option>
            {availableStoriesForCurrentArticle.map((story) => (
              <option key={story.storyId} value={story.storyId}>
                {story.storyTitle || story.storyId} · {story.storyId}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={onBulkApplyStory}
            disabled={busy || disabled || !bulkStoryId}
            className="shrink-0 rounded bg-[#9A3412] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#7C2D12] disabled:opacity-50"
          >
            Story uygula
          </button>
        </div>
      </div>

      {/* Bulk Control 2: Role-based bulk style apply */}
      <div className="space-y-1">
        <span className="block text-xs font-medium text-[#57534E]">
          Rol bazlı toplu stil uygula
        </span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
          <div className="sm:col-span-3">
            <select
              id="bulk-role-select"
              aria-label="Toplu stil uygulanacak rol"
              className={compactInputClass}
              value={bulkRole}
              onChange={(event) => onBulkRoleChange(event.target.value)}
              disabled={busy || disabled || currentRoles.length === 0}
            >
              {currentRoles.map((role) => (
                <option key={role} value={role}>
                  {role} ({currentRoleCounts.get(role) ?? 0})
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-4">
            <select
              id="bulk-paragraph-style-select"
              aria-label="Toplu paragraf stili"
              className={`${compactInputClass} font-mono-tabular`}
              value={bulkParagraphStyleId}
              onChange={(event) => onBulkParagraphStyleIdChange(event.target.value)}
              disabled={busy || disabled || paragraphStyles.length === 0}
            >
              <option value="">Paragraf stili seçin</option>
              {paragraphStyles.map((style) => (
                <option key={style.styleId} value={style.styleId}>
                  {style.name}
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-3">
            <select
              id="bulk-character-style-select"
              aria-label="Toplu karakter stili"
              className={`${compactInputClass} font-mono-tabular`}
              value={bulkCharacterStyleId}
              onChange={(event) => onBulkCharacterStyleIdChange(event.target.value)}
              disabled={busy || disabled}
            >
              <option value="">[Yok]</option>
              {characterStyles.map((style) => (
                <option key={style.styleId} value={style.styleId}>
                  {style.name}
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-2">
            <button
              type="button"
              aria-label="Rol bazlı toplu stil uygula"
              onClick={onBulkApplyRoleStyle}
              disabled={busy || disabled || !bulkRole || !bulkParagraphStyleId}
              className="w-full whitespace-nowrap rounded bg-[#9A3412] px-2 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#7C2D12] disabled:opacity-50"
            >
              Uygula
            </button>
          </div>
        </div>
      </div>

      {/* Bulk Control 3: Copy role styles from another article + Auto-sync toggle */}
      <div className="flex flex-col gap-2.5 border-t border-[#E7E2D8] pt-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <select
            id="bulk-copy-source-article"
            aria-label="Rol stilleri kopyalanacak kaynak makale"
            className={`${compactInputClass} min-w-[10rem] flex-1`}
            value={copySourceArticleId}
            onChange={(event) => onCopySourceArticleIdChange(event.target.value)}
            disabled={busy || disabled || copyableSourceArticles.length === 0}
          >
            {copyableSourceArticles.length === 0 ? (
              <option value="">Kopyalanacak eşlenmiş makale yok</option>
            ) : (
              copyableSourceArticles.map((article) => (
                <option key={article.articleId} value={article.articleId}>
                  {article.title}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            onClick={onCopyRoleStyles}
            disabled={busy || disabled || !copySourceArticleId}
            className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-50"
          >
            <Copy className="h-3.5 w-3.5 text-[#57534E]" />
            Başka makaleden rol stillerini kopyala
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 select-none">
            <button
              id="composer-auto-sync-toggle"
              type="button"
              role="switch"
              aria-checked={autoSyncSiblings}
              disabled={busy || disabled}
              onClick={onToggleAutoSyncSiblings}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                autoSyncSiblings ? 'bg-[#9A3412]' : 'bg-[#D6CEBE]'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                  autoSyncSiblings ? 'translate-x-5' : 'translate-x-0.5'
                }`}
              />
            </button>
            <span className="text-xs font-medium text-[#1C1917]">
              Aynı makale ve rolü otomatik eşitle
            </span>
          </label>
          {bulkFeedback && (
            <span className="text-[11px] font-medium text-[#15803D]" role="status">
              {bulkFeedback}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
