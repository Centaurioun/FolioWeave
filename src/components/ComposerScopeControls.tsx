import React from 'react';
import type { StructuredArticle, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { ComposerArticleMappings } from './composerModel.ts';

export interface ComposerScopeControlsProps {
  mode: 'single' | 'issue';
  onModeChange: (mode: 'single' | 'issue') => void;
  busy: boolean;
  disabled: boolean;
}

export const ComposerModeFieldset: React.FC<ComposerScopeControlsProps> = ({
  mode,
  onModeChange,
  busy,
  disabled,
}) => (
  <fieldset className="space-y-2" disabled={busy || disabled}>
    <legend className="mb-1.5 text-xs font-semibold text-[#57534E]">Oluşturma kapsamı</legend>
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <label
        className={`flex cursor-pointer items-center gap-2 rounded border p-2 text-xs text-[#1C1917] ${
          mode === 'single' ? 'border-[#9A3412] bg-white font-semibold' : 'border-[#E7E2D8] bg-white'
        }`}
      >
        <input
          type="radio"
          name="composer-mode"
          checked={mode === 'single'}
          onChange={() => onModeChange('single')}
          className="accent-[#9A3412]"
        />
        Tek makale
      </label>
      <label
        className={`flex cursor-pointer items-center gap-2 rounded border p-2 text-xs text-[#1C1917] ${
          mode === 'issue' ? 'border-[#9A3412] bg-white font-semibold' : 'border-[#E7E2D8] bg-white'
        }`}
      >
        <input
          type="radio"
          name="composer-mode"
          checked={mode === 'issue'}
          onChange={() => onModeChange('issue')}
          className="accent-[#9A3412]"
        />
        Sayı oluşturma (en az iki makale)
      </label>
    </div>
  </fieldset>
);

export interface ComposerPlannedArticlesFieldsetProps {
  plannedNonSampleArticles: StructuredArticle[];
  selectedArticleIds: string[];
  articleMappings: ComposerArticleMappings;
  planByArticleId: ReadonlyMap<string, VersionedIssuePlan['articles'][number]>;
  onToggleArticle: (articleId: string, checked: boolean) => void;
  busy: boolean;
  disabled: boolean;
}

export const ComposerPlannedArticlesFieldset: React.FC<ComposerPlannedArticlesFieldsetProps> = ({
  plannedNonSampleArticles,
  selectedArticleIds,
  articleMappings,
  planByArticleId,
  onToggleArticle,
  busy,
  disabled,
}) => (
  <fieldset
    className="space-y-1.5 rounded border border-[#E7E2D8] bg-white p-3"
    disabled={busy || disabled}
  >
    <div className="flex items-center justify-between gap-2">
      <legend className="px-1 text-xs font-semibold text-[#57534E]">Sayı planındaki makaleler</legend>
      <span className="font-mono-tabular text-xs font-medium text-[#9A3412]">
        {selectedArticleIds.length} / {plannedNonSampleArticles.length} seçili
      </span>
    </div>
    <div className="max-h-48 space-y-1 overflow-y-auto divide-y divide-[#E7E2D8]/60">
      {plannedNonSampleArticles.map((article) => {
        const assignedStoryId = articleMappings[article.articleId]?.targetStoryId;
        const plannedStoryId = planByArticleId.get(article.articleId)?.targetStoryId;
        const storyHint = assignedStoryId || plannedStoryId || 'Story atanmadı';
        return (
          <label
            key={article.articleId}
            className="flex cursor-pointer items-start gap-2 py-1.5 text-sm text-[#1C1917]"
          >
            <input
              type="checkbox"
              className="mt-1 accent-[#9A3412]"
              checked={selectedArticleIds.includes(article.articleId)}
              onChange={(event) => onToggleArticle(article.articleId, event.target.checked)}
            />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="block font-medium text-[#1C1917]">{article.title}</span>
              <span className="block font-mono-tabular text-xs text-[#625C56]">
                {storyHint} · {article.segments.length} blok
              </span>
            </span>
          </label>
        );
      })}
      {plannedNonSampleArticles.length === 0 && (
        <p className="py-1 text-sm text-[#625C56]">Sayı planında gerçek makale yok.</p>
      )}
    </div>
  </fieldset>
);
