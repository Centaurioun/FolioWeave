import React, { useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Copy,
  Layers,
  Plus,
  X,
} from 'lucide-react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import {
  buildCreateIssuePlanPayload,
  sanitizeClonedSectionConstraints,
  type CreateIssuePlanRequestPayload,
} from '../lib/issuePlanCloning.ts';

export interface IssuePlanRegistryPanelProps {
  projectId: string;
  issuePlans: readonly VersionedIssuePlan[];
  activePlan: VersionedIssuePlan | null;
  isBusy: boolean;
  onSelectPlan: (planId: string) => boolean;
  onCreatePlan: (
    payload: CreateIssuePlanRequestPayload
  ) => Promise<{ plan: VersionedIssuePlan; warnings: string[] }>;
}

const PLAN_STATUS_LABELS: Record<VersionedIssuePlan['status'], string> = {
  proposed: 'Taslak (Önerilen)',
  approved: 'Onaylandı',
  processing: 'İşleniyor',
  'structurally-validated': 'Yapısal Doğrulandı',
  'native-verified': 'Yerel Doğrulandı',
  failed: 'Başarısız',
};

function suggestNextIssueNumber(issuePlans: readonly VersionedIssuePlan[]): string {
  const numericValues = issuePlans
    .map((plan) => Number.parseInt(plan.issueNumber.trim(), 10))
    .filter((value) => Number.isInteger(value) && value > 0);
  if (numericValues.length === 0) return String(issuePlans.length + 1);
  return String(Math.max(...numericValues) + 1);
}

export const IssuePlanRegistryPanel: React.FC<IssuePlanRegistryPanelProps> = ({
  projectId,
  issuePlans,
  activePlan,
  isBusy,
  onSelectPlan,
  onCreatePlan,
}) => {
  const [showCreatePanel, setShowCreatePanel] = useState(false);
  const [issueNumber, setIssueNumber] = useState(() => suggestNextIssueNumber(issuePlans));
  const [issueTitle, setIssueTitle] = useState(() => `Sayı ${suggestNextIssueNumber(issuePlans)}`);
  const [targetPageBudget, setTargetPageBudget] = useState<number>(activePlan?.targetPageBudget ?? 64);
  const [cloneSourcePlanId, setCloneSourcePlanId] = useState<string>('');
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createSuccess, setCreateSuccess] = useState<string | null>(null);

  const cloneSourcePlan = useMemo(
    () => (cloneSourcePlanId ? issuePlans.find((candidate) => candidate.planId === cloneSourcePlanId) ?? null : null),
    [cloneSourcePlanId, issuePlans]
  );

  const clonePreview = useMemo(() => {
    if (!cloneSourcePlan) return null;
    return sanitizeClonedSectionConstraints(cloneSourcePlan.sectionConstraints, targetPageBudget);
  }, [cloneSourcePlan, targetPageBudget]);

  const openCreatePanel = () => {
    const nextNumber = suggestNextIssueNumber(issuePlans);
    setIssueNumber(nextNumber);
    setIssueTitle(`Sayı ${nextNumber}`);
    setTargetPageBudget(activePlan?.targetPageBudget ?? 64);
    setCloneSourcePlanId('');
    setCreateError(null);
    setCreateSuccess(null);
    setShowCreatePanel(true);
  };

  const handleCloneSourceChange = (nextSourceId: string) => {
    setCloneSourcePlanId(nextSourceId);
    setCreateError(null);
    if (!nextSourceId) return;
    const matched = issuePlans.find((candidate) => candidate.planId === nextSourceId);
    if (matched) {
      setTargetPageBudget(matched.targetPageBudget);
    }
  };

  const handleSubmitCreate = async (event: FormEvent) => {
    event.preventDefault();
    setCreateError(null);
    setCreateSuccess(null);

    const built = buildCreateIssuePlanPayload({
      projectId,
      issueTitle,
      issueNumber,
      targetPageBudget,
      cloneSourcePlan,
    });

    if (!built.ok) {
      setCreateError(built.error);
      return;
    }

    setIsCreating(true);
    try {
      const res = await onCreatePlan(built.payload);
      setShowCreatePanel(false);
      setCloneSourcePlanId('');
      const clonedCount = built.payload.sectionConstraints?.length ?? 0;
      setCreateSuccess(
        clonedCount > 0
          ? `"${res.plan.issueTitle}" (Sayı #${res.plan.issueNumber}) oluşturuldu ve ${clonedCount} bölüm kısıtı makalesiz kopyalandı.`
          : `"${res.plan.issueTitle}" (Sayı #${res.plan.issueNumber}) oluşturuldu ve aktif hale getirildi.`
      );
    } catch (error) {
      setCreateError((error as Error).message);
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <section
      aria-label="Sayı Planı Kayıt Defteri"
      className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-4 space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#625C56]">
            <BookOpen className="w-3.5 h-3.5 text-[#9A3412]" aria-hidden="true" />
            <span>Sayı Planı Kayıt Defteri ({issuePlans.length})</span>
          </div>
          <p className="text-xs text-[#57534E]">
            Yayındaki sayılar arasında geçiş yapın veya mevcut bir sayının bölüm yapısını kopyalayarak yeni sayı başlatın.
          </p>
        </div>

        <button
          type="button"
          disabled={isBusy || isCreating}
          onClick={() => (showCreatePanel ? setShowCreatePanel(false) : openCreatePanel())}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
        >
          {showCreatePanel ? <X className="w-3.5 h-3.5" aria-hidden="true" /> : <Plus className="w-3.5 h-3.5" aria-hidden="true" />}
          <span>{showCreatePanel ? 'Oluşturma Panelini Kapat' : 'Yeni Sayı Oluştur'}</span>
        </button>
      </div>

      {createSuccess && (
        <div
          role="status"
          className="p-2.5 bg-white border border-[#137A3B] rounded text-xs text-[#137A3B] flex items-center justify-between gap-2"
        >
          <span className="flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{createSuccess}</span>
          </span>
          <button
            type="button"
            onClick={() => setCreateSuccess(null)}
            className="text-[11px] underline shrink-0"
          >
            Kapat
          </button>
        </div>
      )}

      {/* Plan registry strip */}
      {issuePlans.length === 0 ? (
        <p className="text-xs text-[#57534E]">
          Bu projede henüz kayıtlı bir sayı planı bulunmuyor. Yukarıdaki &ldquo;Yeni Sayı Oluştur&rdquo; düğmesiyle ilk planı açabilirsiniz.
        </p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
          {issuePlans.map((candidate) => {
            const isActive = activePlan?.planId === candidate.planId;
            const sectionCount = candidate.sectionConstraints?.length ?? 0;
            return (
              <button
                key={candidate.planId}
                type="button"
                aria-pressed={isActive}
                onClick={() => {
                  setCreateSuccess(null);
                  onSelectPlan(candidate.planId);
                }}
                className={`text-left p-3 rounded-md border transition-colors space-y-1.5 ${
                  isActive
                    ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]/30'
                    : 'border-[#E7E2D8] bg-[#F7F4EE] hover:bg-white hover:border-[#D6CEBE]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold text-[#9A3412]">
                    Sayı #{candidate.issueNumber}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                      isActive ? 'bg-[#9A3412] text-white' : 'bg-[#EBE6DF] text-[#44403C]'
                    }`}
                  >
                    {isActive ? 'Aktif' : PLAN_STATUS_LABELS[candidate.status]}
                  </span>
                </div>

                <div className="text-xs font-semibold text-[#1C1917] truncate" title={candidate.issueTitle}>
                  {candidate.issueTitle}
                </div>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] font-mono tabular-nums text-[#57534E]">
                  <span>v{candidate.version}</span>
                  <span>{candidate.articles.length} makale</span>
                  <span>{sectionCount} bölüm</span>
                  <span>{candidate.targetPageBudget} s.</span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Inline Creation & Section Cloning Panel */}
      {showCreatePanel && (
        <form
          onSubmit={(event) => void handleSubmitCreate(event)}
          className="p-4 bg-white border border-[#D6CEBE] rounded-md space-y-3"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-[#1C1917]">
            <Copy className="w-3.5 h-3.5 text-[#9A3412]" aria-hidden="true" />
            <span>Yeni Sayı Planı ve Bölüm Yapısı Kopyalama</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="block text-xs text-[#57534E]">
              <span className="block font-medium text-[#1C1917] mb-1">Sayı Başlığı</span>
              <input
                type="text"
                required
                value={issueTitle}
                onChange={(event) => setIssueTitle(event.target.value)}
                placeholder="Örn: Bahar Özel Sayısı"
                className="w-full px-2.5 py-1.5 text-xs bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917]"
              />
            </label>

            <label className="block text-xs text-[#57534E]">
              <span className="block font-medium text-[#1C1917] mb-1">Sayı No</span>
              <input
                type="text"
                required
                value={issueNumber}
                onChange={(event) => setIssueNumber(event.target.value)}
                placeholder="Örn: 2"
                className="w-full px-2.5 py-1.5 text-xs bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917] font-mono"
              />
            </label>

            <label className="block text-xs text-[#57534E]">
              <span className="block font-medium text-[#1C1917] mb-1">Hedef Sayfa Bütçesi</span>
              <input
                type="number"
                min={1}
                step={1}
                required
                value={targetPageBudget}
                onChange={(event) => setTargetPageBudget(Number.parseInt(event.target.value, 10) || 1)}
                className="w-full px-2.5 py-1.5 text-xs bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917] font-mono tabular-nums"
              />
            </label>
          </div>

          <label className="block text-xs text-[#57534E]">
            <span className="block font-medium text-[#1C1917] mb-1">
              Mevcut Plandan Bölüm Yapısını Kopyala (İsteğe Bağlı)
            </span>
            <select
              value={cloneSourcePlanId}
              onChange={(event) => handleCloneSourceChange(event.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917]"
            >
              <option value="">Boş bölüm yapısıyla başla (kopyalama yok)</option>
              {issuePlans.map((candidate) => (
                <option key={candidate.planId} value={candidate.planId}>
                  Sayı #{candidate.issueNumber} — {candidate.issueTitle} (
                  {candidate.sectionConstraints?.length ?? 0} bölüm · {candidate.targetPageBudget} s.)
                </option>
              ))}
            </select>
          </label>

          {cloneSourcePlan && (
            <div className="p-3 bg-[#FFFBEB] border border-[#F59E0B] rounded text-xs text-[#92400E] space-y-1.5">
              <div className="font-semibold flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Bölüm Kopyalama Önizlemesi ({clonePreview?.constraints.length ?? 0} bölüm kısıtı · makaleler hariç)
                </span>
              </div>
              <p>
                Kaynak sayıdaki makaleler yeni sayıya kopyalanmaz (<code className="font-mono">articles: []</code>). Kopyalanan her kısıtlı bölüm için bir sonraki kayıttan önce en az bir makale atamanız gerekir; isterseniz boş bölüm yapısıyla da başlayabilirsiniz.
              </p>
              {clonePreview && clonePreview.constraints.length > 0 && (
                <ul className="list-disc list-inside font-mono text-[11px] text-[#78350F]">
                  {clonePreview.constraints.map((section) => (
                    <li key={section.sectionId}>
                      {section.sectionLabel} ({section.sectionId})
                      {section.locked ? ' · kilitli' : ''}
                      {section.fixedPageCount !== undefined ? ` · sabit ${section.fixedPageCount} s.` : ''}
                      {section.lockedStartPage !== undefined ? ` · başlangıç s.${section.lockedStartPage}` : ''}
                    </li>
                  ))}
                </ul>
              )}
              {clonePreview && clonePreview.errors.length > 0 && (
                <div role="alert" className="p-2 bg-white border border-[#DC2626] rounded text-[#DC2626]">
                  {clonePreview.errors.join(' ')}
                </div>
              )}
            </div>
          )}

          {createError && (
            <div role="alert" className="p-2.5 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{createError}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={isCreating}
              onClick={() => setShowCreatePanel(false)}
              className="px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md"
            >
              İptal
            </button>
            <button
              type="submit"
              disabled={isCreating || isBusy || Boolean(clonePreview && clonePreview.errors.length > 0)}
              className="px-3.5 py-1.5 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md disabled:opacity-50"
            >
              {isCreating ? 'Oluşturuluyor…' : 'Sayı Planını Oluştur'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
};
