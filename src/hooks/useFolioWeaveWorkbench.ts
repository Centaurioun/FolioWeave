import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  AIArticleProposal,
  AISuggestionJob,
  AISuggestionJobMode,
  DesignProfile,
  EditOperation,
  IssueCompositionRequest,
  IssuePlanArticleItem,
  ProjectRecord,
  ReviewedSectionTransition,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  api,
  type HealthResponse,
  type IssuePlanOptimizePreviewPayload,
  type ProjectDesignDnaSummaryDto,
  type WorkspaceSnapshot,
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

export function workspaceSnapshotForProject(
  snapshot: WorkspaceSnapshot | null,
  projectId: string
): WorkspaceSnapshot | null {
  return snapshot?.project.projectId === projectId ? snapshot : null;
}

export interface ViewedDesignDnaState {
  projectId: string;
  eraId: string;
  designProfile: DesignProfile;
  designDna: ProjectDesignDnaSummaryDto | null;
}

export function resolveViewedDesignDna(params: {
  snapshot: WorkspaceSnapshot | null;
  selectedProjectId: string;
  selectedDesignEraId: string;
  viewedState: ViewedDesignDnaState | null;
}): {
  effectiveEraId: string;
  designProfile: DesignProfile | null;
  designDna: ProjectDesignDnaSummaryDto | undefined;
  matchesSelectedEra: boolean;
} {
  const { snapshot } = params;
  if (!snapshot) {
    return {
      effectiveEraId: params.selectedDesignEraId.trim() || 'era-2026-default',
      designProfile: null,
      designDna: undefined,
      matchesSelectedEra: false,
    };
  }
  const snapshotEraId = snapshot.designDna?.activeEraId ?? 'era-2026-default';
  const effectiveEraId = params.selectedDesignEraId.trim() || snapshotEraId;
  if (
    params.viewedState &&
    params.viewedState.projectId === params.selectedProjectId &&
    params.viewedState.eraId === effectiveEraId
  ) {
    return {
      effectiveEraId,
      designProfile: params.viewedState.designProfile,
      designDna: params.viewedState.designDna ?? snapshot.designDna,
      matchesSelectedEra:
        !params.viewedState.designDna ||
        params.viewedState.designDna.activeEraId === effectiveEraId,
    };
  }
  return {
    effectiveEraId,
    designProfile: snapshot.designProfile,
    designDna: snapshot.designDna,
    matchesSelectedEra: !snapshot.designDna || snapshot.designDna.activeEraId === effectiveEraId,
  };
}

export function validateNewDesignEraInput(input: {
  eraId: string;
  eraLabel: string;
}):
  | { valid: true; eraId: string; eraLabel: string }
  | { valid: false; error: string } {
  const eraId = input.eraId.trim();
  const eraLabel = input.eraLabel.trim();
  if (!eraId) {
    return { valid: false, error: 'Lütfen geçerli bir dönem kimliği (eraId) girin.' };
  }
  if (eraId.length > 80) {
    return { valid: false, error: 'Dönem kimliği en fazla 80 karakter olabilir.' };
  }
  if (!eraLabel) {
    return { valid: false, error: 'Lütfen dönem için açıklayıcı bir etiket girin.' };
  }
  if (eraLabel.length > 120) {
    return { valid: false, error: 'Dönem etiketi en fazla 120 karakter olabilir.' };
  }
  return { valid: true, eraId, eraLabel };
}

export function useFolioWeaveWorkbench(apiClient: typeof api = api) {
  const [activeNav, setActiveNav] = useState<NavSectionId>('kontrol-merkezi');
  const [hasUnsavedIssuePlanChanges, setHasUnsavedIssuePlanChanges] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(readStoredProjectId);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const activeSnapshot = workspaceSnapshotForProject(snapshot, selectedProjectId);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [selectedIdmlFileId, setSelectedIdmlFileId] = useState<string>('');
  const [selectedPdfFileId, setSelectedPdfFileId] = useState<string>('');
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [designerSelection, setDesignerSelection] = useState<DesignerWorkspaceSelection | null>(null);
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});
  const [aiJobsByArticleId, setAiJobsByArticleId] = useState<Record<string, AISuggestionJob>>({});
  const [selectedDesignEraId, setSelectedDesignEraId] = useState<string>('');
  const [viewedDesignDnaState, setViewedDesignDnaState] = useState<ViewedDesignDnaState | null>(null);
  const [isLoadingDesignEra, setIsLoadingDesignEra] = useState<boolean>(false);
  const [designEraError, setDesignEraError] = useState<string | null>(null);
  const [designDnaActionError, setDesignDnaActionError] = useState<string | null>(null);

  // UI states
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);
  const sessionControllerRef = useRef<WorkspaceSessionController | null>(null);
  const snapshotRequestRef = useRef<AbortController | null>(null);
  const aiJobPollersRef = useRef<Map<string, { controller: AbortController; timerId: ReturnType<typeof setTimeout> | null; jobId?: string; projectId: string }>>(new Map());
  const designDnaRequestRef = useRef<AbortController | null>(null);
  const designDnaRequestSeqRef = useRef<number>(0);
  const selectedDesignEraIdRef = useRef<string>('');
  if (sessionControllerRef.current === null) {
    sessionControllerRef.current = createWorkspaceSessionController(selectedProjectId, setIsBusy);
  }
  const sessionController = sessionControllerRef.current;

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
    designDnaRequestRef.current?.abort();
    designDnaRequestRef.current = null;
    designDnaRequestSeqRef.current += 1;
    selectedDesignEraIdRef.current = '';
    setSelectedDesignEraId('');
    setViewedDesignDnaState(null);
    setIsLoadingDesignEra(false);
    setDesignEraError(null);
    setDesignDnaActionError(null);
  }, []);

  const selectArchiveFile = useCallback(
    (fileId: string) => {
      const files = activeSnapshot?.files ?? [];
      const target = files.find((file) => file.fileId === fileId);
      setSelectedFileId(fileId);
      if (target?.kind === 'idml') {
        setSelectedIdmlFileId(target.fileId);
      } else if (target?.kind === 'pdf') {
        setSelectedPdfFileId(target.fileId);
      }
    },
    [activeSnapshot]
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

  const abortAiJobPoller = useCallback((articleId: string, cancelOnServer: boolean) => {
    const entry = aiJobPollersRef.current.get(articleId);
    if (!entry) return;
    aiJobPollersRef.current.delete(articleId);
    if (entry.timerId !== null) {
      clearTimeout(entry.timerId);
    }
    entry.controller.abort();
    if (cancelOnServer && entry.jobId) {
      void apiClient.cancelAISuggestionJob(entry.jobId, entry.projectId).catch(() => undefined);
    }
  }, [apiClient]);

  const abortAllAiJobPollers = useCallback((cancelOnServer: boolean) => {
    for (const articleId of Array.from(aiJobPollersRef.current.keys())) {
      abortAiJobPoller(articleId, cancelOnServer);
    }
  }, [abortAiJobPoller]);

  useEffect(() => () => {
    abortAllAiJobPollers(true);
  }, [abortAllAiJobPollers]);

  const activateProjectSession = useCallback(
    (nextProjectId: string) => {
      snapshotRequestRef.current?.abort();
      snapshotRequestRef.current = null;
      abortAllAiJobPollers(true);
      sessionController.activateProject(nextProjectId);
      setSnapshot(null);
      setAiProposals({});
      setAiJobsByArticleId({});
      resetProjectSelectionState();
      setSelectedProjectId(nextProjectId);
    },
    [abortAllAiJobPollers, resetProjectSelectionState, sessionController]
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
          setSnapshot(null);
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
          setSnapshot(null);
          resetProjectSelectionState();
          activateProjectSession(projList.projects[0]?.projectId ?? '');
          return false;
        }
        const snap = await apiClient.getProjectSnapshot(projectId, requestController.signal);
        if (!refresh.isCurrent()) return false;
        setSnapshot(snap);
        setSelectedFileId((current) =>
          reconcileWorkspaceFileSelection(snap.files, {
            selectedFileId: current,
            selectedIdmlFileId: '',
            selectedPdfFileId: '',
          }).selectedFileId
        );
        setSelectedIdmlFileId((current) =>
          reconcileWorkspaceFileSelection(snap.files, {
            selectedFileId: null,
            selectedIdmlFileId: current,
            selectedPdfFileId: '',
          }).selectedIdmlFileId
        );
        setSelectedPdfFileId((current) =>
          reconcileWorkspaceFileSelection(snap.files, {
            selectedFileId: null,
            selectedIdmlFileId: '',
            selectedPdfFileId: current,
          }).selectedPdfFileId
        );
        setSelectedArticleId((current) =>
          current && snap.articles.some((article) => article.articleId === current)
            ? current
            : (snap.articles[0]?.articleId ?? null)
        );
        setDesignerSelection((current) =>
          current ? resolveSafeDesignerSelection(snap, current) : null
        );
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
      res: { file: UploadedFileRecord; article?: { articleId: string } },
      banner: StatusBannerState
    ) => {
      if (!op.isCurrent()) return;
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

  const activeIssuePlan = activeSnapshot?.issuePlans[0] ?? null;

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
      if (!activeSnapshot || activeSnapshot.project.isSampleData) {
        throw new Error('Gerçek bir yayın projesi seçilmelidir; örnek proje salt okunurdur.');
      }
      const plan = activeIssuePlan;
      const layout = activeSnapshot.files.find(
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
        const article = activeSnapshot.articles.find((candidate) => candidate.articleId === item.articleId);
        const docx = activeSnapshot.files.find(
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
    const resolved = resolveSafeDesignerSelection(activeSnapshot, target);
    if (!resolved) return;

    setDesignerSelection(resolved);
    if (resolved.articleId) setSelectedArticleId(resolved.articleId);
    setSelectedFileId(resolved.fileId);
    setSelectedIdmlFileId(resolved.fileId);
    requestNavigation('mizanpaj-calisma-alani');
  };

  const applyCompletedAISuggestionJob = useCallback(
    (articleId: string, job: AISuggestionJob) => {
      setAiJobsByArticleId((prev) => ({ ...prev, [articleId]: job }));
      if (job.proposal) {
        setAiProposals((prev) => ({
          ...prev,
          [articleId]: job.proposal!,
        }));
      }
      if (job.state === 'completed') {
        const isNoMatch = job.proposal?.matchStatus === 'no-match' || (job.proposal?.recommendedArchetypeIds.length ?? 0) === 0;
        setStatusBanner({
          type: isNoMatch ? 'info' : 'success',
          text: isNoMatch
            ? `Gemini (${health?.aiProvider.configuredModel ?? 'yapay zekâ'}) güvenilir bir arketip eşleşmesi bulamadı; tasarımcı incelemesi gerekir.`
            : `Gemini (${health?.aiProvider.configuredModel ?? 'yapay zekâ'}) makale için mizanpaj arketipi önerisini üretti.`,
        });
      } else if (job.state === 'completed-fallback') {
        setStatusBanner({
          type: 'info',
          text:
            job.fallbackReason === 'timeout'
              ? 'Gemini zaman aşımına uğradı; yerel deterministik arketip sıralaması (deterministic-offline) uygulandı.'
              : 'Yerel deterministik arketip önerisi (deterministic-offline) ağ çağrısı yapılmadan oluşturuldu.',
        });
      } else if (job.state === 'cancelled') {
        setStatusBanner({
          type: 'info',
          text: 'Yapay zekâ öneri işi iptal edildi.',
        });
      } else if (job.state === 'failed') {
        setStatusBanner({
          type: 'info',
          text: 'Yapay zekâ öneri işi tamamlanamadı. Yerel deterministik öneri ile devam edebilirsiniz.',
        });
      }
    },
    [health?.aiProvider.configuredModel],
  );

  const handleCancelAISuggestion = useCallback(
    async (articleId: string) => {
      const existingEntry = aiJobPollersRef.current.get(articleId);
      const currentJob = aiJobsByArticleId[articleId];
      const jobId = existingEntry?.jobId ?? currentJob?.jobId;
      const projectId = existingEntry?.projectId ?? currentJob?.projectId ?? selectedProjectId;

      abortAiJobPoller(articleId, false);
      if (!jobId || !projectId) return;

      try {
        const res = await apiClient.cancelAISuggestionJob(jobId, projectId);
        applyCompletedAISuggestionJob(articleId, res.job);
      } catch {
        setStatusBanner({
          type: 'info',
          text: 'Öneri işi iptal edildi.',
        });
      }
    },
    [abortAiJobPoller, aiJobsByArticleId, apiClient, applyCompletedAISuggestionJob, selectedProjectId],
  );

  const handleRequestAISuggestion = async (
    articleId: string,
    requestedMode?: AISuggestionJobMode,
  ) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    const targetProjectId = op.session.projectId;
    abortAiJobPoller(articleId, true);

    const controller = new AbortController();
    const pollerEntry: { controller: AbortController; timerId: ReturnType<typeof setTimeout> | null; jobId?: string; projectId: string } = {
      controller,
      timerId: null,
      projectId: targetProjectId,
    };
    aiJobPollersRef.current.set(articleId, pollerEntry);

    setStatusBanner(null);
    const effectiveMode: AISuggestionJobMode = requestedMode ?? (health?.aiProvider.available ? 'gemini' : 'offline');

    try {
      let grant: string | undefined;
      if (effectiveMode === 'gemini') {
        const consent = await apiClient.consentToAISuggestion(
          {
            projectId: targetProjectId,
            articleId,
          },
          controller.signal,
        );
        if (!op.isCurrent() || controller.signal.aborted) return;
        grant = consent.grant;
      }

      const { job: initialJob } = await apiClient.createAISuggestionJob(
        {
          projectId: targetProjectId,
          articleId,
          mode: effectiveMode,
          ...(grant ? { grant } : {}),
          allowFallback: true,
        },
        controller.signal,
      );
      if (!op.isCurrent() || controller.signal.aborted) return;

      pollerEntry.jobId = initialJob.jobId;
      const isTerminal = (state: AISuggestionJob['state']) =>
        state === 'completed' ||
        state === 'completed-fallback' ||
        state === 'cancelled' ||
        state === 'failed';

      if (isTerminal(initialJob.state)) {
        aiJobPollersRef.current.delete(articleId);
        applyCompletedAISuggestionJob(articleId, initialJob);
        return;
      }

      setAiJobsByArticleId((prev) => ({ ...prev, [articleId]: initialJob }));

      const poll = async () => {
        if (!op.isCurrent() || controller.signal.aborted) return;
        try {
          const { job } = await apiClient.getAISuggestionJob(
            initialJob.jobId,
            targetProjectId,
            controller.signal,
          );
          if (!op.isCurrent() || controller.signal.aborted) return;

          if (isTerminal(job.state)) {
            aiJobPollersRef.current.delete(articleId);
            applyCompletedAISuggestionJob(articleId, job);
            return;
          }

          setAiJobsByArticleId((prev) => ({ ...prev, [articleId]: job }));
          pollerEntry.timerId = setTimeout(() => {
            void poll();
          }, 250);
        } catch (pollErr) {
          if (!op.isCurrent() || controller.signal.aborted) return;
          aiJobPollersRef.current.delete(articleId);
          setStatusBanner({
            type: 'info',
            text: (pollErr as Error).message,
          });
        }
      };

      pollerEntry.timerId = setTimeout(() => {
        void poll();
      }, 250);
    } catch (err) {
      aiJobPollersRef.current.delete(articleId);
      if (!op.isCurrent() || controller.signal.aborted) return;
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

  const loadDesignDnaEra = useCallback(
    async (
      projectId: string,
      eraId: string,
      boundSession?: WorkspaceSessionToken
    ): Promise<boolean> => {
      const trimmedEraId = eraId.trim();
      if (!projectId || !trimmedEraId) return false;
      const session = boundSession ?? sessionController.getCurrentSession();
      if (!sessionController.isSessionCurrent(session) || session.projectId !== projectId) {
        return false;
      }

      designDnaRequestRef.current?.abort();
      const controller = new AbortController();
      designDnaRequestRef.current = controller;
      const requestSeq = ++designDnaRequestSeqRef.current;

      setIsLoadingDesignEra(true);
      setDesignEraError(null);
      try {
        const res = await apiClient.getDesignDna(projectId, trimmedEraId, controller.signal);
        if (
          requestSeq !== designDnaRequestSeqRef.current ||
          controller.signal.aborted ||
          !sessionController.isSessionCurrent(session)
        ) {
          return false;
        }
        setViewedDesignDnaState({
          projectId,
          eraId: trimmedEraId,
          designProfile: res.designProfile,
          designDna: res.designDna,
        });
        setDesignEraError(null);
        return true;
      } catch (err) {
        if (
          requestSeq !== designDnaRequestSeqRef.current ||
          controller.signal.aborted ||
          !sessionController.isSessionCurrent(session)
        ) {
          return false;
        }
        setDesignEraError((err as Error).message);
        return false;
      } finally {
        if (designDnaRequestRef.current === controller) {
          designDnaRequestRef.current = null;
        }
        if (requestSeq === designDnaRequestSeqRef.current) {
          setIsLoadingDesignEra(false);
        }
      }
    },
    [apiClient, sessionController]
  );

  useEffect(() => {
    return () => {
      designDnaRequestRef.current?.abort();
      designDnaRequestRef.current = null;
    };
  }, []);

  const selectDesignEra = useCallback(
    (eraId: string) => {
      const trimmedEraId = eraId.trim();
      if (!selectedProjectId || !trimmedEraId) return;
      selectedDesignEraIdRef.current = trimmedEraId;
      setSelectedDesignEraId(trimmedEraId);
      setDesignEraError(null);
      setDesignDnaActionError(null);
      if (activeSnapshot?.designProfile.isSampleData) {
        designDnaRequestRef.current?.abort();
        designDnaRequestRef.current = null;
        setViewedDesignDnaState(null);
        setIsLoadingDesignEra(false);
        return;
      }
      void loadDesignDnaEra(selectedProjectId, trimmedEraId);
    },
    [activeSnapshot?.designProfile.isSampleData, loadDesignDnaEra, selectedProjectId]
  );

  const retryDesignEraLoad = useCallback(() => {
    if (!selectedProjectId) return;
    const targetEraId =
      selectedDesignEraIdRef.current.trim() ||
      activeSnapshot?.designDna?.activeEraId ||
      'era-2026-default';
    void loadDesignDnaEra(selectedProjectId, targetEraId);
  }, [activeSnapshot?.designDna?.activeEraId, loadDesignDnaEra, selectedProjectId]);

  const resolvedDesignDna = resolveViewedDesignDna({
    snapshot: activeSnapshot,
    selectedProjectId,
    selectedDesignEraId,
    viewedState: viewedDesignDnaState,
  });

  const handleExtractDesignDna = async (options?: {
    eraId?: string;
    eraLabel?: string;
  }): Promise<boolean> => {
    if (!selectedProjectId) return false;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    setDesignEraError(null);
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.extractDesignDna(op.session.projectId, options ?? {});
      if (!op.isCurrent()) return false;
      const nextEraId = res.designDna.activeEraId;
      selectedDesignEraIdRef.current = nextEraId;
      setSelectedDesignEraId(nextEraId);
      setViewedDesignDnaState({
        projectId: op.session.projectId,
        eraId: nextEraId,
        designProfile: res.designProfile,
        designDna: res.designDna,
      });
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return false;
      setStatusBanner({
        type: 'success',
        text: `Tasarım DNA'sı çıkarıldı (${res.designDna.rules.length} kural · ${res.designDna.archetypes.length} arketip · dönem: ${res.designDna.activeEraId}).`,
      });
      return true;
    } catch (err) {
      if (!op.isCurrent()) return false;
      const message = (err as Error).message;
      setDesignDnaActionError(message);
      setStatusBanner({
        type: 'error',
        text: message,
      });
      return false;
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
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.reviewDesignDnaRule(op.session.projectId, ruleId, payload);
      if (!op.isCurrent()) return;
      const targetEraId =
        payload.expectedEraId?.trim() ||
        selectedDesignEraIdRef.current.trim() ||
        res.designDna.activeEraId;
      selectedDesignEraIdRef.current = targetEraId;
      setSelectedDesignEraId(targetEraId);
      setViewedDesignDnaState({
        projectId: op.session.projectId,
        eraId: targetEraId,
        designProfile: res.designProfile,
        designDna: res.designDna,
      });
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      await loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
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
      const message = (err as Error).message;
      setDesignDnaActionError(message);
      setStatusBanner({
        type: 'error',
        text: message,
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
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.reviewDesignDnaArchetype(op.session.projectId, archetypeId, payload);
      if (!op.isCurrent()) return;
      const targetEraId =
        payload.expectedEraId?.trim() ||
        selectedDesignEraIdRef.current.trim() ||
        res.designDna.activeEraId;
      selectedDesignEraIdRef.current = targetEraId;
      setSelectedDesignEraId(targetEraId);
      setViewedDesignDnaState({
        projectId: op.session.projectId,
        eraId: targetEraId,
        designProfile: res.designProfile,
        designDna: res.designDna,
      });
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      await loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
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
      const message = (err as Error).message;
      setDesignDnaActionError(message);
      setStatusBanner({
        type: 'error',
        text: message,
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
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.recordDesignDnaOverride(op.session.projectId, payload);
      if (!op.isCurrent()) return res;
      const targetEraId =
        payload.targetDesignEraId.trim() ||
        selectedDesignEraIdRef.current.trim() ||
        res.designDna.activeEraId;
      selectedDesignEraIdRef.current = targetEraId;
      setSelectedDesignEraId(targetEraId);
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return res;
      await loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
      if (!op.isCurrent()) return res;
      setStatusBanner({
        type: 'success',
        text: `Editoryal değişiklik kaydı oluşturuldu (#${res.trace.auditSha256.slice(0, 10)} · zincir: ${res.chainVerification.valid ? 'doğrulandı' : 'hatalı'}).`,
      });
      return res;
    } catch (err) {
      if (op.isCurrent()) {
        const message = (err as Error).message;
        setDesignDnaActionError(message);
        setStatusBanner({
          type: 'error',
          text: message,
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
    snapshot: activeSnapshot,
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
    aiJobsByArticleId,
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
    handleCancelAISuggestion,
    runRenderJob,
    generateProductionOutput,
    loadJobHistory,
    selectedDesignEraId: resolvedDesignDna.effectiveEraId,
    viewedDesignProfile: resolvedDesignDna.designProfile,
    viewedDesignDna: resolvedDesignDna.designDna,
    isViewedDesignEraSynced: resolvedDesignDna.matchesSelectedEra,
    isLoadingDesignEra,
    designEraError,
    designDnaActionError,
    selectDesignEra,
    retryDesignEraLoad,
    clearDesignDnaActionError: () => setDesignDnaActionError(null),
    handleExtractDesignDna,
    handleReviewDesignDnaRule,
    handleReviewDesignDnaArchetype,
    handleRecordDesignDnaOverride,
  };
}
