import React from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { NavSectionId } from '../hooks/useFolioWeaveWorkbench.ts';

interface ControlCenterSummaryStripProps {
  idmlCount: number;
  articleCount: number;
  activeIssuePlan: VersionedIssuePlan | null;
  onNavigate: (destination: NavSectionId) => boolean;
}

function formatActiveIssuePlanHeading(plan: VersionedIssuePlan | null): string {
  if (!plan) {
    return 'Sayı — Planı (v1)';
  }
  return `Sayı ${plan.issueNumber} Planı (v${plan.version})`;
}

export const ControlCenterSummaryStrip: React.FC<ControlCenterSummaryStripProps> = ({
  idmlCount,
  articleCount,
  activeIssuePlan,
  onNavigate,
}) => {
  const issueArticleCount = activeIssuePlan ? activeIssuePlan.articles.length : 0;

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span className="text-xs text-[#625C56] block">İçe Aktarılan IDML Paketleri</span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          {idmlCount}
        </span>
        <button
          type="button"
          onClick={() => onNavigate('dergi-arsivi')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          IDML Yapısal Denetçisini Aç →
        </button>
      </div>

      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span className="text-xs text-[#625C56] block">Ayrıştırılan DOCX Yazmaları</span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          {articleCount}
        </span>
        <button
          type="button"
          onClick={() => onNavigate('icerik-kutuphanesi')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          İçerik Kütüphanesini İncele →
        </button>
      </div>

      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span
          className="text-xs text-[#625C56] block truncate"
          title={activeIssuePlan?.issueTitle}
        >
          {formatActiveIssuePlanHeading(activeIssuePlan)}
        </span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          {issueArticleCount} makale
        </span>
        <button
          type="button"
          onClick={() => onNavigate('sayi-planlayici')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          Sayı Planlayıcıya Git →
        </button>
      </div>

      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span className="text-xs text-[#625C56] block">Mizanpaj & Prova Alanı</span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          3 Sütun
        </span>
        <button
          type="button"
          onClick={() => onNavigate('mizanpaj-calisma-alani')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          Çalışma Alanını Başlat →
        </button>
      </div>
    </div>
  );
};
