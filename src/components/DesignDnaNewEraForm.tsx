import React from 'react';
import { Sparkles } from 'lucide-react';
import type { DesignProfile } from '../../packages/contracts/src/index.ts';
import type { ProjectDesignDnaSummaryDto } from '../lib/api.ts';

export function filterRecommendableActiveEraArchetypes(
  designProfile: DesignProfile,
  designDna?: ProjectDesignDnaSummaryDto
): DesignProfile['archetypes'] {
  if (designDna) {
    const approvedIds = new Set(
      designDna.archetypes
        .filter(
          (arch) =>
            arch.designEraId === designDna.activeEraId &&
            arch.status === 'approved' &&
            arch.provenance.reviewLifecycleStatus === 'approved'
        )
        .map((arch) => arch.archetypeId)
    );
    return designProfile.archetypes.filter(
      (arch) => arch.status === 'approved' && approvedIds.has(arch.archetypeId)
    );
  }
  return designProfile.archetypes.filter((arch) => arch.status === 'approved');
}

export const DesignDnaNewEraForm: React.FC<{
  newEraId: string;
  newEraLabel: string;
  validationError: string | null;
  canSubmit: boolean;
  onChangeEraId: (value: string) => void;
  onChangeEraLabel: (value: string) => void;
  onCancel: () => void;
  onSubmit: (event: React.FormEvent) => void;
}> = ({
  newEraId,
  newEraLabel,
  validationError,
  canSubmit,
  onChangeEraId,
  onChangeEraLabel,
  onCancel,
  onSubmit,
}) => (
  <form
    id="design-dna-new-era-form"
    onSubmit={onSubmit}
    className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg space-y-3"
  >
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h2 className="text-sm font-semibold text-[#1C1917]">Yeni Tasarım Dönemi Oluştur</h2>
        <p className="text-xs text-[#57534E]">
          Mevcut IDML kaynaklarını yeni bir dönem kimliğiyle çıkararak dönemler arası stil kaymasını izleyin.
        </p>
      </div>
      <button
        type="button"
        onClick={onCancel}
        className="text-xs text-[#57534E] hover:text-[#1C1917]"
      >
        İptal
      </button>
    </div>
    <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
      <div className="md:col-span-4">
        <label
          htmlFor="design-dna-new-era-id"
          className="block text-xs font-medium text-[#1C1917] mb-1"
        >
          Dönem Kimliği (eraId) *
        </label>
        <input
          id="design-dna-new-era-id"
          type="text"
          value={newEraId}
          onChange={(e) => onChangeEraId(e.target.value)}
          maxLength={80}
          placeholder="Örn: era-2026-sonbahar"
          className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs font-mono text-[#1C1917] placeholder:text-[#78716C] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
        />
      </div>
      <div className="md:col-span-5">
        <label
          htmlFor="design-dna-new-era-label"
          className="block text-xs font-medium text-[#1C1917] mb-1"
        >
          Dönem Etiketi *
        </label>
        <input
          id="design-dna-new-era-label"
          type="text"
          value={newEraLabel}
          onChange={(e) => onChangeEraLabel(e.target.value)}
          maxLength={120}
          placeholder="Örn: 2026 Sonbahar Yeniden Tasarım"
          className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] placeholder:text-[#78716C] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
        />
      </div>
      <div className="md:col-span-3">
        <button
          type="submit"
          disabled={!canSubmit}
          className="w-full inline-flex items-center justify-center gap-1.5 bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium px-4 py-2 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
        >
          <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Yeni Dönemi Çıkar</span>
        </button>
      </div>
    </div>
    {validationError && (
      <p role="alert" className="text-xs text-[#991B1B] font-medium">
        {validationError}
      </p>
    )}
  </form>
);
