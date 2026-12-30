import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/index.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import type { ProjectOverviewCountsDto, WorkspaceSnapshot } from '../../lib/api.ts';

export type NavSectionId =
  | 'kontrol-merkezi'
  | 'dergi-arsivi'
  | 'tasarim-dnasi'
  | 'icerik-kutuphanesi'
  | 'sayi-planlayici'
  | 'mizanpaj-calisma-alani'
  | 'kalite-kontrol'
  | 'disa-aktarim'
  | 'ayarlar';

export interface NavSectionMeta {
  id: NavSectionId;
  code: string;
  label: string;
}

export interface TopNavLinkMeta {
  id: NavSectionId;
  label: string;
}

export interface SyntheticFixtureMeta {
  key: string;
  label: string;
  desc: string;
}

export interface StatusBannerState {
  type: 'success' | 'error' | 'info';
  text: string;
}

export interface ProductionStepItem {
  label: string;
  detail: string;
  section: NavSectionId;
  ready: boolean;
}

export const ACTIVE_PROJECT_STORAGE_KEY = 'folioweave.activeProjectId';

export const DIRTY_PLAN_NAV_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı var. Taslağı kaydedin veya güncel planı yükleyip taslağı bırakın; diğer bölümlere geçiş bu sırada engellendi.';

export const DIRTY_PLAN_PROJECT_SWITCH_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı var. Proje değiştirmeden önce taslağı kaydedin veya güncel planı yükleyip taslağı bırakın.';

export const DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı varken Story Flow ve mizanpaj incelemesine geçilemez.';

export const NAV_SECTIONS: readonly NavSectionMeta[] = [
  { id: 'kontrol-merkezi', code: '01', label: 'Kontrol Merkezi' },
  { id: 'dergi-arsivi', code: '02', label: 'Dergi Arşivi (IDML)' },
  { id: 'tasarim-dnasi', code: '03', label: "Tasarım DNA'sı" },
  { id: 'icerik-kutuphanesi', code: '04', label: 'İçerik Kütüphanesi (DOCX)' },
  { id: 'sayi-planlayici', code: '05', label: 'Sayı Planlayıcı' },
  { id: 'mizanpaj-calisma-alani', code: '06', label: 'Mizanpaj Çalışma Alanı' },
  { id: 'kalite-kontrol', code: '07', label: 'Kalite Kontrol' },
  { id: 'disa-aktarim', code: '08', label: 'Dışa Aktarım' },
  { id: 'ayarlar', code: '09', label: 'Ayarlar' },
];

export const TOP_NAV_LINKS: readonly TopNavLinkMeta[] = [
  { id: 'kontrol-merkezi', label: 'Kontrol Merkezi' },
  { id: 'dergi-arsivi', label: 'Dergi Arşivi' },
  { id: 'icerik-kutuphanesi', label: 'İçerik Kütüphanesi' },
  { id: 'sayi-planlayici', label: 'Sayı Planlayıcı' },
  { id: 'mizanpaj-calisma-alani', label: 'Mizanpaj Alanı' },
];

export const SYNTHETIC_FIXTURES: readonly SyntheticFixtureMeta[] = [
  {
    key: 'two-stories.idml',
    label: 'two-stories.idml (Aktif u310/u320 + Yetim uc29)',
    desc: 'Yetim öykü (Self="uc29") tespiti ve aktif çerçeve çözümleme testi.',
  },
  {
    key: 'threaded-story.idml',
    label: 'threaded-story.idml (Zincirli 3 Çerçeve)',
    desc: 'İki forma (spread) boyunca 3 TextFrame üzerinden akan tek öykü testi.',
  },
  {
    key: 'broken-ref.idml',
    label: 'broken-ref.idml (Kırık ParentStory & Zincir)',
    desc: 'Mevcut olmayan ParentStory ve NextTextFrame hata yakalama testi.',
  },
  {
    key: 'simple-article.docx',
    label: 'simple-article.docx (Başlık + Altbaşlık + Alıntı)',
    desc: 'Sıralı kaynak blok (block-1..block-8) ve semantik rol çıkarımı.',
  },
  {
    key: 'plain-article.docx',
    label: 'plain-article.docx (Düzenlenebilir metin denemesi)',
    desc: 'Biçimlendirme run’ı veya desteklenmeyen OOXML nesnesi içermeyen çok paragraflı sentetik makale.',
  },
  {
    key: 'complex-article.docx',
    label: 'complex-article.docx (Söyleşi + Tablo + Dipnot)',
    desc: 'Tablo, dipnot ve gömülü görsel içeren karmaşık DOCX kayıp muhasebesi.',
  },
  {
    key: 'non-idml.zip',
    label: 'non-idml.zip (Reddedilen Standart ZIP)',
    desc: 'designmap.xml içermeyen sıradan bir ZIP arşivinin reddedilmesini doğrular.',
  },
  {
    key: 'xxe-attack.idml',
    label: 'xxe-attack.idml (Reddedilen XXE/DOCTYPE Saldırısı)',
    desc: 'XML varlık genişletme (ENTITY/DOCTYPE) güvenlik engellemesini doğrular.',
  },
];

export type NavigationTransitionResult =
  | { allowed: true; nextNav: NavSectionId }
  | { allowed: false; blockedMessage: string };

export function evaluateNavigationRequest(input: {
  activeNav: NavSectionId;
  destination: NavSectionId;
  hasUnsavedIssuePlanChanges: boolean;
}): NavigationTransitionResult {
  if (
    input.activeNav === 'sayi-planlayici' &&
    input.hasUnsavedIssuePlanChanges &&
    input.destination !== input.activeNav
  ) {
    return {
      allowed: false,
      blockedMessage: DIRTY_PLAN_NAV_BLOCKED_MESSAGE,
    };
  }
  return {
    allowed: true,
    nextNav: input.destination,
  };
}

export type ProjectSwitchResult =
  | { allowed: true; nextProjectId: string }
  | { allowed: false; blockedMessage: string };

export function evaluateProjectSwitch(input: {
  activeNav: NavSectionId;
  nextProjectId: string;
  hasUnsavedIssuePlanChanges: boolean;
}): ProjectSwitchResult {
  if (input.activeNav === 'sayi-planlayici' && input.hasUnsavedIssuePlanChanges) {
    return {
      allowed: false,
      blockedMessage: DIRTY_PLAN_PROJECT_SWITCH_BLOCKED_MESSAGE,
    };
  }
  return {
    allowed: true,
    nextProjectId: input.nextProjectId,
  };
}

export function buildProductionSteps(
  snapshot: WorkspaceSnapshot,
  activeIssuePlan: VersionedIssuePlan | null,
  overviewCounts?: ProjectOverviewCountsDto | null
): ProductionStepItem[] {
  const idmlFileCount =
    overviewCounts?.idmlFiles ?? snapshot.files.filter((file) => file.kind === 'idml').length;
  const fileCount = overviewCounts?.files ?? snapshot.files.length;
  const articleCount = overviewCounts?.articles ?? snapshot.articles.length;
  const idmlReportCount =
    overviewCounts?.idmlReports ?? Object.keys(snapshot.idmlReports).length;
  const hasCompleteComposition = Boolean(
    activeIssuePlan &&
      snapshot.issueCompositions.some(
        (record) =>
          isIssueCompositionRecordComplete(record) &&
          record.planId === activeIssuePlan.planId &&
          record.planVersion === activeIssuePlan.version
      )
  );

  return [
    {
      label: '1 · Kaynakları içe aktar',
      detail: `${idmlFileCount} IDML · ${articleCount} DOCX`,
      section: 'dergi-arsivi',
      ready: fileCount > 0,
    },
    {
      label: '2 · Yapıyı ve içeriği incele',
      detail: `${idmlReportCount} mizanpaj raporu · ${articleCount} yazma`,
      section: 'tasarim-dnasi',
      ready: idmlReportCount > 0 && articleCount > 0,
    },
    {
      label: '3 · Sayıyı planla ve bağla',
      detail: `${activeIssuePlan?.articles.length ?? 0} makale · v${activeIssuePlan?.version ?? '—'}`,
      section: 'sayi-planlayici',
      ready: Boolean(activeIssuePlan?.articles.length),
    },
    {
      label: '4 · Kontrol et ve çıktı al',
      detail: !activeIssuePlan
        ? 'Plan oluşturulmadı'
        : hasCompleteComposition
          ? 'Yapısal çıktı kaydı var'
          : 'Güncel çıktı bekleniyor',
      section: 'disa-aktarim',
      ready: hasCompleteComposition,
    },
  ];
}
