import React from 'react';
import { AlertTriangle, CheckCircle2, Lock, ShieldCheck } from 'lucide-react';
import type {
  AlternativeIssuePlanProposal,
  IdmlInspectionReport,
  IssueSectionConstraint,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type {
  CandidateSectionCompatibilityReport,
  CandidateStagingGateResult,
} from '../lib/issue-plan-candidate-staging.ts';

function formatParityLabel(parity: 'any' | 'recto' | 'verso'): string {
  if (parity === 'recto') return 'Recto (sağ)';
  if (parity === 'verso') return 'Verso (sol)';
  return 'Kısıt yok';
}

function formatBudgetBounds(section: AlternativeIssuePlanProposal['sections'][number]): string {
  const parts: string[] = [];
  if (section.lockedStartPage !== undefined) {
    parts.push(`başlangıç: s.${section.lockedStartPage}`);
  }
  if (section.fixedPageCount !== undefined) {
    parts.push(`sabit: ${section.fixedPageCount} s.`);
  }
  if (section.minPageBudget !== undefined) {
    parts.push(`min: ${section.minPageBudget} s.`);
  }
  if (section.maxPageBudget !== undefined) {
    parts.push(`max: ${section.maxPageBudget} s.`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Serbest';
}

const CandidateOptionCard: React.FC<{
  candidate: AlternativeIssuePlanProposal;
  isSelected: boolean;
  onSelect: (candidateId: string) => void;
}> = ({ candidate, isSelected, onSelect }) => (
  <button
    type="button"
    onClick={() => onSelect(candidate.candidateId)}
    aria-pressed={isSelected}
    className={`rounded-md border p-3.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${
      isSelected
        ? 'border-[#9A3412] bg-[#FFF7ED]'
        : 'border-[#D6CEBE] bg-white hover:bg-[#FBF9F5]'
    }`}
  >
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs font-semibold text-[#1C1917]">{candidate.label}</span>
      <span className="rounded border border-[#D6CEBE] bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#57534E]">
        {candidate.strategy}
      </span>
    </div>
    <p className="mt-1.5 text-xs text-[#57534E]">{candidate.explanation}</p>
    <div className="mt-2.5 flex flex-wrap items-center gap-2 font-mono text-[11px]">
      <span className="rounded bg-[#F3EFE6] px-2 py-0.5 text-[#1C1917]">
        {candidate.totalMinPages}–{candidate.totalMaxPages} s.
      </span>
      <span
        className={`rounded px-2 py-0.5 ${
          candidate.fitsTargetBudgetAtMin
            ? 'bg-[#DCFCE7] text-[#137A3B]'
            : 'bg-[#FEE2E2] text-[#991B1B]'
        }`}
      >
        {candidate.fitsTargetBudgetAtMin ? 'Min bütçeye uygun' : 'Min bütçe aşımı'}
      </span>
      <span className="rounded bg-[#F3EFE6] px-2 py-0.5 text-[#57534E]">
        Ertelenen: {candidate.deferredArticleIds.length}
      </span>
    </div>
    {candidate.resolvedViolationCodes.length > 0 && (
      <div className="mt-2 flex flex-wrap gap-1">
        {candidate.resolvedViolationCodes.map((code) => (
          <span
            key={code}
            className="rounded border border-[#16A34A] bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#137A3B]"
          >
            Çözülen: {code}
          </span>
        ))}
      </div>
    )}
    {candidate.tradeoffs.length > 0 && (
      <ul className="mt-2 list-disc list-inside space-y-0.5 text-[11px] text-[#625C56]">
        {candidate.tradeoffs.map((tradeoff, idx) => (
          <li key={idx}>{tradeoff}</li>
        ))}
      </ul>
    )}
  </button>
);

const CandidateSectionSummaryTable: React.FC<{
  selectedCandidate: AlternativeIssuePlanProposal;
}> = ({ selectedCandidate }) => (
  <div className="space-y-2">
    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
      Bölüm Özeti — {selectedCandidate.label} ({selectedCandidate.sections.length} Bölüm)
    </h3>
    <div
      tabIndex={0}
      aria-label="Seçili aday bölüm özeti tablosu"
      className="overflow-x-auto rounded border border-[#E7E2D8] bg-white"
    >
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
            <th className="px-3 py-2 font-semibold">Bölüm</th>
            <th className="px-3 py-2 font-semibold text-right">Makale</th>
            <th className="px-3 py-2 font-semibold text-right">Sayfa Aralığı</th>
            <th className="px-3 py-2 font-semibold text-right">Tahmini</th>
            <th className="px-3 py-2 font-semibold text-right">Parite</th>
            <th className="px-3 py-2 font-semibold">Bütçe Sınırları</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#E7E2D8]">
          {selectedCandidate.sections.map((section) => (
            <tr key={section.sectionId}>
              <td className="px-3 py-2">
                <div className="flex items-center gap-1.5 font-medium text-[#1C1917]">
                  <span>{section.sectionLabel}</span>
                  {section.locked && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-[#FFF7ED] px-1.5 py-0.5 text-[10px] text-[#9A3412]">
                      <Lock className="h-2.5 w-2.5" />
                      Kilitli
                    </span>
                  )}
                </div>
                <div className="font-mono text-[10px] text-[#625C56]">
                  {section.sectionRole} · {section.sectionId}
                </div>
              </td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">
                {section.articleIds.length}
              </td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">
                s.{section.startPageMin}–{section.endPageMin} / s.{section.startPageMax}–
                {section.endPageMax}
              </td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">
                {section.estimatedMinPages}–{section.estimatedMaxPages} s.
              </td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">
                +{section.parityPaddingPages} ({formatParityLabel(section.startPageParity)})
              </td>
              <td className="px-3 py-2 text-[#57534E]">{formatBudgetBounds(section)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>
);

const CandidatePlacementsTable: React.FC<{
  selectedCandidate: AlternativeIssuePlanProposal;
  articleById: ReadonlyMap<string, StructuredArticle>;
}> = ({ selectedCandidate, articleById }) => (
  <div className="space-y-2">
    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
      Seçili Aday Makale Yerleşimi ({selectedCandidate.placements.length} Makale)
    </h3>
    <div
      tabIndex={0}
      aria-label="Seçili aday yerleşim tablosu"
      className="overflow-x-auto rounded border border-[#E7E2D8] bg-white"
    >
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
            <th className="px-3 py-2 font-semibold">Sıra</th>
            <th className="px-3 py-2 font-semibold">Makale</th>
            <th className="px-3 py-2 font-semibold">Bölüm</th>
            <th className="px-3 py-2 font-semibold text-right">Min Aralık</th>
            <th className="px-3 py-2 font-semibold text-right">Max Aralık</th>
            <th className="px-3 py-2 font-semibold text-right">Parite</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#E7E2D8]">
          {selectedCandidate.placements.map((placement) => (
            <tr key={placement.articleId}>
              <td className="px-3 py-2 font-mono tabular-nums">
                #{placement.position}
                {placement.locked ? ' [Kilitli]' : ''}
              </td>
              <td className="px-3 py-2 font-medium text-[#1C1917]">
                {articleById.get(placement.articleId)?.title ?? placement.articleId}
              </td>
              <td className="px-3 py-2 text-[#57534E]">{placement.sectionLabel}</td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">
                s.{placement.startPageMin}–{placement.endPageMin}
              </td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">
                s.{placement.startPageMax}–{placement.endPageMax}
              </td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">
                +{placement.parityPaddingBeforeMin}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>
);

export const CandidateSelectionStep: React.FC<{
  candidates: ReadonlyArray<AlternativeIssuePlanProposal>;
  selectedCandidate: AlternativeIssuePlanProposal;
  articleById: ReadonlyMap<string, StructuredArticle>;
  onSelectCandidate: (candidateId: string) => void;
}> = ({ candidates, selectedCandidate, articleById, onSelectCandidate }) => (
  <div className="space-y-5">
    <div className="space-y-2.5">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
        Optimizasyon Adayları ({candidates.length})
      </h3>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {candidates.map((candidate) => (
          <CandidateOptionCard
            key={candidate.candidateId}
            candidate={candidate}
            isSelected={candidate.candidateId === selectedCandidate.candidateId}
            onSelect={onSelectCandidate}
          />
        ))}
      </div>
    </div>
    <CandidateSectionSummaryTable selectedCandidate={selectedCandidate} />
    <CandidatePlacementsTable selectedCandidate={selectedCandidate} articleById={articleById} />
  </div>
);

const DeferredArticlesCard: React.FC<{
  deferredArticleIds: ReadonlyArray<string>;
  articleById: ReadonlyMap<string, StructuredArticle>;
}> = ({ deferredArticleIds, articleById }) => (
  <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-4">
    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
      Ertelenen Makaleler ({deferredArticleIds.length})
    </h3>
    {deferredArticleIds.length === 0 ? (
      <p className="flex items-center gap-2 text-xs text-[#137A3B]">
        <CheckCircle2 className="h-4 w-4 shrink-0" />
        <span>
          Bu aday mevcut taslaktaki hiçbir makaleyi ertelemiyor; tüm makaleler sayıda korunuyor.
        </span>
      </p>
    ) : (
      <div className="space-y-2">
        <p className="text-xs text-[#7C2D12]">
          Aşağıdaki kilitsiz makaleler hedef sayfa bütçesini korumak için yerel taslaktan çıkarılarak
          sonraki sayı havuzuna ertelenecektir:
        </p>
        <ul className="list-disc list-inside space-y-1 text-xs text-[#1C1917]">
          {deferredArticleIds.map((articleId) => {
            const article = articleById.get(articleId);
            return (
              <li key={articleId}>
                <span className="font-medium">{article?.title ?? articleId}</span>{' '}
                <code className="font-mono text-[11px] text-[#625C56]">({articleId})</code>
              </li>
            );
          })}
        </ul>
      </div>
    )}
  </div>
);

const SectionCompatibilityCard: React.FC<{
  sectionConstraintsCount: number;
  sectionCompatibility: CandidateSectionCompatibilityReport;
}> = ({ sectionConstraintsCount, sectionCompatibility }) => (
  <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-4">
    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
      Bölüm Kısıtı Uyumluluğu ({sectionConstraintsCount} Kısıt)
    </h3>
    {sectionCompatibility.compatible ? (
      <p className="flex items-center gap-2 text-xs text-[#137A3B]">
        <CheckCircle2 className="h-4 w-4 shrink-0" />
        <span>
          {sectionConstraintsCount > 0
            ? 'Tüm kalıcı bölüm kısıtları uyumlu; hiçbir bölüm üyesiz kalmıyor ve kilitli makaleler korunuyor.'
            : 'Tanımlı kalıcı bölüm kısıtı yok; kilitli makale ihlali bulunmadı.'}
        </span>
      </p>
    ) : (
      <div
        role="alert"
        className="space-y-1.5 rounded border border-[#DC2626] bg-[#FEF2F2] p-3 text-xs text-[#991B1B]"
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>Bölüm kısıtı uyumsuzluğu tespit edildi — aktarım engellendi</span>
        </div>
        <ul className="list-disc list-inside space-y-1">
          {sectionCompatibility.issues.map((issue, idx) => (
            <li key={idx}>{issue}</li>
          ))}
        </ul>
      </div>
    )}
  </div>
);

const PreservedBindingsCard: React.FC<{
  preservedBindings: CandidateSectionCompatibilityReport['preservedBindings'];
  articleById: ReadonlyMap<string, StructuredArticle>;
  idmlReports: Record<string, IdmlInspectionReport>;
}> = ({ preservedBindings, articleById, idmlReports }) => (
  <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-4">
    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
      Korunacak IDML Öykü Bağlantıları ({preservedBindings.length})
    </h3>
    <p className="text-xs text-[#57534E]">
      Sayıda tutulan makalelerdeki mevcut <code className="font-mono text-[11px]">targetIssueFileId</code> ve{' '}
      <code className="font-mono text-[11px]">targetStoryId</code> bağlantıları (kilitsiz makaleler dahil)
      taslağa aktarım sırasında korunur.
    </p>
    {preservedBindings.length === 0 ? (
      <p className="text-xs text-[#625C56]">
        Korunan makalelerde mevcut bir IDML öykü bağlantısı bulunmuyor.
      </p>
    ) : (
      <div
        tabIndex={0}
        aria-label="Korunacak IDML öykü bağlantıları tablosu"
        className="overflow-x-auto rounded border border-[#E7E2D8]"
      >
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
              <th className="px-3 py-2 font-semibold">Makale</th>
              <th className="px-3 py-2 font-semibold">IDML Dosyası</th>
              <th className="px-3 py-2 font-semibold">Story</th>
              <th className="px-3 py-2 font-semibold">Durum</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E7E2D8]">
            {preservedBindings.map((binding) => (
              <tr key={binding.articleId}>
                <td className="px-3 py-2 font-medium text-[#1C1917]">
                  {articleById.get(binding.articleId)?.title ?? binding.articleId}
                </td>
                <td className="px-3 py-2 font-mono text-[11px] text-[#57534E]">
                  {idmlReports[binding.targetIssueFileId]?.fileName ?? binding.targetIssueFileId}
                </td>
                <td className="px-3 py-2 font-mono text-[11px] text-[#1C1917]">
                  {binding.targetStoryId}
                </td>
                <td className="px-3 py-2 font-mono text-[11px] text-[#137A3B]">
                  {binding.bindingStatus} · korunacak
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
  </div>
);

export const ImpactAndConstraintsStep: React.FC<{
  selectedCandidate: AlternativeIssuePlanProposal;
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>;
  sectionCompatibility: CandidateSectionCompatibilityReport;
  articleById: ReadonlyMap<string, StructuredArticle>;
  idmlReports: Record<string, IdmlInspectionReport>;
}> = ({
  selectedCandidate,
  sectionConstraints,
  sectionCompatibility,
  articleById,
  idmlReports,
}) => (
  <div className="space-y-5">
    <DeferredArticlesCard
      deferredArticleIds={selectedCandidate.deferredArticleIds}
      articleById={articleById}
    />
    <SectionCompatibilityCard
      sectionConstraintsCount={sectionConstraints.length}
      sectionCompatibility={sectionCompatibility}
    />
    <PreservedBindingsCard
      preservedBindings={sectionCompatibility.preservedBindings}
      articleById={articleById}
      idmlReports={idmlReports}
    />
  </div>
);

const StagingSummaryCard: React.FC<{
  selectedCandidate: AlternativeIssuePlanProposal;
  targetPageBudget: number;
  preservedBindingsCount: number;
}> = ({ selectedCandidate, targetPageBudget, preservedBindingsCount }) => (
  <div className="space-y-3 rounded-md border border-[#E7E2D8] bg-white p-4 text-xs">
    <div className="flex items-center gap-2 font-semibold text-[#1C1917]">
      <ShieldCheck className="h-4 w-4 text-[#9A3412]" />
      <span>Taslağa Aktarım Özeti</span>
    </div>
    <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
        <dt className="text-[#625C56]">Seçili Aday</dt>
        <dd className="mt-0.5 font-semibold text-[#1C1917]">
          {selectedCandidate.label}{' '}
          <span className="font-mono text-[11px] font-normal text-[#57534E]">
            ({selectedCandidate.strategy})
          </span>
        </dd>
      </div>
      <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
        <dt className="text-[#625C56]">Sezgisel Sayfa Aralığı</dt>
        <dd className="mt-0.5 font-mono font-semibold text-[#1C1917]">
          {selectedCandidate.totalMinPages}–{selectedCandidate.totalMaxPages} s. (hedef:{' '}
          {targetPageBudget} s.)
        </dd>
      </div>
      <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
        <dt className="text-[#625C56]">Sayıda Tutulan / Ertelenen</dt>
        <dd className="mt-0.5 font-mono font-semibold text-[#1C1917]">
          {selectedCandidate.plan.articles.length} tutulan ·{' '}
          {selectedCandidate.deferredArticleIds.length} ertelenen
        </dd>
      </div>
      <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
        <dt className="text-[#625C56]">Korunan IDML Öykü Bağlantısı</dt>
        <dd className="mt-0.5 font-mono font-semibold text-[#137A3B]">
          {preservedBindingsCount} bağlantı korunacak
        </dd>
      </div>
    </dl>
  </div>
);

export const HeuristicAcknowledgmentStep: React.FC<{
  selectedCandidate: AlternativeIssuePlanProposal;
  targetPageBudget: number;
  preservedBindingsCount: number;
  heuristicAcknowledged: boolean;
  onAcknowledgeChange: (checked: boolean) => void;
  gate: CandidateStagingGateResult;
  hasFreshnessBlock: boolean;
}> = ({
  selectedCandidate,
  targetPageBudget,
  preservedBindingsCount,
  heuristicAcknowledged,
  onAcknowledgeChange,
  gate,
  hasFreshnessBlock,
}) => {
  const showAcknowledgeHint =
    gate.blockingReasons.length > 0 &&
    !heuristicAcknowledged &&
    !hasFreshnessBlock &&
    !gate.hasSectionIncompatibility;

  return (
    <div className="space-y-5">
      <StagingSummaryCard
        selectedCandidate={selectedCandidate}
        targetPageBudget={targetPageBudget}
        preservedBindingsCount={preservedBindingsCount}
      />
      <div className="space-y-3 rounded-md border border-[#D97706] bg-[#FFFBEB] p-4 text-xs text-[#7C2D12]">
        <p className="font-semibold">Zorunlu Sezgisel Tahmin ve İnsan Onayı Beyanı</p>
        <p>
          Bu adaydaki sayfa sayıları gerçek Adobe InDesign dizgisiyle ölçülmemiştir (
          <code className="font-mono text-[11px]">heuristic-unmeasured</code>,{' '}
          <code className="font-mono text-[11px]">nativeLayoutVerified: false</code>,{' '}
          <code className="font-mono text-[11px]">humanApprovalRequired: true</code>). Taslağa
          aktarma işlemi sunucuya kayıt göndermez; kalıcı kayıt için ana ekrandaki{' '}
          <strong>Doğrula ve Kaydet</strong> düğmesiyle sürüm denetimli kayıt yapılmalıdır.
        </p>
        <label className="flex items-start gap-2.5 rounded border border-[#E7E2D8] bg-white p-3 text-[#1C1917]">
          <input
            type="checkbox"
            checked={heuristicAcknowledged}
            onChange={(event) => onAcknowledgeChange(event.target.checked)}
            className="mt-0.5 accent-[#9A3412]"
          />
          <span>
            Aktarılacak sayfa tahminlerinin{' '}
            <code className="font-mono text-[11px]">heuristic-unmeasured</code>,{' '}
            <code className="font-mono text-[11px]">nativeLayoutVerified: false</code> ve{' '}
            <code className="font-mono text-[11px]">humanApprovalRequired: true</code> koşullarına
            tabi olduğunu, yerel taslağa aktarımın otomatik kaydetme yapmadığını onaylıyorum.
          </span>
        </label>
      </div>
      {showAcknowledgeHint && (
        <p className="text-xs text-[#625C56]">
          Devam etmek için yukarıdaki sezgisel tahmin onay kutusunu işaretleyin.
        </p>
      )}
    </div>
  );
};
