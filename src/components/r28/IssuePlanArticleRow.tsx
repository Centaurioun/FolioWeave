import React from 'react';
import { ArrowDown, ArrowUp, Lock, Trash2, Unlock } from 'lucide-react';
import type {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  LayoutArchetype,
  PersistedAIProposalAuditRecord,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../../../packages/issue-planner/src/index.ts';
import type { DesignerWorkspaceSelection } from '../DesignerContextSummary.tsx';
import { IssuePlannerAIStatusBadge } from '../IssuePlannerAIProposalHandoff.tsx';
import { resolveStoryNavigationTarget } from './issuePlannerModel.ts';

export interface IssuePlanArticleRowProps {
  item: IssuePlanArticleItem;
  index: number;
  totalItems: number;
  article: StructuredArticle | undefined;
  archetypes: readonly LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
  idmlReportList: readonly IdmlInspectionReport[];
  sectionConstraints: readonly IssueSectionConstraint[];
  baselineSectionById: ReadonlyMap<string, IssueSectionConstraint>;
  baselineSectionId: string | undefined;
  hasUnsavedPlanChanges: boolean;
  isBusy: boolean;
  isSaving: boolean;
  externalPlanChanged: boolean;
  onSectionLabelChange: (index: number, sectionLabel: string) => void;
  onSectionChange: (index: number, sectionId: string) => void;
  onOpenReassignMembershipDialog: (articleId: string) => void;
  onArchetypeChange: (index: number, archetypeId: string) => void;
  onStoryBindingChange: (
    index: number,
    targetIssueFileId: string | null,
    targetStoryId: string | null
  ) => void;
  onBindingConfirmedChange: (index: number, confirmed: boolean) => void;
  onMoveItem: (index: number, direction: -1 | 1) => void;
  onToggleLock: (index: number) => void;
  onRemoveItem: (index: number) => void;
  onOpenLayoutSelection?: (selection: DesignerWorkspaceSelection) => void;
  latestAIProposal?: PersistedAIProposalAuditRecord;
}

export const IssuePlanArticleRow: React.FC<IssuePlanArticleRowProps> = ({
  item,
  index,
  totalItems,
  article,
  archetypes,
  idmlReports,
  idmlReportList,
  sectionConstraints,
  baselineSectionById,
  baselineSectionId,
  hasUnsavedPlanChanges,
  isBusy,
  isSaving,
  externalPlanChanged,
  onSectionLabelChange,
  onSectionChange,
  onOpenReassignMembershipDialog,
  onArchetypeChange,
  onStoryBindingChange,
  onBindingConfirmedChange,
  onMoveItem,
  onToggleLock,
  onRemoveItem,
  onOpenLayoutSelection,
  latestAIProposal,
}) => {
  const currentIdml = item.targetIssueFileId
    ? idmlReports[item.targetIssueFileId]
    : idmlReportList[0];
  const currentSection = sectionConstraints.find((section) => section.sectionId === item.sectionId);
  const isCurrentSectionLocked = Boolean(currentSection?.locked);
  const isPersistedMembership = Boolean(baselineSectionId);
  const baselineCurrentSection = baselineSectionId
    ? baselineSectionById.get(baselineSectionId)
    : undefined;
  const isMembershipLocked = isCurrentSectionLocked || Boolean(baselineCurrentSection?.locked);
  const displayTitle = article?.title ?? item.articleId;

  const storyNavigation =
    item.targetIssueFileId && item.targetStoryId
      ? resolveStoryNavigationTarget(item.targetIssueFileId, item.targetStoryId, idmlReports)
      : null;

  return (
    <tr className="hover:bg-[#FBF9F5]">
      <td className="py-3 px-3 font-mono tabular-nums font-semibold text-[#1C1917] align-top whitespace-nowrap">
        #{item.position}
        {item.locked && <span className="ml-1.5 text-[#9A3412]">[Kilitli]</span>}
      </td>
      <td className="py-3 px-3 align-top max-w-xs">
        <input
          type="text"
          value={item.sectionLabel}
          aria-label={`Bölüm etiketi sıra ${item.position}`}
          disabled={isCurrentSectionLocked || isBusy || isSaving}
          onChange={(e) => onSectionLabelChange(index, e.target.value)}
          className="mb-0.5 w-full border-b border-transparent bg-transparent text-[11px] font-medium text-[#9A3412] hover:border-[#D6CEBE] focus:border-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-60"
        />
        {sectionConstraints.length > 0 && (
          <div className="mb-1">
            <label className="block text-[10px] text-[#625C56]">
              Kalıcı bölüm kimliği
              <select
                value={item.sectionId ?? ''}
                disabled={
                  item.locked || isPersistedMembership || isCurrentSectionLocked || isBusy || isSaving
                }
                title={
                  isPersistedMembership
                    ? 'Kaydedilmiş üyeliği değiştirmek için ayrı bir bölüm geçişi incelemesi gerekir.'
                    : undefined
                }
                aria-label={`Bölüm kimliği sıra ${item.position}`}
                onChange={(event) => onSectionChange(index, event.target.value)}
                className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-60"
              >
                <option value="">Bölüme atanmamış</option>
                {sectionConstraints.map((section) => (
                  <option
                    key={section.sectionId}
                    value={section.sectionId}
                    disabled={section.locked}
                  >
                    {section.orderIndex ?? 0}. {section.sectionLabel}
                    {section.locked ? ' · kilitli' : ''}
                  </option>
                ))}
              </select>
            </label>
            {isPersistedMembership && (
              <button
                type="button"
                disabled={
                  item.locked || isMembershipLocked || isBusy || isSaving || externalPlanChanged
                }
                title={
                  isMembershipLocked
                    ? 'Kilitli bölüm üyeliğini değiştirmeden önce bölüm kilidini açıp kaydedin.'
                    : undefined
                }
                onClick={() => onOpenReassignMembershipDialog(item.articleId)}
                className="mt-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-0.5 text-[10px] font-medium text-[#9A3412] hover:bg-[#F3EFE6] disabled:opacity-50"
              >
                Üyeliği değiştir (İncelemeli)
              </button>
            )}
          </div>
        )}
        <div className="font-semibold text-[#1C1917] text-sm">{displayTitle}</div>
        <div className="text-[11px] text-[#625C56] font-mono tabular-nums mt-0.5">
          ID: {item.articleId} · {article?.lossAccounting.totalWordsExtracted ?? 0} kelime
        </div>
      </td>

      {/* Archetype Candidate Selector */}
      <td className="py-3 px-3 align-top">
        <select
          aria-label={`Mizanpaj arketipi seçimi sıra ${item.position}`}
          value={item.archetypeCandidates[0] ?? UNASSIGNED_ARCHETYPE_ID}
          onChange={(e) => onArchetypeChange(index, e.target.value)}
          className="w-full max-w-[230px] px-2.5 py-1.5 text-xs bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917]"
        >
          <option value={UNASSIGNED_ARCHETYPE_ID}>
            — Henüz Arketip Atanmadı ({UNASSIGNED_ARCHETYPE_ID}) —
          </option>
          {archetypes.map((arch) => (
            <option key={arch.archetypeId} value={arch.archetypeId}>
              {arch.label} ({arch.status === 'sample-only' ? 'Örnek' : arch.contentRole})
            </option>
          ))}
        </select>
        <IssuePlannerAIStatusBadge record={latestAIProposal} article={article} />
      </td>

      {/* Optional Target IDML Story Binding */}
      <td className="py-3 px-3 align-top">
        {currentIdml ? (
          <>
            <select
              aria-label={`Hedef IDML öykü bağlantısı sıra ${item.position}`}
              value={
                item.targetIssueFileId && item.targetStoryId
                  ? `${item.targetIssueFileId}::${item.targetStoryId}`
                  : ''
              }
              onChange={(e) => {
                const val = e.target.value;
                if (!val) {
                  onStoryBindingChange(index, null, null);
                } else {
                  const [fid, sid] = val.split('::');
                  onStoryBindingChange(index, fid, sid);
                }
              }}
              className="w-full max-w-[230px] px-2.5 py-1.5 text-xs font-mono bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917]"
            >
              <option value="">— Bağlantı atanmadı —</option>
              {idmlReportList.map((rep) =>
                rep.stories.map((st) => (
                  <option
                    key={`${rep.fileId}::${st.storyId}`}
                    value={`${rep.fileId}::${st.storyId}`}
                  >
                    {rep.fileName.slice(0, 16)} · Story {st.storyId}{' '}
                    {st.storyContext === 'master-spread-only'
                      ? '(KALIP SAYFA / Master - Reddedilir!)'
                      : !st.isActive
                      ? '(YETİM - Reddedilir!)'
                      : st.editSafety === 'unsupported-read-only'
                      ? '(SALT-OKUNUR - Reddedilir!)'
                      : '(Aktif · Güvenli)'}
                  </option>
                ))
              )}
            </select>
            {storyNavigation && (
              <>
                <label className="mt-2 flex items-start gap-2 text-[11px] leading-relaxed text-[#57534E]">
                  <input
                    type="checkbox"
                    disabled={!storyNavigation.confirmable}
                    checked={item.bindingStatus === 'confirmed'}
                    onChange={(event) => onBindingConfirmedChange(index, event.target.checked)}
                    className="mt-0.5 accent-[#9A3412]"
                  />
                  <span>
                    {storyNavigation.confirmable
                      ? 'Bu makalenin bu etkin Story bağlantısını onaylıyorum.'
                      : 'Etkin ve desteklenen Story seçilmeden bağlantı onaylanamaz.'}
                  </span>
                </label>
                {(() => {
                  const { report, story, targetFrame, targetSpreadId, confirmable } =
                    storyNavigation;
                  if (!onOpenLayoutSelection || !report || !story || !targetSpreadId) return null;
                  return (
                    <>
                      <button
                        type="button"
                        disabled={hasUnsavedPlanChanges}
                        aria-label={`Öykü akışını ve Story hedefini mizanpajda incele: ${displayTitle}`}
                        onClick={() =>
                          onOpenLayoutSelection({
                            fileId: report.fileId,
                            spreadId: targetSpreadId,
                            ...(targetFrame ? { frameId: targetFrame.frameId } : {}),
                            ...(confirmable ? { storyId: story.storyId } : {}),
                            articleId: item.articleId,
                          })
                        }
                        className="mt-2 rounded border border-[#D6CEBE] px-2 py-1 text-[11px] text-[#9A3412] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Öykü akışını ve Story hedefini mizanpajda incele
                      </button>
                      {hasUnsavedPlanChanges && (
                        <span className="mt-1 block text-[10px] text-[#7C2D12]" role="status">
                          Güncel taslakla incelemek için önce sayı planını kaydedin.
                        </span>
                      )}
                    </>
                  );
                })()}
              </>
            )}
          </>
        ) : (
          <span className="text-[#625C56]">IDML yok</span>
        )}
      </td>

      {/* Heuristic Page Range Estimate */}
      <td className="py-3 px-3 font-mono tabular-nums text-right align-top whitespace-nowrap">
        <div className="font-semibold text-[#1C1917]">
          {item.estimatedPages.min} – {item.estimatedPages.max} sayfa
        </div>
        <div className="text-[11px] text-[#625C56]">{item.estimatedPages.source}</div>
      </td>

      {/* Reorder / Lock / Delete Actions */}
      <td className="py-3 px-3 text-right align-top whitespace-nowrap">
        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            disabled={index === 0 || item.locked}
            onClick={() => onMoveItem(index, -1)}
            aria-label={`${displayTitle} yukarı taşı`}
            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF] disabled:opacity-40"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={index === totalItems - 1 || item.locked}
            onClick={() => onMoveItem(index, 1)}
            aria-label={`${displayTitle} aşağı taşı`}
            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF] disabled:opacity-40"
          >
            <ArrowDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onToggleLock(index)}
            aria-label={`${displayTitle} kilitle veya kilidi aç`}
            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF]"
          >
            {item.locked ? (
              <Lock className="w-3.5 h-3.5 text-[#9A3412]" />
            ) : (
              <Unlock className="w-3.5 h-3.5 text-[#57534E]" />
            )}
          </button>
          <button
            type="button"
            disabled={item.locked || isCurrentSectionLocked}
            onClick={() => onRemoveItem(index)}
            aria-label={`${displayTitle} plandan çıkar`}
            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#FEE2E2] text-[#DC2626] disabled:opacity-40"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
};
