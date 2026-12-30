import React from 'react';
import type {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequest,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { ComposerMapping } from '../lib/issue-composer.ts';
import { ComposerMappingColumn } from './ComposerMappingColumn.tsx';
import { ComposerReviewColumn } from './ComposerReviewColumn.tsx';
import { ComposerSourceColumn } from './ComposerSourceColumn.tsx';
import { buildComposerMappingContextKey } from './composerEmphasisPalette.ts';
import { useEditableIssueComposer } from './useEditableIssueComposer.ts';

export type { ComposerMapping };

export interface EditableIssueComposerPanelProps {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  mappings?: ComposerMapping[];
  onMappingsChange?: (mappings: ComposerMapping[]) => void;
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  disabled?: boolean;
}

const inputClass =
  'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';
const compactInputClass =
  'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';
const panelClass = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';

const EditableIssueComposerPanelInner: React.FC<EditableIssueComposerPanelProps> = (props) => {
  const {
    plan,
    idmlSources,
    sourceIdmlFileId,
    onSourceIdmlFileIdChange,
    confirmed,
    status = 'idle',
    statusMessage,
    structuralDownloadUrl,
    qcDownloadUrl,
    nativeDownloadUrl,
    disabled = false,
  } = props;

  const state = useEditableIssueComposer(props);
  const { filters, bulk, emphasis, confirmation } = state;

  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      <header className="flex flex-col gap-2 border-b border-[#E7E2D8] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-xs uppercase tracking-widest text-[#9A3412] font-semibold">
            Düzenlenebilir sayı oluşturucu
          </p>
          <h2
            id="editable-composer-title"
            className="font-serif-editorial text-xl font-semibold text-[#1C1917]"
          >
            Tek kaynak IDML içinde çoklu makale eşlemesi
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">
            Özgün IDML ve DOCX dosyaları değişmeden kalır. Her makale ayrı etkin Story'ye atanır;
            tüm seçimler tek yapısal çıktı olarak doğrulanır.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">
            Yaklaşık yapısal IDML · Adobe InDesign renderı değildir
          </span>
          <span className="rounded border border-[#F59E0B]/40 bg-[#FFFBEB] px-2.5 py-1.5 font-medium text-[#92400E]">
            Native InDesign:{' '}
            {nativeDownloadUrl ? 'çıktı mevcut; doğrulanmış render değil' : 'NOT TESTED'}
          </span>
        </div>
      </header>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-12">
        <ComposerSourceColumn
          panelClass={panelClass}
          inputClass={inputClass}
          compactInputClass={compactInputClass}
          idmlSources={idmlSources}
          sourceIdmlFileId={sourceIdmlFileId}
          sourceIdml={state.sourceIdml}
          onSourceIdmlFileIdChange={onSourceIdmlFileIdChange}
          mode={state.mode}
          onSelectSingleMode={state.selectSingleMode}
          onSelectIssueMode={() => state.setMode('issue')}
          plannedRealArticles={state.plannedRealArticles}
          selectedArticles={state.selectedArticles}
          selectedArticleIdSet={state.selectedArticleIdSet}
          readinessByArticleId={state.readinessByArticleId}
          onToggleArticle={state.toggleArticle}
          modeCountValid={state.modeCountValid}
          currentArticle={state.currentArticle}
          onViewArticleIdChange={state.setViewArticleId}
          currentBlocksCount={state.currentBlocks.length}
          blockSearch={filters.blockSearch}
          onBlockSearchChange={filters.setBlockSearch}
          roleFilter={filters.roleFilter}
          onRoleFilterChange={filters.setRoleFilter}
          currentRoles={state.currentRoles}
          currentRoleCounts={state.currentRoleCounts}
          statusFilter={filters.statusFilter}
          onStatusFilterChange={filters.setStatusFilter}
          col1Slice={state.col1Slice}
          onCol1PageChange={filters.setCol1Page}
          currentMappingByBlockId={state.currentMappingByBlockId}
          currentSkipPerBlockCharStyle={state.currentSkipPerBlockCharStyle}
          inspectedBlock={state.inspectedBlock}
          onOpenBlockForInspection={filters.openBlockForInspection}
          onCloseInspectedBlock={() => filters.setInspectedSourceBlock(null)}
          disabled={state.busy || disabled}
        />

        <ComposerMappingColumn
          panelClass={panelClass}
          inputClass={inputClass}
          compactInputClass={compactInputClass}
          busy={state.busy}
          disabled={disabled}
          currentArticle={state.currentArticle}
          currentBlocksCount={state.currentBlocks.length}
          filteredCurrentBlocksCount={state.filteredCurrentBlocks.length}
          col2Slice={state.col2Slice}
          onCol2PageChange={filters.setCol2Page}
          plannedStorySeedCount={state.plannedStorySeedCount}
          bulkStoryId={bulk.bulkStoryId}
          onBulkStoryIdChange={bulk.setBulkStoryId}
          availableStoriesForCurrentArticle={state.availableStoriesForCurrentArticle}
          activeEditableStoriesCount={state.activeEditableStories.length}
          onSeedFromPlan={state.handleSeedFromPlan}
          onBulkApplyStory={state.handleBulkApplyStory}
          bulkRole={bulk.bulkRole}
          onBulkRoleChange={bulk.setBulkRole}
          currentRoles={state.currentRoles}
          currentRoleCounts={state.currentRoleCounts}
          bulkParagraphStyleId={bulk.bulkParagraphStyleId}
          onBulkParagraphStyleIdChange={bulk.setBulkParagraphStyleId}
          paragraphStyles={state.paragraphStyles}
          bulkCharacterStyleId={bulk.bulkCharacterStyleId}
          onBulkCharacterStyleIdChange={bulk.setBulkCharacterStyleId}
          characterStyles={state.characterStyles}
          stylesById={state.stylesById}
          onBulkApplyRoleStyle={state.handleBulkApplyRoleStyle}
          copySourceArticleId={bulk.copySourceArticleId}
          onCopySourceArticleIdChange={bulk.setCopySourceArticleId}
          copyableSourceArticles={state.copyableSourceArticles}
          onCopyRoleStyles={state.handleCopyRoleStyles}
          autoSyncSiblings={bulk.autoSyncSiblings}
          onToggleAutoSyncSiblings={() => bulk.setAutoSyncSiblings((current) => !current)}
          bulkFeedback={bulk.bulkFeedback}
          roleFilter={filters.roleFilter}
          onRoleFilterChange={filters.setRoleFilter}
          statusFilter={filters.statusFilter}
          onStatusFilterChange={filters.setStatusFilter}
          pageSize={filters.pageSize}
          onPageSizeChange={filters.setPageSize}
          currentMappingByBlockId={state.currentMappingByBlockId}
          currentSkipPerBlockCharStyle={state.currentSkipPerBlockCharStyle}
          currentRoleSummaryByRole={state.currentRoleSummaryByRole}
          currentEmphasisRequirements={state.currentEmphasisRequirements}
          currentSanitizedEmphasis={state.currentSanitizedEmphasis}
          onUpdateMapping={state.updateMapping}
          issueEmphasisRequirements={state.issueEmphasisRequirements}
          issueEmphasisPalette={emphasis.issueEmphasisPalette}
          currentArticleMappingForPalette={state.currentArticleMappingForPalette}
          currentArticleOverrideCount={state.currentReadiness?.resolvedEmphasis.overrideCount ?? 0}
          onUpdateIssueDirectEmphasis={emphasis.updateIssueDirectEmphasis}
          onUpdateIssueCharacterStyleEmphasis={emphasis.updateIssueCharacterStyleEmphasis}
          onToggleArticleDirectEmphasisOverride={emphasis.toggleArticleDirectEmphasisOverride}
          onUpdateArticleDirectEmphasisOverride={emphasis.updateArticleDirectEmphasisOverride}
          onToggleArticleCharacterStyleOverride={emphasis.toggleArticleCharacterStyleOverride}
          onUpdateArticleCharacterStyleOverride={emphasis.updateArticleCharacterStyleOverride}
        />

        <ComposerReviewColumn
          panelClass={panelClass}
          compactInputClass={compactInputClass}
          mode={state.mode}
          plan={plan}
          sourceIdml={state.sourceIdml}
          selectedArticlesCount={state.selectedArticles.length}
          totalSelectedBlocks={state.totalSelectedBlocks}
          articleReadiness={state.articleReadiness}
          reviewArticleSlice={state.reviewArticleSlice}
          storiesById={state.storiesById}
          stylesById={state.stylesById}
          reviewSearch={filters.reviewSearch}
          onReviewSearchChange={filters.setReviewSearch}
          reviewRoleFilter={filters.reviewRoleFilter}
          onReviewRoleFilterChange={filters.setReviewRoleFilter}
          allReviewRoles={state.allReviewRoles}
          reviewStatusFilter={filters.reviewStatusFilter}
          onReviewStatusFilterChange={filters.setReviewStatusFilter}
          reviewPageSize={filters.reviewPageSize}
          onReviewPageSizeChange={filters.setReviewPageSize}
          expandedReviewArticles={filters.expandedReviewArticles}
          onToggleExpandArticle={(articleId) =>
            filters.setExpandedReviewArticles((prev) => ({
              ...prev,
              [articleId]: !prev[articleId],
            }))
          }
          reviewBlockPages={filters.reviewBlockPages}
          onSetReviewBlockPage={(articleId, page) =>
            filters.setReviewBlockPages((prev) => ({
              ...prev,
              [articleId]: page,
            }))
          }
          onSetReviewArticlePage={filters.setReviewArticlePage}
          allTargetsDistinct={state.allTargetsDistinct}
          allReady={state.allReady}
          modeCountValid={state.modeCountValid}
          confirmed={confirmed}
          digestPending={confirmation.digestPending}
          proposalDigest={confirmation.proposalDigest}
          canCompose={confirmation.canCompose}
          busy={state.busy}
          disabled={disabled}
          status={status}
          statusMessage={statusMessage}
          structuralDownloadUrl={structuralDownloadUrl}
          qcDownloadUrl={qcDownloadUrl}
          nativeDownloadUrl={nativeDownloadUrl}
          onConfirmChange={(checked) => void confirmation.handleConfirm(checked)}
          onBuildProposal={() => void confirmation.buildProposal()}
        />
      </div>
    </section>
  );
};

const EditableIssueComposerPanelContext: React.FC<EditableIssueComposerPanelProps> = (props) => (
  <EditableIssueComposerPanelInner
    key={buildComposerMappingContextKey(props.projectId, props.plan.planId, props.sourceIdmlFileId)}
    {...props}
  />
);

export const EditableIssueComposerPanel = React.memo(EditableIssueComposerPanelContext);
