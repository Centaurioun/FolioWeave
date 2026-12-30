import React from 'react';
import { Layers } from 'lucide-react';
import type {
  CompositionEmphasisStyleMappings,
  ContentSegment,
  IdmlStoryRecord,
  IdmlStyleRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisRequirements,
  type BlockDirectEmphasisKey,
  blockIsBlocked,
  blockNeedsCharacterStyle,
  type ComposerBlockStatusFilter,
  type ComposerMapping,
  type ComposerPageSize,
  isBlockMapped,
  isRoleAmbiguityCoveredByEmphasisMappings,
  type IssueEmphasisPaletteState,
  type IssueEmphasisRequirements,
  type PaginationSlice,
  type RoleStyleSummary,
} from '../lib/issue-composer.ts';
import { ComposerBulkMappingToolbar } from './ComposerBulkMappingToolbar.tsx';
import { ComposerEmphasisPaletteSection } from './ComposerEmphasisControls.tsx';
import type { ArticleComposerMappingState } from './composerEmphasisPalette.ts';

export interface ComposerMappingColumnProps {
  panelClass: string;
  inputClass: string;
  compactInputClass: string;
  busy: boolean;
  disabled: boolean;
  currentArticle: StructuredArticle | undefined;
  currentBlocksCount: number;
  filteredCurrentBlocksCount: number;
  col2Slice: PaginationSlice<ContentSegment>;
  onCol2PageChange: (updater: (prev: number) => number) => void;
  plannedStorySeedCount: number;
  bulkStoryId: string;
  onBulkStoryIdChange: (value: string) => void;
  availableStoriesForCurrentArticle: IdmlStoryRecord[];
  activeEditableStoriesCount: number;
  onSeedFromPlan: () => void;
  onBulkApplyStory: () => void;
  bulkRole: string;
  onBulkRoleChange: (value: string) => void;
  currentRoles: string[];
  currentRoleCounts: Map<string, number>;
  bulkParagraphStyleId: string;
  onBulkParagraphStyleIdChange: (value: string) => void;
  paragraphStyles: IdmlStyleRecord[];
  bulkCharacterStyleId: string;
  onBulkCharacterStyleIdChange: (value: string) => void;
  characterStyles: IdmlStyleRecord[];
  stylesById: Map<string, IdmlStyleRecord>;
  onBulkApplyRoleStyle: () => void;
  copySourceArticleId: string;
  onCopySourceArticleIdChange: (value: string) => void;
  copyableSourceArticles: StructuredArticle[];
  onCopyRoleStyles: () => void;
  autoSyncSiblings: boolean;
  onToggleAutoSyncSiblings: () => void;
  bulkFeedback: string;
  roleFilter: string;
  onRoleFilterChange: (value: string) => void;
  statusFilter: ComposerBlockStatusFilter;
  onStatusFilterChange: (value: ComposerBlockStatusFilter) => void;
  pageSize: ComposerPageSize;
  onPageSizeChange: (value: ComposerPageSize) => void;
  currentMappingByBlockId: Map<string, ComposerMapping>;
  currentSkipPerBlockCharStyle: boolean;
  currentRoleSummaryByRole: Map<string, RoleStyleSummary>;
  currentEmphasisRequirements: ArticleEmphasisRequirements | undefined;
  currentSanitizedEmphasis: CompositionEmphasisStyleMappings | undefined;
  onUpdateMapping: (
    article: StructuredArticle,
    block: ContentSegment,
    field: 'storyId' | 'styleId' | 'characterStyleId',
    value: string
  ) => void;
  issueEmphasisRequirements: IssueEmphasisRequirements;
  issueEmphasisPalette: IssueEmphasisPaletteState;
  currentArticleMappingForPalette: ArticleComposerMappingState | undefined;
  currentArticleOverrideCount: number;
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

interface BlockMappingCardProps {
  article: StructuredArticle;
  block: ContentSegment;
  mapping: ComposerMapping | undefined;
  skipPerBlockCharStyle: boolean;
  roleSummary: RoleStyleSummary | undefined;
  emphasisRequirements: ArticleEmphasisRequirements | undefined;
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined;
  availableStories: IdmlStoryRecord[];
  paragraphStyles: IdmlStyleRecord[];
  characterStyles: IdmlStyleRecord[];
  compactInputClass: string;
  disabled: boolean;
  onUpdateMapping: ComposerMappingColumnProps['onUpdateMapping'];
}

function resolveBlockAmbiguityCovered(
  roleSummary: RoleStyleSummary | undefined,
  emphasisRequirements: ArticleEmphasisRequirements | undefined,
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined
): boolean {
  if (!roleSummary?.hasAmbiguousDirectEmphasis) return true;
  if (!emphasisRequirements) return false;
  return isRoleAmbiguityCoveredByEmphasisMappings(
    roleSummary,
    emphasisRequirements,
    sanitizedEmphasis
  );
}

function getMappingBadgeStyle(blocked: boolean, mapped: boolean): {
  label: string;
  className: string;
} {
  if (blocked) return { label: 'Engelli', className: 'bg-[#FEF3C7] text-[#92400E]' };
  if (mapped) return { label: 'Eşlendi', className: 'bg-[#DCFCE7] text-[#15803D]' };
  return { label: 'Eşlenmemiş', className: 'bg-[#F5F2EC] text-[#57534E]' };
}

const BlockMappingAlerts: React.FC<{
  blocked: boolean;
  hasAmbiguousEmphasis: boolean;
  ambiguityCovered: boolean;
  roleSummary: RoleStyleSummary | undefined;
}> = ({ blocked, hasAmbiguousEmphasis, ambiguityCovered, roleSummary }) => (
  <>
    {hasAmbiguousEmphasis && !ambiguityCovered && roleSummary && (
      <p className="text-xs font-medium text-[#9A3412]">
        Aynı rolde birden fazla farklı doğrudan vurgu (
        {roleSummary.distinctEmphasisKeys.join(', ')}) tek karakter stiline eşlenemez. Aşağıdaki
        makale düzeyi vurgu eşlemesi kartından her vurguyu eşleyin.
      </p>
    )}
    {hasAmbiguousEmphasis && ambiguityCovered && roleSummary && (
      <p className="text-xs font-medium text-[#15803D]">
        Karışık doğrudan vurgular ({roleSummary.distinctEmphasisKeys.join(', ')}) makale düzeyi
        vurgu eşlemesiyle karşılandı.
      </p>
    )}
    {blocked && (
      <p className="text-xs font-medium text-[#9A3412]">
        Bu blok desteklenmiyor veya editoryal inceleme bekliyor. Oluşturma reddedilir.
      </p>
    )}
  </>
);

const BlockMappingSelectGrid: React.FC<{
  article: StructuredArticle;
  block: ContentSegment;
  mapping: ComposerMapping | undefined;
  showPerBlockCharStyle: boolean;
  availableStories: IdmlStoryRecord[];
  paragraphStyles: IdmlStyleRecord[];
  characterStyles: IdmlStyleRecord[];
  compactInputClass: string;
  onUpdateMapping: ComposerMappingColumnProps['onUpdateMapping'];
}> = ({
  article,
  block,
  mapping,
  showPerBlockCharStyle,
  availableStories,
  paragraphStyles,
  characterStyles,
  compactInputClass,
  onUpdateMapping,
}) => (
  <div
    className={`grid grid-cols-1 gap-2 border-t border-[#E7E2D8] pt-2 ${
      showPerBlockCharStyle ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
    }`}
  >
    <div>
      <label
        className="mb-1 block text-[11px] font-medium text-[#57534E]"
        htmlFor={`story-${article.articleId}-${block.sourceBlockId}`}
      >
        Etkin Story
      </label>
      <select
        id={`story-${article.articleId}-${block.sourceBlockId}`}
        className={`${compactInputClass} font-mono-tabular`}
        value={mapping?.storyId ?? ''}
        onChange={(event) => onUpdateMapping(article, block, 'storyId', event.target.value)}
      >
        <option value="">Öykü seçin</option>
        {availableStories.map((story) => (
          <option key={story.storyId} value={story.storyId}>
            {story.storyTitle || story.storyId} · {story.storyId}
          </option>
        ))}
      </select>
    </div>
    <div>
      <label
        className="mb-1 block text-[11px] font-medium text-[#57534E]"
        htmlFor={`style-${article.articleId}-${block.sourceBlockId}`}
      >
        Mevcut paragraf stili
      </label>
      <select
        id={`style-${article.articleId}-${block.sourceBlockId}`}
        className={`${compactInputClass} font-mono-tabular`}
        value={mapping?.styleId ?? ''}
        onChange={(event) => onUpdateMapping(article, block, 'styleId', event.target.value)}
      >
        <option value="">Stil seçilmedi</option>
        {paragraphStyles.map((style) => (
          <option key={style.styleId} value={style.styleId}>
            {style.name}
          </option>
        ))}
      </select>
    </div>
    {showPerBlockCharStyle && (
      <div>
        <label
          className="mb-1 block text-[11px] font-medium text-[#57534E]"
          htmlFor={`char-${article.articleId}-${block.sourceBlockId}`}
        >
          Mevcut karakter stili
        </label>
        <select
          id={`char-${article.articleId}-${block.sourceBlockId}`}
          className={`${compactInputClass} font-mono-tabular`}
          value={mapping?.characterStyleId ?? ''}
          onChange={(event) =>
            onUpdateMapping(article, block, 'characterStyleId', event.target.value)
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
  </div>
);

const BlockMappingCard: React.FC<BlockMappingCardProps> = (props) => {
  const {
    article,
    block,
    mapping,
    skipPerBlockCharStyle,
    roleSummary,
    emphasisRequirements,
    sanitizedEmphasis,
    availableStories,
    paragraphStyles,
    characterStyles,
    compactInputClass,
    disabled,
    onUpdateMapping,
  } = props;

  const blocked = blockIsBlocked(block);
  const mapped = isBlockMapped(block, mapping, skipPerBlockCharStyle);
  const hasAmbiguousEmphasis = Boolean(roleSummary?.hasAmbiguousDirectEmphasis);
  const ambiguityCovered = resolveBlockAmbiguityCovered(
    roleSummary,
    emphasisRequirements,
    sanitizedEmphasis
  );
  const showPerBlockCharStyle =
    blockNeedsCharacterStyle(block) &&
    !hasAmbiguousEmphasis &&
    !emphasisRequirements?.hasPartialInlineFormatting;
  const badge = getMappingBadgeStyle(blocked, mapped);

  return (
    <fieldset
      className={`space-y-2 rounded-lg border bg-white p-3 ${
        blocked ? 'border-[#F59E0B] bg-[#FFFBEB]' : 'border-[#E7E2D8]'
      }`}
      disabled={blocked || disabled}
    >
      <legend className="sr-only">
        {block.sourceBlockId} · {block.role}
      </legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-mono-tabular text-xs font-semibold text-[#1C1917]">
            {block.sourceBlockId}
          </span>
          <span className="rounded bg-[#F5F2EC] px-2 py-0.5 text-[11px] font-medium text-[#57534E]">
            {block.role}
          </span>
        </div>
        <span
          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold ${badge.className}`}
        >
          {badge.label}
        </span>
      </div>
      <p className="line-clamp-2 text-xs text-[#57534E]">{block.text || '(Boş kaynak bloğu)'}</p>
      <BlockMappingSelectGrid
        article={article}
        block={block}
        mapping={mapping}
        showPerBlockCharStyle={showPerBlockCharStyle}
        availableStories={availableStories}
        paragraphStyles={paragraphStyles}
        characterStyles={characterStyles}
        compactInputClass={compactInputClass}
        onUpdateMapping={onUpdateMapping}
      />
      <BlockMappingAlerts
        blocked={blocked}
        hasAmbiguousEmphasis={hasAmbiguousEmphasis}
        ambiguityCovered={ambiguityCovered}
        roleSummary={roleSummary}
      />
    </fieldset>
  );
};

const MappingPaginationFooter: React.FC<{
  col2Slice: PaginationSlice<ContentSegment>;
  onCol2PageChange: (updater: (prev: number) => number) => void;
}> = ({ col2Slice, onCol2PageChange }) => (
  <div className="flex items-center justify-center gap-4 rounded border border-[#E7E2D8] bg-white px-4 py-2 text-xs">
    <button
      type="button"
      disabled={col2Slice.page <= 1}
      onClick={() => onCol2PageChange((p) => Math.max(1, p - 1))}
      className="font-medium text-[#57534E] hover:text-[#1C1917] disabled:opacity-40"
    >
      Önceki
    </button>
    <span className="text-[#D6CEBE]">·</span>
    <span className="font-mono-tabular font-semibold text-[#1C1917]">
      {col2Slice.page} / {col2Slice.totalPages}
    </span>
    <span className="text-[#D6CEBE]">·</span>
    <button
      type="button"
      disabled={col2Slice.page >= col2Slice.totalPages}
      onClick={() => onCol2PageChange((p) => Math.min(col2Slice.totalPages, p + 1))}
      className="font-medium text-[#9A3412] hover:underline disabled:opacity-40"
    >
      Sonraki
    </button>
  </div>
);

export const ComposerMappingColumn: React.FC<ComposerMappingColumnProps> = (props) => {
  const {
    panelClass,
    inputClass,
    compactInputClass,
    busy,
    disabled,
    currentArticle,
    currentBlocksCount,
    filteredCurrentBlocksCount,
    col2Slice,
    onCol2PageChange,
    plannedStorySeedCount,
    bulkStoryId,
    onBulkStoryIdChange,
    availableStoriesForCurrentArticle,
    activeEditableStoriesCount,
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
    stylesById,
    onBulkApplyRoleStyle,
    copySourceArticleId,
    onCopySourceArticleIdChange,
    copyableSourceArticles,
    onCopyRoleStyles,
    autoSyncSiblings,
    onToggleAutoSyncSiblings,
    bulkFeedback,
    roleFilter,
    onRoleFilterChange,
    statusFilter,
    onStatusFilterChange,
    pageSize,
    onPageSizeChange,
    currentMappingByBlockId,
    currentSkipPerBlockCharStyle,
    currentRoleSummaryByRole,
    currentEmphasisRequirements,
    currentSanitizedEmphasis,
    onUpdateMapping,
    issueEmphasisRequirements,
    issueEmphasisPalette,
    currentArticleMappingForPalette,
    currentArticleOverrideCount,
    onUpdateIssueDirectEmphasis,
    onUpdateIssueCharacterStyleEmphasis,
    onToggleArticleDirectEmphasisOverride,
    onUpdateArticleDirectEmphasisOverride,
    onToggleArticleCharacterStyleOverride,
    onUpdateArticleCharacterStyleOverride,
  } = props;

  const hasIssueEmphasis =
    issueEmphasisRequirements.directEmphasisKeys.length > 0 ||
    issueEmphasisRequirements.characterStyles.length > 0;

  return (
    <section
      className={`${panelClass} space-y-3 p-4 xl:col-span-5`}
      aria-labelledby="composer-mapping-heading"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2">
        <h3
          id="composer-mapping-heading"
          className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"
        >
          <Layers className="h-4 w-4 text-[#9A3412]" />
          2. Story ve stil eşlemeleri
        </h3>
        <span className="font-mono-tabular text-xs text-[#625C56]">
          {filteredCurrentBlocksCount} blok · Sayfa {col2Slice.page} / {col2Slice.totalPages}
        </span>
      </div>

      <p className="text-xs leading-5 text-[#57534E]">
        Her makalenin blokları aynı Story'ye gider; iki makale aynı Story'yi paylaşamaz. Yalnızca
        etkin ve güvenli belge Story'leri sunulur.
      </p>

      {currentArticle && (
        <ComposerBulkMappingToolbar
          compactInputClass={compactInputClass}
          busy={busy}
          disabled={disabled}
          plannedStorySeedCount={plannedStorySeedCount}
          bulkStoryId={bulkStoryId}
          onBulkStoryIdChange={onBulkStoryIdChange}
          availableStoriesForCurrentArticle={availableStoriesForCurrentArticle}
          onSeedFromPlan={onSeedFromPlan}
          onBulkApplyStory={onBulkApplyStory}
          bulkRole={bulkRole}
          onBulkRoleChange={onBulkRoleChange}
          currentRoles={currentRoles}
          currentRoleCounts={currentRoleCounts}
          bulkParagraphStyleId={bulkParagraphStyleId}
          onBulkParagraphStyleIdChange={onBulkParagraphStyleIdChange}
          paragraphStyles={paragraphStyles}
          bulkCharacterStyleId={bulkCharacterStyleId}
          onBulkCharacterStyleIdChange={onBulkCharacterStyleIdChange}
          characterStyles={characterStyles}
          onBulkApplyRoleStyle={onBulkApplyRoleStyle}
          copySourceArticleId={copySourceArticleId}
          onCopySourceArticleIdChange={onCopySourceArticleIdChange}
          copyableSourceArticles={copyableSourceArticles}
          onCopyRoleStyles={onCopyRoleStyles}
          autoSyncSiblings={autoSyncSiblings}
          onToggleAutoSyncSiblings={onToggleAutoSyncSiblings}
          bulkFeedback={bulkFeedback}
        />
      )}

      {currentArticle && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#E7E2D8] bg-white px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-[#57534E]">Filtre:</span>
            <select
              id="composer-col2-role"
              aria-label="Eşleme listesi rol filtresi"
              value={roleFilter}
              onChange={(event) => onRoleFilterChange(event.target.value)}
              className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917]"
            >
              <option value="all">Tüm roller ({currentBlocksCount})</option>
              {currentRoles.map((role) => (
                <option key={role} value={role}>
                  {role} ({currentRoleCounts.get(role) ?? 0})
                </option>
              ))}
            </select>
            <select
              id="composer-col2-status"
              aria-label="Eşleme listesi durum filtresi"
              value={statusFilter}
              onChange={(event) =>
                onStatusFilterChange(event.target.value as ComposerBlockStatusFilter)
              }
              className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917]"
            >
              <option value="all">Tüm durumlar</option>
              <option value="mapped">Eşlenmiş</option>
              <option value="unmapped">Eşlenmemiş</option>
              <option value="blocked">Engelli</option>
            </select>
            <select
              id="composer-page-size"
              aria-label="Sayfa başına blok sayısı"
              value={pageSize}
              onChange={(event) => onPageSizeChange(Number(event.target.value) as ComposerPageSize)}
              className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917]"
            >
              <option value={25}>25 / sayfa</option>
              <option value={50}>50 / sayfa</option>
            </select>
          </div>
          <span className="font-mono-tabular text-[#625C56]">
            {col2Slice.items.length} / {filteredCurrentBlocksCount} gösteriliyor
          </span>
        </div>
      )}

      {currentArticle && (
        <div
          className="max-h-[36rem] space-y-2.5 overflow-y-auto pr-1"
          tabIndex={0}
          role="region"
          aria-label="Sayfalanmış blok eşleme kartları"
        >
          {col2Slice.items.map((block) => (
            <BlockMappingCard
              key={block.sourceBlockId}
              article={currentArticle}
              block={block}
              mapping={currentMappingByBlockId.get(block.sourceBlockId)}
              skipPerBlockCharStyle={currentSkipPerBlockCharStyle}
              roleSummary={currentRoleSummaryByRole.get(block.role)}
              emphasisRequirements={currentEmphasisRequirements}
              sanitizedEmphasis={currentSanitizedEmphasis}
              availableStories={availableStoriesForCurrentArticle}
              paragraphStyles={paragraphStyles}
              characterStyles={characterStyles}
              compactInputClass={compactInputClass}
              disabled={busy || disabled}
              onUpdateMapping={onUpdateMapping}
            />
          ))}
          {col2Slice.items.length === 0 && (
            <p className="rounded border border-dashed border-[#D6CEBE] bg-white p-4 text-center text-xs text-[#625C56]">
              Seçili filtrelere uyan blok bulunamadı.
            </p>
          )}
        </div>
      )}

      {hasIssueEmphasis && (
        <ComposerEmphasisPaletteSection
          issueEmphasisRequirements={issueEmphasisRequirements}
          issueEmphasisPalette={issueEmphasisPalette}
          characterStyles={characterStyles}
          stylesById={stylesById}
          inputClass={inputClass}
          disabled={busy || disabled}
          currentArticle={currentArticle}
          currentArticleEmphasisRequirements={currentEmphasisRequirements}
          currentArticleMapping={currentArticleMappingForPalette}
          currentArticleOverrideCount={currentArticleOverrideCount}
          onUpdateIssueDirectEmphasis={onUpdateIssueDirectEmphasis}
          onUpdateIssueCharacterStyleEmphasis={onUpdateIssueCharacterStyleEmphasis}
          onToggleArticleDirectEmphasisOverride={onToggleArticleDirectEmphasisOverride}
          onUpdateArticleDirectEmphasisOverride={onUpdateArticleDirectEmphasisOverride}
          onToggleArticleCharacterStyleOverride={onToggleArticleCharacterStyleOverride}
          onUpdateArticleCharacterStyleOverride={onUpdateArticleCharacterStyleOverride}
        />
      )}

      {currentArticle && filteredCurrentBlocksCount > 0 && (
        <MappingPaginationFooter col2Slice={col2Slice} onCol2PageChange={onCol2PageChange} />
      )}

      {activeEditableStoriesCount === 0 && (
        <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] p-3 text-sm text-[#57534E]">
          Etkin, güvenle düzenlenebilir Story bulunamadı.
        </p>
      )}
    </section>
  );
};
