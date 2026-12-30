import React from 'react';
import { FileText, Search } from 'lucide-react';
import type {
  ContentSegment,
  StructuredArticle,
  UploadedFileRecord,
} from '../../packages/contracts/src/index.ts';
import {
  blockIsBlocked,
  type ComposerBlockStatusFilter,
  type ComposerMapping,
  isBlockMapped,
  type PaginationSlice,
} from '../lib/issue-composer.ts';
import type { EnrichedArticleReadinessItem } from './ComposerReviewColumn.tsx';
import { handleDetailScrollKeys } from './composerPanelHelpers.ts';

export interface ComposerSourceColumnProps {
  panelClass: string;
  inputClass: string;
  compactInputClass: string;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  sourceIdml: UploadedFileRecord | undefined;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  mode: 'single' | 'issue';
  onSelectSingleMode: () => void;
  onSelectIssueMode: () => void;
  plannedRealArticles: StructuredArticle[];
  selectedArticles: StructuredArticle[];
  selectedArticleIdSet: Set<string>;
  readinessByArticleId: Map<string, EnrichedArticleReadinessItem>;
  onToggleArticle: (articleId: string, checked: boolean) => void;
  modeCountValid: boolean;
  currentArticle: StructuredArticle | undefined;
  onViewArticleIdChange: (articleId: string) => void;
  currentBlocksCount: number;
  blockSearch: string;
  onBlockSearchChange: (value: string) => void;
  roleFilter: string;
  onRoleFilterChange: (value: string) => void;
  currentRoles: string[];
  currentRoleCounts: Map<string, number>;
  statusFilter: ComposerBlockStatusFilter;
  onStatusFilterChange: (value: ComposerBlockStatusFilter) => void;
  col1Slice: PaginationSlice<ContentSegment>;
  onCol1PageChange: (updater: (prev: number) => number) => void;
  currentMappingByBlockId: Map<string, ComposerMapping>;
  currentSkipPerBlockCharStyle: boolean;
  inspectedBlock: ContentSegment | null;
  onOpenBlockForInspection: (sourceBlockId: string) => void;
  onCloseInspectedBlock: () => void;
  disabled: boolean;
}

const SOURCE_STATUS_PILLS = [
  ['all', 'Tümü'],
  ['unmapped', 'Eşlenmemiş'],
  ['blocked', 'Engelli'],
] as const;

function hasFormattingFindings(block: ContentSegment): boolean {
  if (block.unsupportedFormattingFlags.length > 0) return true;
  if (block.revisions.length > 0) return true;
  if (block.referencedFootnoteIds.length > 0) return true;
  return block.inlineFormatting.hasLinks;
}

function getBlockStatusPresentation(blocked: boolean, mapped: boolean): {
  label: string;
  tone: string;
} {
  if (blocked) return { label: 'Engelli', tone: 'text-[#9A3412]' };
  if (mapped) return { label: 'Eşlendi', tone: 'text-[#15803D]' };
  return { label: 'Eşlenmemiş', tone: 'text-[#625C56]' };
}

const SourceBlockCard: React.FC<{
  block: ContentSegment;
  mapping: ComposerMapping | undefined;
  skipPerBlockCharStyle: boolean;
  onInspect: (sourceBlockId: string) => void;
}> = ({ block, mapping, skipPerBlockCharStyle, onInspect }) => {
  const blocked = blockIsBlocked(block);
  const mapped = isBlockMapped(block, mapping, skipPerBlockCharStyle);
  const canInspectFullText = block.text.length > 280 || block.text.includes('\n');
  const status = getBlockStatusPresentation(blocked, mapped);

  return (
    <article
      className={`rounded border p-2.5 ${
        blocked ? 'border-[#F59E0B] border-l-4 bg-[#FFFBEB]' : 'border-[#E7E2D8] bg-white'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <code className="font-mono-tabular text-xs font-medium text-[#57534E]">
          {block.sourceBlockId} · #{block.orderIndex + 1}
        </code>
        <div className="flex flex-wrap items-center gap-1">
          <span className="rounded bg-[#F5F2EC] px-1.5 py-0.5 text-[11px] font-medium text-[#57534E]">
            {block.role}
          </span>
          <span className={`text-[11px] font-medium ${status.tone}`}>{status.label}</span>
          {canInspectFullText && (
            <button
              type="button"
              onClick={() => onInspect(block.sourceBlockId)}
              aria-label={`Tam metni incele — ${block.sourceBlockId}`}
              className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#9A3412] hover:bg-[#FFF7ED] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
            >
              Tam metni incele
            </button>
          )}
        </div>
      </div>
      <p className="mt-1.5 line-clamp-2 whitespace-pre-wrap break-words text-xs text-[#1C1917]">
        {block.text || '(Boş kaynak bloğu)'}
      </p>
      {hasFormattingFindings(block) && (
        <p className="mt-1.5 text-[11px] text-[#9A3412]">
          Biçim bulguları: {block.unsupportedFormattingFlags.join(', ') || 'yok'} · değişiklik:{' '}
          {block.revisions.length} · dipnot: {block.referencedFootnoteIds.length} · bağlantı:{' '}
          {block.inlineFormatting.hasLinks ? 'var' : 'yok'}
        </p>
      )}
    </article>
  );
};

const InspectedBlockPanel: React.FC<{
  articleTitle: string;
  block: ContentSegment;
  onClose: () => void;
}> = ({ articleTitle, block, onClose }) => (
  <section
    className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3"
    aria-label="Seçili kaynak bloğu"
  >
    <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h4 className="text-xs font-semibold text-[#1C1917]">
          Tam kaynak bloğu · <code className="font-mono-tabular">{block.sourceBlockId}</code>
        </h4>
        <p className="mt-1 text-[11px] text-[#625C56]">
          {block.role}
          {block.styleName ? ` · ${block.styleName}` : ''} · {block.text.length} karakter
        </p>
      </div>
      <button
        type="button"
        onClick={onClose}
        className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#57534E] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
      >
        Kapat
      </button>
    </div>
    <div
      data-testid="selected-block-detail-scroll"
      role="region"
      aria-label={`${articleTitle} · ${block.sourceBlockId} tam blok metni`}
      tabIndex={0}
      onKeyDown={handleDetailScrollKeys}
      className="max-h-60 overflow-y-auto rounded border border-[#E7E2D8] bg-white p-3 text-sm leading-6 text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
    >
      <p className="whitespace-pre-wrap break-words">{block.text || '(Boş kaynak bloğu)'}</p>
    </div>
  </section>
);

const SourceBlockFilterControls: React.FC<{
  compactInputClass: string;
  blockSearch: string;
  onBlockSearchChange: (value: string) => void;
  roleFilter: string;
  onRoleFilterChange: (value: string) => void;
  currentRoles: string[];
  currentRoleCounts: Map<string, number>;
  statusFilter: ComposerBlockStatusFilter;
  onStatusFilterChange: (value: ComposerBlockStatusFilter) => void;
}> = ({
  compactInputClass,
  blockSearch,
  onBlockSearchChange,
  roleFilter,
  onRoleFilterChange,
  currentRoles,
  currentRoleCounts,
  statusFilter,
  onStatusFilterChange,
}) => (
  <>
    <div className="grid grid-cols-12 gap-1.5">
      <div className="relative col-span-7">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#625C56]" />
        <input
          id="composer-col1-search"
          aria-label="Blok ara"
          type="search"
          value={blockSearch}
          onChange={(event) => onBlockSearchChange(event.target.value)}
          placeholder="Blok ara..."
          className={`${compactInputClass} pl-7`}
        />
      </div>
      <div className="col-span-5">
        <select
          id="composer-col1-role"
          aria-label="Kaynak blok rol filtresi"
          value={roleFilter}
          onChange={(event) => onRoleFilterChange(event.target.value)}
          className={compactInputClass}
        >
          <option value="all">Tüm roller</option>
          {currentRoles.map((role) => (
            <option key={role} value={role}>
              {role} ({currentRoleCounts.get(role) ?? 0})
            </option>
          ))}
        </select>
      </div>
    </div>

    <div
      className="flex flex-wrap items-center gap-1.5"
      role="group"
      aria-label="Kaynak blok durum filtresi"
    >
      {SOURCE_STATUS_PILLS.map(([value, label]) => {
        const active = statusFilter === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={active}
            onClick={() => onStatusFilterChange(value)}
            className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
              active
                ? 'bg-[#1C1917] text-white'
                : 'border border-[#D6CEBE] bg-white text-[#57534E] hover:bg-[#F5F2EC]'
            }`}
          >
            {label}
          </button>
        );
      })}
    </div>
  </>
);

const SourceBlockListAndPager: React.FC<{
  articleTitle: string;
  col1Slice: PaginationSlice<ContentSegment>;
  onCol1PageChange: (updater: (prev: number) => number) => void;
  currentMappingByBlockId: Map<string, ComposerMapping>;
  currentSkipPerBlockCharStyle: boolean;
  inspectedBlock: ContentSegment | null;
  onOpenBlockForInspection: (sourceBlockId: string) => void;
  onCloseInspectedBlock: () => void;
}> = ({
  articleTitle,
  col1Slice,
  onCol1PageChange,
  currentMappingByBlockId,
  currentSkipPerBlockCharStyle,
  inspectedBlock,
  onOpenBlockForInspection,
  onCloseInspectedBlock,
}) => (
  <>
    <div
      className="max-h-[300px] space-y-2 overflow-y-auto pr-1"
      tabIndex={0}
      role="region"
      aria-label={`${articleTitle} filtrelenmiş kaynak blokları`}
    >
      {col1Slice.items.map((block) => (
        <SourceBlockCard
          key={block.sourceBlockId}
          block={block}
          mapping={currentMappingByBlockId.get(block.sourceBlockId)}
          skipPerBlockCharStyle={currentSkipPerBlockCharStyle}
          onInspect={onOpenBlockForInspection}
        />
      ))}
      {col1Slice.items.length === 0 && (
        <p className="rounded border border-dashed border-[#D6CEBE] bg-white p-3 text-center text-xs text-[#625C56]">
          Filtreye uyan kaynak bloğu bulunamadı.
        </p>
      )}
    </div>

    {inspectedBlock && (
      <InspectedBlockPanel
        articleTitle={articleTitle}
        block={inspectedBlock}
        onClose={onCloseInspectedBlock}
      />
    )}

    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E7E2D8] pt-2 text-xs">
      <button
        type="button"
        disabled={col1Slice.page <= 1}
        onClick={() => onCol1PageChange((p) => Math.max(1, p - 1))}
        className="rounded border border-[#D6CEBE] bg-white px-2.5 py-1 font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-40"
      >
        Önceki
      </button>
      <span className="font-mono-tabular text-[#57534E]">
        Sayfa {col1Slice.page} / {col1Slice.totalPages}
      </span>
      <button
        type="button"
        disabled={col1Slice.page >= col1Slice.totalPages}
        onClick={() => onCol1PageChange((p) => Math.min(col1Slice.totalPages, p + 1))}
        className="rounded border border-[#D6CEBE] bg-white px-2.5 py-1 font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-40"
      >
        Sonraki
      </button>
    </div>
  </>
);

const SourceActiveArticlePanel: React.FC<{
  inputClass: string;
  compactInputClass: string;
  selectedArticles: StructuredArticle[];
  currentArticle: StructuredArticle | undefined;
  onViewArticleIdChange: (articleId: string) => void;
  currentBlocksCount: number;
  blockSearch: string;
  onBlockSearchChange: (value: string) => void;
  roleFilter: string;
  onRoleFilterChange: (value: string) => void;
  currentRoles: string[];
  currentRoleCounts: Map<string, number>;
  statusFilter: ComposerBlockStatusFilter;
  onStatusFilterChange: (value: ComposerBlockStatusFilter) => void;
  col1Slice: PaginationSlice<ContentSegment>;
  onCol1PageChange: (updater: (prev: number) => number) => void;
  currentMappingByBlockId: Map<string, ComposerMapping>;
  currentSkipPerBlockCharStyle: boolean;
  inspectedBlock: ContentSegment | null;
  onOpenBlockForInspection: (sourceBlockId: string) => void;
  onCloseInspectedBlock: () => void;
}> = (props) => {
  const { inputClass, selectedArticles, currentArticle, onViewArticleIdChange, currentBlocksCount } =
    props;

  return (
    <div className="space-y-2.5 border-t border-[#E7E2D8] pt-3">
      <div className="space-y-1">
        <label
          className="block text-xs font-semibold text-[#57534E]"
          htmlFor="composer-current-article"
        >
          Etkin makale
        </label>
        <select
          id="composer-current-article"
          className={inputClass}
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

      {currentArticle && (
        <div className="space-y-2" aria-label={`${currentArticle.title} kaynak blokları`}>
          <p className="break-all text-xs text-[#625C56]">
            {currentBlocksCount} sıralı blok · DOCX SHA-256{' '}
            <code className="font-mono-tabular">
              {currentArticle.sourceSha256.slice(0, 16)}…
            </code>
          </p>
          <SourceBlockFilterControls {...props} />
          <SourceBlockListAndPager
            articleTitle={currentArticle.title}
            col1Slice={props.col1Slice}
            onCol1PageChange={props.onCol1PageChange}
            currentMappingByBlockId={props.currentMappingByBlockId}
            currentSkipPerBlockCharStyle={props.currentSkipPerBlockCharStyle}
            inspectedBlock={props.inspectedBlock}
            onOpenBlockForInspection={props.onOpenBlockForInspection}
            onCloseInspectedBlock={props.onCloseInspectedBlock}
          />
        </div>
      )}
    </div>
  );
};

const SourceScopeFieldset: React.FC<{
  mode: 'single' | 'issue';
  disabled: boolean;
  onSelectSingleMode: () => void;
  onSelectIssueMode: () => void;
}> = ({ mode, disabled, onSelectSingleMode, onSelectIssueMode }) => (
  <fieldset className="space-y-2" disabled={disabled}>
    <legend className="mb-1.5 text-xs font-semibold text-[#57534E]">Oluşturma kapsamı</legend>
    <label
      className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-sm text-[#1C1917] ${
        mode === 'single'
          ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]/15'
          : 'border-[#E7E2D8] bg-white'
      }`}
    >
      <input
        type="radio"
        name="composer-mode"
        checked={mode === 'single'}
        onChange={onSelectSingleMode}
        className="mt-1 accent-[#9A3412]"
      />
      <span>
        <span className="block font-medium">Tek makale</span>
        <span className="block text-xs text-[#625C56]">Yalnızca seçili tekil Story çıktısı</span>
      </span>
    </label>
    <label
      className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-sm text-[#1C1917] ${
        mode === 'issue'
          ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]/15'
          : 'border-[#E7E2D8] bg-white'
      }`}
    >
      <input
        type="radio"
        name="composer-mode"
        checked={mode === 'issue'}
        onChange={onSelectIssueMode}
        className="mt-1 accent-[#9A3412]"
      />
      <span>
        <span className="block font-medium">Sayı oluşturma (en az iki makale)</span>
        <span className="block text-xs text-[#625C56]">Çoklu makale birleştirme ve indeksleme</span>
      </span>
    </label>
  </fieldset>
);

const SourcePlannedArticlesFieldset: React.FC<{
  plannedRealArticles: StructuredArticle[];
  selectedArticleIdSet: Set<string>;
  readinessByArticleId: Map<string, EnrichedArticleReadinessItem>;
  disabled: boolean;
  onToggleArticle: (articleId: string, checked: boolean) => void;
}> = ({
  plannedRealArticles,
  selectedArticleIdSet,
  readinessByArticleId,
  disabled,
  onToggleArticle,
}) => (
  <fieldset
    className="max-h-56 space-y-1 overflow-y-auto rounded border border-[#E7E2D8] bg-white p-2.5"
    disabled={disabled}
  >
    <legend className="px-1 text-xs font-semibold text-[#57534E]">
      Sayı planındaki makaleler
    </legend>
    {plannedRealArticles.map((article) => {
      const readiness = readinessByArticleId.get(article.articleId);
      return (
        <label
          key={article.articleId}
          className="flex cursor-pointer items-start gap-2 rounded p-1.5 text-sm text-[#1C1917] hover:bg-[#FBF9F5]"
        >
          <input
            type="checkbox"
            className="mt-1 accent-[#9A3412]"
            checked={selectedArticleIdSet.has(article.articleId)}
            onChange={(event) => onToggleArticle(article.articleId, event.target.checked)}
          />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="block font-medium leading-snug">{article.title}</span>
            <span className="block font-mono-tabular text-xs text-[#625C56]">
              {readiness?.targetStoryId || article.sourceFileName} · {article.segments.length} blok
            </span>
          </span>
        </label>
      );
    })}
    {plannedRealArticles.length === 0 && (
      <p className="text-sm text-[#625C56]">Sayı planında gerçek makale yok.</p>
    )}
  </fieldset>
);

export const ComposerSourceColumn: React.FC<ComposerSourceColumnProps> = (props) => {
  const {
    panelClass,
    inputClass,
    idmlSources,
    sourceIdmlFileId,
    sourceIdml,
    onSourceIdmlFileIdChange,
    mode,
    onSelectSingleMode,
    onSelectIssueMode,
    plannedRealArticles,
    selectedArticles,
    selectedArticleIdSet,
    readinessByArticleId,
    onToggleArticle,
    modeCountValid,
    disabled,
  } = props;

  return (
    <section
      className={`${panelClass} space-y-3 p-4 xl:col-span-3`}
      aria-labelledby="composer-source-heading"
    >
      <div className="flex items-center justify-between border-b border-[#E7E2D8] pb-2">
        <h3
          id="composer-source-heading"
          className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"
        >
          <FileText className="h-4 w-4 text-[#9A3412]" />
          1. Kaynak seçimi
        </h3>
        <span className="font-mono-tabular text-[11px] text-[#625C56]">
          {selectedArticles.length} / {plannedRealArticles.length} seçili
        </span>
      </div>

      <div className="space-y-1">
        <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-idml">
          Tek kaynak IDML
        </label>
        <select
          id="composer-idml"
          className={inputClass}
          value={sourceIdmlFileId}
          onChange={(event) => onSourceIdmlFileIdChange(event.target.value)}
          disabled={disabled}
        >
          {idmlSources.map((file) => (
            <option key={file.fileId} value={file.fileId}>
              {file.originalName} · {file.sha256.slice(0, 12)}
            </option>
          ))}
        </select>
        <p className="break-all text-xs text-[#625C56]">
          Kaynak SHA-256:{' '}
          <code className="font-mono-tabular">{sourceIdml?.sha256 ?? 'kaynak seçilmedi'}</code>
        </p>
      </div>

      <SourceScopeFieldset
        mode={mode}
        disabled={disabled}
        onSelectSingleMode={onSelectSingleMode}
        onSelectIssueMode={onSelectIssueMode}
      />

      <SourcePlannedArticlesFieldset
        plannedRealArticles={plannedRealArticles}
        selectedArticleIdSet={selectedArticleIdSet}
        readinessByArticleId={readinessByArticleId}
        disabled={disabled}
        onToggleArticle={onToggleArticle}
      />

      {!modeCountValid && (
        <p className="text-sm font-medium text-[#9A3412]">
          {mode === 'issue'
            ? 'Sayı oluşturmak için en az iki makale seçin.'
            : 'Tek makale modunda bir makale seçin.'}
        </p>
      )}

      {selectedArticles.length > 0 && <SourceActiveArticlePanel {...props} />}
    </section>
  );
};
