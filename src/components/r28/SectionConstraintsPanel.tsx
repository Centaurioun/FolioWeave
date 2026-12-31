import React from 'react';
import type { IssueSectionConstraint } from '../../../packages/contracts/src/r14/issue-plan.ts';
import type { OptionalSectionNumberField } from './issuePlannerModel.ts';

export interface SectionConstraintsPanelProps {
  sectionConstraints: readonly IssueSectionConstraint[];
  baselineSectionById: ReadonlyMap<string, IssueSectionConstraint>;
  targetPageBudget: number;
  isBusy: boolean;
  isSaving: boolean;
  externalPlanChanged: boolean;
  onAddSection: () => void;
  onUpdateSection: (sectionId: string, update: Partial<IssueSectionConstraint>) => void;
  onSectionLabelChange: (sectionId: string, sectionLabel: string) => void;
  onUpdateOptionalSectionNumber: (
    sectionId: string,
    field: OptionalSectionNumberField,
    value: string
  ) => void;
  onRemoveDraftSection: (sectionId: string) => void;
  onOpenRemovePersistedSectionDialog: (sectionId: string) => void;
}

const OPTIONAL_BUDGET_FIELDS = [
  ['fixedPageCount', 'Sabit sayfa sayısı'],
  ['minPageBudget', 'En az sayfa'],
  ['maxPageBudget', 'En çok sayfa'],
] as const;

export const SectionConstraintsPanel: React.FC<SectionConstraintsPanelProps> = ({
  sectionConstraints,
  baselineSectionById,
  targetPageBudget,
  isBusy,
  isSaving,
  externalPlanChanged,
  onAddSection,
  onUpdateSection,
  onSectionLabelChange,
  onUpdateOptionalSectionNumber,
  onRemoveDraftSection,
  onOpenRemovePersistedSectionDialog,
}) => {
  const sortedSections = sectionConstraints
    .slice()
    .sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));

  return (
    <section
      aria-labelledby="section-constraints-heading"
      className="space-y-4 rounded-md border border-[#D6CEBE] bg-white p-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 id="section-constraints-heading" className="text-sm font-semibold text-[#1C1917]">
            Editoryal bölüm kısıtları
          </h2>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-[#57534E]">
            Bölüm kimlikleri sabittir; ad değişikliği kimliği değiştirmez. Kilit, başlangıç sayfası, recto/verso ve sayfa bütçeleri planlama için zorunlu koşullardır. Sayfa tahminleri ölçülmemiştir ve gerçek InDesign taşmasını göstermez.
          </p>
        </div>
        <button
          type="button"
          onClick={onAddSection}
          disabled={isBusy || isSaving || externalPlanChanged}
          className="shrink-0 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-50"
        >
          Bölüm kısıtı ekle
        </button>
      </div>
      {sectionConstraints.length === 0 ? (
        <p className="rounded border border-dashed border-[#D6CEBE] p-3 text-xs text-[#625C56]">
          Bu plan için kalıcı bölüm kısıtı yok. Var olan bölüm etiketleri eski planlardan gelir; kısıt eklemeden bölüm kimliği veya kilit varsayılmaz.
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {sortedSections.map((section) => {
            const baselineSection = baselineSectionById.get(section.sectionId);
            const isPersistedSection = Boolean(baselineSection);
            const isLockedForTransition = Boolean(section.locked) || Boolean(baselineSection?.locked);
            const isFieldDisabled = section.locked || isBusy || isSaving;
            return (
              <fieldset
                key={section.sectionId}
                className="min-w-0 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3"
                aria-label={`${section.sectionLabel} bölüm kısıtları`}
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <legend className="max-w-[60%] truncate text-xs font-semibold text-[#1C1917]">
                    {section.sectionLabel}
                  </legend>
                  <div className="flex items-center gap-2">
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-[#57534E]">
                      <input
                        type="checkbox"
                        checked={section.locked ?? false}
                        onChange={(event) =>
                          onUpdateSection(section.sectionId, { locked: event.target.checked })
                        }
                        aria-label={`${section.sectionLabel} bölümünü kilitle`}
                        className="accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                      />
                      Bölümü kilitle
                    </label>
                    {!isPersistedSection ? (
                      <button
                        type="button"
                        disabled={isBusy || isSaving}
                        onClick={() => onRemoveDraftSection(section.sectionId)}
                        aria-label={`Taslak kısıtı kaldır: ${section.sectionLabel}`}
                        className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-medium text-[#991B1B] hover:bg-[#FEE2E2] disabled:opacity-50"
                      >
                        Taslak kısıtı kaldır
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isLockedForTransition || isBusy || isSaving || externalPlanChanged}
                        title={
                          isLockedForTransition
                            ? 'Kilitli bölümü kaldırmadan önce kilidi açıp kaydedin.'
                            : undefined
                        }
                        onClick={() => onOpenRemovePersistedSectionDialog(section.sectionId)}
                        aria-label={`Bölümü kaldır (İncelemeli): ${section.sectionLabel}`}
                        className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-medium text-[#991B1B] hover:bg-[#FEE2E2] disabled:opacity-50"
                      >
                        Bölümü kaldır (İncelemeli)
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="text-[11px] font-medium text-[#57534E]">
                    Bölüm adı
                    <input
                      type="text"
                      value={section.sectionLabel}
                      disabled={isFieldDisabled}
                      onChange={(event) => onSectionLabelChange(section.sectionId, event.target.value)}
                      className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                    />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">
                    Bölüm sırası
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={section.orderIndex ?? 0}
                      disabled={isFieldDisabled}
                      onChange={(event) =>
                        onUpdateSection(section.sectionId, { orderIndex: Number(event.target.value) })
                      }
                      className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                    />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">
                    Sabit başlangıç sayfası
                    <input
                      type="number"
                      min="1"
                      max={targetPageBudget}
                      value={section.lockedStartPage ?? ''}
                      disabled={isFieldDisabled}
                      onChange={(event) => {
                        onUpdateOptionalSectionNumber(
                          section.sectionId,
                          'lockedStartPage',
                          event.target.value
                        );
                      }}
                      className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                    />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">
                    Başlangıç yüzü
                    <select
                      value={section.startPageParity ?? 'any'}
                      disabled={isFieldDisabled}
                      onChange={(event) =>
                        onUpdateSection(section.sectionId, {
                          startPageParity: event.target.value as IssueSectionConstraint['startPageParity'],
                        })
                      }
                      className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                    >
                      <option value="any">Kısıt yok</option>
                      <option value="recto">Recto (sağ sayfa)</option>
                      <option value="verso">Verso (sol sayfa)</option>
                    </select>
                  </label>
                  {OPTIONAL_BUDGET_FIELDS.map(([field, label]) => (
                    <label key={field} className="text-[11px] font-medium text-[#57534E]">
                      {label}
                      <input
                        type="number"
                        min="1"
                        value={section[field] ?? ''}
                        disabled={isFieldDisabled}
                        onChange={(event) => {
                          onUpdateOptionalSectionNumber(section.sectionId, field, event.target.value);
                        }}
                        className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                      />
                    </label>
                  ))}
                </div>
                <p className="mt-2 break-all text-[10px] font-mono text-[#78716C]">
                  Sabit bölüm kimliği: {section.sectionId}
                </p>
              </fieldset>
            );
          })}
        </div>
      )}
    </section>
  );
};
