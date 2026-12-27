import React from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { CompositionProfileCatalogItem } from '../lib/api.ts';
import type { CompositionProfileRef } from '../../packages/contracts/src/index.ts';
import type { ComposerProducer, OverflowSafeEligibilitySummary } from './overflowComposerModel.ts';

export interface OverflowSafeComposerSectionProps {
  producer: ComposerProducer;
  onProducerChange: (producer: ComposerProducer) => void;
  profileCatalog: CompositionProfileCatalogItem[];
  profileCatalogLoading: boolean;
  profileCatalogError: string | null;
  selectedProfileEntry: CompositionProfileCatalogItem | null;
  selectedProfileRef: CompositionProfileRef | null;
  onSelectProfileId: (profileId: string) => void;
  isProfileBoundToPlan: boolean;
  planVersion: number;
  bindingProfile: boolean;
  bindingProfileError: string | null;
  canBindProfile: boolean;
  onBindSelectedProfile: () => void;
  overflowEligibility: OverflowSafeEligibilitySummary;
  busy: boolean;
  disabled: boolean;
  inputClass: string;
}

export const OverflowSafeComposerSection: React.FC<OverflowSafeComposerSectionProps> = ({
  producer,
  onProducerChange,
  profileCatalog,
  profileCatalogLoading,
  profileCatalogError,
  selectedProfileEntry,
  selectedProfileRef,
  onSelectProfileId,
  isProfileBoundToPlan,
  planVersion,
  bindingProfile,
  bindingProfileError,
  canBindProfile,
  onBindSelectedProfile,
  overflowEligibility,
  busy,
  disabled,
  inputClass,
}) => (
  <fieldset
    className="space-y-2.5 rounded border border-[#E7E2D8] bg-white p-3"
    disabled={busy || disabled}
  >
    <legend className="px-1 text-xs font-semibold text-[#57534E]">
      Üretici ve taşma profili
    </legend>
    <div className="grid grid-cols-1 gap-2">
      <label
        className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-xs text-[#1C1917] ${
          producer === 'existing-story-v1'
            ? 'border-[#9A3412] bg-[#FBF9F5] font-semibold'
            : 'border-[#E7E2D8] bg-white'
        }`}
      >
        <input
          type="radio"
          name="composer-producer"
          checked={producer === 'existing-story-v1'}
          onChange={() => onProducerChange('existing-story-v1')}
          className="mt-0.5 accent-[#9A3412]"
        />
        <span>
          Mevcut Story akışı (<code className="font-mono-tabular">existing-story-v1</code>)
          <span className="mt-0.5 block font-normal text-[#57534E]">
            Tek veya çoklu makale; kaynak çerçeveleri değiştirmez.
          </span>
        </span>
      </label>
      <label
        className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-xs text-[#1C1917] ${
          producer === 'overflow-safe-v1'
            ? 'border-[#9A3412] bg-[#FBF9F5] font-semibold'
            : 'border-[#E7E2D8] bg-white'
        }`}
      >
        <input
          type="radio"
          name="composer-producer"
          checked={producer === 'overflow-safe-v1'}
          onChange={() => onProducerChange('overflow-safe-v1')}
          className="mt-0.5 accent-[#9A3412]"
        />
        <span>
          Taşma korumalı çoklu çerçeve (
          <code className="font-mono-tabular">overflow-safe-v1</code>)
          <span className="mt-0.5 block font-normal text-[#57534E]">
            Sunucu tipografi ön ayarları ile devam sayfaları oluşturur.
          </span>
        </span>
      </label>
    </div>

    {producer === 'overflow-safe-v1' && (
      <div
        className="space-y-2.5 border-t border-[#E7E2D8] pt-2.5"
        data-testid="overflow-safe-controls"
      >
        <div
          className="flex flex-wrap gap-1.5"
          role="list"
          aria-label="Taşma korumalı ön kontrol uygunluğu"
        >
          {overflowEligibility.badges.map((badge) => (
            <span
              key={badge.id}
              role="listitem"
              data-eligibility-badge={badge.id}
              data-eligibility-status={badge.status}
              title={badge.detail}
              className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${
                badge.status === 'pass'
                  ? 'border-[#86EFAC] bg-[#DCFCE7] text-[#15803D]'
                  : badge.status === 'fail'
                  ? 'border-[#FCA5A5] bg-[#FEF2F2] text-[#991B1B]'
                  : 'border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]'
              }`}
            >
              {badge.status === 'pass' ? (
                <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
              ) : (
                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              )}
              {badge.label}
            </span>
          ))}
        </div>

        {!overflowEligibility.eligible && (
          <div
            role="alert"
            className="space-y-1.5 rounded border border-[#FCA5A5] bg-[#FEF2F2] p-2.5 text-xs text-[#991B1B]"
          >
            <p className="font-semibold">
              Taşma korumalı ön ayar bu seçim için devre dışı:
            </p>
            <ul className="list-disc space-y-1 pl-4">
              {overflowEligibility.blockingReasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => onProducerChange('existing-story-v1')}
              className="mt-1 rounded border border-[#991B1B] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#991B1B] hover:bg-[#FEE2E2]"
            >
              existing-story-v1 üreticisine geç
            </button>
          </div>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="composer-overflow-profile"
            className="block text-xs font-semibold text-[#57534E]"
          >
            Sunucu tipografi ön ayarı
          </label>
          {profileCatalogError ? (
            <p role="alert" className="text-xs text-[#991B1B]">
              Ön ayar kataloğu yüklenemedi: {profileCatalogError}
            </p>
          ) : (
            <select
              id="composer-overflow-profile"
              className={inputClass}
              value={selectedProfileEntry?.profileRef.profileId ?? ''}
              onChange={(event) => onSelectProfileId(event.target.value)}
              disabled={
                busy ||
                disabled ||
                profileCatalogLoading ||
                profileCatalog.length === 0 ||
                !overflowEligibility.eligible
              }
            >
              {profileCatalog.length === 0 ? (
                <option value="">
                  {profileCatalogLoading
                    ? 'Sunucu profilleri yükleniyor…'
                    : 'Kullanılabilir sunucu profili yok'}
                </option>
              ) : (
                profileCatalog.map((entry) => (
                  <option
                    key={entry.profileRef.profileId}
                    value={entry.profileRef.profileId}
                  >
                    {entry.label}
                  </option>
                ))
              )}
            </select>
          )}

          {selectedProfileEntry && (
            <div className="space-y-1 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5 text-[11px] text-[#57534E]">
              <p className="text-[#1C1917]">{selectedProfileEntry.description}</p>
              <p className="font-mono-tabular">
                Tipografi: {selectedProfileEntry.typography.fontSizePt}pt /{' '}
                {selectedProfileEntry.typography.leadingPt}pt · paragraf sonrası{' '}
                {selectedProfileEntry.typography.paragraphSpaceAfterPt}pt · kenar{' '}
                {selectedProfileEntry.typography.marginsPt.top}pt
              </p>
              <p className="font-mono-tabular">
                Geometri: sütun boşluğu {selectedProfileEntry.geometry.columnGutterPt}pt ·
                en fazla {selectedProfileEntry.geometry.maxContinuationPages} devam sayfası
                (bütçe {selectedProfileEntry.geometry.targetPageBudget} sayfa)
              </p>
              <p className="break-all font-mono-tabular">
                Profil SHA-256:{' '}
                <code className="text-[#1C1917]">
                  {selectedProfileEntry.profileRef.profileContentSha256.slice(0, 16)}…
                </code>
              </p>
            </div>
          )}
        </div>

        {selectedProfileRef && (
          <div
            className={`space-y-2 rounded border p-2.5 text-xs ${
              isProfileBoundToPlan
                ? 'border-[#86EFAC] bg-[#DCFCE7] text-[#15803D]'
                : 'border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]'
            }`}
          >
            {isProfileBoundToPlan ? (
              <p className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Profil sayı planına bağlı (v{planVersion} ·{' '}
                  <code className="font-mono-tabular">
                    {selectedProfileRef.profileId}
                  </code>
                  ).
                </span>
              </p>
            ) : (
              <>
                <p className="font-medium">
                  Onaydan önce seçili sunucu profilini sayı planına (v{planVersion})
                  bağlayın.
                </p>
                <button
                  type="button"
                  onClick={onBindSelectedProfile}
                  disabled={
                    !canBindProfile ||
                    !overflowEligibility.eligible ||
                    bindingProfile ||
                    busy ||
                    disabled
                  }
                  className="rounded bg-[#9A3412] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#7C2D12] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {bindingProfile
                    ? 'Plan profili bağlanıyor…'
                    : 'Seçili profili plana bağla'}
                </button>
              </>
            )}
            {bindingProfileError && (
              <p role="alert" className="text-[#991B1B]">
                Bağlama hatası: {bindingProfileError}
              </p>
            )}
          </div>
        )}

        <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] px-2.5 py-1.5 font-mono-tabular text-[11px] text-[#92400E]">
          approximate-structural-idml · nativeLayoutVerified: false · overset: not-measured
        </p>
      </div>
    )}
  </fieldset>
);
