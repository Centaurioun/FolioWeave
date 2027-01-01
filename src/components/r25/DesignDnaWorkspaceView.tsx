import React, { useEffect, useState } from 'react';
import type {
  DesignProfile,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../../packages/issue-planner/src/index.ts';
import type { ProjectDesignDnaSummaryDto } from '../../lib/api.ts';
import { validateNewDesignEraInput } from '../../hooks/useFolioWeaveWorkbench.ts';
import { filterRecommendableActiveEraArchetypes } from '../DesignDnaNewEraForm.tsx';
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
  onSelectEra?: (payload: { eraId: string; expectedStateVersion: number }) => Promise<void> | void;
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
  const [isSwitchingEra, setIsSwitchingEra] = useState<boolean>(false);
  const selectedEraId = controlledSelectedEraId?.trim() || uncontrolledSelectedEraId;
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
    if (!controlledSelectedEraId) {
      setUncontrolledSelectedEraId(activeEraId);
    }
  }, [activeEraId, controlledSelectedEraId]);

  useEffect(() => {
    if (articles.length > 0 && !articles.some((a) => a.articleId === selectedArticleId)) {
      setSelectedArticleId(articles[0].articleId);
    }
  }, [articles, selectedArticleId]);

  const richRulesById = new Map((designDna?.rules ?? []).map((r) => [r.ruleId, r]));
  const richArchetypesById = new Map((designDna?.archetypes ?? []).map((a) => [a.archetypeId, a]));

  const approvedSameEraArchetypes = (designDna?.archetypes ?? []).filter(
    (arch) =>
      arch.designEraId === selectedEraId &&
      arch.status === 'approved' &&
      arch.provenance.reviewLifecycleStatus === 'approved',
  );
  const approvedSameEraArchetypeIds = new Set(
    approvedSameEraArchetypes.map((arch) => arch.archetypeId),
  );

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

  const recommendationCandidateArchetypes = designProfile.isSampleData
    ? designProfile.archetypes
    : filterRecommendableActiveEraArchetypes(designProfile, designDna);

  const recommendations = articles.map((article) => ({
    article,
    options: designProfile.isSampleData
      ? recommendArchetypes(article, recommendationCandidateArchetypes)
      : recommendArchetypes(article, recommendationCandidateArchetypes, 3, { approvedOnly: true }),
  }));

  const eraLabelById = new Map((designDna?.eras ?? []).map((era) => [era.eraId, era.label]));
  const combinedEraIds = Array.from(
    new Set(
      [
        ...(designDna?.eras.map((era) => era.eraId) ?? []),
        ...(designDna?.availableEraIds ?? []),
        activeEraId,
        selectedEraId,
      ].filter(Boolean),
    ),
  );
  const selectableEraOptions = combinedEraIds.map((id) => ({
    id,
    label: eraLabelById.get(id) ?? id,
  }));

  const canMutateProject = !designProfile.isSampleData && !isBusy && !isLoadingEra && !isSwitchingEra;
  const canMutateSelectedEra = canMutateProject && isEraSynced && !eraError;

  const handleEraChange = async (nextEraId: string) => {
    setOverrideFeedback(null);
    setOverrideError(null);
    if (onSelectEra) {
      if (!designDna || nextEraId === activeEraId) return;
      setIsSwitchingEra(true);
      try {
        await onSelectEra({
          eraId: nextEraId,
          expectedStateVersion: designDna.stateVersion,
        });
      } finally {
        setIsSwitchingEra(false);
      }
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
    const result = await onExtractDesignDna({
      eraId: validation.eraId,
      eraLabel: validation.eraLabel,
    });
    if (result !== false) {
      setNewEraId('');
      setNewEraLabel('');
      setShowNewEraForm(false);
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
        idmlCount={idmlCount}
        isBusy={isBusy || isSwitchingEra}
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
