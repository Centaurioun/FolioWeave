import React from 'react';
import {
  IssueSectionConstraint,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from '../lib/api.ts';

export interface IssuePlannerOptimizationPanelProps {
  previewError: string | null;
  optimizationPreview: IssuePlanOptimizePreviewResponse | null;
  onClosePreview: () => void;
  articleById: Map<string, StructuredArticle>;
  sectionConstraints: IssueSectionConstraint[];
  baselineSectionById: Map<string, IssueSectionConstraint>;
  targetPageBudget: number;
  isBusy: boolean;
  isSaving: boolean;
  externalPlanChanged: boolean;
  onAddSection: () => void;
  onUpdateSection: (sectionId: string, patch: Partial<IssueSectionConstraint>) => void;
  onUpdateSectionLabel: (sectionId: string, sectionLabel: string) => void;
  onUpdateOptionalSectionNumber: (
    sectionId: string,
    field: 'lockedStartPage' | 'fixedPageCount' | 'minPageBudget' | 'maxPageBudget',
    rawValue: string
  ) => void;
  onRemoveDraftSection: (sectionId: string) => void;
  onOpenRemovePersistedSectionDialog: (sectionId: string) => void;
}

export const IssuePlannerOptimizationPanel: React.FC<IssuePlannerOptimizationPanelProps> = ({
  previewError,
  optimizationPreview,
  onClosePreview,
  articleById,
  sectionConstraints,
  baselineSectionById,
  targetPageBudget,
  isBusy,
  isSaving,
  externalPlanChanged,
  onAddSection,
  onUpdateSection,
  onUpdateSectionLabel,
  onUpdateOptionalSectionNumber,
  onRemoveDraftSection,
  onOpenRemovePersistedSectionDialog,
}) => (
  <>
    {/* Dry-Run Whole-Issue & Budget Optimization Preview Panel */}
    {(previewError || optimizationPreview) && (
      <section
        aria-labelledby="optimization-preview-heading"
        className="space-y-4 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
          <div>
            <h2 id="optimization-preview-heading" className="text-sm font-semibold text-[#1C1917]">
              Bütün Sayı Yerleşim ve Bütçe Önizlemesi (Dry-Run)
            </h2>
            <p className="text-xs text-[#57534E] mt-0.5">
              Salt-okunur taslak önizlemesi — kaydedilmiş plan değiştirilmedi. Tüm sayfa tahminleri{' '}
              <code className="font-mono text-[11px]">heuristic-unmeasured</code> sınıfındadır;{' '}
              <code className="font-mono text-[11px]">nativeLayoutVerified: false</code>.
            </p>
          </div>
          <button
            type="button"
            onClick={onClosePreview}
            className="self-start sm:self-auto px-2.5 py-1 text-xs text-[#57534E] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded"
          >
            Önizlemeyi Kapat
          </button>
        </div>

        {previewError && (
          <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626]">
            Önizleme Hatası: {previewError}
          </div>
        )}

        {optimizationPreview && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <div className="text-[#625C56]">Sezgisel Toplam</div>
                <div className="font-mono font-semibold text-[#1C1917] mt-1">
                  {optimizationPreview.budgetReport.totalMinPages} – {optimizationPreview.budgetReport.totalMaxPages} s.
                </div>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <div className="text-[#625C56]">Hedef Bütçe</div>
                <div className="font-mono font-semibold text-[#1C1917] mt-1">
                  {optimizationPreview.budgetReport.targetPageBudget} s.
                </div>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <div className="text-[#625C56]">Parite Boşluğu</div>
                <div className="font-mono font-semibold text-[#1C1917] mt-1">
                  {optimizationPreview.budgetReport.totalParityPaddingPages} s.
                </div>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <div className="text-[#625C56]">Kalan Bütçe (Min)</div>
                <div className="font-mono font-semibold text-[#1C1917] mt-1">
                  {optimizationPreview.budgetReport.remainingMinBudgetPages} s.
                </div>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <div className="text-[#625C56]">Bütçe Durumu</div>
                <div className={`font-semibold mt-1 ${optimizationPreview.budgetReport.feasible ? 'text-[#137A3B]' : 'text-[#DC2626]'}`}>
                  {optimizationPreview.budgetReport.feasible ? 'Uygun (Sezgisel)' : 'Çakışma / Aşım'}
                </div>
              </div>
            </div>

            {optimizationPreview.budgetReport.diagnostics.length > 0 && (
              <div className="p-3 bg-white border border-[#D97706] rounded text-xs space-y-1">
                <div className="font-semibold text-[#7C2D12]">
                  Kısıt ve Bütçe Tanıları ({optimizationPreview.budgetReport.diagnostics.length})
                </div>
                <ul className="list-disc list-inside space-y-1 text-[#57534E]">
                  {optimizationPreview.budgetReport.diagnostics.map((diag, index) => (
                    <li key={`${diag.code}-${index}`}>
                      <span className="font-mono text-[11px] font-semibold text-[#1C1917]">[{diag.code}]</span>{' '}
                      {diag.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {optimizationPreview.placements.length > 0 && (
              <div className="overflow-x-auto bg-white border border-[#E7E2D8] rounded">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                      <th className="py-2 px-3 font-semibold">Sıra</th>
                      <th className="py-2 px-3 font-semibold">Makale</th>
                      <th className="py-2 px-3 font-semibold">Bölüm</th>
                      <th className="py-2 px-3 font-semibold text-right">Min Aralık</th>
                      <th className="py-2 px-3 font-semibold text-right">Max Aralık</th>
                      <th className="py-2 px-3 font-semibold text-right">Parite</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E7E2D8]">
                    {optimizationPreview.placements.map((placement) => (
                      <tr key={placement.articleId}>
                        <td className="py-2 px-3 font-mono tabular-nums">#{placement.position}</td>
                        <td className="py-2 px-3 font-medium text-[#1C1917]">
                          {articleById.get(placement.articleId)?.title ?? placement.articleId}
                        </td>
                        <td className="py-2 px-3 text-[#57534E]">{placement.sectionLabel}</td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          s.{placement.startPageMin}–{placement.endPageMin}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          s.{placement.startPageMax}–{placement.endPageMax}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          +{placement.parityPaddingBeforeMin}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
    )}

    <section aria-labelledby="section-constraints-heading" className="space-y-4 rounded-md border border-[#D6CEBE] bg-white p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 id="section-constraints-heading" className="text-sm font-semibold text-[#1C1917]">Editoryal bölüm kısıtları</h2>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-[#57534E]">Bölüm kimlikleri sabittir; ad değişikliği kimliği değiştirmez. Kilit, başlangıç sayfası, recto/verso ve sayfa bütçeleri planlama için zorunlu koşullardır. Sayfa tahminleri ölçülmemiştir ve gerçek InDesign taşmasını göstermez.</p>
        </div>
        <button type="button" onClick={onAddSection} disabled={isBusy || isSaving || externalPlanChanged} className="shrink-0 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-50">Bölüm kısıtı ekle</button>
      </div>
      {sectionConstraints.length === 0 ? (
        <p className="rounded border border-dashed border-[#D6CEBE] p-3 text-xs text-[#625C56]">Bu plan için kalıcı bölüm kısıtı yok. Var olan bölüm etiketleri eski planlardan gelir; kısıt eklemeden bölüm kimliği veya kilit varsayılmaz.</p>
      ) : (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {sectionConstraints.slice().sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0)).map((section) => {
            const baselineSection = baselineSectionById.get(section.sectionId);
            const isPersistedSection = Boolean(baselineSection);
            const isLockedForTransition = Boolean(section.locked) || Boolean(baselineSection?.locked);
            return (
              <fieldset key={section.sectionId} className="min-w-0 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3" aria-label={`${section.sectionLabel} bölüm kısıtları`}>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <legend className="max-w-[60%] truncate text-xs font-semibold text-[#1C1917]">{section.sectionLabel}</legend>
                  <div className="flex items-center gap-2">
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-[#57534E]">
                      <input type="checkbox" checked={section.locked ?? false} onChange={(event) => onUpdateSection(section.sectionId, { locked: event.target.checked })} aria-label={`${section.sectionLabel} bölümünü kilitle`} className="accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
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
                        title={isLockedForTransition ? 'Kilitli bölümü kaldırmadan önce kilidi açıp kaydedin.' : undefined}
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
                  <label className="text-[11px] font-medium text-[#57534E]">Bölüm adı
                    <input type="text" value={section.sectionLabel} disabled={section.locked || isBusy || isSaving} onChange={(event) => onUpdateSectionLabel(section.sectionId, event.target.value)} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">Bölüm sırası
                    <input type="number" min="0" step="1" value={section.orderIndex ?? 0} disabled={section.locked || isBusy || isSaving} onChange={(event) => onUpdateSection(section.sectionId, { orderIndex: Number(event.target.value) })} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">Sabit başlangıç sayfası
                    <input type="number" min="1" max={targetPageBudget} value={section.lockedStartPage ?? ''} disabled={section.locked || isBusy || isSaving} onChange={(event) => {
                      onUpdateOptionalSectionNumber(section.sectionId, 'lockedStartPage', event.target.value);
                    }} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">Başlangıç yüzü
                    <select value={section.startPageParity ?? 'any'} disabled={section.locked || isBusy || isSaving} onChange={(event) => onUpdateSection(section.sectionId, { startPageParity: event.target.value as IssueSectionConstraint['startPageParity'] })} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]">
                      <option value="any">Kısıt yok</option><option value="recto">Recto (sağ sayfa)</option><option value="verso">Verso (sol sayfa)</option>
                    </select>
                  </label>
                  {([
                    ['fixedPageCount', 'Sabit sayfa sayısı'],
                    ['minPageBudget', 'En az sayfa'],
                    ['maxPageBudget', 'En çok sayfa'],
                  ] as const).map(([field, label]) => (
                    <label key={field} className="text-[11px] font-medium text-[#57534E]">{label}
                      <input type="number" min="1" value={section[field] ?? ''} disabled={section.locked || isBusy || isSaving} onChange={(event) => {
                        onUpdateOptionalSectionNumber(section.sectionId, field, event.target.value);
                      }} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                    </label>
                  ))}
                </div>
                <p className="mt-2 break-all text-[10px] font-mono text-[#78716C]">Sabit bölüm kimliği: {section.sectionId}</p>
              </fieldset>
            );
          })}
        </div>
      )}
    </section>
  </>
);
