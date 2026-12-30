import React from 'react';
import {
  isIssueCompositionRecordComplete,
  type IdmlInspectionReport,
  type IdmlInspectionReportSummary,
  type VersionedIssuePlan,
  type WorkspaceSummary,
} from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import type { NavSectionId } from '../hooks/useFolioWeaveWorkbench.ts';

function isFullIdmlReport(
  report: IdmlInspectionReport | IdmlInspectionReportSummary | undefined
): report is IdmlInspectionReport {
  return Boolean(report && 'stories' in report && Array.isArray(report.stories));
}

export function IssueNextAction({ snapshot, plan, navigate, idmlReports }: {
  snapshot: WorkspaceSnapshot | WorkspaceSummary;
  plan: VersionedIssuePlan | null;
  navigate: (section: NavSectionId) => void;
  idmlReports?: Record<string, IdmlInspectionReport | IdmlInspectionReportSummary>;
}) {
  const reports = idmlReports ?? snapshot.idmlReports;
  const files = snapshot.files.filter(f => f.status === 'parsed');
  const articles = new Map(snapshot.articles.map(a => [a.articleId, a]));
  const linked = new Set<string>();
  const unresolved: number[] = [];
  const missing: number[] = [];
  for (const item of plan?.articles ?? []) {
    const article = articles.get(item.articleId);
    if (!article || !files.some(f => f.kind === 'docx' && f.fileId === article.sourceFileId &&
        f.sha256 === article.sourceSha256)) missing.push(item.position);
    const layout = item.targetIssueFileId ? reports[item.targetIssueFileId] : undefined;
    const key = JSON.stringify([item.targetIssueFileId, item.targetStoryId]);
    const storyMissingOrUnsafe = !layout
      ? true
      : isFullIdmlReport(layout)
        ? !layout.stories.some(s => s.storyId === item.targetStoryId && s.isActive && s.storyContext === 'document-active' &&
            s.editSafety === 'safe-editable' && !s.unsupportedConstructs.length)
        : layout.status !== 'parsed' || !item.targetStoryId;
    if (!layout || item.bindingStatus !== 'confirmed' || linked.has(key) || storyMissingOrUnsafe) {
      unresolved.push(item.position);
    }
    linked.add(key);
  }
  function step(title: string, message: string, section: NavSectionId, label: string) {
    return <section className="rounded-md border border-[#D6CEC1] bg-[#FBF9F5] p-4 space-y-2">
      <h2 className="font-semibold">{title}</h2>
      <p className="text-sm">{message}</p>
      <button type="button" className="rounded bg-stone-900 px-3 py-2 text-sm text-white"
        onClick={() => navigate(section)}>{label}</button>
    </section>;
  }
  if (snapshot.project.isSampleData) return null;
  if (!files.some(f => f.kind === 'docx')) return step('Yazıları ekleyin',
    'Word belgelerini ve görselleri içeren klasörü seçin. Aktarılamayan dosyaları kaynak listesinde inceleyin.',
    'icerik-kutuphanesi', 'Yazıları aç');
  if (!files.some(f => f.kind === 'idml')) return step('Dizgi için bir şablon seçin',
    'Önceki bir sayının IDML kopyasını ekleyin. PDF belgelerini görsel karşılaştırmada kullanabilirsiniz.',
    'dergi-arsivi', 'Arşivi aç');
  if (!plan?.articles.length) return step('Sayı taslağını hazırlayın',
    'Yazı sırasını, bölüm adlarını ve hedef sayfa sayısını belirleyin.', 'sayi-planlayici', 'Sayı planını aç');
  if (missing.length) return step('Kaynağı kontrol edilecek yazılar',
    'Yazı sıraları · ' + missing.slice(0, 12).join(', ') + (missing.length > 12 ? ' …' : ''),
    'icerik-kutuphanesi', 'Yazıları incele');
  const records = snapshot.issueCompositions.filter(record => 'planId' in record &&
    record.planId === plan.planId && record.planVersion === plan.version);
  if (plan.status === 'processing' || records.some(r => !isIssueCompositionRecordComplete(r))) {
    return step('Dizgi kaydını inceleyin', 'Yeni bir işlem başlatmadan önce bekleyen veya tamamlanamayan işlemi kontrol edin.',
      'disa-aktarim', 'İşlemleri incele');
  }
  if (unresolved.length) return step('Metin alanlarını gözden geçirin',
    unresolved.length + ' yazının hedefi eksik, çakışıyor veya onay bekliyor. Yazı sıraları · ' +
    unresolved.slice(0, 12).join(', ') + (unresolved.length > 12 ? ' …' : ''), 'sayi-planlayici', 'Eşlemeleri aç');
  if (records.length) return step('IDML kopyasını inceleyin',
    'Bu plan sürümü için çıktı kaydı var. Paketi doğrulayın ve InDesign’da açın. Görseller, taşmalar ve baskı onayı ayrıca kontrol edilmeli.',
    'disa-aktarim', 'Çıktılara git');
  if (files.some(f => f.kind === 'image') && !plan.plannedImages?.length) return step('Görselleri gözden geçirin',
    'Projede görseller var. Bu sayı için kayıtlı eşleme yok. Gereken görselleri belirleyin.',
    'kalite-kontrol', 'Görselleri incele');
  return step('Dizgi öncesi son inceleme', 'Yazıların biçimlerini ve şablonda kalacak eski içerikleri kontrol edin.',
    'kalite-kontrol', 'Kalite kontrolünü aç');
}
