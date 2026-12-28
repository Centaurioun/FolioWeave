import React from 'react';
import {
  IssuePlanArticleItem,
  IssueSectionConstraint,
} from '../../packages/contracts/src/index.ts';

export type PendingReviewedTransition =
  | {
      kind: 'remove-section';
      sectionId: string;
      targetSectionId: string;
    }
  | {
      kind: 'reassign-membership';
      articleId: string;
      targetSectionId: string;
    };

export interface PendingTransitionSummary {
  nextSectionConstraints: IssueSectionConstraint[];
  nextArticles: IssuePlanArticleItem[];
  affectedSectionIds: string[];
  emptyRemainingSections: IssueSectionConstraint[];
  changedArticles: Array<{
    articleId: string;
    title: string;
    fromSectionId: string | null;
    toSectionId: string | null;
  }>;
}

export interface IssuePlannerReviewedTransitionDialogProps {
  planVersion: number;
  pendingTransition: PendingReviewedTransition;
  pendingTransitionSummary: PendingTransitionSummary;
  sectionConstraints: IssueSectionConstraint[];
  baselineSectionById: Map<string, IssueSectionConstraint>;
  items: IssuePlanArticleItem[];
  transitionReason: string;
  transitionConfirmed: boolean;
  transitionDialogError: string | null;
  isSaving: boolean;
  onChangeTargetSectionId: (targetSectionId: string) => void;
  onChangeTransitionReason: (reason: string) => void;
  onChangeTransitionConfirmed: (confirmed: boolean) => void;
  onClose: () => void;
  onConfirm: () => void;
}

export const IssuePlannerReviewedTransitionDialog: React.FC<IssuePlannerReviewedTransitionDialogProps> = ({
  planVersion,
  pendingTransition,
  pendingTransitionSummary,
  sectionConstraints,
  baselineSectionById,
  items,
  transitionReason,
  transitionConfirmed,
  transitionDialogError,
  isSaving,
  onChangeTargetSectionId,
  onChangeTransitionReason,
  onChangeTransitionConfirmed,
  onClose,
  onConfirm,
}) => (
  <div
    className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    role="dialog"
    aria-modal="true"
    aria-labelledby="reviewed-transition-dialog-title"
  >
    <div className="w-full max-w-xl rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-5 shadow-lg space-y-4">
      <div className="border-b border-[#E7E2D8] pb-3">
        <h2 id="reviewed-transition-dialog-title" className="text-base font-serif-editorial font-semibold text-[#1C1917]">
          {pendingTransition.kind === 'remove-section'
            ? 'İncelemeli Bölüm Kaldırma Onayı'
            : 'İncelemeli Bölüm Üyeliği Değişikliği Onayı'}
        </h2>
        <p className="mt-1 text-xs text-[#57534E]">
          Kalıcı bölüm geçişi denetim kaydına yazılır. Plan onaylıysa durumu otomatik olarak{' '}
          <code className="font-mono text-[11px]">proposed</code> düzeyine düşürülür; Story Flow yeniden eşleştirmesi ayrı inceleme adımıdır.
        </p>
      </div>

      <div className="space-y-3 text-xs">
        {pendingTransition.kind === 'remove-section' ? (
          <label className="block font-medium text-[#57534E]">
            Kaldırılan bölümdeki makalelerin hedefi
            <select
              value={pendingTransition.targetSectionId}
              onChange={(event) => onChangeTargetSectionId(event.target.value)}
              className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
            >
              <option value="">Bölümden çıkar (atanmamış bırak)</option>
              {sectionConstraints
                .filter(
                  (section) =>
                    section.sectionId !== pendingTransition.sectionId &&
                    !section.locked &&
                    !baselineSectionById.get(section.sectionId)?.locked
                )
                .map((section) => (
                  <option key={section.sectionId} value={section.sectionId}>
                    {section.sectionLabel} ({section.sectionId})
                  </option>
                ))}
            </select>
          </label>
        ) : (
          <label className="block font-medium text-[#57534E]">
            Yeni hedef bölüm
            <select
              value={pendingTransition.targetSectionId}
              onChange={(event) => onChangeTargetSectionId(event.target.value)}
              className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
            >
              <option value="">Bölüme atanmamış</option>
              {sectionConstraints
                .filter(
                  (section) =>
                    section.sectionId !== items.find((i) => i.articleId === pendingTransition.articleId)?.sectionId &&
                    !section.locked &&
                    !baselineSectionById.get(section.sectionId)?.locked
                )
                .map((section) => (
                  <option key={section.sectionId} value={section.sectionId}>
                    {section.sectionLabel} ({section.sectionId})
                  </option>
                ))}
            </select>
          </label>
        )}

        <div className="rounded border border-[#E7E2D8] bg-white p-3 space-y-2">
          <div>
            <span className="font-semibold text-[#1C1917]">Etkilenen kalıcı bölümler:</span>
            <ul className="mt-1 list-disc list-inside font-mono text-[11px] text-[#57534E]">
              {pendingTransitionSummary.affectedSectionIds.map((sectionId) => {
                const label =
                  baselineSectionById.get(sectionId)?.sectionLabel ??
                  sectionConstraints.find((s) => s.sectionId === sectionId)?.sectionLabel ??
                  sectionId;
                return (
                  <li key={sectionId}>
                    {label} ({sectionId})
                  </li>
                );
              })}
            </ul>
          </div>
          <div>
            <span className="font-semibold text-[#1C1917]">Değişen makale üyelikleri:</span>
            <ul className="mt-1 list-disc list-inside text-[#57534E]">
              {pendingTransitionSummary.changedArticles.map((change) => (
                <li key={change.articleId}>
                  <span className="font-medium text-[#1C1917]">{change.title}</span>:{' '}
                  <code className="font-mono text-[11px]">{change.fromSectionId ?? 'atanmamış'}</code> →{' '}
                  <code className="font-mono text-[11px]">{change.toSectionId ?? 'atanmamış'}</code>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {pendingTransitionSummary.emptyRemainingSections.length > 0 && (
          <div role="alert" className="rounded border border-[#D97706] bg-[#FFFBEB] p-2.5 text-[#92400E]">
            Bu işlem şu kalıcı bölümü üyesiz bırakır:{' '}
            {pendingTransitionSummary.emptyRemainingSections.map((s) => s.sectionLabel).join(', ')}. Bölümü
            emekliye ayırmak için &ldquo;Bölümü kaldır (İncelemeli)&rdquo; düğmesini kullanın.
          </div>
        )}

        <label className="block font-medium text-[#57534E]">
          İnceleme gerekçesi (zorunlu)
          <textarea
            rows={2}
            value={transitionReason}
            onChange={(event) => onChangeTransitionReason(event.target.value)}
            placeholder="Örn: Dosya bölümü yeni sayı kurgusunda birleştirildi."
            className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
          />
        </label>

        <label className="flex items-start gap-2 text-xs text-[#1C1917]">
          <input
            type="checkbox"
            checked={transitionConfirmed}
            onChange={(event) => onChangeTransitionConfirmed(event.target.checked)}
            className="mt-0.5 accent-[#9A3412]"
          />
          <span>
            Etkilenen kalıcı bölüm geçişini, sürüm denetimini (v{planVersion}) ve denetim kaydının yazılmasını
            onaylıyorum.
          </span>
        </label>

        {transitionDialogError && (
          <div role="alert" className="rounded border border-[#DC2626] bg-white p-2.5 text-[#DC2626]">
            {transitionDialogError}
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E7E2D8]">
        <button
          type="button"
          disabled={isSaving}
          onClick={onClose}
          className="px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md"
        >
          İptal
        </button>
        <button
          type="button"
          disabled={
            isSaving ||
            !transitionConfirmed ||
            !transitionReason.trim() ||
            pendingTransitionSummary.emptyRemainingSections.length > 0 ||
            pendingTransitionSummary.affectedSectionIds.length === 0
          }
          onClick={onConfirm}
          className="px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md disabled:opacity-50"
        >
          {isSaving ? 'Kaydediliyor…' : 'İncelemeli Geçişi Kaydet'}
        </button>
      </div>
    </div>
  </div>
);
