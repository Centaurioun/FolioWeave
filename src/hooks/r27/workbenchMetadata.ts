import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/index.ts';
import type { IssueCompositionRecordV2, VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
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
    label: 'two-stories.idml (İki metin alanı ve bir bağlantısız metin)',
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

export function publicationSources(snapshot: WorkspaceSnapshot) {
  const { projectId, isSampleData } = snapshot.project;
  const sources = snapshot.files.filter(f => f.projectId === projectId && (isSampleData || !f.isSampleData));
  const files = sources.filter(f => f.status === 'parsed');
  const references = new Set(files.filter(f => f.kind === 'idml').map(f => f.sha256));
  const manuscripts = files.filter(f => f.kind === 'docx');
  const images = files.filter(f => f.kind === 'image');
  return { sources, files, references, manuscripts, images };
}

function sameCompositionSources(
  snapshot: WorkspaceSnapshot, plan: VersionedIssuePlan, record: IssueCompositionRecordV2
) {
  if (record.articles.length !== plan.articles.length) return false;
  const layout = snapshot.files.find(f => f.fileId === record.idmlSourceFileId);
  if (!layout || layout.sha256 !== record.idmlSourceSha256) return false;
  const articles = new Map(snapshot.articles.map(article => [article.articleId, article]));
  return record.articles.every(row => {
    const article = articles.get(row.articleId);
    const target = plan.articles.find(item => item.articleId === row.articleId);
    return article?.sourceFileId === row.docxFileId && article.sourceSha256 === row.docxSha256 &&
      target?.targetIssueFileId === layout.fileId && target.targetStoryId === row.targetStoryId;
  });
}

export function issueOutputState(snapshot: WorkspaceSnapshot, plan: VersionedIssuePlan | null) {
  if (!plan || plan.projectId !== snapshot.project.projectId) return 'none';
  if (plan.status === 'processing') return 'review';
  const records = snapshot.issueCompositions.filter(record =>
    'planId' in record && record.projectId === plan.projectId &&
    record.planId === plan.planId && record.planVersion === plan.version
  );
  if (!records.length) return 'none';
  return records.every(record => isIssueCompositionRecordComplete(record) && sameCompositionSources(snapshot, plan, record))
    ? 'structural' : 'review';
}

export function buildProductionSteps(
  snapshot: WorkspaceSnapshot,
  activeIssuePlan: VersionedIssuePlan | null,
  _overviewCounts?: ProjectOverviewCountsDto | null
): ProductionStepItem[] {
  const output = issueOutputState(snapshot, activeIssuePlan);
  const { references, manuscripts, images } = publicationSources(snapshot);

  return [
    {
      label: 'Klasör ve yazılar',
      detail: `${manuscripts.length} Word · ${images.length} görsel`,
      section: 'icerik-kutuphanesi',
      ready: manuscripts.length > 0 || references.size > 0,
    },
    {
      label: 'Referans sayılar',
      detail: `${references.size} farklı IDML · ${references.size < 2 ? 'Arşivi aç' : 'Tasarımı incele'}`,
      section: references.size < 2 ? 'dergi-arsivi' : 'tasarim-dnasi',
      ready: references.size >= 2,
    },
    {
      label: 'Sayı planı',
      detail: `${activeIssuePlan?.articles.length ?? 0} makale · v${activeIssuePlan?.version ?? '—'}`,
      section: 'sayi-planlayici',
      ready: Boolean(activeIssuePlan?.articles.length),
    },
    {
      label: 'InDesign ve teslim',
      detail: !activeIssuePlan
        ? 'Plan oluşturulmadı'
        : { structural: 'Yapısal çıktı kaydı var', review: 'Kaydı inceleyin', none: 'Güncel çıktı bekleniyor' }[output],
      section: 'disa-aktarim',
      ready: output === 'structural',
    },
  ];
}
