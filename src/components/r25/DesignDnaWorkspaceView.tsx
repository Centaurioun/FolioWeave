import React, { useEffect, useState } from 'react';
import type {
  DesignProfile,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../../packages/issue-planner/src/index.ts';
import type { ProjectDesignDnaSummaryDto } from '../../lib/api.ts';
import {
  resolveNextSelectedEraId,
  resolveSelectedEraViewModel,
} from '../../lib/design-dna-view-model.ts';
import { validateNewDesignEraInput } from '../../hooks/useFolioWeaveWorkbench.ts';
import { DesignReviewHeaderAndAlerts } from './DesignReviewHeaderAndAlerts.tsx';
import { DesignReviewLists, type DesignReviewPayload } from './DesignReviewLists.tsx';
import { DesignOverrideAndRecommendationsPanel } from './DesignOverrideAndRecommendationsPanel.tsx';

export interface DesignDnaViewProps {
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  articles?: StructuredArticle[];
  idmlCount?: number;
  isBusy?: boolean;
  selectedEraId?: string;
  isLoadingEra?: boolean;
  isEraSynced?: boolean;
  eraError?: string | null;
  actionError?: string | null;
  onSelectEra?: (eraId: string) => void;
  onRetryEraLoad?: () => void;
  onDismissActionError?: () => void;
  onExtractDesignDna?: (options?: { eraId?: string; eraLabel?: string }) => Promise<boolean | void> | void;
  onReviewRule?: (ruleId: string, payload: DesignReviewPayload) => Promise<void> | void;
  onReviewArchetype?: (archetypeId: string, payload: DesignReviewPayload) => Promise<void> | void;
  onRecordOverride?: (payload: {
    articleId?: string;
    targetDesignEraId: string;
    selectedDesignEraId: string;
    selectedArchetypeId: string;
    actorId: string;
    reason: string;
    overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
    expectedStateVersion: number;
  }) => Promise<unknown> | void;
}

export const DesignDnaView: React.FC<DesignDnaViewProps> = ({
  designProfile,
  designDna,
  articles = [],
  idmlCount = 0,
  isBusy = false,
  selectedEraId: controlledSelectedEraId,
  isLoadingEra = false,
  isEraSynced = true,
  eraError = null,
  actionError = null,
  onSelectEra,
  onRetryEraLoad,
  onDismissActionError,
  onExtractDesignDna,
  onReviewRule,
  onReviewArchetype,
  onRecordOverride,
}) => {
  const activeEraId = designDna?.activeEraId ?? 'era-2026-default';
  const [uncontrolledSelectedEraId, setUncontrolledSelectedEraId] = useState<string>(activeEraId);
  const selectedEraId = controlledSelectedEraId?.trim() || uncontrolledSelectedEraId;
  const [pendingCreatedEraId, setPendingCreatedEraId] = useState<string | null>(null);
  const [showNewEraForm, setShowNewEraForm] = useState<boolean>(false);
  const [newEraId, setNewEraId] = useState<string>('');
  const [newEraLabel, setNewEraLabel] = useState<string>('');
  const [newEraValidationError, setNewEraValidationError] = useState<string | null>(null);
  const [selectedArticleId, setSelectedArticleId] = useState<string>(articles[0]?.articleId ?? '');
  const [selectedOverrideArchetypeId, setSelectedOverrideArchetypeId] = useState<string>('');
  const [overrideReason, setOverrideReason] = useState<string>('');
  const [overrideFeedback, setOverrideFeedback] = useState<string | null>(null);
  const [overrideError, setOverrideError] = useState<string | null>(null);

  useEffect(() => {
    if (controlledSelectedEraId) {
      if (pendingCreatedEraId && controlledSelectedEraId.trim() === pendingCreatedEraId) {
        setPendingCreatedEraId(null);
      }
      return;
    }
    const resolution = resolveNextSelectedEraId({
      currentSelectedEraId: uncontrolledSelectedEraId,
      pendingCreatedEraId,
      designDna,
      fallbackEraId: activeEraId,
    });
    if (resolution.nextEraId !== uncontrolledSelectedEraId) {
      setUncontrolledSelectedEraId(resolution.nextEraId);
    }
    if (resolution.clearPending) {
      setPendingCreatedEraId(null);
    }
  }, [designDna, activeEraId, controlledSelectedEraId, uncontrolledSelectedEraId, pendingCreatedEraId]);

  useEffect(() => {
    if (articles.length > 0 && !articles.some((a) => a.articleId === selectedArticleId)) {
      setSelectedArticleId(articles[0].articleId);
    }
  }, [articles, selectedArticleId]);

  const eraView = resolveSelectedEraViewModel({
    designDna,
    designProfile,
    selectedEraId,
  });
  const {
    eraOptions: selectableEraOptions,
    rules: visibleRules,
    richRulesById,
    archetypes: visibleArchetypes,
    richArchetypesById,
    approvedSameEraArchetypes,
    recommendationArchetypes,
    overrideTraces: visibleOverrideTraces,
    styleReadout,
  } = eraView;

  useEffect(() => {
    if (
      approvedSameEraArchetypes.length > 0 &&
      !approvedSameEraArchetypes.some((a) => a.archetypeId === selectedOverrideArchetypeId)
    ) {
      setSelectedOverrideArchetypeId(approvedSameEraArchetypes[0].archetypeId);
    } else if (approvedSameEraArchetypes.length === 0 && selectedOverrideArchetypeId) {
      setSelectedOverrideArchetypeId('');
    }
  }, [approvedSameEraArchetypes, selectedOverrideArchetypeId]);

  const recommendations = articles.map((article) => ({
    article,
    options: designProfile.isSampleData
      ? recommendArchetypes(article, recommendationArchetypes)
      : recommendArchetypes(article, recommendationArchetypes, 3, { approvedOnly: true }),
  }));

  const canMutateProject = !designProfile.isSampleData && !isBusy && !isLoadingEra;
  const canMutateSelectedEra = canMutateProject && isEraSynced && !eraError;

  const handleEraChange = (nextEraId: string) => {
    setPendingCreatedEraId(null);
    setOverrideFeedback(null);
    setOverrideError(null);
    if (onSelectEra) {
      onSelectEra(nextEraId);
    } else {
      setUncontrolledSelectedEraId(nextEraId);
    }
  };

  const handleCreateEraSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setNewEraValidationError(null);
    if (!onExtractDesignDna) return;
    const validation = validateNewDesignEraInput({
      eraId: newEraId,
      eraLabel: newEraLabel,
    });
    if (!validation.valid) {
      setNewEraValidationError(validation.error);
      return;
    }
    setPendingCreatedEraId(validation.eraId);
    const result = await onExtractDesignDna({
      eraId: validation.eraId,
      eraLabel: validation.eraLabel,
    });
    if (result !== false) {
      setNewEraId('');
      setNewEraLabel('');
      setShowNewEraForm(false);
    } else {
      setPendingCreatedEraId(null);
    }
  };

  const handleOverrideSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setOverrideFeedback(null);
    setOverrideError(null);
    if (!onRecordOverride || !designDna) return;
    if (!canMutateSelectedEra) {
      setOverrideError('Seçili dönem verileri yüklenmeden editoryal değişiklik kaydedilemez.');
      return;
    }
    if (!selectedOverrideArchetypeId) {
      setOverrideError('Değişiklik kaydı için aynı dönemden onaylı bir arketip seçilmelidir.');
      return;
    }
    if (!overrideReason.trim()) {
      setOverrideError('Lütfen kısa bir editoryal gerekçe girin.');
      return;
    }
    try {
      await onRecordOverride({
        ...(selectedArticleId ? { articleId: selectedArticleId } : {}),
        targetDesignEraId: selectedEraId,
        selectedDesignEraId: selectedEraId,
        selectedArchetypeId: selectedOverrideArchetypeId,
        actorId: 'editor-workbench',
        reason: overrideReason.trim(),
        expectedStateVersion: designDna.stateVersion,
      });
      setOverrideReason('');
      setOverrideFeedback('Editoryal değişiklik kaydı yerel oturuma ve özet zincirine işlendi.');
    } catch (err) {
      setOverrideError((err as Error).message);
    }
  };

  return (
    <div className="space-y-6 max-w-[1120px]">
      <DesignReviewHeaderAndAlerts
        designProfile={designProfile}
        designDna={designDna}
        styleReadout={styleReadout}
        idmlCount={idmlCount}
        isBusy={isBusy}
        selectedEraId={selectedEraId}
        selectableEraOptions={selectableEraOptions}
        isLoadingEra={isLoadingEra}
        eraError={eraError}
        actionError={actionError}
        canMutateProject={canMutateProject}
        showNewEraForm={showNewEraForm}
        newEraId={newEraId}
        newEraLabel={newEraLabel}
        newEraValidationError={newEraValidationError}
        onEraChange={handleEraChange}
        onToggleNewEraForm={() => {
          setNewEraValidationError(null);
          setShowNewEraForm((open) => !open);
        }}
        onCancelNewEraForm={() => {
          setNewEraValidationError(null);
          setShowNewEraForm(false);
        }}
        onNewEraIdChange={(value) => {
          setNewEraId(value);
          if (newEraValidationError) setNewEraValidationError(null);
        }}
        onNewEraLabelChange={(value) => {
          setNewEraLabel(value);
          if (newEraValidationError) setNewEraValidationError(null);
        }}
        onCreateEraSubmit={handleCreateEraSubmit}
        onExtractDesignDna={onExtractDesignDna}
        onRetryEraLoad={onRetryEraLoad}
        onDismissActionError={onDismissActionError}
      />

      <DesignReviewLists
        designProfile={designProfile}
        designDna={designDna}
        selectedEraId={selectedEraId}
        canMutateSelectedEra={canMutateSelectedEra}
        rules={visibleRules}
        archetypes={visibleArchetypes}
        richRulesById={richRulesById}
        richArchetypesById={richArchetypesById}
        onReviewRule={onReviewRule}
        onReviewArchetype={onReviewArchetype}
      />

      <DesignOverrideAndRecommendationsPanel
        designProfile={designProfile}
        designDna={designDna}
        articles={articles}
        selectedEraId={selectedEraId}
        canMutateSelectedEra={canMutateSelectedEra}
        approvedSameEraArchetypes={approvedSameEraArchetypes}
        overrideTraces={visibleOverrideTraces}
        selectedArticleId={selectedArticleId}
        selectedOverrideArchetypeId={selectedOverrideArchetypeId}
        overrideReason={overrideReason}
        overrideFeedback={overrideFeedback}
        overrideError={overrideError}
        recommendations={recommendations}
        onSelectArticleId={setSelectedArticleId}
        onSelectOverrideArchetypeId={setSelectedOverrideArchetypeId}
        onOverrideReasonChange={setOverrideReason}
        onOverrideSubmit={handleOverrideSubmit}
      />
    </div>
  );
};
