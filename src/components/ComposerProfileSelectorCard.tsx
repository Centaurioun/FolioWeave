import React, { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { StructuredArticle, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { ComposerMode } from './r26/composerTypes.ts';
import {
  api,
  type CompositionProfileCatalogEntryDto,
  type ResolvedPublicationCompositionProfileDto,
} from '../lib/api.ts';

export function useComposerProfileState(input: {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdmlFileId: string;
  onPlanUpdated?: (plan: VersionedIssuePlan) => void;
}) {
  const { projectId, plan, sourceIdmlFileId, onPlanUpdated } = input;
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    () => plan.compositionProfileRef?.profileId ?? 'existing-story-v1'
  );
  const [profileCatalog, setProfileCatalog] = useState<CompositionProfileCatalogEntryDto[]>([]);
  const [resolvedDnaProfile, setResolvedDnaProfile] = useState<ResolvedPublicationCompositionProfileDto | null>(null);
  const [profileLoadError, setProfileLoadError] = useState<string | null>(null);
  const [profileBindingPending, setProfileBindingPending] = useState(false);
  const [profileBindingError, setProfileBindingError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProfileLoadError(null);
    void api
      .getResolvedCompositionProfile(projectId, {
        planId: plan.planId,
        sourceIdmlFileId: sourceIdmlFileId || undefined,
        targetPageBudget: plan.targetPageBudget,
      })
      .then((res) => {
        if (cancelled) return;
        setProfileCatalog(res.profiles);
        setResolvedDnaProfile(res.resolved);
      })
      .catch(async () => {
        try {
          const fallback = await api.listCompositionProfiles();
          if (cancelled) return;
          setProfileCatalog(fallback.profiles);
        } catch (error) {
          if (cancelled) return;
          setProfileLoadError(error instanceof Error ? error.message : 'Kompozisyon profilleri yüklenemedi.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, plan.planId, plan.targetPageBudget, sourceIdmlFileId]);

  const isOverflowDnaV3 = selectedProfileId === 'overflow-safe-dna-v3';
  const isOverflowV1 = selectedProfileId === 'overflow-safe-v1';
  const isOverflowProfile = isOverflowDnaV3 || isOverflowV1;
  const activeCatalogEntry = useMemo(
    () => profileCatalog.find((entry) => entry.profileId === selectedProfileId) ?? null,
    [profileCatalog, selectedProfileId]
  );
  const activeProfileRef = useMemo(() => {
    if (isOverflowDnaV3) return resolvedDnaProfile?.profileRef ?? null;
    if (isOverflowV1) return activeCatalogEntry?.profileRef ?? null;
    return null;
  }, [isOverflowDnaV3, isOverflowV1, resolvedDnaProfile, activeCatalogEntry]);

  const isPlanBoundToActiveProfile = useMemo(() => {
    if (!isOverflowProfile) return true;
    if (!activeProfileRef || !plan.compositionProfileRef) return false;
    return (
      plan.compositionProfileRef.profileId === activeProfileRef.profileId &&
      plan.compositionProfileRef.profileVersion === activeProfileRef.profileVersion &&
      plan.compositionProfileRef.profileContentSha256 === activeProfileRef.profileContentSha256
    );
  }, [isOverflowProfile, activeProfileRef, plan.compositionProfileRef]);

  const bindActiveProfileToPlan = async (): Promise<VersionedIssuePlan | null> => {
    if (!activeProfileRef) return null;
    setProfileBindingPending(true);
    setProfileBindingError(null);
    try {
      const updated = await api.updateIssuePlan(plan.planId, {
        expectedVersion: plan.version,
        compositionProfileRef: activeProfileRef,
      });
      onPlanUpdated?.(updated.plan);
      return updated.plan;
    } catch (error) {
      setProfileBindingError(error instanceof Error ? error.message : 'Profil plana bağlanamadı.');
      return null;
    } finally {
      setProfileBindingPending(false);
    }
  };

  const ensurePlanBoundForSigning = async (): Promise<VersionedIssuePlan> => {
    if (!isOverflowProfile) return plan;
    if (!activeProfileRef) {
      throw new Error('Seçili taşma korumalı profil sunucudan çözümlenemedi.');
    }
    if (isPlanBoundToActiveProfile) return plan;
    const updatedPlan = await bindActiveProfileToPlan();
    if (!updatedPlan) {
      throw new Error('Profil sayı planına bağlanamadı.');
    }
    return updatedPlan;
  };

  const requestProfileOptions = {
    producer: (isOverflowProfile ? 'overflow-safe-v1' : 'existing-story-v1') as 'overflow-safe-v1' | 'existing-story-v1',
    ...(isOverflowProfile && activeProfileRef ? { profileRef: activeProfileRef } : {}),
    ...(isOverflowDnaV3
      ? { capabilities: { inlineRuns: true, tables: true, notes: true, media: false, hyperlinks: false } }
      : {}),
  };

  return {
    selectedProfileId,
    setSelectedProfileId,
    profileCatalog,
    resolvedDnaProfile,
    profileLoadError,
    profileBindingPending,
    profileBindingError,
    isOverflowDnaV3,
    isOverflowV1,
    isOverflowProfile,
    activeProfileRef,
    isPlanBoundToActiveProfile,
    bindActiveProfileToPlan,
    ensurePlanBoundForSigning,
    requestProfileOptions,
  };
}

export type ComposerProfileState = ReturnType<typeof useComposerProfileState>;

export function useComposerProfileSync(params: {
  handoffNonce: number;
  preferredProfileId?: string | null;
  handoffArticleId?: string | null;
  plannedNonSampleArticles: StructuredArticle[];
  isOverflowV1: boolean;
  mode: ComposerMode;
  setMode: Dispatch<SetStateAction<ComposerMode>>;
  setSelectedProfileId: Dispatch<SetStateAction<string>>;
  setSelectedArticleIds: Dispatch<SetStateAction<string[]>>;
  setViewArticleId: Dispatch<SetStateAction<string>>;
}) {
  const {
    handoffNonce,
    preferredProfileId,
    handoffArticleId,
    plannedNonSampleArticles,
    isOverflowV1,
    mode,
    setMode,
    setSelectedProfileId,
    setSelectedArticleIds,
    setViewArticleId,
  } = params;

  useEffect(() => {
    if (!handoffNonce) return;
    if (preferredProfileId) {
      setSelectedProfileId(preferredProfileId);
    }
    if (handoffArticleId && plannedNonSampleArticles.some((article) => article.articleId === handoffArticleId)) {
      setSelectedArticleIds((previous) =>
        previous.includes(handoffArticleId) ? previous : [handoffArticleId, ...previous]
      );
      setViewArticleId(handoffArticleId);
    }
  }, [
    handoffNonce,
    preferredProfileId,
    handoffArticleId,
    plannedNonSampleArticles,
    setSelectedProfileId,
    setSelectedArticleIds,
    setViewArticleId,
  ]);

  useEffect(() => {
    if (isOverflowV1 && mode !== 'single') {
      setMode('single');
      setSelectedArticleIds((ids) => ids.slice(0, 1));
    }
  }, [isOverflowV1, mode, setMode, setSelectedArticleIds]);
}

export interface ComposerProfileSelectorCardProps {
  inputClass: string;
  profileState: ComposerProfileState;
  disabled: boolean;
}

const FALLBACK_PROFILES = [
  { profileId: 'existing-story-v1', label: 'Mevcut Story Yazımı (v1)' },
  { profileId: 'overflow-safe-v1', label: 'Taşma Korumalı Tek Makale (v1)' },
  { profileId: 'overflow-safe-dna-v3', label: 'Tasarım DNA Çoklu Makale Taşma Korumalı (v3)' },
];

export const ComposerProfileSelectorCard: React.FC<ComposerProfileSelectorCardProps> = ({
  inputClass,
  profileState,
  disabled,
}) => {
  const {
    selectedProfileId,
    setSelectedProfileId: onSelectProfileId,
    profileCatalog,
    resolvedDnaProfile,
    profileLoadError,
    isOverflowDnaV3,
    isOverflowV1,
    isPlanBoundToActiveProfile,
    profileBindingPending,
    profileBindingError,
    bindActiveProfileToPlan,
  } = profileState;
  return (
  <div className="space-y-2 rounded border border-[#E7E2D8] bg-white p-3" data-testid="composition-profile-card">
    <div className="flex items-center justify-between gap-2">
      <label className="block text-xs font-semibold text-[#1C1917]" htmlFor="composer-profile">
        Kompozisyon profili ve Tasarım DNA
      </label>
      {isOverflowDnaV3 && resolvedDnaProfile && (
        <span
          data-testid="dna-provenance-badge"
          className={`rounded px-2 py-0.5 text-[11px] font-medium ${
            resolvedDnaProfile.provenanceSource === 'design-dna-verified'
              ? 'border border-[#16A34A] bg-[#F0FDF4] text-[#166534]'
              : resolvedDnaProfile.provenanceSource === 'idml-style-fallback'
                ? 'border border-[#D97706] bg-[#FFFBEB] text-[#92400E]'
                : 'border border-[#D6CEBE] bg-[#F7F4EE] text-[#57534E]'
          }`}
        >
          {resolvedDnaProfile.provenanceBadge}
        </span>
      )}
    </div>
    <select
      id="composer-profile"
      className={inputClass}
      value={selectedProfileId}
      onChange={(event) => onSelectProfileId(event.target.value)}
      disabled={disabled}
    >
      {(profileCatalog.length > 0 ? profileCatalog : FALLBACK_PROFILES).map((entry) => (
        <option key={entry.profileId} value={entry.profileId}>
          {entry.label}
        </option>
      ))}
    </select>
    {profileLoadError && (
      <p className="text-xs text-[#991B1B]" role="alert">
        {profileLoadError}
      </p>
    )}
    {isOverflowDnaV3 && resolvedDnaProfile && (
      <div className="space-y-2 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5 text-xs">
        <p className="text-[#57534E]">{resolvedDnaProfile.provenanceDetail}</p>
        <div className="grid grid-cols-2 gap-1.5 font-mono-tabular text-[11px] text-[#1C1917]" data-testid="resolved-typography-tokens">
          <div>
            Gövde punto: <strong>{resolvedDnaProfile.profileContent.typography.fontSizePt} pt</strong>
          </div>
          <div>
            Satır aralığı: <strong>{resolvedDnaProfile.profileContent.typography.leadingPt} pt</strong>
          </div>
          <div>
            Sütun oluk: <strong>{resolvedDnaProfile.profileContent.geometry.columnGutterPt} pt</strong>
          </div>
          <div>
            Sayfa bütçesi: <strong>{resolvedDnaProfile.profileContent.geometry.targetPageBudget}</strong>
          </div>
          <div className="col-span-2">
            Kenar boşlukları (Ü/Sa/A/So):{' '}
            <strong>
              {resolvedDnaProfile.profileContent.typography.marginsPt.top}/
              {resolvedDnaProfile.profileContent.typography.marginsPt.right}/
              {resolvedDnaProfile.profileContent.typography.marginsPt.bottom}/
              {resolvedDnaProfile.profileContent.typography.marginsPt.left} pt
            </strong>
          </div>
          <div className="col-span-2 break-all text-[10px] text-[#625C56]">
            Profil SHA-256: <code>{resolvedDnaProfile.profileRef.profileContentSha256.slice(0, 16)}…</code>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-[#625C56]">
            {isPlanBoundToActiveProfile
              ? 'Profil güncel sayı planına bağlı.'
              : 'Onay sırasında veya aşağıdaki düğmeyle profil plana bağlanır.'}
          </span>
          {!isPlanBoundToActiveProfile && (
            <button
              type="button"
              data-testid="bind-profile-to-plan-btn"
              onClick={() => void bindActiveProfileToPlan()}
              disabled={profileBindingPending || disabled}
              className="rounded border border-[#9A3412] bg-white px-2.5 py-1 text-[11px] font-medium text-[#9A3412] hover:bg-[#FFEDD5] disabled:opacity-50"
            >
              {profileBindingPending ? 'Bağlanıyor…' : 'Profili plana bağla'}
            </button>
          )}
        </div>
        {profileBindingError && (
          <p className="text-[11px] text-[#991B1B]" role="alert">
            {profileBindingError}
          </p>
        )}
      </div>
    )}
    {isOverflowV1 && (
      <p className="text-[11px] text-[#57534E]">
        Tek makale taşma profili: sabit Türkçe tipografi kilidi (10 pt / 14 pt) kullanılır.
      </p>
    )}
  </div>
  );
};
