import React from 'react';
import {
  ArrowDown,
  ArrowUp,
  Lock,
  Plus,
  Trash2,
  Unlock,
} from 'lucide-react';
import type {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  LayoutArchetype,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../../../packages/issue-planner/src/index.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';

export interface IssuePlannerArticleTableProps {
  items: IssuePlanArticleItem[];
  articleById: Map<string, StructuredArticle>;
  unscheduledArticles: StructuredArticle[];
  archetypes: LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
  idmlReportList: IdmlInspectionReport[];
  sectionConstraints: IssueSectionConstraint[];
  baselineSectionById: Map<string, IssueSectionConstraint>;
  baselineArticleSectionIdById: Map<string, string | undefined>;
  hasUnsavedPlanChanges: boolean;
  isBusy: boolean;
  isSaving: boolean;
  externalPlanChanged: boolean;
  onArticleSectionLabelChange: (index: number, sectionLabel: string) => void;
  onArticleSectionChange: (index: number, sectionId: string) => void;
  onOpenReassignMembershipDialog: (articleId: string) => void;
  onArchetypeChange: (index: number, archetypeId: string) => void;
  onStoryBindingChange: (index: number, targetIssueFileId: string | null, targetStoryId: string | null) => void;
  onBindingConfirmationChange: (index: number, confirmed: boolean) => void;
  onMoveItem: (index: number, direction: -1 | 1) => void;
  onToggleLock: (index: number) => void;
  onRemoveItem: (index: number) => void;
  onAddArticleToPlan: (article: StructuredArticle) => void;
  onOpenLayoutSelection?: (selection: DesignerWorkspaceSelection) => void;
}

export const IssuePlannerArticleTable: React.FC<IssuePlannerArticleTableProps> = ({
  items,
  articleById,
  unscheduledArticles,
  archetypes,
  idmlReports,
  idmlReportList,
  sectionConstraints,
  baselineSectionById,
  baselineArticleSectionIdById,
  hasUnsavedPlanChanges,
  isBusy,
  isSaving,
  externalPlanChanged,
  onArticleSectionLabelChange,
  onArticleSectionChange,
  onOpenReassignMembershipDialog,
  onArchetypeChange,
  onStoryBindingChange,
  onBindingConfirmationChange,
  onMoveItem,
  onToggleLock,
  onRemoveItem,
  onAddArticleToPlan,
  onOpenLayoutSelection,
}) => (
  <>
    {/* Main Articles Table in Issue Plan */}
    <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md overflow-hidden">
      <div className="px-4 py-3 bg-[#F3EFE6] border-b border-[#E7E2D8] flex items-center justify-between">
        <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
          Sayı Akışı ({items.length} Makale)
        </span>
        <span className="text-xs text-[#625C56]">
          Sıralamayı değiştirmek için ok düğmelerini kullanın; kilitli satırlar taşınamaz.
        </span>
      </div>

      {items.length === 0 ? (
        <div className="p-8 text-center text-sm text-[#57534E]">
          Sayı planında henüz makale yok. Aşağıdaki kütüphane listesinden makale ekleyebilirsiniz.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#E7E2D8] text-[#57534E] bg-[#FBF9F5]">
                <th className="py-2.5 px-3 font-semibold">Sıra</th>
                <th className="py-2.5 px-3 font-semibold">Bölüm & Makale Başlığı</th>
                <th className="py-2.5 px-3 font-semibold">Aday Mizanpaj Arketipi</th>
                <th className="py-2.5 px-3 font-semibold">Hedef IDML Öykü Bağlantısı</th>
                <th className="py-2.5 px-3 font-semibold text-right">Sezgisel Sayfa Tahmini</th>
                <th className="py-2.5 px-3 font-semibold text-right">İşlemler</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E7E2D8] bg-white">
              {items.map((item, idx) => {
                const art = articleById.get(item.articleId);
                const currentIdml = item.targetIssueFileId
                  ? idmlReports[item.targetIssueFileId]
                  : idmlReportList[0];

                return (
                  <tr key={item.articleId} className="hover:bg-[#FBF9F5]">
                    <td className="py-3 px-3 font-mono tabular-nums font-semibold text-[#1C1917] align-top whitespace-nowrap">
                      #{item.position}
                      {item.locked && <span className="ml-1.5 text-[#9A3412]">[Kilitli]</span>}
                    </td>
                    <td className="py-3 px-3 align-top max-w-xs">
                      <input
                        type="text"
                        value={item.sectionLabel}
                        aria-label={`Bölüm etiketi sıra ${item.position}`}
                        disabled={Boolean(sectionConstraints.find((section) => section.sectionId === item.sectionId)?.locked) || isBusy || isSaving}
                        onChange={(e) => onArticleSectionLabelChange(idx, e.target.value)}
                        className="mb-0.5 w-full border-b border-transparent bg-transparent text-[11px] font-medium text-[#9A3412] hover:border-[#D6CEBE] focus:border-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-60"
                      />
                      {sectionConstraints.length > 0 && (() => {
                        const baselineSectionId = baselineArticleSectionIdById.get(item.articleId);
                        const isPersistedMembership = Boolean(baselineSectionId);
                        const currentSection = sectionConstraints.find((section) => section.sectionId === item.sectionId);
                        const baselineCurrentSection = baselineSectionId ? baselineSectionById.get(baselineSectionId) : undefined;
                        const isMembershipLocked = Boolean(currentSection?.locked) || Boolean(baselineCurrentSection?.locked);
                        return (
                          <div className="mb-1">
                            <label className="block text-[10px] text-[#625C56]">Kalıcı bölüm kimliği
                              <select
                                value={item.sectionId ?? ''}
                                disabled={item.locked || isPersistedMembership || Boolean(currentSection?.locked) || isBusy || isSaving}
                                title={isPersistedMembership ? 'Kaydedilmiş üyeliği değiştirmek için ayrı bir bölüm geçişi incelemesi gerekir.' : undefined}
                                aria-label={`Bölüm kimliği sıra ${item.position}`}
                                onChange={(event) => onArticleSectionChange(idx, event.target.value)}
                                className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-60"
                              >
                                <option value="">Bölüme atanmamış</option>
                                {sectionConstraints.map((section) => <option key={section.sectionId} value={section.sectionId} disabled={section.locked}>{section.orderIndex ?? 0}. {section.sectionLabel}{section.locked ? ' · kilitli' : ''}</option>)}
                              </select>
                            </label>
                            {isPersistedMembership && (
                              <button
                                type="button"
                                disabled={item.locked || isMembershipLocked || isBusy || isSaving || externalPlanChanged}
                                title={isMembershipLocked ? 'Kilitli bölüm üyeliğini değiştirmeden önce bölüm kilidini açıp kaydedin.' : undefined}
                                onClick={() => onOpenReassignMembershipDialog(item.articleId)}
                                className="mt-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-0.5 text-[10px] font-medium text-[#9A3412] hover:bg-[#F3EFE6] disabled:opacity-50"
                              >
                                Üyeliği değiştir (İncelemeli)
                              </button>
                            )}
                          </div>
                        );
                      })()}
                      <div className="font-semibold text-[#1C1917] text-sm">
                        {art?.title ?? item.articleId}
                      </div>
                      <div className="text-[11px] text-[#625C56] font-mono tabular-nums mt-0.5">
                        ID: {item.articleId} · {art?.lossAccounting.totalWordsExtracted ?? 0} kelime
                      </div>
                    </td>

                    {/* Archetype Candidate Selector */}
                    <td className="py-3 px-3 align-top">
                      <select
                        aria-label={`Mizanpaj arketipi seçimi sıra ${item.position}`}
                        value={item.archetypeCandidates[0] ?? UNASSIGNED_ARCHETYPE_ID}
                        onChange={(e) => onArchetypeChange(idx, e.target.value)}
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
                                onStoryBindingChange(idx, null, null);
                              } else {
                                const [fid, sid] = val.split('::');
                                onStoryBindingChange(idx, fid, sid);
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
                          {item.targetIssueFileId && item.targetStoryId && (() => {
                            const report = idmlReports[item.targetIssueFileId];
                            const story = report?.stories.find((candidate) => candidate.storyId === item.targetStoryId);
                            const confirmable = story?.isActive === true && story.storyContext === 'document-active' && story.editSafety === 'safe-editable';
                            const targetFrame = story?.referencedByFrameIds.map((frameId) => report?.textFrames.find((frame) => frame.frameId === frameId)).find((frame) => Boolean(frame && report?.spreads.some((spread) => spread.spreadId === frame.spreadId)));
                            const targetSpreadId = targetFrame?.spreadId ?? story?.referencedOnSpreadIds.find((spreadId) => report?.spreads.some((spread) => spread.spreadId === spreadId));
                            return (
                              <>
                                <label className="mt-2 flex items-start gap-2 text-[11px] leading-relaxed text-[#57534E]">
                                  <input type="checkbox" disabled={!confirmable} checked={item.bindingStatus === 'confirmed'} onChange={(event) => onBindingConfirmationChange(idx, event.target.checked)} className="mt-0.5 accent-[#9A3412]" />
                                  <span>{confirmable ? 'Bu makalenin bu etkin Story bağlantısını onaylıyorum.' : 'Etkin ve desteklenen Story seçilmeden bağlantı onaylanamaz.'}</span>
                                </label>
                                {onOpenLayoutSelection && report && story && targetSpreadId && (
                                  <>
                                    <button type="button" disabled={hasUnsavedPlanChanges} aria-label={`Öykü akışını ve Story hedefini mizanpajda incele: ${art?.title ?? item.articleId}`} onClick={() => onOpenLayoutSelection({ fileId: report.fileId, spreadId: targetSpreadId, ...(targetFrame ? { frameId: targetFrame.frameId } : {}), ...(confirmable ? { storyId: story.storyId } : {}), articleId: item.articleId })} className="mt-2 rounded border border-[#D6CEBE] px-2 py-1 text-[11px] text-[#9A3412] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50">Öykü akışını ve Story hedefini mizanpajda incele</button>
                                    {hasUnsavedPlanChanges && <span className="mt-1 block text-[10px] text-[#7C2D12]" role="status">Güncel taslakla incelemek için önce sayı planını kaydedin.</span>}
                                  </>
                                )}
                              </>
                            );
                          })()}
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
                          disabled={idx === 0 || item.locked}
                          onClick={() => onMoveItem(idx, -1)}
                          aria-label={`${art?.title ?? item.articleId} yukarı taşı`}
                          className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF] disabled:opacity-40"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === items.length - 1 || item.locked}
                          onClick={() => onMoveItem(idx, 1)}
                          aria-label={`${art?.title ?? item.articleId} aşağı taşı`}
                          className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF] disabled:opacity-40"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onToggleLock(idx)}
                          aria-label={`${art?.title ?? item.articleId} kilitle veya kilidi aç`}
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
                          disabled={item.locked || Boolean(sectionConstraints.find((section) => section.sectionId === item.sectionId)?.locked)}
                          onClick={() => onRemoveItem(idx)}
                          aria-label={`${art?.title ?? item.articleId} plandan çıkar`}
                          className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#FEE2E2] text-[#DC2626] disabled:opacity-40"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>

    {/* Unscheduled Articles Pool */}
    <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
          Plana Eklenebilecek Yazmalar ({unscheduledArticles.length})
        </h3>
        <span className="text-xs text-[#625C56]">
          İçerik Kütüphanesindeki ayrıştırılmış DOCX makaleleri
        </span>
      </div>

      {unscheduledArticles.length === 0 ? (
        <p className="text-xs text-[#625C56]">
          Kütüphanedeki tüm makaleler şu anda sayı planına eklenmiş durumda. Yeni bir DOCX yükleyerek plana dahil edebilirsiniz.
        </p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {unscheduledArticles.map((art) => (
            <div
              key={art.articleId}
              className="p-3 bg-white border border-[#E7E2D8] rounded-md flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[#1C1917] truncate">{art.title}</div>
                <div className="text-[11px] text-[#625C56] font-mono tabular-nums">
                  {art.editorialType} · {art.lossAccounting.totalWordsExtracted} kelime
                </div>
              </div>
              <button
                type="button"
                onClick={() => onAddArticleToPlan(art)}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] rounded whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Plana Ekle</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  </>
);
