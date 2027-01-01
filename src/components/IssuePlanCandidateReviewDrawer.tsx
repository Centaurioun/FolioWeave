import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  AlternativeIssuePlanProposal,
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from '../lib/api.ts';
import {
  evaluateCandidateSectionCompatibility,
  evaluateCandidateStagingGate,
  stageCandidateIntoDraftItems,
  type CandidateSectionCompatibilityReport,
  type CandidateStagingGateResult,
} from '../lib/issue-plan-candidate-staging.ts';
import {
  CandidateSelectionStep,
  HeuristicAcknowledgmentStep,
  ImpactAndConstraintsStep,
} from './IssuePlanCandidateReviewSteps.tsx';

type DrawerStep = 1 | 2 | 3;

export interface IssuePlanCandidateReviewDrawerProps {
  isOpen: boolean;
  preview: IssuePlanOptimizePreviewResponse;
  savedPlan: VersionedIssuePlan;
  externalPlanChanged: boolean;
  previewInputKey: string | null;
  currentInputKey: string;
  currentItems: ReadonlyArray<IssuePlanArticleItem>;
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>;
  articles: ReadonlyArray<StructuredArticle>;
  idmlReports: Record<string, IdmlInspectionReport>;
  isPreviewing: boolean;
  onClose: () => void;
  onRerunPreview?: () => void;
  onReloadPlan?: () => void;
  onStageCandidate: (
    candidate: AlternativeIssuePlanProposal,
    stagedItems: IssuePlanArticleItem[]
  ) => void;
}

const STEP_LABELS: ReadonlyArray<{ step: DrawerStep; title: string }> = [
  { step: 1, title: '1. Adaylar ve Bölümler' },
  { step: 2, title: '2. Erteleme ve Kısıtlar' },
  { step: 3, title: '3. Sezgisel Onay ve Aktarım' },
];

const EMPTY_SECTION_COMPATIBILITY: CandidateSectionCompatibilityReport = {
  compatible: false,
  emptySectionIds: [],
  emptySectionLabels: [],
  missingLockedArticleIds: [],
  unknownSectionIds: [],
  issues: ['Seçili optimizasyon adayı bulunamadı.'],
  preservedBindings: [],
};

function getStepButtonClassName(isActive: boolean, isCompleted: boolean): string {
  if (isActive) {
    return 'border-[#9A3412] bg-[#FFF7ED] text-[#7C2D12]';
  }
  if (isCompleted) {
    return 'border-[#16A34A] bg-white text-[#137A3B] hover:bg-[#F3EFE6]';
  }
  return 'border-[#E7E2D8] bg-[#FBF9F5] text-[#57534E] hover:bg-[#F3EFE6]';
}

const DrawerHeader: React.FC<{
  closeButtonRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}> = ({ closeButtonRef, onClose }) => (
  <div className="flex items-start justify-between gap-4 border-b border-[#E7E2D8] bg-white px-5 py-4">
    <div className="min-w-0">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-[#625C56]">
        Rehberli Optimizasyon Adayı İnceleme Çekmecesi
      </p>
      <h2
        id="candidate-review-drawer-title"
        className="mt-0.5 text-lg font-serif-editorial font-semibold text-[#1C1917]"
      >
        Aday Planları İncele ve Yerel Taslağa Aktar
      </h2>
      <p className="mt-1 text-xs text-[#57534E]">
        Bu çekmece yalnızca yerel taslak akışını (<code className="font-mono text-[11px]">items</code>) günceller;{' '}
        <code className="font-mono text-[11px]">PATCH /api/issue-plans</code> isteği göndermez. Kalıcı kayıt için{' '}
        <strong>Doğrula ve Kaydet</strong> adımını kullanın.
      </p>
    </div>
    <button
      ref={closeButtonRef}
      type="button"
      onClick={onClose}
      aria-label="Aday inceleme çekmecesini kapat"
      className="inline-flex items-center gap-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
    >
      <X className="h-3.5 w-3.5" />
      <span>Kapat</span>
    </button>
  </div>
);

const DisclosureStrip: React.FC<{
  previewPlanVersion: number | null;
  currentPlanVersion: number;
  inputDigest?: string;
}> = ({ previewPlanVersion, currentPlanVersion, inputDigest }) => (
  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] bg-[#F3EFE6] px-5 py-2 text-[11px] text-[#57534E]">
    <div className="flex flex-wrap items-center gap-2 font-mono">
      <span className="rounded border border-[#D6CEBE] bg-white px-2 py-0.5 text-[#1C1917]">
        heuristic-unmeasured
      </span>
      <span className="rounded border border-[#D6CEBE] bg-white px-2 py-0.5 text-[#1C1917]">
        nativeLayoutVerified: false
      </span>
      <span className="rounded border border-[#D6CEBE] bg-white px-2 py-0.5 text-[#1C1917]">
        humanApprovalRequired: true
      </span>
    </div>
    <div className="font-mono text-[#625C56]">
      Önizleme sürümü: {previewPlanVersion !== null ? `v${previewPlanVersion}` : 'yok'} · Aktif: v
      {currentPlanVersion}
      {inputDigest ? ` · Özet: ${inputDigest.slice(0, 12)}` : ''}
    </div>
  </div>
);

const DrawerStepper: React.FC<{
  step: DrawerStep;
  onSelectStep: (step: DrawerStep) => void;
}> = ({ step, onSelectStep }) => (
  <nav
    aria-label="Aday inceleme adımları"
    className="grid grid-cols-3 gap-2 border-b border-[#E7E2D8] bg-white px-5 py-3"
  >
    {STEP_LABELS.map(({ step: stepNumber, title }) => {
      const isActive = step === stepNumber;
      const isCompleted = step > stepNumber;
      return (
        <button
          key={stepNumber}
          type="button"
          onClick={() => onSelectStep(stepNumber)}
          aria-current={isActive ? 'step' : undefined}
          className={`rounded-md border px-3 py-2 text-left text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${getStepButtonClassName(
            isActive,
            isCompleted
          )}`}
        >
          {title}
        </button>
      );
    })}
  </nav>
);

const FreshnessActionButtons: React.FC<{
  canRerun: boolean;
  canReload: boolean;
  isPreviewing: boolean;
  onRerunPreview?: () => void;
  onReloadPlan?: () => void;
}> = ({ canRerun, canReload, isPreviewing, onRerunPreview, onReloadPlan }) => (
  <div className="flex flex-wrap items-center gap-2 pt-1">
    {canRerun && onRerunPreview && (
      <button
        type="button"
        disabled={isPreviewing}
        onClick={onRerunPreview}
        className="inline-flex items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-1.5 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6] disabled:opacity-50"
      >
        <RefreshCw className="h-3.5 w-3.5" />
        <span>{isPreviewing ? 'Önizleniyor…' : 'Önizlemeyi Yenile'}</span>
      </button>
    )}
    {canReload && onReloadPlan && (
      <button
        type="button"
        onClick={onReloadPlan}
        className="inline-flex items-center gap-1.5 rounded border border-[#D97706] bg-white px-3 py-1.5 text-xs font-medium text-[#7C2D12] hover:bg-[#FFFBEB]"
      >
        Güncel Planı Yükle
      </button>
    )}
  </div>
);

const FreshnessBlockingBanner: React.FC<{
  gate: CandidateStagingGateResult;
  previewPlanVersion: number | null;
  currentPlanVersion: number;
  externalPlanChanged: boolean;
  isPreviewing: boolean;
  onRerunPreview?: () => void;
  onReloadPlan?: () => void;
}> = ({
  gate,
  previewPlanVersion,
  currentPlanVersion,
  externalPlanChanged,
  isPreviewing,
  onRerunPreview,
  onReloadPlan,
}) => (
  <div
    role="alert"
    className="space-y-2 rounded-md border border-[#DC2626] bg-white p-3.5 text-xs text-[#991B1B]"
  >
    <div className="flex items-center gap-2 font-semibold">
      <AlertTriangle className="h-4 w-4 shrink-0" />
      <span>Önizleme güncel değil — taslağa aktarım engellendi</span>
    </div>
    <ul className="list-disc list-inside space-y-1 text-[#7C2D12]">
      {gate.isStalePlanVersion && (
        <li>
          Önizleme v{previewPlanVersion ?? '—'} sürümü için hesaplandı, ancak aktif plan v
          {currentPlanVersion}.
        </li>
      )}
      {externalPlanChanged && (
        <li>
          Sayı planı başka bir oturumda güncellendi. Güncel planı yükleyip önizlemeyi yeniden çalıştırın.
        </li>
      )}
      {gate.hasDraftInputDrift && (
        <li>
          Önizleme çalıştırıldıktan sonra taslak girdileri değişti. Güncel taslakla yeniden önizleme alın.
        </li>
      )}
    </ul>
    <FreshnessActionButtons
      canRerun={!externalPlanChanged}
      canReload={gate.isStalePlanVersion || externalPlanChanged}
      isPreviewing={isPreviewing}
      onRerunPreview={onRerunPreview}
      onReloadPlan={onReloadPlan}
    />
  </div>
);

const DrawerFooter: React.FC<{
  step: DrawerStep;
  hasSelectedCandidate: boolean;
  canStage: boolean;
  onPreviousStep: () => void;
  onNextStep: () => void;
  onClose: () => void;
  onStage: () => void;
}> = ({
  step,
  hasSelectedCandidate,
  canStage,
  onPreviousStep,
  onNextStep,
  onClose,
  onStage,
}) => (
  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E7E2D8] bg-white px-5 py-3.5">
    <div className="flex items-center gap-2">
      {step > 1 && (
        <button
          type="button"
          onClick={onPreviousStep}
          className="inline-flex items-center gap-1 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6]"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          <span>Önceki Adım</span>
        </button>
      )}
    </div>
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={onClose}
        className="rounded-md bg-[#EBE6DF] px-3.5 py-2 text-xs font-medium text-[#1C1917] hover:bg-[#DFD9CE]"
      >
        İptal
      </button>
      {step < 3 ? (
        <button
          type="button"
          disabled={!hasSelectedCandidate}
          onClick={onNextStep}
          className="inline-flex items-center gap-1 rounded-md bg-[#1C1917] px-4 py-2 text-xs font-medium text-white hover:bg-[#292524] disabled:opacity-50"
        >
          <span>Sonraki Adım</span>
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      ) : (
        <button
          type="button"
          disabled={!canStage}
          onClick={onStage}
          className="inline-flex items-center gap-1.5 rounded-md bg-[#9A3412] px-4 py-2 text-xs font-medium text-white hover:bg-[#7C2D12] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>Adayı Taslağa Aktar</span>
        </button>
      )}
    </div>
  </div>
);

const DrawerStepContent: React.FC<{
  step: DrawerStep;
  candidates: ReadonlyArray<AlternativeIssuePlanProposal>;
  selectedCandidate: AlternativeIssuePlanProposal | null;
  targetPageBudget: number;
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>;
  sectionCompatibility: CandidateSectionCompatibilityReport;
  articleById: ReadonlyMap<string, StructuredArticle>;
  idmlReports: Record<string, IdmlInspectionReport>;
  heuristicAcknowledged: boolean;
  gate: CandidateStagingGateResult;
  hasFreshnessBlock: boolean;
  onSelectCandidate: (candidateId: string) => void;
  onAcknowledgeChange: (checked: boolean) => void;
}> = ({
  step,
  candidates,
  selectedCandidate,
  targetPageBudget,
  sectionConstraints,
  sectionCompatibility,
  articleById,
  idmlReports,
  heuristicAcknowledged,
  gate,
  hasFreshnessBlock,
  onSelectCandidate,
  onAcknowledgeChange,
}) => {
  if (!selectedCandidate) {
    return (
      <div className="rounded-md border border-[#E7E2D8] bg-white p-4 text-xs text-[#57534E]">
        Bu önizleme için incelenebilir optimizasyon adayı döndürülmedi.
      </div>
    );
  }
  if (step === 1) {
    return (
      <CandidateSelectionStep
        candidates={candidates}
        selectedCandidate={selectedCandidate}
        articleById={articleById}
        onSelectCandidate={onSelectCandidate}
      />
    );
  }
  if (step === 2) {
    return (
      <ImpactAndConstraintsStep
        selectedCandidate={selectedCandidate}
        sectionConstraints={sectionConstraints}
        sectionCompatibility={sectionCompatibility}
        articleById={articleById}
        idmlReports={idmlReports}
      />
    );
  }
  return (
    <HeuristicAcknowledgmentStep
      selectedCandidate={selectedCandidate}
      targetPageBudget={targetPageBudget}
      preservedBindingsCount={sectionCompatibility.preservedBindings.length}
      heuristicAcknowledged={heuristicAcknowledged}
      onAcknowledgeChange={onAcknowledgeChange}
      gate={gate}
      hasFreshnessBlock={hasFreshnessBlock}
    />
  );
};

function useDrawerEscapeAndFocus(
  isOpen: boolean,
  onClose: () => void,
  closeButtonRef: React.RefObject<HTMLButtonElement | null>
) {
  useEffect(() => {
    if (!isOpen) return;
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose, closeButtonRef]);
}

function useCandidateSelectionState(
  isOpen: boolean,
  candidates: ReadonlyArray<AlternativeIssuePlanProposal>
) {
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>(
    candidates[0]?.candidateId ?? ''
  );
  const [step, setStep] = useState<DrawerStep>(1);
  const [heuristicAcknowledged, setHeuristicAcknowledged] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setStep(1);
    setHeuristicAcknowledged(false);
    setSelectedCandidateId((prev) =>
      candidates.some((c) => c.candidateId === prev) ? prev : (candidates[0]?.candidateId ?? '')
    );
  }, [isOpen, candidates]);

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.candidateId === selectedCandidateId) ?? candidates[0] ?? null,
    [candidates, selectedCandidateId]
  );

  const handleSelectCandidate = (candidateId: string) => {
    setSelectedCandidateId(candidateId);
    setHeuristicAcknowledged(false);
  };

  return {
    step,
    setStep,
    heuristicAcknowledged,
    setHeuristicAcknowledged,
    selectedCandidate,
    handleSelectCandidate,
  };
}

function useCandidateGateEvaluation(
  props: IssuePlanCandidateReviewDrawerProps,
  selectedCandidate: AlternativeIssuePlanProposal | null,
  heuristicAcknowledged: boolean
) {
  const sectionCompatibility = useMemo(
    () =>
      selectedCandidate
        ? evaluateCandidateSectionCompatibility(
            selectedCandidate,
            props.currentItems,
            props.sectionConstraints,
            props.savedPlan
          )
        : EMPTY_SECTION_COMPATIBILITY,
    [selectedCandidate, props.currentItems, props.sectionConstraints, props.savedPlan]
  );

  const gate = useMemo(
    () =>
      evaluateCandidateStagingGate({
        previewPlanVersion: props.preview.planVersion,
        currentPlanVersion: props.savedPlan.version,
        externalPlanChanged: props.externalPlanChanged,
        previewInputKey: props.previewInputKey,
        currentInputKey: props.currentInputKey,
        previewInputDigest: props.preview.inputDigest,
        sectionCompatibility,
        heuristicAcknowledged,
      }),
    [
      props.preview.planVersion,
      props.preview.inputDigest,
      props.savedPlan.version,
      props.externalPlanChanged,
      props.previewInputKey,
      props.currentInputKey,
      sectionCompatibility,
      heuristicAcknowledged,
    ]
  );

  const hasFreshnessBlock =
    gate.isStalePlanVersion || props.externalPlanChanged || gate.hasDraftInputDrift;

  return { sectionCompatibility, gate, hasFreshnessBlock };
}

export const IssuePlanCandidateReviewDrawer: React.FC<IssuePlanCandidateReviewDrawerProps> = (
  props
) => {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const candidates = props.preview.candidatePlans;
  const selection = useCandidateSelectionState(props.isOpen, candidates);
  const articleById = useMemo(
    () => new Map(props.articles.map((article) => [article.articleId, article])),
    [props.articles]
  );
  const { sectionCompatibility, gate, hasFreshnessBlock } = useCandidateGateEvaluation(
    props,
    selection.selectedCandidate,
    selection.heuristicAcknowledged
  );
  useDrawerEscapeAndFocus(props.isOpen, props.onClose, closeButtonRef);

  if (!props.isOpen) return null;

  const handleStage = () => {
    if (!selection.selectedCandidate || !gate.canStage) return;
    const stagedItems = stageCandidateIntoDraftItems(selection.selectedCandidate, props.currentItems);
    props.onStageCandidate(selection.selectedCandidate, stagedItems);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45"
      role="dialog"
      aria-modal="true"
      aria-labelledby="candidate-review-drawer-title"
    >
      <div className="flex h-full w-full max-w-4xl flex-col border-l border-[#D6CEBE] bg-[#FBF9F5] shadow-xl">
        <DrawerHeader closeButtonRef={closeButtonRef} onClose={props.onClose} />
        <DisclosureStrip
          previewPlanVersion={props.preview.planVersion}
          currentPlanVersion={props.savedPlan.version}
          inputDigest={props.preview.inputDigest}
        />
        <DrawerStepper step={selection.step} onSelectStep={selection.setStep} />
        <div
          tabIndex={0}
          aria-label="Aday inceleme içeriği"
          className="flex-1 space-y-5 overflow-y-auto px-5 py-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
        >
          {hasFreshnessBlock && (
            <FreshnessBlockingBanner
              gate={gate}
              previewPlanVersion={props.preview.planVersion}
              currentPlanVersion={props.savedPlan.version}
              externalPlanChanged={props.externalPlanChanged}
              isPreviewing={props.isPreviewing}
              onRerunPreview={props.onRerunPreview}
              onReloadPlan={props.onReloadPlan}
            />
          )}
          {selection.step === 3 && gate.hasSectionIncompatibility && (
            <div role="alert" className="rounded border border-[#DC2626] bg-[#FEF2F2] p-3 text-xs text-[#991B1B]">
              {sectionCompatibility.issues.map((issue, index) => <p key={index}>{issue}</p>)}
            </div>
          )}
          <DrawerStepContent
            step={selection.step}
            candidates={candidates}
            selectedCandidate={selection.selectedCandidate}
            targetPageBudget={props.preview.budgetReport.targetPageBudget}
            sectionConstraints={props.sectionConstraints}
            sectionCompatibility={sectionCompatibility}
            articleById={articleById}
            idmlReports={props.idmlReports}
            heuristicAcknowledged={selection.heuristicAcknowledged}
            gate={gate}
            hasFreshnessBlock={hasFreshnessBlock}
            onSelectCandidate={selection.handleSelectCandidate}
            onAcknowledgeChange={selection.setHeuristicAcknowledged}
          />
        </div>
        <DrawerFooter
          step={selection.step}
          hasSelectedCandidate={Boolean(selection.selectedCandidate)}
          canStage={gate.canStage}
          onPreviousStep={() => selection.setStep((prev) => (prev === 3 ? 2 : 1))}
          onNextStep={() => selection.setStep((prev) => (prev === 1 ? 2 : 3))}
          onClose={props.onClose}
          onStage={handleStage}
        />
      </div>
    </div>
  );
};
