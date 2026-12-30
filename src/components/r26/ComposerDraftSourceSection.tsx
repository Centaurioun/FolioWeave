import React from 'react';
import { AlertTriangle, FileText, Search } from 'lucide-react';
import {
  type ContentSegment,
  type IssuePlanArticleItem,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../../../packages/contracts/src/index.ts';
import {
  ComposerProfileSelectorCard,
  type useComposerProfileState,
} from '../ComposerProfileSelectorCard.tsx';
import {
  type ArticleRoleSummary,
  blockIsBlocked,
  type ComposerArticleMappings,
} from '../composerModel.ts';
import {
  COMPOSER_INPUT_CLASS,
  COMPOSER_PANEL_CLASS,
  type ComposerMode,
} from './composerTypes.ts';

export interface ComposerDraftSourceSectionProps {
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  sourceIdml: UploadedFileRecord | undefined;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  mode: ComposerMode;
  onSelectMode: (mode: ComposerMode) => void;
  plannedNonSampleArticles: StructuredArticle[];
  selectedArticleIds: string[];
  selectedArticles: StructuredArticle[];
  totalSelectedBlocks: number;
  articleMappings: ComposerArticleMappings;
  planByArticleId: ReadonlyMap<string, IssuePlanArticleItem>;
  onToggleArticle: (articleId: string, checked: boolean) => void;
  modeCountValid: boolean;
  currentArticle: StructuredArticle | undefined;
  onViewArticleIdChange: (articleId: string) => void;
  blockSearch: string;
  onBlockSearchChange: (value: string) => void;
  roleFilter: string;
  onRoleFilterChange: (value: string) => void;
  blockedOnly: boolean;
  onBlockedOnlyChange: (checked: boolean) => void;
  currentRoleSummaries: ArticleRoleSummary[];
  currentBlockedCount: number;
  filteredCurrentBlocks: ContentSegment[];
  visibleCurrentBlocks: ContentSegment[];
  inspectedBlock: ContentSegment | null;
  onOpenBlockForInspection: (sourceBlockId: string) => void;
  onCloseBlockInspection: () => void;
  onLoadMoreVisibleBlocks: () => void;
  controlsDisabled: boolean;
  profileState?: ReturnType<typeof useComposerProfileState>;
  allowStructuredTablesAndEndnotes?: boolean;
}

const DETAIL_SCROLL_KEYS = new Set(['PageDown', 'PageUp', 'Home', 'End', ' ']);

function isScrollUpKey(event: React.KeyboardEvent<HTMLDivElement>): boolean {
  if (event.key === 'PageUp') return true;
  return event.key === ' ' && event.shiftKey;
}

function computeDetailScrollTop(event: React.KeyboardEvent<HTMLDivElement>): number {
  const element = event.currentTarget;
  if (event.key === 'Home') return 0;
  if (event.key === 'End') return element.scrollHeight;
  const pageStep = Math.max(1, element.clientHeight - 32);
  return element.scrollTop + (isScrollUpKey(event) ? -pageStep : pageStep);
}

function handleDetailScrollKeys(event: React.KeyboardEvent<HTMLDivElement>) {
  if (!DETAIL_SCROLL_KEYS.has(event.key)) return;
  event.preventDefault();
  event.currentTarget.scrollTop = computeDetailScrollTop(event);
}

function hasBlockFormattingFindings(block: ContentSegment): boolean {
  if (block.unsupportedFormattingFlags.length > 0) return true;
  if (block.revisions.length > 0) return true;
  if (block.referencedFootnoteIds.length > 0) return true;
  return block.inlineFormatting.hasLinks;
}

function canInspectFullBlock(block: ContentSegment): boolean {
  return block.text.length > 280 || block.text.includes('\n');
}

interface SourceBlockFilterBarProps {
  blockSearch: string;
  onBlockSearchChange: (value: string) => void;
  roleFilter: string;
  onRoleFilterChange: (value: string) => void;
  blockedOnly: boolean;
  onBlockedOnlyChange: (checked: boolean) => void;
  currentRoleSummaries: ArticleRoleSummary[];
  currentBlockedCount: number;
}

function SourceBlockFilterBar(props: SourceBlockFilterBarProps) {
  const {
    blockSearch,
    onBlockSearchChange,
    roleFilter,
    onRoleFilterChange,
    blockedOnly,
    onBlockedOnlyChange,
    currentRoleSummaries,
    currentBlockedCount,
  } = props;

  return (
    <div className="space-y-2 border-b border-[#E7E2D8] bg-[#F7F4EE] p-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#625C56]"
            aria-hidden="true"
          />
          <input
            id="composer-block-search"
            type="search"
            value={blockSearch}
            onChange={(event) => onBlockSearchChange(event.target.value)}
            placeholder="Blok ara..."
            aria-label="Blok ara"
            className="w-full rounded border border-[#D6CEBE] bg-white py-1.5 pl-8 pr-2.5 text-xs text-[#1C1917] placeholder:text-[#625C56] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
          />
        </div>
        <select
          id="composer-role-filter"
          aria-label="Rol filtresi"
          value={roleFilter}
          onChange={(event) => onRoleFilterChange(event.target.value)}
          className="rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
        >
          <option value="all">Tüm roller</option>
          {currentRoleSummaries.map((summary) => (
            <option key={summary.role} value={summary.role}>
              {summary.role} ({summary.blockCount})
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <label className="inline-flex cursor-pointer items-center gap-2 text-[#57534E]">
          <input
            id="composer-blocked-only"
            type="checkbox"
            checked={blockedOnly}
            onChange={(event) => onBlockedOnlyChange(event.target.checked)}
            className="accent-[#9A3412]"
          />
          <span>Yalnızca engelli</span>
        </label>
        <span
          className={`rounded px-2 py-0.5 font-mono-tabular text-[11px] font-medium ${
            currentBlockedCount > 0
              ? 'border border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]'
              : 'bg-[#EBE6DF] text-[#57534E]'
          }`}
        >
          {currentBlockedCount} engelli blok
        </span>
      </div>
    </div>
  );
}

interface SourceBlockCardProps {
  block: ContentSegment;
  onOpenBlockForInspection: (sourceBlockId: string) => void;
  allowStructuredTablesAndEndnotes?: boolean;
}

function SourceBlockCard({
  block,
  onOpenBlockForInspection,
  allowStructuredTablesAndEndnotes = false,
}: SourceBlockCardProps) {
  const blocked = blockIsBlocked(block, { allowStructuredTablesAndEndnotes });
  return (
    <article
      className={`rounded border p-2.5 ${
        blocked ? 'border-[#F59E0B] border-l-4 bg-[#FFFBEB]' : 'border-[#E7E2D8] bg-white'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <code className="font-mono-tabular text-xs font-medium text-[#57534E]">
            {block.sourceBlockId}
          </code>
          {blocked && (
            <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B] bg-[#FEF3C7] px-1.5 py-0.5 text-[11px] font-semibold text-[#92400E]">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              Engelli
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {block.styleName && (
            <span className="rounded border border-[#E7E2D8] bg-[#FBF9F5] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[#625C56]">
              {block.styleName}
            </span>
          )}
          <span className="rounded bg-[#F3EFE6] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
            {block.role}
          </span>
          {canInspectFullBlock(block) && (
            <button
              type="button"
              onClick={() => onOpenBlockForInspection(block.sourceBlockId)}
              aria-label={`Tam metni incele — ${block.sourceBlockId}`}
              className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#9A3412] hover:bg-[#FFF7ED] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
            >
              Tam metni incele
            </button>
          )}
        </div>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-5 text-[#1C1917]">
        {block.text || '(Boş kaynak bloğu)'}
      </p>
      {hasBlockFormattingFindings(block) ? (
        <p className="mt-1.5 text-[11px] text-[#9A3412]">
          Biçim bulguları: {block.unsupportedFormattingFlags.join(', ') || 'yok'} · değişiklik:{' '}
          {block.revisions.length} · dipnot: {block.referencedFootnoteIds.length} · bağlantı:{' '}
          {block.inlineFormatting.hasLinks ? 'var' : 'yok'}
        </p>
      ) : null}
    </article>
  );
}

interface SourceBlockDetailPanelProps {
  articleTitle: string;
  inspectedBlock: ContentSegment;
  onCloseBlockInspection: () => void;
}

function SourceBlockDetailPanel({
  articleTitle,
  inspectedBlock,
  onCloseBlockInspection,
}: SourceBlockDetailPanelProps) {
  return (
    <section className="border-t border-[#E7E2D8] bg-[#FBF9F5] p-3" aria-label="Seçili kaynak bloğu">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-xs font-semibold text-[#1C1917]">
            Tam kaynak bloğu · <code className="font-mono-tabular">{inspectedBlock.sourceBlockId}</code>
          </h4>
          <p className="mt-1 text-[11px] text-[#625C56]">
            {inspectedBlock.role}
            {inspectedBlock.styleName ? ` · ${inspectedBlock.styleName}` : ''} · {inspectedBlock.text.length}{' '}
            karakter
          </p>
        </div>
        <button
          type="button"
          onClick={onCloseBlockInspection}
          className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#57534E] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
        >
          Kapat
        </button>
      </div>
      <div
        data-testid="selected-block-detail-scroll"
        role="region"
        aria-label={`${articleTitle} · ${inspectedBlock.sourceBlockId} tam blok metni`}
        tabIndex={0}
        onKeyDown={handleDetailScrollKeys}
        className="max-h-60 overflow-y-auto rounded border border-[#E7E2D8] bg-white p-3 text-sm leading-6 text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
      >
        <p className="whitespace-pre-wrap break-words">{inspectedBlock.text || '(Boş kaynak bloğu)'}</p>
      </div>
    </section>
  );
}

interface SourceBlockInspectorProps {
  currentArticle: StructuredArticle;
  blockSearch: string;
  onBlockSearchChange: (value: string) => void;
  roleFilter: string;
  onRoleFilterChange: (value: string) => void;
  blockedOnly: boolean;
  onBlockedOnlyChange: (checked: boolean) => void;
  currentRoleSummaries: ArticleRoleSummary[];
  currentBlockedCount: number;
  filteredCurrentBlocks: ContentSegment[];
  visibleCurrentBlocks: ContentSegment[];
  inspectedBlock: ContentSegment | null;
  onOpenBlockForInspection: (sourceBlockId: string) => void;
  onCloseBlockInspection: () => void;
  onLoadMoreVisibleBlocks: () => void;
  allowStructuredTablesAndEndnotes?: boolean;
}

function SourceBlockInspector(props: SourceBlockInspectorProps) {
  const {
    currentArticle,
    blockSearch,
    onBlockSearchChange,
    roleFilter,
    onRoleFilterChange,
    blockedOnly,
    onBlockedOnlyChange,
    currentRoleSummaries,
    currentBlockedCount,
    filteredCurrentBlocks,
    visibleCurrentBlocks,
    inspectedBlock,
    onOpenBlockForInspection,
    onCloseBlockInspection,
    onLoadMoreVisibleBlocks,
    allowStructuredTablesAndEndnotes = false,
  } = props;

  return (
    <div
      className="overflow-hidden rounded-md border border-[#E7E2D8] bg-white"
      aria-label={`${currentArticle.title} kaynak blokları`}
    >
      <SourceBlockFilterBar
        blockSearch={blockSearch}
        onBlockSearchChange={onBlockSearchChange}
        roleFilter={roleFilter}
        onRoleFilterChange={onRoleFilterChange}
        blockedOnly={blockedOnly}
        onBlockedOnlyChange={onBlockedOnlyChange}
        currentRoleSummaries={currentRoleSummaries}
        currentBlockedCount={currentBlockedCount}
      />

      <div
        className="max-h-80 space-y-2 overflow-y-auto p-2.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
        tabIndex={0}
        role="region"
        aria-label={`${currentArticle.title} filtrelenmiş kaynak blokları`}
      >
        {visibleCurrentBlocks.map((block) => (
          <SourceBlockCard
            key={block.sourceBlockId}
            block={block}
            onOpenBlockForInspection={onOpenBlockForInspection}
            allowStructuredTablesAndEndnotes={allowStructuredTablesAndEndnotes}
          />
        ))}
        {visibleCurrentBlocks.length === 0 && (
          <p className="py-6 text-center text-xs text-[#625C56]">
            Seçili filtrelere uyan kaynak bloğu bulunamadı.
          </p>
        )}
      </div>

      {inspectedBlock && (
        <SourceBlockDetailPanel
          articleTitle={currentArticle.title}
          inspectedBlock={inspectedBlock}
          onCloseBlockInspection={onCloseBlockInspection}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E7E2D8] bg-[#F7F4EE] px-3 py-2 text-xs">
        <span className="font-mono-tabular text-[#57534E]">
          {visibleCurrentBlocks.length} / {filteredCurrentBlocks.length} blok gösteriliyor
        </span>
        {visibleCurrentBlocks.length < filteredCurrentBlocks.length && (
          <button
            type="button"
            onClick={onLoadMoreVisibleBlocks}
            className="font-semibold text-[#9A3412] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
          >
            Daha fazla yükle
          </button>
        )}
      </div>
    </div>
  );
}

interface ComposerModeFieldsetProps {
  mode: ComposerMode;
  onSelectMode: (mode: ComposerMode) => void;
  controlsDisabled: boolean;
}

function ComposerModeFieldset({ mode, onSelectMode, controlsDisabled }: ComposerModeFieldsetProps) {
  return (
    <fieldset className="space-y-2" disabled={controlsDisabled}>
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
            onChange={() => onSelectMode('single')}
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
            onChange={() => onSelectMode('issue')}
            className="accent-[#9A3412]"
          />
          Sayı oluşturma (en az iki makale)
        </label>
      </div>
    </fieldset>
  );
}

interface PlannedArticlesFieldsetProps {
  plannedNonSampleArticles: StructuredArticle[];
  selectedArticleIds: string[];
  articleMappings: ComposerArticleMappings;
  planByArticleId: ReadonlyMap<string, IssuePlanArticleItem>;
  onToggleArticle: (articleId: string, checked: boolean) => void;
  controlsDisabled: boolean;
}

function PlannedArticlesFieldset(props: PlannedArticlesFieldsetProps) {
  const {
    plannedNonSampleArticles,
    selectedArticleIds,
    articleMappings,
    planByArticleId,
    onToggleArticle,
    controlsDisabled,
  } = props;

  return (
    <fieldset
      className="space-y-1.5 rounded border border-[#E7E2D8] bg-white p-3"
      disabled={controlsDisabled}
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
}

interface IdmlSourceSelectorProps {
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  sourceIdml: UploadedFileRecord | undefined;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  controlsDisabled: boolean;
}

function IdmlSourceSelector({
  idmlSources,
  sourceIdmlFileId,
  sourceIdml,
  onSourceIdmlFileIdChange,
  controlsDisabled,
}: IdmlSourceSelectorProps) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-idml">
        Tek kaynak IDML
      </label>
      <select
        id="composer-idml"
        className={COMPOSER_INPUT_CLASS}
        value={sourceIdmlFileId}
        onChange={(event) => onSourceIdmlFileIdChange(event.target.value)}
        disabled={controlsDisabled}
      >
        {idmlSources.map((file) => (
          <option key={file.fileId} value={file.fileId}>
            {file.originalName} · {file.sha256.slice(0, 12)}
          </option>
        ))}
      </select>
      <p className="break-all text-xs text-[#625C56]">
        Kaynak SHA-256: <code className="font-mono-tabular">{sourceIdml?.sha256 ?? 'kaynak seçilmedi'}</code>
      </p>
    </div>
  );
}

export function ComposerDraftSourceSection(props: ComposerDraftSourceSectionProps) {
  const {
    idmlSources,
    sourceIdmlFileId,
    sourceIdml,
    onSourceIdmlFileIdChange,
    mode,
    onSelectMode,
    plannedNonSampleArticles,
    selectedArticleIds,
    selectedArticles,
    totalSelectedBlocks,
    articleMappings,
    planByArticleId,
    onToggleArticle,
    modeCountValid,
    currentArticle,
    onViewArticleIdChange,
    blockSearch,
    onBlockSearchChange,
    roleFilter,
    onRoleFilterChange,
    blockedOnly,
    onBlockedOnlyChange,
    currentRoleSummaries,
    currentBlockedCount,
    filteredCurrentBlocks,
    visibleCurrentBlocks,
    inspectedBlock,
    onOpenBlockForInspection,
    onCloseBlockInspection,
    onLoadMoreVisibleBlocks,
    controlsDisabled,
    profileState,
    allowStructuredTablesAndEndnotes = false,
  } = props;

  return (
    <section className={`${COMPOSER_PANEL_CLASS} space-y-3 p-4`} aria-labelledby="composer-source-heading">
      <div className="flex items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2.5">
        <h3 id="composer-source-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]">
          <FileText className="h-4 w-4 text-[#9A3412]" />
          1. Kaynak seçimi
        </h3>
        <span className="font-mono-tabular text-xs text-[#625C56]">
          {selectedArticles.length} makale · {totalSelectedBlocks} blok
        </span>
      </div>

      <IdmlSourceSelector
        idmlSources={idmlSources}
        sourceIdmlFileId={sourceIdmlFileId}
        sourceIdml={sourceIdml}
        onSourceIdmlFileIdChange={onSourceIdmlFileIdChange}
        controlsDisabled={controlsDisabled}
      />

      {profileState && (
        <ComposerProfileSelectorCard
          inputClass={COMPOSER_INPUT_CLASS}
          profileState={profileState}
          disabled={controlsDisabled}
        />
      )}

      <ComposerModeFieldset mode={mode} onSelectMode={onSelectMode} controlsDisabled={controlsDisabled} />

      <PlannedArticlesFieldset
        plannedNonSampleArticles={plannedNonSampleArticles}
        selectedArticleIds={selectedArticleIds}
        articleMappings={articleMappings}
        planByArticleId={planByArticleId}
        onToggleArticle={onToggleArticle}
        controlsDisabled={controlsDisabled}
      />

      {!modeCountValid && (
        <p className="text-sm font-medium text-[#9A3412]">
          {mode === 'issue'
            ? 'Sayı oluşturmak için en az iki makale seçin.'
            : 'Tek makale modunda bir makale seçin.'}
        </p>
      )}

      {selectedArticles.length > 0 && (
        <div className="space-y-1.5">
          <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-current-article">
            Etkin makale
          </label>
          <select
            id="composer-current-article"
            className={COMPOSER_INPUT_CLASS}
            value={currentArticle?.articleId ?? ''}
            onChange={(event) => onViewArticleIdChange(event.target.value)}
          >
            {selectedArticles.map((article) => (
              <option key={article.articleId} value={article.articleId}>
                {article.title}
              </option>
            ))}
          </select>
        </div>
      )}

      {currentArticle && (
        <SourceBlockInspector
          currentArticle={currentArticle}
          blockSearch={blockSearch}
          onBlockSearchChange={onBlockSearchChange}
          roleFilter={roleFilter}
          onRoleFilterChange={onRoleFilterChange}
          blockedOnly={blockedOnly}
          onBlockedOnlyChange={onBlockedOnlyChange}
          currentRoleSummaries={currentRoleSummaries}
          currentBlockedCount={currentBlockedCount}
          filteredCurrentBlocks={filteredCurrentBlocks}
          visibleCurrentBlocks={visibleCurrentBlocks}
          inspectedBlock={inspectedBlock}
          onOpenBlockForInspection={onOpenBlockForInspection}
          onCloseBlockInspection={onCloseBlockInspection}
          onLoadMoreVisibleBlocks={onLoadMoreVisibleBlocks}
          allowStructuredTablesAndEndnotes={allowStructuredTablesAndEndnotes}
        />
      )}
    </section>
  );
}
