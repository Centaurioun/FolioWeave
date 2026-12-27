import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.ts';
import type {
  CompositionProfileCatalogItem,
  CompositionProfileRef,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { ComposerArticleMappings, evaluateOverflowPreflight } from './composerModel.ts';

export interface ComposerOverflowHandoff {
  requestId: number;
  articleId: string;
  storyId: string;
  sourceIdmlFileId: string;
  preferredProfileId?: string;
}

export function resolvePreferredOverflowProfileId(
  handoff: ComposerOverflowHandoff,
  availableProfiles: readonly CompositionProfileCatalogItem[]
): string {
  return (
    handoff.preferredProfileId ??
    availableProfiles.find((p) => p.profileRef.profileId === 'overflow-safe-idml-derived-v2')?.profileRef.profileId ??
    availableProfiles[0]?.profileRef.profileId ??
    'overflow-safe-idml-derived-v2'
  );
}

export function applyOverflowHandoffToMappings(
  previous: ComposerArticleMappings,
  handoff: ComposerOverflowHandoff
): ComposerArticleMappings {
  const current = previous[handoff.articleId];
  return {
    ...previous,
    [handoff.articleId]: {
      targetStoryId: handoff.storyId,
      seededFromPlan: true,
      roleStyles: current?.roleStyles ?? {},
      ...(current?.emphasisStyleMappings ? { emphasisStyleMappings: current.emphasisStyleMappings } : {}),
      ...(current?.emphasisOverrides ? { emphasisOverrides: current.emphasisOverrides } : {}),
    },
  };
}

export function useComposerOverflowProfiles(
  initialProfileId: string | undefined,
  onBindCompositionProfile?: (profileRef: CompositionProfileRef | null) => Promise<void> | void
) {
  const [availableProfiles, setAvailableProfiles] = useState<CompositionProfileCatalogItem[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);
  const [profilesError, setProfilesError] = useState<string | null>(null);
  const [selectedProducerOption, setSelectedProducerOption] = useState<string>(
    () => initialProfileId ?? 'existing-story-v1'
  );
  const [bindingProfilePending, setBindingProfilePending] = useState(false);
  const [bindingProfileError, setBindingProfileError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setProfilesLoading(true);
    setProfilesError(null);
    void api
      .getCompositionProfiles(controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setAvailableProfiles(res.profiles);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setProfilesError(err instanceof Error ? err.message : 'Oluşturma profilleri sunucudan alınamadı.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setProfilesLoading(false);
      });
    return () => controller.abort();
  }, []);

  const selectedProfile = useMemo(
    () =>
      selectedProducerOption === 'existing-story-v1'
        ? null
        : availableProfiles.find((item) => item.profileRef.profileId === selectedProducerOption) ?? null,
    [selectedProducerOption, availableProfiles]
  );

  const selectedProducer: 'existing-story-v1' | 'overflow-safe-v1' =
    selectedProducerOption === 'existing-story-v1' ? 'existing-story-v1' : 'overflow-safe-v1';

  const handleBindSelectedProfile = async () => {
    if (!onBindCompositionProfile || !selectedProfile) return;
    setBindingProfilePending(true);
    setBindingProfileError(null);
    try {
      await onBindCompositionProfile(selectedProfile.profileRef);
    } catch (err) {
      setBindingProfileError(err instanceof Error ? err.message : 'Profil sayı planına bağlanamadı.');
    } finally {
      setBindingProfilePending(false);
    }
  };

  return {
    availableProfiles,
    profilesLoading,
    profilesError,
    selectedProducerOption,
    setSelectedProducerOption,
    selectedProfile,
    selectedProducer,
    bindingProfilePending,
    bindingProfileError,
    setBindingProfileError,
    handleBindSelectedProfile,
  };
}

interface ComposerOverflowProfileSectionProps {
  inputClass: string;
  plan: Pick<VersionedIssuePlan, 'version'>;
  availableProfiles: CompositionProfileCatalogItem[];
  profilesLoading: boolean;
  profilesError: string | null;
  selectedProducerOption: string;
  selectedProducer: 'existing-story-v1' | 'overflow-safe-v1';
  selectedProfile: CompositionProfileCatalogItem | null;
  overflowPreflight: ReturnType<typeof evaluateOverflowPreflight>;
  bindingProfilePending: boolean;
  bindingProfileError: string | null;
  busy: boolean;
  disabled: boolean;
  canBindProfile: boolean;
  onSelectProducerOption: (value: string) => void;
  onBindSelectedProfile: () => void;
}

export const ComposerOverflowProfileSection: React.FC<ComposerOverflowProfileSectionProps> = ({
  inputClass,
  plan,
  availableProfiles,
  profilesLoading,
  profilesError,
  selectedProducerOption,
  selectedProducer,
  selectedProfile,
  overflowPreflight,
  bindingProfilePending,
  bindingProfileError,
  busy,
  disabled,
  canBindProfile,
  onSelectProducerOption,
  onBindSelectedProfile,
}) => (
  <div className="space-y-2 rounded border border-[#E7E2D8] bg-white p-3">
    <div className="flex items-center justify-between gap-2">
      <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-producer-profile">
        Üretici ve taşma profili
      </label>
      {profilesLoading && <span className="text-[11px] text-[#625C56]">Profiller yükleniyor…</span>}
    </div>
    <select
      id="composer-producer-profile"
      className={inputClass}
      value={selectedProducerOption}
      onChange={(event) => onSelectProducerOption(event.target.value)}
      disabled={busy || disabled || bindingProfilePending}
    >
      <option value="existing-story-v1">existing-story-v1 · Mevcut Story (yerinde güncelleme)</option>
      {availableProfiles.map((profile) => (
        <option key={profile.profileRef.profileId} value={profile.profileRef.profileId}>
          {profile.labelTr}
        </option>
      ))}
    </select>
    {profilesError && (
      <p role="alert" className="text-xs text-[#9A3412]">
        Sunucu profil kataloğu alınamadı: {profilesError}
      </p>
    )}
    {selectedProducer === 'overflow-safe-v1' && selectedProfile && (
      <div className="space-y-2 border-t border-[#E7E2D8] pt-2 text-xs">
        <p className="text-[#57534E]">{selectedProfile.descriptionTr}</p>
        <p className="break-all font-mono-tabular text-[11px] text-[#625C56]">
          Profil: <strong>{selectedProfile.profileRef.profileId}</strong> v
          {selectedProfile.profileRef.profileVersion} · SHA-256{' '}
          <code>{selectedProfile.profileRef.profileContentSha256.slice(0, 12)}…</code>
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            className={`rounded px-2 py-0.5 font-semibold ${
              overflowPreflight.planProfileMatches
                ? 'bg-[#DCFCE7] text-[#15803D]'
                : 'bg-[#FEF3C7] text-[#92400E]'
            }`}
          >
            {overflowPreflight.planProfileMatches
              ? `Plan v${plan.version} profili bağlı`
              : `Plan v${plan.version} bağlantısı gerekli`}
          </span>
          {!overflowPreflight.planProfileMatches && canBindProfile && (
            <button
              type="button"
              onClick={onBindSelectedProfile}
              disabled={bindingProfilePending || busy || disabled}
              className="rounded bg-[#9A3412] px-2.5 py-1 text-xs font-semibold text-white hover:bg-[#7C2D12] disabled:opacity-50"
            >
              {bindingProfilePending ? 'Bağlanıyor…' : 'Profili sayı planına bağla'}
            </button>
          )}
        </div>
        {bindingProfileError && (
          <p role="alert" className="text-xs font-medium text-[#991B1B]">
            {bindingProfileError}
          </p>
        )}

        {overflowPreflight.typographyPreviews.length > 0 && (
          <div className="space-y-1.5 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2">
            <p className="font-semibold text-[#1C1917]">
              Çözümlenen tipografi ve çerçeve özeti (
              {selectedProfile.typographySource === 'idml-derived' ? 'IDML kaynaklı' : 'sabit v1'})
            </p>
            <ul className="space-y-1 text-[11px] text-[#57534E]">
              {overflowPreflight.typographyPreviews.map((preview) => (
                <li key={preview.articleId} className="space-y-0.5">
                  <div>
                    <strong className="text-[#1C1917]">{preview.articleTitle}</strong>:{' '}
                    <span className="font-mono-tabular">
                      {preview.fontSizePt}pt / {preview.leadingPt}pt
                    </span>
                    {preview.bodyStyleName ? ` (${preview.bodyStyleName})` : ''} ·{' '}
                    {preview.frameCount > 0 ? `${preview.frameCount} kaynak çerçeve` : 'çerçeve bekleniyor'} ·{' '}
                    {preview.columnCount} sütun · {preview.columnGutterPt}pt oluk
                  </div>
                  {preview.fallbackWarnings.map((warning, wIdx) => (
                    <p key={wIdx} className="text-[#92400E]">
                      Uyarı: {warning}
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          </div>
        )}

        {overflowPreflight.issues.length > 0 && (
          <div
            role="alert"
            aria-label="Taşma profili ön kontrol uyarıları"
            className="space-y-1 rounded border border-[#F59E0B] bg-[#FFFBEB] p-2 text-[#92400E]"
          >
            <p className="font-semibold">Ön kontrol engelleri</p>
            <ul className="list-disc space-y-1 pl-4">
              {overflowPreflight.issues.map((issue, idx) => (
                <li key={`${issue.code}-${issue.articleId ?? idx}`}>{issue.messageTr}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    )}
  </div>
);
