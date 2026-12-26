import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  AIArticleProposal,
  ArticleSummary,
  EditOperation,
  IdmlInspectionReport,
  IdmlInspectionReportSummary,
  IssueCompositionRequest,
  IssuePlanArticleItem,
  ProjectRecord,
  ReviewedSectionTransition,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  api,
  type HealthResponse,
  type IssuePlanOptimizePreviewPayload,
  type WorkspaceSnapshot,
  type WorkspaceSummary,
} from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';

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

export const MAX_CACHED_ARTICLE_DETAILS = 6;
export const MAX_CACHED_IDML_REPORT_DETAILS = 4;

export function makeDetailCacheKey(projectId: string, id: string, sha256: string): string {
  return `${projectId}:${id}:${sha256}`;
}

export function pruneDetailCacheForProject<T>(
  cache: Record<string, T>,
  activeProjectId: string,
  maxEntries: number,
  allowedKeys?: ReadonlySet<string>
): Record<string, T> {
  if (!activeProjectId || maxEntries <= 0) return {};
  const prefix = `${activeProjectId}:`;
  const matchingEntries = Object.entries(cache).filter(
    ([key]) => key.startsWith(prefix) && (!allowedKeys || allowedKeys.has(key))
  );
  const bounded =
    matchingEntries.length > maxEntries
      ? matchingEntries.slice(matchingEntries.length - maxEntries)
      : matchingEntries;
  return Object.fromEntries(bounded);
}

export function upsertBoundedDetailCache<T>(
  cache: Record<string, T>,
  key: string,
  value: T,
  activeProjectId: string,
  maxEntries: number
): Record<string, T> {
  if (!activeProjectId || maxEntries <= 0) return {};
  const prefix = `${activeProjectId}:`;
  if (!key.startsWith(prefix)) {
    return pruneDetailCacheForProject(cache, activeProjectId, maxEntries);
  }
  const entries = Object.entries(cache).filter(
    ([existingKey]) => existingKey.startsWith(prefix) && existingKey !== key
  );
  entries.push([key, value]);
  const bounded = entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries;
  return Object.fromEntries(bounded);
}

export async function loadSessionSafeIdmlReportDetail(input: {
  projectId: string;
  fileId: string;
  sha256: string;
  sessionController: WorkspaceSessionController;
  signal?: AbortSignal;
  getCached: (key: string) => IdmlInspectionReport | undefined;
  fetchReport: (
    projectId: string,
    fileId: string,
    signal?: AbortSignal
  ) => Promise<IdmlInspectionReport>;
  onLoaded: (key: string, report: IdmlInspectionReport) => void;
}): Promise<IdmlInspectionReport | null> {
  const session = input.sessionController.getCurrentSession();
  if (session.projectId !== input.projectId || input.signal?.aborted) {
    return null;
  }
  const cacheKey = makeDetailCacheKey(input.projectId, input.fileId, input.sha256);
  const cached = input.getCached(cacheKey);
  if (cached) {
    return cached;
  }
  try {
    const full = await input.fetchReport(input.projectId, input.fileId, input.signal);
    if (input.signal?.aborted || !input.sessionController.isSessionCurrent(session)) {
      return null;
    }
    const resolvedKey = makeDetailCacheKey(input.projectId, full.fileId, full.sha256);
    input.onLoaded(resolvedKey, full);
    return full;
  } catch (err) {
    if (
      input.signal?.aborted ||
      !input.sessionController.isSessionCurrent(session) ||
      (err instanceof Error && err.name === 'AbortError')
    ) {
      return null;
    }
    throw err;
  }
}

export function resolveRequiredDetailTargets(input: {
  activeNav: NavSectionId;
  summary: WorkspaceSummary | null;
  selectedFileId: string | null;
  selectedIdmlFileId: string;
  selectedArticleId: string | null;
  designerSelection: DesignerWorkspaceSelection | null;
}): { articleIds: string[]; idmlFileIds: string[] } {
  const { activeNav, summary, selectedFileId, selectedIdmlFileId, selectedArticleId, designerSelection } = input;
  if (!summary) return { articleIds: [], idmlFileIds: [] };

  const idmlReportIds = Object.keys(summary.idmlReports);
  const articleIdSet = new Set(summary.articles.map((article) => article.articleId));
  const idmlSet = new Set(idmlReportIds);
  const activePlan = summary.issuePlans[0] ?? null;

  const uniqueValid = (candidates: Array<string | null | undefined>, allowed: ReadonlySet<string>): string[] => {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const id of candidates) {
      if (!id || seen.has(id) || !allowed.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
    return result;
  };

  switch (activeNav) {
    case 'dergi-arsivi': {
      const targetIdmlId =
        (selectedFileId && idmlSet.has(selectedFileId) ? selectedFileId : null) ??
        (selectedIdmlFileId && idmlSet.has(selectedIdmlFileId) ? selectedIdmlFileId : null) ??
        idmlReportIds[0] ??
        null;
      return {
        articleIds: [],
        idmlFileIds: targetIdmlId ? [targetIdmlId] : [],
      };
    }
    case 'icerik-kutuphanesi': {
      const targetArticleId =
        (selectedArticleId && articleIdSet.has(selectedArticleId) ? selectedArticleId : null) ??
        summary.articles[0]?.articleId ??
        null;
      return {
        articleIds: targetArticleId ? [targetArticleId] : [],
        idmlFileIds: [],
      };
    }
    case 'sayi-planlayici': {
      const planIdmlIds = (activePlan?.articles ?? []).map((item) => item.targetIssueFileId);
      return {
        articleIds: [],
        idmlFileIds: uniqueValid([...planIdmlIds, selectedIdmlFileId], idmlSet),
      };
    }
    case 'mizanpaj-calisma-alani': {
      const targetIdmlId =
        (designerSelection?.fileId && idmlSet.has(designerSelection.fileId) ? designerSelection.fileId : null) ??
        (selectedIdmlFileId && idmlSet.has(selectedIdmlFileId) ? selectedIdmlFileId : null) ??
        idmlReportIds[0] ??
        null;
      const planArticleIds = (activePlan?.articles ?? []).map((item) => item.articleId);
      return {
        articleIds: uniqueValid([designerSelection?.articleId, selectedArticleId, ...planArticleIds], articleIdSet),
        idmlFileIds: targetIdmlId ? [targetIdmlId] : [],
      };
    }
    case 'kalite-kontrol': {
      const reportsWithFindings = idmlReportIds.filter(
        (fileId) => (summary.idmlReports[fileId]?.findings.length ?? 0) > 0
      );
      return {
        articleIds: [],
        idmlFileIds: reportsWithFindings,
      };
    }
    default:
      return { articleIds: [], idmlFileIds: [] };
  }
}

export function resolveSafeDesignerSelection(
  snapshot:
    | WorkspaceSnapshot
    | {
        files: readonly UploadedFileRecord[];
        idmlReports: Record<string, IdmlInspectionReport>;
        articles: ReadonlyArray<Pick<StructuredArticle, 'articleId'>>;
      }
    | null,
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
  snapshot: Pick<WorkspaceSummary, 'files' | 'idmlReports' | 'articles'> | WorkspaceSnapshot,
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

export interface WorkspaceSessionToken {
  readonly sessionId: number;
  readonly projectId: string;
}

export interface WorkspaceOperationHandle {
  readonly operationId: number;
  readonly session: WorkspaceSessionToken;
  readonly isCurrent: () => boolean;
  readonly finish: () => void;
}

export interface WorkspaceRefreshHandle {
  readonly refreshId: number;
  readonly session: WorkspaceSessionToken;
  readonly isCurrent: () => boolean;
  readonly finish: () => void;
}

export interface WorkspaceSessionController {
  readonly getCurrentSession: () => WorkspaceSessionToken;
  readonly isSessionCurrent: (session: WorkspaceSessionToken) => boolean;
  readonly isBusy: () => boolean;
  readonly activateProject: (projectId: string) => WorkspaceSessionToken;
  readonly beginOperation: (options?: {
    trackBusy?: boolean;
    session?: WorkspaceSessionToken;
  }) => WorkspaceOperationHandle;
  readonly beginSnapshotRefresh: (
    projectId: string,
    options?: {
      trackBusy?: boolean;
      boundSession?: WorkspaceSessionToken;
    }
  ) => WorkspaceRefreshHandle | null;
}

export function createWorkspaceSessionController(
  initialProjectId = '',
  onBusyChange?: (isBusy: boolean) => void
): WorkspaceSessionController {
  let currentSession: WorkspaceSessionToken = {
    sessionId: 1,
    projectId: initialProjectId,
  };
  let nextOperationId = 0;
  let latestRefreshId = 0;
  const activeBusyOps = new Set<number>();

  const notifyBusy = () => {
    onBusyChange?.(activeBusyOps.size > 0);
  };

  const isSessionCurrent = (session: WorkspaceSessionToken): boolean =>
    session.sessionId === currentSession.sessionId &&
    session.projectId === currentSession.projectId;

  const activateProject = (projectId: string): WorkspaceSessionToken => {
    const wasBusy = activeBusyOps.size > 0;
    currentSession = {
      sessionId: currentSession.sessionId + 1,
      projectId,
    };
    activeBusyOps.clear();
    if (wasBusy) {
      notifyBusy();
    }
    return currentSession;
  };

  const beginOperation = (options?: {
    trackBusy?: boolean;
    session?: WorkspaceSessionToken;
  }): WorkspaceOperationHandle => {
    const session = options?.session ?? currentSession;
    const trackBusy = options?.trackBusy ?? false;
    const operationId = ++nextOperationId;
    let finished = false;

    if (trackBusy && isSessionCurrent(session)) {
      activeBusyOps.add(operationId);
      notifyBusy();
    }

    return {
      operationId,
      session,
      isCurrent: () => isSessionCurrent(session),
      finish: () => {
        if (finished) return;
        finished = true;
        if (!trackBusy) return;
        if (activeBusyOps.delete(operationId) && isSessionCurrent(session)) {
          notifyBusy();
        }
      },
    };
  };

  const beginSnapshotRefresh = (
    projectId: string,
    options?: {
      trackBusy?: boolean;
      boundSession?: WorkspaceSessionToken;
    }
  ): WorkspaceRefreshHandle | null => {
    const session = options?.boundSession ?? currentSession;
    if (!isSessionCurrent(session) || session.projectId !== projectId) {
      return null;
    }
    const refreshId = ++nextOperationId;
    latestRefreshId = refreshId;
    const trackBusy = options?.trackBusy ?? Boolean(projectId);
    let finished = false;

    if (trackBusy) {
      activeBusyOps.add(refreshId);
      notifyBusy();
    }

    return {
      refreshId,
      session,
      isCurrent: () => isSessionCurrent(session) && latestRefreshId === refreshId,
      finish: () => {
        if (finished) return;
        finished = true;
        if (!trackBusy) return;
        if (activeBusyOps.delete(refreshId) && isSessionCurrent(session)) {
          notifyBusy();
        }
      },
    };
  };

  return {
    getCurrentSession: () => currentSession,
    isSessionCurrent,
    isBusy: () => activeBusyOps.size > 0,
    activateProject,
    beginOperation,
    beginSnapshotRefresh,
  };
}

function readStoredProjectId(): string {
  try {
    return window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function workspaceSnapshotForProject<
  T extends { project: { projectId: string } } = WorkspaceSnapshot,
>(snapshot: T | null, projectId: string): T | null {
  return snapshot?.project.projectId === projectId ? snapshot : null;
}

export function useFolioWeaveWorkbench(apiClient: typeof api = api) {
  const [activeNav, setActiveNav] = useState<NavSectionId>('kontrol-merkezi');
  const [hasUnsavedIssuePlanChanges, setHasUnsavedIssuePlanChanges] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(readStoredProjectId);
  const [summary, setSummary] = useState<WorkspaceSummary | null>(null);
  const activeSummary = workspaceSnapshotForProject(summary, selectedProjectId);
  const [articleDetailCache, setArticleDetailCache] = useState<Record<string, StructuredArticle>>({});
  const [idmlReportDetailCache, setIdmlReportDetailCache] = useState<Record<string, IdmlInspectionReport>>({});
  const idmlReportDetailCacheRef = useRef<Record<string, IdmlInspectionReport>>(idmlReportDetailCache);
  idmlReportDetailCacheRef.current = idmlReportDetailCache;
  const [isArticleDetailLoading, setIsArticleDetailLoading] = useState<boolean>(false);
  const [isIdmlDetailLoading, setIsIdmlDetailLoading] = useState<boolean>(false);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [selectedIdmlFileId, setSelectedIdmlFileId] = useState<string>('');
  const [selectedPdfFileId, setSelectedPdfFileId] = useState<string>('');
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [designerSelection, setDesignerSelection] = useState<DesignerWorkspaceSelection | null>(null);
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});

  // UI states
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);
  const sessionControllerRef = useRef<WorkspaceSessionController | null>(null);
  const snapshotRequestRef = useRef<AbortController | null>(null);
  if (sessionControllerRef.current === null) {
    sessionControllerRef.current = createWorkspaceSessionController(selectedProjectId, setIsBusy);
  }
  const sessionController = sessionControllerRef.current;
  const projectAbortControllerRef = useRef<AbortController>(new AbortController());

  useEffect(() => {
    return () => {
      projectAbortControllerRef.current.abort();
    };
  }, []);

  const loadedIdmlReports = useMemo(() => {
    if (!activeSummary) return {} as Record<string, IdmlInspectionReport>;
    const result: Record<string, IdmlInspectionReport> = {};
    for (const [fileId, reportSummary] of Object.entries(activeSummary.idmlReports)) {
      const key = makeDetailCacheKey(activeSummary.project.projectId, fileId, reportSummary.sha256);
      const cached = idmlReportDetailCache[key];
      if (cached) result[fileId] = cached;
    }
    return result;
  }, [activeSummary, idmlReportDetailCache]);

  const loadedArticles = useMemo(() => {
    if (!activeSummary) return [] as StructuredArticle[];
    const result: StructuredArticle[] = [];
    for (const articleSummary of activeSummary.articles) {
      const key = makeDetailCacheKey(
        activeSummary.project.projectId,
        articleSummary.articleId,
        articleSummary.sourceSha256
      );
      const cached = articleDetailCache[key];
      if (cached) result.push(cached);
    }
    return result;
  }, [activeSummary, articleDetailCache]);

  const hydratedIdmlReports = useMemo(() => {
    if (!activeSummary) return {} as Record<string, IdmlInspectionReport | IdmlInspectionReportSummary>;
    return {
      ...activeSummary.idmlReports,
      ...loadedIdmlReports,
    };
  }, [activeSummary, loadedIdmlReports]);

  const hydratedArticles = useMemo(() => {
    if (!activeSummary) return [] as Array<StructuredArticle | ArticleSummary>;
    return activeSummary.articles.map((articleSummary) => {
      const key = makeDetailCacheKey(
        activeSummary.project.projectId,
        articleSummary.articleId,
        articleSummary.sourceSha256
      );
      return articleDetailCache[key] ?? articleSummary;
    });
  }, [activeSummary, articleDetailCache]);

  const selectedArticleDetail = useMemo(() => {
    if (!activeSummary) return null;
    const targetId = selectedArticleId ?? activeSummary.articles[0]?.articleId ?? null;
    if (!targetId) return null;
    const articleSummary = activeSummary.articles.find((article) => article.articleId === targetId);
    if (!articleSummary) return null;
    const key = makeDetailCacheKey(
      activeSummary.project.projectId,
      articleSummary.articleId,
      articleSummary.sourceSha256
    );
    return articleDetailCache[key] ?? null;
  }, [activeSummary, articleDetailCache, selectedArticleId]);

  // New project form state
  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newPubTitle, setNewPubTitle] = useState('');
  const [newIssn, setNewIssn] = useState('');

  const requestNavigation = useCallback(
    (destination: NavSectionId): boolean => {
      const outcome = evaluateNavigationRequest({
        activeNav,
        destination,
        hasUnsavedIssuePlanChanges,
      });
      if (!outcome.allowed) {
        setStatusBanner({ type: 'info', text: outcome.blockedMessage });
        return false;
      }
      setStatusBanner(null);
      setActiveNav(outcome.nextNav);
      return true;
    },
    [activeNav, hasUnsavedIssuePlanChanges]
  );

  const resetProjectSelectionState = useCallback(() => {
    const empty = createEmptyWorkspaceFileSelection();
    setSelectedFileId(empty.selectedFileId);
    setSelectedIdmlFileId(empty.selectedIdmlFileId);
    setSelectedPdfFileId(empty.selectedPdfFileId);
    setSelectedArticleId(null);
    setDesignerSelection(null);
  }, []);

  const selectArchiveFile = useCallback(
    (fileId: string) => {
      const files = activeSummary?.files ?? [];
      const target = files.find((file) => file.fileId === fileId);
      setSelectedFileId(fileId);
      if (target?.kind === 'idml') {
        setSelectedIdmlFileId(target.fileId);
      } else if (target?.kind === 'pdf') {
        setSelectedPdfFileId(target.fileId);
      }
    },
    [activeSummary]
  );

  const selectIdmlFile = useCallback((fileId: string) => {
    setSelectedIdmlFileId(fileId);
    if (fileId) {
      setSelectedFileId(fileId);
    }
  }, []);

  const selectPdfFile = useCallback((fileId: string) => {
    setSelectedPdfFileId(fileId);
    if (fileId) {
      setSelectedFileId(fileId);
    }
  }, []);

  const activateProjectSession = useCallback(
    (nextProjectId: string) => {
      snapshotRequestRef.current?.abort();
      snapshotRequestRef.current = null;
      projectAbortControllerRef.current.abort();
      projectAbortControllerRef.current = new AbortController();
      sessionController.activateProject(nextProjectId);
      setSummary(null);
      setAiProposals({});
      idmlReportDetailCacheRef.current = {};
      setArticleDetailCache({});
      setIdmlReportDetailCache({});
      resetProjectSelectionState();
      setSelectedProjectId(nextProjectId);
    },
    [resetProjectSelectionState, sessionController]
  );

  const selectProject = useCallback(
    (nextProjectId: string): boolean => {
      const outcome = evaluateProjectSwitch({
        activeNav,
        nextProjectId,
        hasUnsavedIssuePlanChanges,
      });
      if (!outcome.allowed) {
        setStatusBanner({ type: 'info', text: outcome.blockedMessage });
        return false;
      }
      if (outcome.nextProjectId !== selectedProjectId) {
        resetProjectSelectionState();
        setStatusBanner(null);
        activateProjectSession(outcome.nextProjectId);
      }
      return true;
    },
    [
      activateProjectSession,
      activeNav,
      hasUnsavedIssuePlanChanges,
      resetProjectSelectionState,
      selectedProjectId,
    ]
  );

  const openNewProjectPanel = useCallback(
    (mode: 'toggle' | 'open') => {
      if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
        requestNavigation('kontrol-merkezi');
        return;
      }
      requestNavigation('kontrol-merkezi');
      if (mode === 'toggle') {
        setShowNewProjectForm((v) => !v);
      } else {
        setShowNewProjectForm(true);
      }
    },
    [activeNav, hasUnsavedIssuePlanChanges, requestNavigation]
  );

  const refreshWorkspace = useCallback(
    async (projectId: string, boundSession?: WorkspaceSessionToken): Promise<boolean> => {
      const refresh = sessionController.beginSnapshotRefresh(projectId, {
        trackBusy: Boolean(projectId),
        boundSession,
      });
      if (!refresh) return false;

      snapshotRequestRef.current?.abort();
      const requestController = new AbortController();
      snapshotRequestRef.current = requestController;

      if (!projectId) {
        try {
          const [healthData, projList] = await Promise.all([
            apiClient.getHealth(requestController.signal),
            apiClient.listProjects(requestController.signal),
          ]);
          if (!refresh.isCurrent()) return false;
          setHealth(healthData);
          setProjects(projList.projects);
          setSummary(null);
          resetProjectSelectionState();
          let preferred: string | null = null;
          try {
            preferred = window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
          } catch {
            preferred = null;
          }
          const resolvedProjectId = resolvePreferredProjectId(
            projList.projects,
            sessionController.getCurrentSession().projectId,
            preferred
          );
          if (resolvedProjectId !== sessionController.getCurrentSession().projectId) {
            activateProjectSession(resolvedProjectId);
          }
          return true;
        } catch (err) {
          if (!refresh.isCurrent() || requestController.signal.aborted) return false;
          setStatusBanner({ type: 'error', text: (err as Error).message });
          return false;
        } finally {
          if (snapshotRequestRef.current === requestController) snapshotRequestRef.current = null;
          refresh.finish();
        }
      }

      try {
        const [healthData, projList] = await Promise.all([
          apiClient.getHealth(requestController.signal),
          apiClient.listProjects(requestController.signal),
        ]);
        if (!refresh.isCurrent()) return false;
        setHealth(healthData);
        setProjects(projList.projects);
        if (!projList.projects.some((project) => project.projectId === projectId)) {
          setSummary(null);
          resetProjectSelectionState();
          activateProjectSession(projList.projects[0]?.projectId ?? '');
          return false;
        }
        const nextSummary = await apiClient.getProjectSummary(projectId, requestController.signal);
        if (!refresh.isCurrent()) return false;
        const allowedArticleKeys = new Set(
          nextSummary.articles.map((article) =>
            makeDetailCacheKey(nextSummary.project.projectId, article.articleId, article.sourceSha256)
          )
        );
        const allowedIdmlKeys = new Set(
          Object.values(nextSummary.idmlReports).map((report) =>
            makeDetailCacheKey(nextSummary.project.projectId, report.fileId, report.sha256)
          )
        );
        setArticleDetailCache((prev) =>
          pruneDetailCacheForProject(
            prev,
            nextSummary.project.projectId,
            MAX_CACHED_ARTICLE_DETAILS,
            allowedArticleKeys
          )
        );
        setIdmlReportDetailCache((prev) => {
          const pruned = pruneDetailCacheForProject(
            prev,
            nextSummary.project.projectId,
            MAX_CACHED_IDML_REPORT_DETAILS,
            allowedIdmlKeys
          );
          idmlReportDetailCacheRef.current = pruned;
          return pruned;
        });
        setSummary(nextSummary);
        setSelectedFileId((current) =>
          reconcileWorkspaceFileSelection(nextSummary.files, {
            selectedFileId: current,
            selectedIdmlFileId: '',
            selectedPdfFileId: '',
          }).selectedFileId
        );
        setSelectedIdmlFileId((current) =>
          reconcileWorkspaceFileSelection(nextSummary.files, {
            selectedFileId: null,
            selectedIdmlFileId: current,
            selectedPdfFileId: '',
          }).selectedIdmlFileId
        );
        setSelectedPdfFileId((current) =>
          reconcileWorkspaceFileSelection(nextSummary.files, {
            selectedFileId: null,
            selectedIdmlFileId: '',
            selectedPdfFileId: current,
          }).selectedPdfFileId
        );
        setSelectedArticleId((current) =>
          current && nextSummary.articles.some((article) => article.articleId === current)
            ? current
            : (nextSummary.articles[0]?.articleId ?? null)
        );
        setDesignerSelection((current) => {
          if (!current) return null;
          const fileExists = nextSummary.files.some(
            (file) => file.fileId === current.fileId && file.kind === 'idml'
          );
          if (!fileExists) return null;
          const reportSummary = nextSummary.idmlReports[current.fileId];
          if (!reportSummary) return null;
          const cachedReport =
            idmlReportDetailCacheRef.current[
              makeDetailCacheKey(nextSummary.project.projectId, current.fileId, reportSummary.sha256)
            ];
          if (cachedReport) {
            return resolveSafeDesignerSelection(
              {
                files: nextSummary.files,
                idmlReports: { [current.fileId]: cachedReport },
                articles: nextSummary.articles,
              },
              current
            );
          }
          const articleValid =
            !current.articleId ||
            nextSummary.articles.some((article) => article.articleId === current.articleId);
          return articleValid
            ? current
            : {
                ...current,
                articleId: undefined,
              };
        });
        return true;
      } catch (err) {
        if (!refresh.isCurrent() || requestController.signal.aborted) return false;
        setStatusBanner({
          type: 'error',
          text: (err as Error).message,
        });
        return false;
      } finally {
        if (snapshotRequestRef.current === requestController) snapshotRequestRef.current = null;
        refresh.finish();
      }
    },
    [activateProjectSession, apiClient, resetProjectSelectionState, sessionController]
  );

  useEffect(() => {
    void refreshWorkspace(selectedProjectId);
  }, [refreshWorkspace, selectedProjectId]);

  // Lazy-load full article and IDML inspection details on demand with (projectId, id, sha256) cache reuse
  useEffect(() => {
    if (!activeSummary) {
      setIsArticleDetailLoading(false);
      setIsIdmlDetailLoading(false);
      return;
    }

    const projectId = activeSummary.project.projectId;
    const session = sessionController.getCurrentSession();
    const targets = resolveRequiredDetailTargets({
      activeNav,
      summary: activeSummary,
      selectedFileId,
      selectedIdmlFileId,
      selectedArticleId,
      designerSelection,
    });

    const missingArticles = targets.articleIds
      .map((articleId) => activeSummary.articles.find((article) => article.articleId === articleId))
      .filter((article): article is ArticleSummary => {
        if (!article) return false;
        const key = makeDetailCacheKey(projectId, article.articleId, article.sourceSha256);
        return !articleDetailCache[key];
      });

    const missingIdmlReports = targets.idmlFileIds
      .map((fileId) => activeSummary.idmlReports[fileId])
      .filter((report): report is IdmlInspectionReportSummary => {
        if (!report) return false;
        const key = makeDetailCacheKey(projectId, report.fileId, report.sha256);
        return !idmlReportDetailCache[key];
      });

    if (missingArticles.length === 0 && missingIdmlReports.length === 0) {
      setIsArticleDetailLoading(false);
      setIsIdmlDetailLoading(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const isAbortError = (err: unknown): boolean =>
      cancelled ||
      controller.signal.aborted ||
      (err instanceof Error && err.name === 'AbortError');

    if (missingArticles.length > 0) {
      setIsArticleDetailLoading(true);
      void Promise.all(
        missingArticles.map(async (articleSummary) => {
          const full = await apiClient.getProjectArticle(
            projectId,
            articleSummary.articleId,
            controller.signal
          );
          return {
            key: makeDetailCacheKey(projectId, full.articleId, full.sourceSha256),
            article: full,
          };
        })
      )
        .then((fetched) => {
          if (cancelled || controller.signal.aborted || !sessionController.isSessionCurrent(session)) return;
          setArticleDetailCache((prev) => {
            let next = prev;
            for (const entry of fetched) {
              next = upsertBoundedDetailCache(
                next,
                entry.key,
                entry.article,
                projectId,
                MAX_CACHED_ARTICLE_DETAILS
              );
            }
            return next;
          });
        })
        .catch((err) => {
          if (isAbortError(err) || !sessionController.isSessionCurrent(session)) return;
          setStatusBanner({ type: 'error', text: (err as Error).message });
        })
        .finally(() => {
          if (!cancelled && sessionController.isSessionCurrent(session)) {
            setIsArticleDetailLoading(false);
          }
        });
    } else {
      setIsArticleDetailLoading(false);
    }

    if (missingIdmlReports.length > 0) {
      setIsIdmlDetailLoading(true);
      void Promise.all(
        missingIdmlReports.map(async (reportSummary) => {
          const full = await apiClient.getProjectIdmlReport(
            projectId,
            reportSummary.fileId,
            controller.signal
          );
          return {
            key: makeDetailCacheKey(projectId, full.fileId, full.sha256),
            report: full,
          };
        })
      )
        .then((fetched) => {
          if (cancelled || controller.signal.aborted || !sessionController.isSessionCurrent(session)) return;
          setIdmlReportDetailCache((prev) => {
            let next = prev;
            for (const entry of fetched) {
              next = upsertBoundedDetailCache(
                next,
                entry.key,
                entry.report,
                projectId,
                MAX_CACHED_IDML_REPORT_DETAILS
              );
            }
            idmlReportDetailCacheRef.current = next;
            return next;
          });
        })
        .catch((err) => {
          if (isAbortError(err) || !sessionController.isSessionCurrent(session)) return;
          setStatusBanner({ type: 'error', text: (err as Error).message });
        })
        .finally(() => {
          if (!cancelled && sessionController.isSessionCurrent(session)) {
            setIsIdmlDetailLoading(false);
          }
        });
    } else {
      setIsIdmlDetailLoading(false);
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    activeNav,
    activeSummary,
    apiClient,
    articleDetailCache,
    designerSelection,
    idmlReportDetailCache,
    selectedArticleId,
    selectedFileId,
    selectedIdmlFileId,
    sessionController,
  ]);

  useEffect(() => {
    if (!selectedProjectId) return;
    try {
      window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, selectedProjectId);
    } catch {
      // The application remains usable when browser storage is unavailable.
    }
  }, [selectedProjectId]);

  const applyIngestedFileResult = useCallback(
    async (
      op: WorkspaceOperationHandle,
      res: {
        file: UploadedFileRecord;
        article?: StructuredArticle;
        idmlReport?: IdmlInspectionReport;
      },
      banner: StatusBannerState
    ) => {
      if (!op.isCurrent()) return;
      if (res.article) {
        const key = makeDetailCacheKey(
          op.session.projectId,
          res.article.articleId,
          res.article.sourceSha256
        );
        const article = res.article;
        setArticleDetailCache((prev) =>
          upsertBoundedDetailCache(
            prev,
            key,
            article,
            op.session.projectId,
            MAX_CACHED_ARTICLE_DETAILS
          )
        );
      }
      if (res.idmlReport) {
        const key = makeDetailCacheKey(
          op.session.projectId,
          res.idmlReport.fileId,
          res.idmlReport.sha256
        );
        const report = res.idmlReport;
        setIdmlReportDetailCache((prev) => {
          const next = upsertBoundedDetailCache(
            prev,
            key,
            report,
            op.session.projectId,
            MAX_CACHED_IDML_REPORT_DETAILS
          );
          idmlReportDetailCacheRef.current = next;
          return next;
        });
      }
      const refreshed = await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent() || !refreshed) return;
      setSelectedFileId(res.file.fileId);
      if (res.file.kind === 'idml') {
        setSelectedIdmlFileId(res.file.fileId);
      } else if (res.file.kind === 'pdf') {
        setSelectedPdfFileId(res.file.fileId);
      }
      if (res.article) {
        setSelectedArticleId(res.article.articleId);
      }
      setStatusBanner(banner);
    },
    [refreshWorkspace]
  );

  const handleIngestedFileFailure = useCallback(
    async (op: WorkspaceOperationHandle, errorText: string) => {
      if (!op.isCurrent()) return;
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: errorText,
      });
    },
    [refreshWorkspace]
  );

  const handleUploadFile = async (file: File) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.uploadFile(op.session.projectId, file);
      await applyIngestedFileResult(op, res, {
        type: res.file.status === 'unsupported' ? 'info' : 'success',
        text: `"${res.file.originalName}" işlendi (${res.file.status}): ${res.file.statusMessage ?? ''}`,
      });
    } catch (err) {
      await handleIngestedFileFailure(op, `Dosya Reddedildi: ${(err as Error).message}`);
    } finally {
      op.finish();
    }
  };

  const handleLoadFixture = async (fixtureKey: string) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.loadSyntheticFixture(op.session.projectId, fixtureKey);
      await applyIngestedFileResult(op, res, {
        type: 'success',
        text: `Sentetik test fikstürü "${fixtureKey}" gerçek sunucu ayrıştırıcısından geçirildi (SHA-256: ${res.file.sha256.slice(0, 10)}…).`,
      });
    } catch (err) {
      await handleIngestedFileFailure(
        op,
        `Beklenen Güvenlik/Yapı Reddi (${fixtureKey}): ${(err as Error).message}`
      );
    } finally {
      op.finish();
    }
  };

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    if (!newProjName.trim() || !newPubTitle.trim()) {
      setStatusBanner({
        type: 'error',
        text: 'Yeni proje oluşturmak için Proje Adı ve Dergi/Yayın Adı alanları zorunludur.',
      });
      return;
    }
    const op = sessionController.beginOperation({ trackBusy: true });
    try {
      const res = await apiClient.createProject({
        name: newProjName,
        publicationTitle: newPubTitle,
        issnOrCode: newIssn,
      });
      if (!op.isCurrent()) return;
      setNewProjName('');
      setNewPubTitle('');
      setNewIssn('');
      setShowNewProjectForm(false);
      resetProjectSelectionState();
      activateProjectSession(res.project.projectId);
      setStatusBanner({
        type: 'success',
        text: `"${res.project.name}" oluşturuldu (Örnek veriden bağımsız temiz çalışma alanı).`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  const activeIssuePlan = activeSummary?.issuePlans[0] ?? null;

  const ensureIdmlReportDetail = useCallback(
    async (fileId: string): Promise<IdmlInspectionReport | null> => {
      if (!activeSummary) return null;
      const projectId = activeSummary.project.projectId;
      const reportSummary = activeSummary.idmlReports[fileId];
      if (!reportSummary) return null;
      return loadSessionSafeIdmlReportDetail({
        projectId,
        fileId,
        sha256: reportSummary.sha256,
        sessionController,
        signal: projectAbortControllerRef.current.signal,
        getCached: (key) => idmlReportDetailCacheRef.current[key],
        fetchReport: (pid, fid, sig) => apiClient.getProjectIdmlReport(pid, fid, sig),
        onLoaded: (key, full) => {
          setIdmlReportDetailCache((prev) => {
            const next = upsertBoundedDetailCache(
              prev,
              key,
              full,
              projectId,
              MAX_CACHED_IDML_REPORT_DETAILS
            );
            idmlReportDetailCacheRef.current = next;
            return next;
          });
        },
      });
    },
    [activeSummary, apiClient, sessionController]
  );

  const handleSaveIssuePlan = async (
    planId: string,
    payload: {
      expectedVersion: number;
      issueTitle: string;
      issueNumber: string;
      targetPageBudget: number;
      status: VersionedIssuePlan['status'];
      articles: IssuePlanArticleItem[];
      sectionConstraints?: VersionedIssuePlan['sectionConstraints'];
      reviewedTransition?: ReviewedSectionTransition;
    }
  ) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    try {
      const res = await apiClient.updateIssuePlan(planId, payload);
      if (op.isCurrent()) {
        setStatusBanner(null);
        await refreshWorkspace(op.session.projectId, op.session);
      }
      return { warnings: res.warnings, plan: res.plan, transitionRecord: res.transitionRecord };
    } finally {
      op.finish();
    }
  };

  const handlePreviewIssuePlanOptimization = (payload: IssuePlanOptimizePreviewPayload) =>
    apiClient.previewIssuePlanOptimization(selectedProjectId, payload);

  const handleComposeIssue = async (input: IssueCompositionRequest) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    try {
      const targetProjectId = op.session.projectId;
      if (!activeSummary || activeSummary.project.isSampleData) {
        throw new Error('Gerçek bir yayın projesi seçilmelidir; örnek proje salt okunurdur.');
      }
      const plan = activeIssuePlan;
      const layout = activeSummary.files.find(
        (file) => file.fileId === input.idmlSourceFileId && file.kind === 'idml'
      );
      if (
        !plan ||
        plan.projectId !== targetProjectId ||
        plan.planId !== input.planId ||
        plan.version !== input.planVersion ||
        input.projectId !== targetProjectId ||
        !layout ||
        layout.sha256 !== input.idmlSourceSha256
      ) {
        throw new Error('Proje, kaynak IDML veya sayı planı onaylanan tekliften sonra değişti.');
      }
      for (const item of input.articles) {
        const article = activeSummary.articles.find((candidate) => candidate.articleId === item.articleId);
        const docx = activeSummary.files.find(
          (file) => file.fileId === item.docxFileId && file.kind === 'docx'
        );
        if (
          !article ||
          !docx ||
          article.sourceFileId !== item.docxFileId ||
          article.sourceSha256 !== item.docxSha256 ||
          docx.sha256 !== item.docxSha256
        ) {
          throw new Error(`Makale ${item.articleId} kaynağı onaylanan tekliften sonra değişti.`);
        }
      }
      const result = await apiClient.composeIdml(input);
      if (op.isCurrent()) {
        await refreshWorkspace(targetProjectId, op.session);
      }
      return result;
    } finally {
      op.finish();
    }
  };

  const handleValidateOperation = async (payload: {
    fileId: string;
    operation: EditOperation;
  }) => {
    return apiClient.validateEditOperation(payload);
  };

  const openDesignerSelection = (target: DesignerWorkspaceSelection) => {
    if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
      setStatusBanner({
        type: 'info',
        text: DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE,
      });
      return;
    }
    const resolved = resolveSafeDesignerSelection(
      activeSummary
        ? {
            files: activeSummary.files,
            idmlReports: loadedIdmlReports,
            articles: activeSummary.articles,
          }
        : null,
      target
    );
    if (!resolved) return;

    setDesignerSelection(resolved);
    if (resolved.articleId) setSelectedArticleId(resolved.articleId);
    setSelectedFileId(resolved.fileId);
    setSelectedIdmlFileId(resolved.fileId);
    requestNavigation('mizanpaj-calisma-alani');
  };

  const handleRequestAISuggestion = async (articleId: string) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const { grant } = await apiClient.consentToAISuggestion({
        projectId: op.session.projectId,
        articleId,
      });
      if (!op.isCurrent()) return;
      const res = await apiClient.suggestArticleWithAI({
        projectId: op.session.projectId,
        articleId,
        grant,
      });
      if (!op.isCurrent()) return;
      setAiProposals((prev) => ({
        ...prev,
        [articleId]: res.proposal,
      }));
      setStatusBanner({
        type: 'success',
        text: `Gemini (${health?.aiProvider.configuredModel}) makale için mizanpaj arketipi önerisini üretti.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      if ((err as Error).message === 'AI_CONSENT_CANCELLED') {
        setStatusBanner({
          type: 'info',
          text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.',
        });
        return;
      }
      setStatusBanner({
        type: 'info',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  const runRenderJob = (adapterId: string, sourceFileId: string, idempotencyKey: string) =>
    apiClient.runRenderJob({
      adapterId,
      projectId: selectedProjectId,
      issuePlanId: activeIssuePlan?.planId ?? 'plan-demo-01',
      sourceFileId,
      idempotencyKey,
    });

  const generateProductionOutput = (layoutFileId: string, idempotencyKey: string) => {
    if (!activeIssuePlan) {
      return Promise.reject(new Error('Aktif sayı planı bulunamadı.'));
    }
    return apiClient.generateProductionOutput({
      projectId: selectedProjectId,
      planId: activeIssuePlan.planId,
      layoutFileId,
      idempotencyKey,
    });
  };

  const loadJobHistory = async (projectId: string) =>
    (await apiClient.listRenderJobs(projectId)).jobs;

  const handleExtractDesignDna = async (options?: { eraId?: string; eraLabel?: string }) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.extractDesignDna(op.session.projectId, options ?? {});
      if (!op.isCurrent()) return;
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'success',
        text: `Tasarım DNA'sı çıkarıldı (${res.designDna.rules.length} kural · ${res.designDna.archetypes.length} arketip · dönem: ${res.designDna.activeEraId}).`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  const handleReviewDesignDnaRule = async (
    ruleId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      await apiClient.reviewDesignDnaRule(op.session.projectId, ruleId, payload);
      if (!op.isCurrent()) return;
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'success',
        text:
          payload.decision === 'approved'
            ? `Tasarım kuralı (${ruleId}) onaylandı.`
            : `Tasarım kuralı (${ruleId}) reddedildi.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  const handleReviewDesignDnaArchetype = async (
    archetypeId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      await apiClient.reviewDesignDnaArchetype(op.session.projectId, archetypeId, payload);
      if (!op.isCurrent()) return;
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'success',
        text:
          payload.decision === 'approved'
            ? `Mizanpaj arketipi (${archetypeId}) onaylandı.`
            : `Mizanpaj arketipi (${archetypeId}) reddedildi.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  const handleRecordDesignDnaOverride = async (payload: {
    articleId?: string;
    targetDesignEraId: string;
    selectedDesignEraId: string;
    selectedArchetypeId: string;
    actorId: string;
    reason: string;
    overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
    expectedStateVersion: number;
  }) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.recordDesignDnaOverride(op.session.projectId, payload);
      if (!op.isCurrent()) return res;
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return res;
      setStatusBanner({
        type: 'success',
        text: `Editoryal değişiklik kaydı oluşturuldu (#${res.trace.auditSha256.slice(0, 10)} · zincir: ${res.chainVerification.valid ? 'doğrulandı' : 'hatalı'}).`,
      });
      return res;
    } catch (err) {
      if (op.isCurrent()) {
        setStatusBanner({
          type: 'error',
          text: (err as Error).message,
        });
      }
      throw err;
    } finally {
      op.finish();
    }
  };

  return {
    activeNav,
    hasUnsavedIssuePlanChanges,
    setHasUnsavedIssuePlanChanges,
    health,
    projects,
    selectedProjectId,
    snapshot: activeSummary,
    summary: activeSummary,
    loadedIdmlReports,
    hydratedIdmlReports,
    loadedArticles,
    hydratedArticles,
    selectedArticleDetail,
    isArticleDetailLoading,
    isIdmlDetailLoading,
    ensureIdmlReportDetail,
    selectedFileId,
    setSelectedFileId,
    selectArchiveFile,
    selectedIdmlFileId,
    setSelectedIdmlFileId: selectIdmlFile,
    selectedPdfFileId,
    setSelectedPdfFileId: selectPdfFile,
    selectedArticleId,
    setSelectedArticleId,
    designerSelection,
    setDesignerSelection,
    aiProposals,
    isBusy,
    statusBanner,
    clearStatusBanner: () => setStatusBanner(null),
    showNewProjectForm,
    setShowNewProjectForm,
    newProjName,
    setNewProjName,
    newPubTitle,
    setNewPubTitle,
    newIssn,
    setNewIssn,
    activeIssuePlan,
    requestNavigation,
    selectProject,
    openNewProjectPanel,
    handleUploadFile,
    handleLoadFixture,
    handleCreateProject,
    handleSaveIssuePlan,
    handlePreviewIssuePlanOptimization,
    handleComposeIssue,
    handleValidateOperation,
    openDesignerSelection,
    handleRequestAISuggestion,
    runRenderJob,
    generateProductionOutput,
    loadJobHistory,
    handleExtractDesignDna,
    handleReviewDesignDnaRule,
    handleReviewDesignDnaArchetype,
    handleRecordDesignDnaOverride,
  };
}
