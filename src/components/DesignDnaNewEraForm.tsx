import React, { useState } from 'react';
import { Sparkles } from 'lucide-react';
import { validateNewDesignEraInput } from '../hooks/useFolioWeaveWorkbench.ts';

export interface DesignDnaNewEraFormProps {
  canMutateProject: boolean;
  idmlCount: number;
  onExtractDesignDna?: (options?: { eraId?: string; eraLabel?: string }) => Promise<boolean | void> | void;
  onClose: () => void;
}

export const DesignDnaNewEraForm: React.FC<DesignDnaNewEraFormProps> = ({
  canMutateProject,
  idmlCount,
  onExtractDesignDna,
  onClose,
}) => {
  const [newEraId, setNewEraId] = useState<string>('');
  const [newEraLabel, setNewEraLabel] = useState<string>('');
  const [newEraValidationError, setNewEraValidationError] = useState<string | null>(null);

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
      onClose();
    }
  };

  return (
    <form
      id="design-dna-new-era-form"
      onSubmit={(e) => void handleCreateEraSubmit(e)}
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
          onClick={() => {
            setNewEraValidationError(null);
            onClose();
          }}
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
            onChange={(e) => {
              setNewEraId(e.target.value);
              if (newEraValidationError) setNewEraValidationError(null);
            }}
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
            onChange={(e) => {
              setNewEraLabel(e.target.value);
              if (newEraValidationError) setNewEraValidationError(null);
            }}
            placeholder="Örn: 2026 Sonbahar Yeniden Tasarım"
            className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] placeholder:text-[#78716C] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
          />
        </div>
        <div className="md:col-span-3">
          <button
            type="submit"
            disabled={!canMutateProject || !onExtractDesignDna || idmlCount === 0}
            className="w-full inline-flex items-center justify-center gap-1.5 bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium px-4 py-2 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
          >
            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Yeni Dönemi Çıkar</span>
          </button>
        </div>
      </div>
      {newEraValidationError && (
        <p role="alert" className="text-xs text-[#991B1B] font-medium">
          {newEraValidationError}
        </p>
      )}
    </form>
  );
};
