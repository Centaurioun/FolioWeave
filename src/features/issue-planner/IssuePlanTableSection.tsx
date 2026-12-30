import React from 'react';
import type {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  LayoutArchetype,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';
import { IssuePlanArticleRow } from './IssuePlanArticleRow.tsx';

interface IssuePlanTableSectionProps {
  items: IssuePlanArticleItem[];
  articleById: ReadonlyMap<string, StructuredArticle>;
  archetypes: LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
  idmlReportList: IdmlInspectionReport[];
  sectionConstraints: IssueSectionConstraint[];
  baselineSectionById: ReadonlyMap<string, IssueSectionConstraint>;
  baselineArticleSectionIdById: ReadonlyMap<string, string | undefined>;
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
}

export const IssuePlanTableSection: React.FC<IssuePlanTableSectionProps> = ({
  items,
  articleById,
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
}) => (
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
            {items.map((item, idx) => (
              <IssuePlanArticleRow
                key={item.articleId}
                item={item}
                index={idx}
                totalItems={items.length}
                article={articleById.get(item.articleId)}
                archetypes={archetypes}
                idmlReports={idmlReports}
                idmlReportList={idmlReportList}
                sectionConstraints={sectionConstraints}
                baselineSectionById={baselineSectionById}
                baselineSectionId={baselineArticleSectionIdById.get(item.articleId)}
                hasUnsavedPlanChanges={hasUnsavedPlanChanges}
                isBusy={isBusy}
                isSaving={isSaving}
                externalPlanChanged={externalPlanChanged}
                onSectionLabelChange={onSectionLabelChange}
                onSectionChange={onSectionChange}
                onOpenReassignMembershipDialog={onOpenReassignMembershipDialog}
                onArchetypeChange={onArchetypeChange}
                onStoryBindingChange={onStoryBindingChange}
                onBindingConfirmedChange={onBindingConfirmedChange}
                onMoveItem={onMoveItem}
                onToggleLock={onToggleLock}
                onRemoveItem={onRemoveItem}
                onOpenLayoutSelection={onOpenLayoutSelection}
              />
            ))}
          </tbody>
        </table>
      </div>
    )}
  </div>
);
