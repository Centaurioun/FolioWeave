import React from 'react';
import {
  type CompositionProfileRef,
  type IdmlInspectionReport,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { buildComposerMappingContextKey } from './composerEmphasisPalette.ts';
import { OverflowSafeComposerSection } from './OverflowSafeComposerSection.tsx';
import { type OverflowComposerHandoff } from './useOverflowSafeComposerState.ts';
import { ComposerDeliverySection } from './r26/ComposerDeliverySection.tsx';
import { ComposerDraftMappingSection } from './r26/ComposerDraftMappingSection.tsx';
import { ComposerDraftSourceSection } from './r26/ComposerDraftSourceSection.tsx';
import { COMPOSER_INPUT_CLASS, COMPOSER_PANEL_CLASS } from './r26/composerTypes.ts';
import { ComposerValidationSummarySection } from './r26/ComposerValidationSummarySection.tsx';
import { useIssueComposerDraft } from './r26/useIssueComposerDraft.ts';

export type { OverflowComposerHandoff };

export interface EditableIssueComposerPanelProps {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  textFrames?: ReadonlyArray<IdmlInspectionReport['textFrames'][number]>;
  styles: IdmlStyleRecord[];
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  onBindCompositionProfile?: (
    planId: string,
    expectedVersion: number,
    profileRef: CompositionProfileRef | null,
  ) => Promise<VersionedIssuePlan | void>;
  overflowHandoff?: OverflowComposerHandoff | null;
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  disabled?: boolean;
}

const EditableIssueComposerPanelInner: React.FC<EditableIssueComposerPanelProps> = (props) => {
  const {
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    onSourceIdmlFileIdChange,
    articles,
    activeStories,
    textFrames,
    styles,
    confirmed,
    onConfirmationChange,
    onCompose,
    onBindCompositionProfile,
    overflowHandoff,
    status = 'idle',
    statusMessage,
    structuralDownloadUrl,
    qcDownloadUrl,
    nativeDownloadUrl,
    disabled = false,
  } = props;

  const draft = useIssueComposerDraft({
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    articles,
    activeStories,
    textFrames,
    styles,
    confirmed,
    onConfirmationChange,
    onCompose,
    onBindCompositionProfile,
    overflowHandoff,
    status,
    disabled,
  });

  const controlsDisabled = draft.busy || disabled;
  const confirmDisabled =
    !draft.allReady ||
    !draft.modeCountValid ||
    !draft.overflow.overflowProducerReady ||
    !draft.sourceIdml ||
    disabled ||
    draft.busy ||
    draft.digestPending;

  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      <header className="flex flex-col gap-2 border-b border-[#E7E2D8] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-xs uppercase tracking-widest text-[#625C56]">Düzenlenebilir sayı oluşturucu</p>
          <h2 id="editable-composer-title" className="font-serif-editorial text-xl font-semibold text-[#1C1917]">
            Tek kaynak IDML içinde çoklu makale eşlemesi
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">
            Özgün IDML ve DOCX dosyaları değişmeden kalır. Her makale ayrı etkin Story&apos;ye atanır; her editoryal rol tek kez stillendirilir.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">
            Yaklaşık yapısal IDML · Adobe InDesign renderı değildir
          </span>
          <span className="rounded border border-[#F59E0B] bg-[#FFFBEB] px-2.5 py-1.5 font-mono-tabular font-medium text-[#92400E]">
            Native InDesign: {nativeDownloadUrl ? 'çıktı mevcut; doğrulanmış render değil' : 'NOT TESTED'}
          </span>
        </div>
      </header>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-3">
        <ComposerDraftSourceSection
          idmlSources={idmlSources}
          sourceIdmlFileId={sourceIdmlFileId}
          sourceIdml={draft.sourceIdml}
          onSourceIdmlFileIdChange={onSourceIdmlFileIdChange}
          mode={draft.mode}
          onSelectMode={draft.selectMode}
          plannedNonSampleArticles={draft.plannedNonSampleArticles}
          selectedArticleIds={draft.selectedArticleIds}
          selectedArticles={draft.selectedArticles}
          totalSelectedBlocks={draft.totalSelectedBlocks}
          articleMappings={draft.articleMappings}
          planByArticleId={draft.planByArticleId}
          onToggleArticle={draft.toggleArticle}
          modeCountValid={draft.modeCountValid}
          currentArticle={draft.currentArticle}
          onViewArticleIdChange={draft.setViewArticleId}
          blockSearch={draft.blockSearch}
          onBlockSearchChange={draft.setBlockSearch}
          roleFilter={draft.roleFilter}
          onRoleFilterChange={draft.setRoleFilter}
          blockedOnly={draft.blockedOnly}
          onBlockedOnlyChange={draft.setBlockedOnly}
          currentRoleSummaries={draft.currentRoleSummaries}
          currentBlockedCount={draft.currentBlockedCount}
          filteredCurrentBlocks={draft.filteredCurrentBlocks}
          visibleCurrentBlocks={draft.visibleCurrentBlocks}
          inspectedBlock={draft.inspectedBlock}
          onOpenBlockForInspection={draft.openBlockForInspection}
          onCloseBlockInspection={draft.closeBlockInspection}
          onLoadMoreVisibleBlocks={draft.loadMoreVisibleBlocks}
          controlsDisabled={controlsDisabled}
          producerSection={
            <OverflowSafeComposerSection
              producer={draft.overflow.producer}
              onProducerChange={(next) => {
                draft.overflow.setProducer(next);
                draft.overflow.setBindingProfileError(null);
              }}
              profileCatalog={draft.overflow.profileCatalog}
              profileCatalogLoading={draft.overflow.profileCatalogLoading}
              profileCatalogError={draft.overflow.profileCatalogError}
              selectedProfileEntry={draft.overflow.selectedProfileEntry}
              selectedProfileRef={draft.overflow.selectedProfileRef}
              onSelectProfileId={(profileId) => {
                draft.overflow.setSelectedProfileId(profileId);
                draft.overflow.setBindingProfileError(null);
              }}
              isProfileBoundToPlan={draft.overflow.isProfileBoundToPlan}
              planVersion={plan.version}
              bindingProfile={draft.overflow.bindingProfile}
              bindingProfileError={draft.overflow.bindingProfileError}
              canBindProfile={Boolean(onBindCompositionProfile)}
              onBindSelectedProfile={() => void draft.overflow.handleBindSelectedProfile()}
              overflowEligibility={draft.overflow.overflowEligibility}
              busy={draft.busy}
              disabled={disabled}
              inputClass={COMPOSER_INPUT_CLASS}
            />
          }
        />

        <ComposerDraftMappingSection
          hasIssueEmphasisRequirements={draft.hasIssueEmphasisRequirements}
          issueEmphasisRequirements={draft.issueEmphasisRequirements}
          issueEmphasisPalette={draft.issueEmphasisPalette}
          paragraphStyles={draft.paragraphStyles}
          characterStyles={draft.characterStyles}
          stylesById={draft.stylesById}
          activeEditableStories={draft.activeEditableStories}
          availableStoriesForCurrentArticle={draft.availableStoriesForCurrentArticle}
          currentArticle={draft.currentArticle}
          currentArticleMapping={draft.currentArticleMapping}
          currentArticleReadiness={draft.currentArticleReadiness}
          currentArticleEmphasisRequirements={draft.currentArticleEmphasisRequirements}
          currentTargetStoryId={draft.currentTargetStoryId}
          currentBlocks={draft.currentBlocks}
          currentRoleSummaries={draft.currentRoleSummaries}
          currentStyleGroups={draft.currentStyleGroups}
          controlsDisabled={controlsDisabled}
          onUpdateArticleStory={draft.updateArticleStory}
          onUpdateRoleStyle={draft.updateRoleStyle}
          onUpdateIssueDirectEmphasis={draft.updateIssueDirectEmphasis}
          onUpdateIssueCharacterStyleEmphasis={draft.updateIssueCharacterStyleEmphasis}
          onToggleArticleDirectEmphasisOverride={draft.toggleArticleDirectEmphasisOverride}
          onUpdateArticleDirectEmphasisOverride={draft.updateArticleDirectEmphasisOverride}
          onToggleArticleCharacterStyleOverride={draft.toggleArticleCharacterStyleOverride}
          onUpdateArticleCharacterStyleOverride={draft.updateArticleCharacterStyleOverride}
        />

        <section className={`${COMPOSER_PANEL_CLASS} space-y-3 p-4`} aria-labelledby="composer-review-heading">
          <ComposerValidationSummarySection
            mode={draft.mode}
            planVersion={plan.version}
            selectedArticles={draft.selectedArticles}
            articleReadiness={draft.articleReadiness}
            readyArticleCount={draft.readyArticleCount}
            allReady={draft.allReady}
            allTargetsDistinct={draft.allTargetsDistinct}
            storiesById={draft.storiesById}
            stylesById={draft.stylesById}
            articleMappings={draft.articleMappings}
            expandedArticleBlocks={draft.expandedArticleBlocks}
            onToggleExpandedArticleBlocks={draft.toggleExpandedArticleBlocks}
            onLoadMoreExpandedArticleBlocks={draft.loadMoreExpandedArticleBlocks}
          />

          <ComposerDeliverySection
            mode={draft.mode}
            confirmed={confirmed}
            digestPending={draft.digestPending}
            proposalDigest={draft.proposalDigest}
            confirmDisabled={confirmDisabled}
            canCompose={draft.canCompose}
            busy={draft.busy}
            status={status}
            statusMessage={statusMessage}
            structuralDownloadUrl={structuralDownloadUrl}
            qcDownloadUrl={qcDownloadUrl}
            nativeDownloadUrl={nativeDownloadUrl}
            onConfirm={draft.handleConfirm}
            onBuildProposal={draft.buildProposal}
          />
        </section>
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
