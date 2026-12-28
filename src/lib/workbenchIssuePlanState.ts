import type {
  ProjectRecord,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';
import type { WorkspaceSnapshot } from './api.ts';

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

export const DIRTY_PLAN_SWITCH_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı var. Başka bir sayı planına geçmeden önce taslağı kaydedin veya güncel planı yükleyip taslağı bırakın.';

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

const VALID_NAV_SECTIONS = new Set<string>(NAV_SECTIONS.map((section) => section.id));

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

export interface WorkbenchHashState {
  nav: NavSectionId | null;
  planId: string | null;
}

export function isNavSectionId(value: string): value is NavSectionId {
  return VALID_NAV_SECTIONS.has(value);
}

export function parseWorkbenchHashState(rawHash: string): WorkbenchHashState {
  const trimmed = rawHash.trim().replace(/^#/, '');
  if (!trimmed) {
    return { nav: null, planId: null };
  }
  const queryIndex = trimmed.indexOf('?');
  const rawNav = (queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed).trim();
  const rawQuery = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '';
  const nav = isNavSectionId(rawNav) ? rawNav : null;

  let planId: string | null = null;
  if (rawQuery) {
    const params = new URLSearchParams(rawQuery);
    const candidate = params.get('plan')?.trim() ?? '';
    if (candidate) {
      planId = candidate;
    }
  }

  return { nav, planId };
}

export function formatWorkbenchHashState(nav: NavSectionId, planId?: string | null): string {
  const normalizedPlanId = planId?.trim() ?? '';
  if (!normalizedPlanId) {
    return `#${nav}`;
  }
  return `#${nav}?plan=${encodeURIComponent(normalizedPlanId)}`;
}

export function readInitialWorkbenchHashState(): WorkbenchHashState {
  if (typeof window === 'undefined') {
    return { nav: null, planId: null };
  }
  try {
    return parseWorkbenchHashState(window.location.hash ?? '');
  } catch {
    return { nav: null, planId: null };
  }
}

export function resolveActiveIssuePlan(
  issuePlans: readonly VersionedIssuePlan[] | null | undefined,
  selectedPlanId: string | null
): VersionedIssuePlan | null {
  if (!issuePlans || issuePlans.length === 0) return null;
  const trimmed = selectedPlanId?.trim() ?? '';
  if (trimmed) {
    const matched = issuePlans.find((plan) => plan.planId === trimmed);
    if (matched) return matched;
  }
  return issuePlans[0] ?? null;
}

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

export type IssuePlanSwitchResult =
  | { allowed: true; nextPlanId: string }
  | { allowed: false; blockedMessage: string };

export function evaluateIssuePlanSwitch(input: {
  currentPlanId: string | null;
  nextPlanId: string;
  hasUnsavedIssuePlanChanges: boolean;
}): IssuePlanSwitchResult {
  if (input.nextPlanId === input.currentPlanId) {
    return { allowed: true, nextPlanId: input.nextPlanId };
  }
  if (input.hasUnsavedIssuePlanChanges) {
    return {
      allowed: false,
      blockedMessage: DIRTY_PLAN_SWITCH_BLOCKED_MESSAGE,
    };
  }
  return {
    allowed: true,
    nextPlanId: input.nextPlanId,
  };
}

export type HashChangeTransitionResult =
  | { kind: 'ignore' }
  | { kind: 'blocked'; blockedMessage: string; restoreHash: string }
  | { kind: 'apply'; nextNav: NavSectionId; nextPlanId: string | null };

export function evaluateHashChangeTransition(input: {
  currentNav: NavSectionId;
  currentPlanId: string | null;
  targetHash: string;
  hasUnsavedIssuePlanChanges: boolean;
}): HashChangeTransitionResult {
  const parsed = parseWorkbenchHashState(input.targetHash);
  if (!parsed.nav && !parsed.planId) {
    return { kind: 'ignore' };
  }

  const nextNav = parsed.nav ?? input.currentNav;
  const nextPlanId = parsed.planId ?? input.currentPlanId;
  const navChanged = nextNav !== input.currentNav;
  const planChanged = parsed.planId !== null && parsed.planId !== input.currentPlanId;

  if (input.hasUnsavedIssuePlanChanges && (navChanged || planChanged)) {
    return {
      kind: 'blocked',
      blockedMessage: planChanged
        ? DIRTY_PLAN_SWITCH_BLOCKED_MESSAGE
        : DIRTY_PLAN_NAV_BLOCKED_MESSAGE,
      restoreHash: formatWorkbenchHashState(input.currentNav, input.currentPlanId),
    };
  }

  return {
    kind: 'apply',
    nextNav,
    nextPlanId,
  };
}

export interface WorkspaceFileSelection {
  selectedFileId: string | null;
  selectedIdmlFileId: string;
  selectedPdfFileId: string;
}

export function createEmptyWorkspaceFileSelection(): WorkspaceFileSelection {
  return {
    selectedFileId: null,
    selectedIdmlFileId: '',
    selectedPdfFileId: '',
  };
}

export function reconcileWorkspaceFileSelection(
  files: readonly UploadedFileRecord[],
  current: WorkspaceFileSelection
): WorkspaceFileSelection {
  const archiveFiles = files.filter(
    (file) => file.kind === 'idml' || file.kind === 'pdf' || file.kind === 'unsupported'
  );
  const idmlFiles = files.filter((file) => file.kind === 'idml');
  const pdfFiles = files.filter((file) => file.kind === 'pdf');

  const selectedFileId =
    current.selectedFileId && archiveFiles.some((file) => file.fileId === current.selectedFileId)
      ? current.selectedFileId
      : (archiveFiles[0]?.fileId ?? null);
  const selectedIdmlFileId =
    current.selectedIdmlFileId && idmlFiles.some((file) => file.fileId === current.selectedIdmlFileId)
      ? current.selectedIdmlFileId
      : (idmlFiles[0]?.fileId ?? '');
  const selectedPdfFileId =
    current.selectedPdfFileId && pdfFiles.some((file) => file.fileId === current.selectedPdfFileId)
      ? current.selectedPdfFileId
      : (pdfFiles[0]?.fileId ?? '');

  return {
    selectedFileId,
    selectedIdmlFileId,
    selectedPdfFileId,
  };
}

export function resolveArchiveFileSelection(
  files: readonly UploadedFileRecord[],
  fileId: string,
  current: WorkspaceFileSelection
): WorkspaceFileSelection {
  const target = files.find((file) => file.fileId === fileId);
  return {
    selectedFileId: fileId,
    selectedIdmlFileId: target?.kind === 'idml' ? target.fileId : current.selectedIdmlFileId,
    selectedPdfFileId: target?.kind === 'pdf' ? target.fileId : current.selectedPdfFileId,
  };
}

export function resolvePreferredProjectId(
  projects: readonly ProjectRecord[],
  currentProjectId: string,
  storedPreferredId: string | null
): string {
  if (projects.some((project) => project.projectId === currentProjectId)) {
    return currentProjectId;
  }
  if (storedPreferredId && projects.some((project) => project.projectId === storedPreferredId)) {
    return storedPreferredId;
  }
  return projects[0]?.projectId ?? '';
}

export function resolveSafeDesignerSelection(
  snapshot: WorkspaceSnapshot | null,
  target: DesignerWorkspaceSelection
): DesignerWorkspaceSelection | null {
  if (!snapshot) return null;
  const file = snapshot.files.find(
    (candidate) => candidate.fileId === target.fileId && candidate.kind === 'idml'
  );
  const report = snapshot.idmlReports[target.fileId];
  if (!file || !report) return null;

  const frame = target.frameId
    ? [...report.textFrames, ...report.imageFrames].find(
        (candidate) => candidate.frameId === target.frameId
      )
    : undefined;
  const spread = target.spreadId
    ? report.spreads.find((candidate) => candidate.spreadId === target.spreadId)
    : undefined;

  if (
    target.frameId &&
    (!frame || !report.spreads.some((candidate) => candidate.spreadId === frame.spreadId))
  ) {
    return null;
  }
  if (target.spreadId && !spread && !frame) return null;

  const story = target.storyId
    ? report.stories.find((candidate) => candidate.storyId === target.storyId)
    : undefined;
  const article = target.articleId
    ? snapshot.articles.find((candidate) => candidate.articleId === target.articleId)
    : undefined;

  const targetStoryMatches =
    !frame || ('parentStoryId' in frame && frame.parentStoryId === story?.storyId);
  const safeStoryId =
    targetStoryMatches &&
    story?.isActive &&
    story.storyContext === 'document-active' &&
    story.editSafety === 'safe-editable'
      ? story.storyId
      : undefined;
  const matchingSpreadId = frame?.spreadId ?? spread?.spreadId;

  return {
    fileId: file.fileId,
    ...(matchingSpreadId ? { spreadId: matchingSpreadId } : {}),
    ...(frame ? { frameId: frame.frameId } : {}),
    ...(safeStoryId ? { storyId: safeStoryId } : {}),
    ...(article ? { articleId: article.articleId } : {}),
  };
}

export function buildProductionSteps(
  snapshot: WorkspaceSnapshot,
  activeIssuePlan: VersionedIssuePlan | null
): ProductionStepItem[] {
  return [
    {
      label: '1 · Kaynakları içe aktar',
      detail: `${snapshot.files.filter((file) => file.kind === 'idml').length} IDML · ${snapshot.articles.length} DOCX`,
      section: 'dergi-arsivi',
      ready: snapshot.files.length > 0,
    },
    {
      label: '2 · Yapıyı ve içeriği incele',
      detail: `${Object.keys(snapshot.idmlReports).length} mizanpaj raporu · ${snapshot.articles.length} yazma`,
      section: 'tasarim-dnasi',
      ready: Object.keys(snapshot.idmlReports).length > 0 && snapshot.articles.length > 0,
    },
    {
      label: '3 · Sayıyı planla ve bağla',
      detail: `${activeIssuePlan?.articles.length ?? 0} makale · v${activeIssuePlan?.version ?? '—'}`,
      section: 'sayi-planlayici',
      ready: Boolean(activeIssuePlan?.articles.length),
    },
    {
      label: '4 · Kontrol et ve çıktı al',
      detail: activeIssuePlan?.status ?? 'Plan oluşturulmadı',
      section: 'disa-aktarim',
      ready: Boolean(activeIssuePlan?.articles.length),
    },
  ];
}
