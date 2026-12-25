import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  AIArticleProposal,
  EditOperation,
  IssueCompositionRequest,
  IssuePlanArticleItem,
  ProjectRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  api,
  AISuggestionApiError,
  type AIDisclosureResponse,
  type HealthResponse,
  type WorkspaceSnapshot,
} from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';
import type {
  AIConsentDraftState,
  AIErrorState,
  AINoMatchState,
} from '../components/AISuggestionPanel.tsx';

export interface PendingIssuePlanArchetypeDraft {
  articleId: string;
  archetypeId: string;
}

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

function readStoredProjectId(): string {
  try {
    return window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function useFolioWeaveWorkbench(apiClient: typeof api = api) {
  const [activeNav, setActiveNav] = useState<NavSectionId>('kontrol-merkezi');
  const [hasUnsavedIssuePlanChanges, setHasUnsavedIssuePlanChanges] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(readStoredProjectId);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [designerSelection, setDesignerSelection] = useState<DesignerWorkspaceSelection | null>(null);
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});
  const [aiNoMatchByArticleId, setAiNoMatchByArticleId] = useState<Record<string, AINoMatchState>>({});
  const [aiErrorByArticleId, setAiErrorByArticleId] = useState<Record<string, AIErrorState>>({});
  const [aiConsentDraft, setAiConsentDraft] = useState<AIConsentDraftState | null>(null);
  const [cachedDisclosure, setCachedDisclosure] = useState<AIDisclosureResponse | null>(null);
  const [pendingIssuePlanArchetypeDrafts, setPendingIssuePlanArchetypeDrafts] = useState<PendingIssuePlanArchetypeDraft[]>([]);

  // UI states
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);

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
      setSelectedProjectId(outcome.nextProjectId);
      setAiConsentDraft(null);
      setAiProposals({});
      setAiNoMatchByArticleId({});
      setAiErrorByArticleId({});
      setPendingIssuePlanArchetypeDrafts([]);
      return true;
    },
    [activeNav, hasUnsavedIssuePlanChanges]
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
    async (projectId: string) => {
      if (!projectId) {
        try {
          const [healthData, projList] = await Promise.all([
            apiClient.getHealth(),
            apiClient.listProjects(),
          ]);
          setHealth(healthData);
          setProjects(projList.projects);
          setSnapshot(null);
          let preferred: string | null = null;
          try {
            preferred = window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
          } catch {
            preferred = null;
          }
          setSelectedProjectId((current) =>
            resolvePreferredProjectId(projList.projects, current, preferred)
          );
        } catch (err) {
          setStatusBanner({ type: 'error', text: (err as Error).message });
        }
        return;
      }
      setIsBusy(true);
      try {
        const [healthData, projList] = await Promise.all([
          apiClient.getHealth(),
          apiClient.listProjects(),
        ]);
        setHealth(healthData);
        setProjects(projList.projects);
        if (!projList.projects.some((project) => project.projectId === projectId)) {
          setSnapshot(null);
          setSelectedProjectId(projList.projects[0]?.projectId ?? '');
          return;
        }
        const snap = await apiClient.getProjectSnapshot(projectId);
        setSnapshot(snap);
      } catch (err) {
        setStatusBanner({
          type: 'error',
          text: (err as Error).message,
        });
      } finally {
        setIsBusy(false);
      }
    },
    [apiClient]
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

  const handleUploadFile = async (file: File) => {
    setIsBusy(true);
    setStatusBanner(null);
    try {
      const res = await apiClient.uploadFile(selectedProjectId, file);
      await refreshWorkspace(selectedProjectId);
      setSelectedFileId(res.file.fileId);
      if (res.article) {
        setSelectedArticleId(res.article.articleId);
      }
      setStatusBanner({
        type: res.file.status === 'unsupported' ? 'info' : 'success',
        text: `"${res.file.originalName}" işlendi (${res.file.status}): ${res.file.statusMessage ?? ''}`,
      });
    } catch (err) {
      await refreshWorkspace(selectedProjectId);
      setStatusBanner({
        type: 'error',
        text: `Dosya Reddedildi: ${(err as Error).message}`,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const handleLoadFixture = async (fixtureKey: string) => {
    setIsBusy(true);
    setStatusBanner(null);
    try {
      const res = await apiClient.loadSyntheticFixture(selectedProjectId, fixtureKey);
      await refreshWorkspace(selectedProjectId);
      setSelectedFileId(res.file.fileId);
      if (res.article) {
        setSelectedArticleId(res.article.articleId);
      }
      setStatusBanner({
        type: 'success',
        text: `Sentetik test fikstürü "${fixtureKey}" gerçek sunucu ayrıştırıcısından geçirildi (SHA-256: ${res.file.sha256.slice(0, 10)}…).`,
      });
    } catch (err) {
      await refreshWorkspace(selectedProjectId);
      setStatusBanner({
        type: 'error',
        text: `Beklenen Güvenlik/Yapı Reddi (${fixtureKey}): ${(err as Error).message}`,
      });
    } finally {
      setIsBusy(false);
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
    setIsBusy(true);
    try {
      const res = await apiClient.createProject({
        name: newProjName,
        publicationTitle: newPubTitle,
        issnOrCode: newIssn,
      });
      setNewProjName('');
      setNewPubTitle('');
      setNewIssn('');
      setShowNewProjectForm(false);
      setSelectedProjectId(res.project.projectId);
      setStatusBanner({
        type: 'success',
        text: `"${res.project.name}" oluşturuldu (Örnek veriden bağımsız temiz çalışma alanı).`,
      });
    } catch (err) {
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const activeIssuePlan = snapshot?.issuePlans[0] ?? null;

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
    }
  ) => {
    const res = await apiClient.updateIssuePlan(planId, payload);
    setStatusBanner(null);
    await refreshWorkspace(selectedProjectId);
    return { warnings: res.warnings, plan: res.plan };
  };

  const handleComposeIssue = async (input: IssueCompositionRequest) => {
    if (!snapshot || snapshot.project.isSampleData) {
      throw new Error('Gerçek bir yayın projesi seçilmelidir; örnek proje salt okunurdur.');
    }
    const plan = activeIssuePlan;
    const layout = snapshot.files.find(
      (file) => file.fileId === input.idmlSourceFileId && file.kind === 'idml'
    );
    if (
      !plan ||
      plan.projectId !== selectedProjectId ||
      plan.planId !== input.planId ||
      plan.version !== input.planVersion ||
      input.projectId !== selectedProjectId ||
      !layout ||
      layout.sha256 !== input.idmlSourceSha256
    ) {
      throw new Error('Proje, kaynak IDML veya sayı planı onaylanan tekliften sonra değişti.');
    }
    for (const item of input.articles) {
      const article = snapshot.articles.find((candidate) => candidate.articleId === item.articleId);
      const docx = snapshot.files.find(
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
    await refreshWorkspace(selectedProjectId);
    return result;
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
    const resolved = resolveSafeDesignerSelection(snapshot, target);
    if (!resolved) return;

    setDesignerSelection(resolved);
    if (resolved.articleId) setSelectedArticleId(resolved.articleId);
    setSelectedFileId(resolved.fileId);
    requestNavigation('mizanpaj-calisma-alani');
  };

  const handleRequestAISuggestion = async (articleId: string) => {
    setStatusBanner(null);
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    if (cachedDisclosure) {
      setAiConsentDraft({
        articleId,
        disclosure: cachedDisclosure,
        isLoadingDisclosure: false,
        disclosureError: null,
      });
      return;
    }
    setAiConsentDraft({
      articleId,
      disclosure: null,
      isLoadingDisclosure: true,
      disclosureError: null,
    });
    try {
      const disclosure = await apiClient.getAIDisclosure();
      setCachedDisclosure(disclosure);
      setAiConsentDraft((current) =>
        current && current.articleId === articleId
          ? {
              articleId,
              disclosure,
              isLoadingDisclosure: false,
              disclosureError: null,
            }
          : current
      );
    } catch {
      setAiConsentDraft((current) =>
        current && current.articleId === articleId
          ? {
              articleId,
              disclosure: null,
              isLoadingDisclosure: false,
              disclosureError: 'Sunucu gizlilik bildirimi yüklenemedi. Lütfen tekrar deneyin.',
            }
          : current
      );
    }
  };

  const handleCancelAIConsent = useCallback(() => {
    setAiConsentDraft(null);
    setStatusBanner({
      type: 'info',
      text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.',
    });
  }, []);

  const handleConfirmAIConsent = async (articleId: string) => {
    const disclosureVersion =
      aiConsentDraft?.disclosure?.disclosureVersion ??
      cachedDisclosure?.disclosureVersion ??
      'gemini-minimized-v1';
    setIsBusy(true);
    setStatusBanner(null);
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    try {
      const { grant } = await apiClient.consentToAISuggestion({
        projectId: selectedProjectId,
        articleId,
        disclosureVersion,
      });
      const res = await apiClient.suggestArticleWithAI({
        projectId: selectedProjectId,
        articleId,
        grant,
      });
      setAiConsentDraft(null);
      if (res.outcome === 'no-match') {
        setAiProposals((prev) => {
          if (!(articleId in prev)) return prev;
          const next = { ...prev };
          delete next[articleId];
          return next;
        });
        setAiNoMatchByArticleId((prev) => ({
          ...prev,
          [articleId]: {
            articleId,
            code: 'AI_NO_MATCH',
            message: res.message,
          },
        }));
        setStatusBanner({
          type: 'info',
          text: res.message,
        });
        return;
      }
      setAiNoMatchByArticleId((prev) => {
        if (!(articleId in prev)) return prev;
        const next = { ...prev };
        delete next[articleId];
        return next;
      });
      setAiProposals((prev) => ({
        ...prev,
        [articleId]: res.proposal,
      }));
      setStatusBanner({
        type: 'success',
        text: `Gemini (${health?.aiProvider.configuredModel ?? 'yapay zekâ'}) makale için mizanpaj arketipi önerisini üretti. Onaylayıp taslağa aktarabilir veya reddedebilirsiniz.`,
      });
    } catch (err) {
      setAiConsentDraft(null);
      const code = err instanceof AISuggestionApiError ? err.code : 'AI_PROVIDER_REQUEST_FAILED';
      const message = (err as Error).message || 'Yapay zekâ isteği tamamlanamadı.';
      setAiErrorByArticleId((prev) => ({
        ...prev,
        [articleId]: { code, message },
      }));
      setStatusBanner({
        type: 'info',
        text: message,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const handleDismissAIProposal = useCallback((articleId: string) => {
    setAiProposals((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setAiNoMatchByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setStatusBanner({
      type: 'info',
      text: 'Yapay zekâ önerisi oturum durumundan kaldırıldı.',
    });
  }, []);

  const handleAcceptAIProposal = useCallback(
    (articleId: string, archetypeId: string) => {
      setPendingIssuePlanArchetypeDrafts((prev) => [
        ...prev.filter((item) => item.articleId !== articleId),
        { articleId, archetypeId },
      ]);
      setAiProposals((prev) => {
        if (!(articleId in prev)) return prev;
        const next = { ...prev };
        delete next[articleId];
        return next;
      });
      setAiConsentDraft(null);
      setActiveNav('sayi-planlayici');
      setStatusBanner({
        type: 'success',
        text: `Arketip (${archetypeId}) Sayı Planlayıcı taslağına aktarıldı. Değişikliği kalıcı kılmak için planı kaydedin.`,
      });
    },
    []
  );

  const handleConsumePendingAIProposalDrafts = useCallback(() => {
    setPendingIssuePlanArchetypeDrafts([]);
  }, []);

  const handleOpenManualReview = useCallback(() => {
    requestNavigation('sayi-planlayici');
  }, [requestNavigation]);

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

  return {
    activeNav,
    hasUnsavedIssuePlanChanges,
    setHasUnsavedIssuePlanChanges,
    health,
    projects,
    selectedProjectId,
    snapshot,
    selectedFileId,
    setSelectedFileId,
    selectedArticleId,
    setSelectedArticleId,
    designerSelection,
    setDesignerSelection,
    aiProposals,
    aiNoMatchByArticleId,
    aiErrorByArticleId,
    aiConsentDraft,
    pendingIssuePlanArchetypeDrafts,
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
    handleComposeIssue,
    handleValidateOperation,
    openDesignerSelection,
    handleRequestAISuggestion,
    handleCancelAIConsent,
    handleConfirmAIConsent,
    handleAcceptAIProposal,
    handleDismissAIProposal,
    handleConsumePendingAIProposalDrafts,
    handleOpenManualReview,
    runRenderJob,
    generateProductionOutput,
    loadJobHistory,
  };
}
