import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Compass,
  Download,
  FileArchive,
  FileText,
  FolderPlus,
  Layers,
  LayoutGrid,
  Settings,
  Sparkles,
  Upload,
} from 'lucide-react';
import {
  AIArticleProposal,
  EditOperation,
  IssueCompositionRequest,
  IssuePlanArticleItem,
  ProjectRecord,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { api, HealthResponse, WorkspaceSnapshot } from './lib/api.ts';
import type { DesignerWorkspaceSelection } from './components/DesignerContextSummary.tsx';

const IdmlInspectorView = lazy(() => import('./components/IdmlInspectorView.tsx').then((module) => ({ default: module.IdmlInspectorView })));
const ManuscriptLibraryView = lazy(() => import('./components/ManuscriptLibraryView.tsx').then((module) => ({ default: module.ManuscriptLibraryView })));
const IssuePlannerView = lazy(() => import('./components/IssuePlannerView.tsx').then((module) => ({ default: module.IssuePlannerView })));
const LayoutWorkspaceView = lazy(() => import('./components/LayoutWorkspaceView.tsx').then((module) => ({ default: module.LayoutWorkspaceView })));
const DesignDnaView = lazy(() => import('./components/DesignDnaAndQualityViews.tsx').then((module) => ({ default: module.DesignDnaView })));
const QualityControlView = lazy(() => import('./components/DesignDnaAndQualityViews.tsx').then((module) => ({ default: module.QualityControlView })));
const ExportView = lazy(() => import('./components/DesignDnaAndQualityViews.tsx').then((module) => ({ default: module.ExportView })));
const SettingsView = lazy(() => import('./components/DesignDnaAndQualityViews.tsx').then((module) => ({ default: module.SettingsView })));

type NavSectionId =
  | 'kontrol-merkezi'
  | 'dergi-arsivi'
  | 'tasarim-dnasi'
  | 'icerik-kutuphanesi'
  | 'sayi-planlayici'
  | 'mizanpaj-calisma-alani'
  | 'kalite-kontrol'
  | 'disa-aktarim'
  | 'ayarlar';

const NAV_ITEMS: Array<{
  id: NavSectionId;
  code: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'kontrol-merkezi', code: '01', label: 'Kontrol Merkezi', icon: LayoutGrid },
  { id: 'dergi-arsivi', code: '02', label: 'Dergi Arşivi (IDML)', icon: FileArchive },
  { id: 'tasarim-dnasi', code: '03', label: "Tasarım DNA'sı", icon: Compass },
  { id: 'icerik-kutuphanesi', code: '04', label: 'İçerik Kütüphanesi (DOCX)', icon: FileText },
  { id: 'sayi-planlayici', code: '05', label: 'Sayı Planlayıcı', icon: BookOpen },
  { id: 'mizanpaj-calisma-alani', code: '06', label: 'Mizanpaj Çalışma Alanı', icon: Layers },
  { id: 'kalite-kontrol', code: '07', label: 'Kalite Kontrol', icon: ClipboardCheck },
  { id: 'disa-aktarim', code: '08', label: 'Dışa Aktarım', icon: Download },
  { id: 'ayarlar', code: '09', label: 'Ayarlar', icon: Settings },
];

const SYNTHETIC_FIXTURES = [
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

export default function App() {
  const [activeNav, setActiveNav] = useState<NavSectionId>('kontrol-merkezi');
  const [hasUnsavedIssuePlanChanges, setHasUnsavedIssuePlanChanges] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => {
    try {
      return window.localStorage.getItem('folioweave.activeProjectId') ?? '';
    } catch {
      return '';
    }
  });
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [designerSelection, setDesignerSelection] = useState<DesignerWorkspaceSelection | null>(null);
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});

  // UI states
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const requestNavigation = (destination: NavSectionId) => {
    if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges && destination !== activeNav) {
      setStatusBanner({ type: 'info', text: 'Kaydedilmemiş sayı planı taslağı var. Taslağı kaydedin veya güncel planı yükleyip taslağı bırakın; diğer bölümlere geçiş bu sırada engellendi.' });
      return;
    }
    setStatusBanner(null);
    setActiveNav(destination);
  };

  // New project form state
  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newPubTitle, setNewPubTitle] = useState('');
  const [newIssn, setNewIssn] = useState('');

  const refreshWorkspace = useCallback(async (projectId: string) => {
    if (!projectId) {
      try {
        const [healthData, projList] = await Promise.all([api.getHealth(), api.listProjects()]);
        setHealth(healthData);
        setProjects(projList.projects);
        setSnapshot(null);
        const preferred = window.localStorage.getItem('folioweave.activeProjectId');
        setSelectedProjectId((current) =>
          projList.projects.some((project) => project.projectId === current)
            ? current
            : projList.projects.some((project) => project.projectId === preferred)
              ? preferred!
              : projList.projects[0]?.projectId ?? ''
        );
      } catch (err) {
        setStatusBanner({ type: 'error', text: (err as Error).message });
      }
      return;
    }
    setIsBusy(true);
    try {
      const [healthData, projList] = await Promise.all([api.getHealth(), api.listProjects()]);
      setHealth(healthData);
      setProjects(projList.projects);
      if (!projList.projects.some((project) => project.projectId === projectId)) {
        setSnapshot(null);
        setSelectedProjectId(projList.projects[0]?.projectId ?? '');
        return;
      }
      const snap = await api.getProjectSnapshot(projectId);
      setSnapshot(snap);
    } catch (err) {
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      setIsBusy(false);
    }
  }, []);

  useEffect(() => {
    void refreshWorkspace(selectedProjectId);
  }, [refreshWorkspace, selectedProjectId]);

  useEffect(() => {
    if (!selectedProjectId) return;
    try {
      window.localStorage.setItem('folioweave.activeProjectId', selectedProjectId);
    } catch {
      // The application remains usable when browser storage is unavailable.
    }
  }, [selectedProjectId]);

  const handleUploadFile = async (file: File) => {
    setIsBusy(true);
    setStatusBanner(null);
    try {
      const res = await api.uploadFile(selectedProjectId, file);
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
      const res = await api.loadSyntheticFixture(selectedProjectId, fixtureKey);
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

  const handleCreateProject = async (e: React.FormEvent) => {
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
      const res = await api.createProject({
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
    const res = await api.updateIssuePlan(planId, payload);
    setStatusBanner(null);
    await refreshWorkspace(selectedProjectId);
    return { warnings: res.warnings, plan: res.plan };
  };

  const handleComposeIssue = async (input: IssueCompositionRequest) => {
    if (!snapshot || snapshot.project.isSampleData) throw new Error('Gerçek bir yayın projesi seçilmelidir; örnek proje salt okunurdur.');
    const plan = activeIssuePlan;
    const layout = snapshot.files.find((file) => file.fileId === input.idmlSourceFileId && file.kind === 'idml');
    if (!plan || plan.projectId !== selectedProjectId || plan.planId !== input.planId || plan.version !== input.planVersion || input.projectId !== selectedProjectId || !layout || layout.sha256 !== input.idmlSourceSha256) {
      throw new Error('Proje, kaynak IDML veya sayı planı onaylanan tekliften sonra değişti.');
    }
    for (const item of input.articles) {
      const article = snapshot.articles.find((candidate) => candidate.articleId === item.articleId);
      const docx = snapshot.files.find((file) => file.fileId === item.docxFileId && file.kind === 'docx');
      if (!article || !docx || article.sourceFileId !== item.docxFileId || article.sourceSha256 !== item.docxSha256 || docx.sha256 !== item.docxSha256) {
        throw new Error(`Makale ${item.articleId} kaynağı onaylanan tekliften sonra değişti.`);
      }
    }
    const result = await api.composeIdml(input);
    await refreshWorkspace(selectedProjectId);
    return result;
  };

  const handleValidateOperation = async (payload: {
    fileId: string;
    operation: EditOperation;
  }) => {
    return api.validateEditOperation(payload);
  };

  const openDesignerSelection = (target: DesignerWorkspaceSelection) => {
    if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
      setStatusBanner({ type: 'info', text: 'Kaydedilmemiş sayı planı taslağı varken Story Flow ve mizanpaj incelemesine geçilemez.' });
      return;
    }
    if (!snapshot) return;
    const file = snapshot.files.find((candidate) => candidate.fileId === target.fileId && candidate.kind === 'idml');
    const report = snapshot.idmlReports[target.fileId];
    if (!file || !report) return;
    const frame = target.frameId ? [...report.textFrames, ...report.imageFrames].find((candidate) => candidate.frameId === target.frameId) : undefined;
    const spread = target.spreadId ? report.spreads.find((candidate) => candidate.spreadId === target.spreadId) : undefined;
    if (target.frameId && (!frame || !report.spreads.some((candidate) => candidate.spreadId === frame.spreadId))) return;
    if (target.spreadId && !spread && !frame) return;
    const story = target.storyId ? report.stories.find((candidate) => candidate.storyId === target.storyId) : undefined;
    const article = target.articleId ? snapshot.articles.find((candidate) => candidate.articleId === target.articleId) : undefined;
    const targetStoryMatches = !frame || ('parentStoryId' in frame && frame.parentStoryId === story?.storyId);
    const safeStoryId = targetStoryMatches && story?.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? story.storyId : undefined;
    const matchingSpreadId = frame?.spreadId ?? spread?.spreadId;
    setDesignerSelection({ fileId: file.fileId, ...(matchingSpreadId ? { spreadId: matchingSpreadId } : {}), ...(frame ? { frameId: frame.frameId } : {}), ...(safeStoryId ? { storyId: safeStoryId } : {}), ...(article ? { articleId: article.articleId } : {}) });
    if (article) setSelectedArticleId(article.articleId);
    setSelectedFileId(file.fileId);
    requestNavigation('mizanpaj-calisma-alani');
  };

  const handleRequestAISuggestion = async (articleId: string) => {
    setIsBusy(true);
    setStatusBanner(null);
    try {
      const { grant } = await api.consentToAISuggestion({ projectId: selectedProjectId, articleId });
      const res = await api.suggestArticleWithAI({
        projectId: selectedProjectId,
        articleId,
        grant,
      });
      setAiProposals((prev) => ({
        ...prev,
        [articleId]: res.proposal,
      }));
      setStatusBanner({
        type: 'success',
        text: `Gemini (${health?.aiProvider.configuredModel}) makale için mizanpaj arketipi önerisini üretti.`,
      });
    } catch (err) {
      if ((err as Error).message === 'AI_CONSENT_CANCELLED') {
        setStatusBanner({ type: 'info', text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.' });
        setIsBusy(false);
        return;
      }
      setStatusBanner({
        type: 'info',
        text: (err as Error).message,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const activeIssuePlan = snapshot?.issuePlans[0] ?? null;

  return (
    <div className="min-h-screen flex flex-col bg-[#F7F4EE] text-[#1C1917]">
      <a
        href="#main-content"
        className="absolute left-3 top-3 z-50 -translate-y-[200%] rounded-md bg-white px-3 py-2 text-sm font-medium text-[#1C1917] shadow focus:translate-y-0 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
      >
        Ana içeriğe geç
      </a>
      {/* TOP BAR CONTRACT: 3 Zones separated by gap-8 */}
      <header className="flex items-center justify-between gap-8 px-6 py-3.5 border-b border-[#E7E2D8] bg-[#FBF9F5]">
        {/* Zone 1: Single text element wordmark */}
        <a
          href="#kontrol-merkezi"
          onClick={(e) => {
            e.preventDefault();
            requestNavigation('kontrol-merkezi');
          }}
          className="text-lg font-serif-editorial font-bold tracking-tight text-[#1C1917] whitespace-nowrap shrink-0"
        >
          FolioWeave Studio
        </a>

        {/* Zone 2: 5 concise single-line text navigation links */}
        <nav
          aria-label="Üst Hızlı Gezinme"
          className="hidden 2xl:flex items-center gap-6 text-xs font-medium text-[#57534E]"
        >
          <button
            type="button"
            onClick={() => requestNavigation('kontrol-merkezi')}
            className={`hover:text-[#1C1917] transition-colors whitespace-nowrap shrink-0 ${
              activeNav === 'kontrol-merkezi' ? 'text-[#9A3412] underline underline-offset-4' : ''
            }`}
          >
            Kontrol Merkezi
          </button>
          <button
            type="button"
            onClick={() => requestNavigation('dergi-arsivi')}
            className={`hover:text-[#1C1917] transition-colors whitespace-nowrap shrink-0 ${
              activeNav === 'dergi-arsivi' ? 'text-[#9A3412] underline underline-offset-4' : ''
            }`}
          >
            Dergi Arşivi
          </button>
          <button
            type="button"
            onClick={() => requestNavigation('icerik-kutuphanesi')}
            className={`hover:text-[#1C1917] transition-colors whitespace-nowrap shrink-0 ${
              activeNav === 'icerik-kutuphanesi' ? 'text-[#9A3412] underline underline-offset-4' : ''
            }`}
          >
            İçerik Kütüphanesi
          </button>
          <button
            type="button"
            onClick={() => requestNavigation('sayi-planlayici')}
            className={`hover:text-[#1C1917] transition-colors whitespace-nowrap shrink-0 ${
              activeNav === 'sayi-planlayici' ? 'text-[#9A3412] underline underline-offset-4' : ''
            }`}
          >
            Sayı Planlayıcı
          </button>
          <button
            type="button"
            onClick={() => requestNavigation('mizanpaj-calisma-alani')}
            className={`hover:text-[#1C1917] transition-colors whitespace-nowrap shrink-0 ${
              activeNav === 'mizanpaj-calisma-alani'
                ? 'text-[#9A3412] underline underline-offset-4'
                : ''
            }`}
          >
            Mizanpaj Alanı
          </button>
        </nav>

        {/* Zone 3: 1 primary action */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={() => {
              if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
                requestNavigation('kontrol-merkezi');
                return;
              }
              requestNavigation('kontrol-merkezi');
              setShowNewProjectForm((v) => !v);
            }}
            className="px-3.5 py-1.5 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            Yeni Yayın Projesi
          </button>
        </div>
      </header>

      {/* Main Editorial Workspace Shell: Left Sidebar + Main Viewport */}
      <div className="flex-1 flex flex-col lg:flex-row">
        {/* Left Sidebar (260px on desktop) */}
        <aside className="w-full lg:w-64 shrink-0 border-b lg:border-b-0 lg:border-r border-[#E7E2D8] bg-[#FBF9F5] p-4 flex flex-col justify-between gap-3 lg:gap-6">
          <div className="space-y-3 lg:space-y-5">
            {/* Project Switcher */}
            <div className="space-y-1.5">
              <label
                htmlFor="active-project-select"
                className="block text-[11px] font-semibold uppercase tracking-wider text-[#625C56]"
              >
                Aktif Yayın Projesi
              </label>
              <select
                id="active-project-select"
                value={selectedProjectId}
                onChange={(e) => {
                  if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
                    setStatusBanner({ type: 'info', text: 'Kaydedilmemiş sayı planı taslağı var. Proje değiştirmeden önce taslağı kaydedin veya güncel planı yükleyip taslağı bırakın.' });
                    return;
                  }
                  setSelectedProjectId(e.target.value);
                }}
                className="w-full px-2.5 py-2 text-xs font-medium bg-white border border-[#D6CEBE] rounded-md text-[#1C1917] focus:outline-none focus:border-[#9A3412]"
              >
                {projects.map((p) => (
                  <option key={p.projectId} value={p.projectId}>
                    {p.name}
                  </option>
                ))}
              </select>
              {snapshot?.project.isSampleData && (
                <p className="text-[11px] text-[#9A3412] font-mono">
                  Mod: ÖRNEK VERİ (Sentetik Fikstürler)
                </p>
              )}
            </div>

            {/* 9 Editorial Navigation Items */}
            <nav aria-label="Ana Çalışma Alanı Bölümleri" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-2 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeNav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => requestNavigation(item.id)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`w-max max-w-[11rem] shrink-0 flex items-center gap-2.5 px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap lg:w-full lg:max-w-none ${
                      isActive
                        ? 'bg-[#1C1917] text-white'
                        : 'text-[#44403C] hover:bg-[#EBE6DF] hover:text-[#1C1917]'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span className={`font-mono text-[11px] ${isActive ? 'text-white' : 'text-[#625C56]'}`}>{item.code}.</span>
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          {/* Honest Environment Capabilities Footer inside Sidebar */}
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-3 border-t border-[#E7E2D8] text-[11px] text-[#57534E] font-mono tabular-nums lg:block lg:space-y-1.5 lg:pt-4">
            <div>Faz: A (IDML + DOCX + Plan)</div>
            <div>
              AI Durumu:{' '}
              <span className={health?.aiProvider.available ? 'text-[#137A3B]' : 'text-[#625C56]'}>
                {health?.aiProvider.available ? 'Hazır (Opt-in)' : 'Anahtar Yok'}
              </span>
            </div>
            <div>InDesign UXP: Bağlı Değil (Faz D)</div>
            <div>Depolama: {health?.storageMode ?? 'Yerel çalışma alanı'}</div>
          </div>
        </aside>

        {/* Main Content Viewport */}
        <main id="main-content" tabIndex={-1} className="flex-1 min-w-0 p-6 lg:p-8 max-w-7xl w-full mx-auto space-y-6">
          {/* Prominent Sample Data Separation Banner (Rule 8) */}
          {snapshot?.project.isSampleData && (
            <div className="p-3.5 bg-[#FFFBEB] border border-[#F59E0B] rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-[#92400E]">
              <div>
                <strong>ÖRNEK VERİ (SAMPLE DATA):</strong> Şu anda sentetik test fikstürleriyle oluşturulan örnek dergi projesini inceliyorsunuz. Bu veriler kullanıcı dosyalarından üretilmiş gibi sunulmaz. Kendi gerçek dosyalarınızla çalışmak için dosya yükleyebilir veya temiz bir proje açabilirsiniz.
              </div>
              <button
                type="button"
                onClick={() => {
                  if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
                    requestNavigation('kontrol-merkezi');
                    return;
                  }
                  requestNavigation('kontrol-merkezi');
                  setShowNewProjectForm(true);
                }}
                className="px-3 py-1.5 text-xs font-medium text-[#92400E] border border-[#D97706] bg-white hover:bg-[#FEF3C7] rounded whitespace-nowrap shrink-0"
              >
                Temiz Proje Oluştur
              </button>
            </div>
          )}

          {/* Global Status / Error Notification Banner */}
          {statusBanner && (
            <div
              role={statusBanner.type === 'error' ? 'alert' : 'status'}
              aria-live={statusBanner.type === 'error' ? 'assertive' : 'polite'}
              className={`p-3.5 rounded-md border text-xs flex items-center justify-between gap-3 ${
                statusBanner.type === 'error'
                  ? 'bg-white border-[#DC2626] text-[#DC2626]'
                  : statusBanner.type === 'success'
                  ? 'bg-white border-[#16A34A] text-[#137A3B]'
                  : 'bg-white border-[#D97706] text-[#B45309]'
              }`}
            >
              <div className="flex items-center gap-2">
                {statusBanner.type === 'error' ? (
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                )}
                <span>{statusBanner.text}</span>
              </div>
              <button
                type="button"
                onClick={() => setStatusBanner(null)}
                className="text-xs underline whitespace-nowrap shrink-0"
              >
                Kapat
              </button>
            </div>
          )}

          {/* New Project Modal / Drawer */}
          {showNewProjectForm && (
            <form
              onSubmit={(e) => void handleCreateProject(e)}
              className="p-5 bg-[#FBF9F5] border border-[#9A3412] rounded-md space-y-4"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-base font-serif-editorial font-semibold text-[#1C1917] flex items-center gap-2">
                  <FolderPlus className="w-4 h-4 text-[#9A3412]" />
                  <span>Yeni Yayın / Dergi Projesi Oluştur (Örnek Veriden Bağımsız)</span>
                </h2>
                <button
                  type="button"
                  onClick={() => setShowNewProjectForm(false)}
                  className="text-xs text-[#57534E] hover:text-[#1C1917]"
                >
                  İptal
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                <div>
                  <label htmlFor="new-proj-name" className="block font-medium text-[#57534E] mb-1">
                    Proje Çalışma Adı *
                  </label>
                  <input
                    id="new-proj-name"
                    type="text"
                    required
                    placeholder="Örn: Arredamento Sayı 380 Hazırlık"
                    value={newProjName}
                    onChange={(e) => setNewProjName(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-[#D6CEBE] rounded text-[#1C1917]"
                  />
                </div>
                <div>
                  <label htmlFor="new-pub-title" className="block font-medium text-[#57534E] mb-1">
                    Dergi / Yayın Adı *
                  </label>
                  <input
                    id="new-pub-title"
                    type="text"
                    required
                    placeholder="Örn: Arredamento Mimarlık"
                    value={newPubTitle}
                    onChange={(e) => setNewPubTitle(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-[#D6CEBE] rounded text-[#1C1917]"
                  />
                </div>
                <div>
                  <label htmlFor="new-issn" className="block font-medium text-[#57534E] mb-1">
                    ISSN veya Yayın Kodu (İsteğe Bağlı)
                  </label>
                  <input
                    id="new-issn"
                    type="text"
                    placeholder="Örn: ISSN 1300-3801"
                    value={newIssn}
                    onChange={(e) => setNewIssn(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-[#D6CEBE] rounded text-[#1C1917]"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="submit"
                  disabled={isBusy}
                  className="px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap"
                >
                  Projeyi Oluştur ve Geçiş Yap
                </button>
              </div>
            </form>
          )}

          {/* VIEW 01: KONTROL MERKEZİ */}
          {activeNav === 'kontrol-merkezi' && snapshot && (
            <div className="space-y-8">
              <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E7E2D8]">
                <div>
                  <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
                    01. Editoryal Üretim Kontrol Merkezi
                  </p>
                  <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
                    {snapshot.project.name}
                  </h1>
                  <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
                    Tasarımcıyı değiştirmeye çalışmak yerine tekrarlayan dizgi yükünü azaltan, kaynak metin ve SHA-256 bütünlüğünü koruyan mizanpaj hazırlık tezgâhı.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3 shrink-0">
                  <label className="cursor-pointer inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap shrink-0">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Gerçek Dosya Yükle (.idml, .docx, .pdf)</span>
                    <input
                      type="file"
                      accept=".idml,.docx,.pdf,.png,.jpg,.indd,.zip"
                      className="hidden"
                      disabled={isBusy}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) {
                          void handleUploadFile(f);
                          e.target.value = '';
                        }
                      }}
                    />
                  </label>
                </div>
              </div>

              {/* Connected production path: each step opens the existing working section. */}
              <section aria-label="Sayı üretim akışı" className="grid grid-cols-2 xl:grid-cols-4 gap-3">
                {[
                  {
                    label: '1 · Kaynakları içe aktar',
                    detail: `${snapshot.files.filter((file) => file.kind === 'idml').length} IDML · ${snapshot.articles.length} DOCX`,
                    section: 'dergi-arsivi' as NavSectionId,
                    ready: snapshot.files.length > 0,
                  },
                  {
                    label: '2 · Yapıyı ve içeriği incele',
                    detail: `${Object.keys(snapshot.idmlReports).length} mizanpaj raporu · ${snapshot.articles.length} yazma`,
                    section: 'tasarim-dnasi' as NavSectionId,
                    ready: Object.keys(snapshot.idmlReports).length > 0 && snapshot.articles.length > 0,
                  },
                  {
                    label: '3 · Sayıyı planla ve bağla',
                    detail: `${activeIssuePlan?.articles.length ?? 0} makale · v${activeIssuePlan?.version ?? '—'}`,
                    section: 'sayi-planlayici' as NavSectionId,
                    ready: Boolean(activeIssuePlan?.articles.length),
                  },
                  {
                    label: '4 · Kontrol et ve çıktı al',
                    detail: activeIssuePlan?.status ?? 'Plan oluşturulmadı',
                    section: 'disa-aktarim' as NavSectionId,
                    ready: Boolean(activeIssuePlan?.articles.length),
                  },
                ].map((step) => (
                  <button
                    key={step.label}
                    type="button"
                    onClick={() => requestNavigation(step.section)}
                    className="p-3 text-left bg-[#FBF9F5] border border-[#E7E2D8] hover:border-[#9A3412] rounded-md transition-colors"
                  >
                    <span className={`block text-xs font-semibold ${step.ready ? 'text-[#166534]' : 'text-[#9A3412]'}`}>
                      {step.label}
                    </span>
                    <span className="block mt-1 text-[11px] text-[#57534E]">{step.detail}</span>
                  </button>
                ))}
              </section>

              {/* 4-Column Summary Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
                  <span className="text-xs text-[#625C56] block">İçe Aktarılan IDML Paketleri</span>
                  <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
                    {Object.keys(snapshot.idmlReports).length}
                  </span>
                  <button
                    type="button"
                    onClick={() => requestNavigation('dergi-arsivi')}
                    className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
                  >
                    IDML Yapısal Denetçisini Aç →
                  </button>
                </div>

                <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
                  <span className="text-xs text-[#625C56] block">Ayrıştırılan DOCX Yazmaları</span>
                  <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
                    {snapshot.articles.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => requestNavigation('icerik-kutuphanesi')}
                    className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
                  >
                    İçerik Kütüphanesini İncele →
                  </button>
                </div>

                <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
                  <span className="text-xs text-[#625C56] block">Sayı Planı (v{activeIssuePlan?.version ?? 1})</span>
                  <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
                    {activeIssuePlan?.articles.length ?? 0} makale
                  </span>
                  <button
                    type="button"
                    onClick={() => requestNavigation('sayi-planlayici')}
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
                    onClick={() => requestNavigation('mizanpaj-calisma-alani')}
                    className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
                  >
                    Çalışma Alanını Başlat →
                  </button>
                </div>
              </div>

              {/* Interactive Synthetic Fixture Runner for Instant Verification */}
              <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
                  <div>
                    <h2 className="text-base font-semibold text-[#1C1917]">
                      Sentetik Test Fikstürleri (Gerçek ZIP/XML Ayrıştırıcı ve Güvenlik Doğrulaması)
                    </h2>
                    <p className="text-xs text-[#57534E]">
                      Aşağıdaki düğmeler gerçek ikili (binary) <code className="font-mono">.idml</code> ve <code className="font-mono">.docx</code> ZIP paketleri oluşturup sunucu ayrıştırıcısından geçirir:
                    </p>
                  </div>
                  <span className="text-xs font-mono text-[#625C56] whitespace-nowrap">
                    Bölüm 12 Kanıt Tabanlı Test Fikstürleri
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {SYNTHETIC_FIXTURES.map((fx) => (
                    <div
                      key={fx.key}
                      className="p-3.5 bg-white border border-[#E7E2D8] rounded flex flex-col justify-between gap-3 text-xs"
                    >
                      <div>
                        <div className="font-mono font-semibold text-[#1C1917]">{fx.label}</div>
                        <p className="text-[#57534E] mt-1">{fx.desc}</p>
                      </div>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleLoadFixture(fx.key)}
                        className="self-start px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-nowrap"
                      >
                        Fikstürü Ayrıştır ve Test Et
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              {/* Recent Imported Files Table */}
              <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md overflow-hidden">
                <div className="px-4 py-3 bg-[#F3EFE6] border-b border-[#E7E2D8] flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                    Projedeki Kaynak Dosyalar ve SHA-256 Kayıtları ({snapshot.files.length})
                  </span>
                  <span className="text-xs font-mono text-[#625C56]">Değiştirilemez Özgün Kopyalar</span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs bg-white">
                    <thead>
                      <tr className="border-b border-[#E7E2D8] text-[#57534E] bg-[#FBF9F5]">
                        <th className="py-2.5 px-3 font-semibold">Dosya Adı</th>
                        <th className="py-2.5 px-3 font-semibold">Tür</th>
                        <th className="py-2.5 px-3 font-semibold">Durum</th>
                        <th className="py-2.5 px-3 font-semibold">Prova Sınıfı</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Boyut / SHA-256</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E7E2D8]">
                      {snapshot.files.map((f) => (
                        <tr key={f.fileId} className="hover:bg-[#FBF9F5]">
                          <td className="py-2.5 px-3 font-semibold text-[#1C1917]">
                            {f.originalName}
                            {f.isSampleData && (
                              <span className="ml-2 font-mono text-[11px] text-[#9A3412]">
                                [ÖRNEK VERİ]
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono uppercase text-[#57534E]">{f.kind}</td>
                          <td className="py-2.5 px-3 text-[#44403C]">
                            <strong>{f.status}</strong> — {f.statusMessage}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[#57534E]">{f.proofKind}</td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#57534E] whitespace-nowrap">
                            {(f.sizeBytes / 1024).toFixed(1)} KB · {f.sha256.slice(0, 10)}…
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* VIEW 02: DERGİ ARŞİVİ & IDML INSPECTOR */}
          {activeNav === 'dergi-arsivi' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><IdmlInspectorView
              files={snapshot.files}
              idmlReports={snapshot.idmlReports}
              selectedFileId={selectedFileId}
              onSelectFile={setSelectedFileId}
              onUploadFile={handleUploadFile}
              onLoadFixture={handleLoadFixture}
              isBusy={isBusy}
            /></Suspense>
          )}

          {/* VIEW 03: TASARIM DNA'SI */}
          {activeNav === 'tasarim-dnasi' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><DesignDnaView designProfile={snapshot.designProfile} articles={snapshot.articles} /></Suspense>
          )}

          {/* VIEW 04: İÇERİK KÜTÜPHANESİ (DOCX) */}
          {activeNav === 'icerik-kutuphanesi' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><ManuscriptLibraryView
              articles={snapshot.articles}
              selectedArticleId={selectedArticleId}
              onSelectArticle={setSelectedArticleId}
              onUploadDocx={handleUploadFile}
              onLoadFixture={handleLoadFixture}
              onRequestAISuggestion={handleRequestAISuggestion}
              aiProposalsByArticleId={aiProposals}
              aiAvailable={Boolean(health?.aiProvider.available)}
              aiNotice={health?.aiProvider.notice ?? ''}
              isBusy={isBusy}
            /></Suspense>
          )}

          {/* VIEW 05: SAYI PLANLAYICI */}
          {activeNav === 'sayi-planlayici' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><IssuePlannerView
              projectId={selectedProjectId}
              plan={activeIssuePlan}
              articles={snapshot.articles}
              archetypes={snapshot.archetypes}
              idmlReports={snapshot.idmlReports}
              onSavePlan={handleSaveIssuePlan}
              onUnsavedChangesChange={setHasUnsavedIssuePlanChanges}
              onOpenLayoutSelection={openDesignerSelection}
              isBusy={isBusy}
              onTransitionApplied={() => refreshWorkspace(selectedProjectId)}
            /></Suspense>
          )}

          {/* VIEW 06: MİZANPAJ ÇALIŞMA ALANI */}
          {activeNav === 'mizanpaj-calisma-alani' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><LayoutWorkspaceView
              projectId={selectedProjectId}
              files={snapshot.files}
              idmlReports={snapshot.idmlReports}
              articles={snapshot.articles}
              onValidateOperation={handleValidateOperation}
              onRequestAISuggestion={handleRequestAISuggestion}
              aiAvailable={Boolean(health?.aiProvider.available)}
              isBusy={isBusy}
              plan={activeIssuePlan ?? undefined}
              issueCompositions={snapshot.issueCompositions}
              onComposeIssue={handleComposeIssue}
              workspaceSelection={designerSelection}
              onWorkspaceSelectionChange={setDesignerSelection}
            /></Suspense>
          )}

          {/* VIEW 07: KALİTE KONTROL */}
          {activeNav === 'kalite-kontrol' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><QualityControlView
              idmlReports={snapshot.idmlReports}
              articles={snapshot.articles}
              plan={activeIssuePlan}
              onOpenFinding={openDesignerSelection}
            /></Suspense>
          )}

          {/* VIEW 08: DIŞA AKTARIM */}
          {activeNav === 'disa-aktarim' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><ExportView
              projectId={selectedProjectId}
              plan={activeIssuePlan}
              idmlReports={snapshot.idmlReports}
              files={snapshot.files}
              onRunRenderJob={(adapterId, sourceFileId, idempotencyKey) =>
                api.runRenderJob({
                  adapterId,
                  projectId: selectedProjectId,
                  issuePlanId: activeIssuePlan?.planId ?? 'plan-demo-01',
                  sourceFileId,
                  idempotencyKey,
                })
              }
              onGenerateProductionOutput={(layoutFileId, idempotencyKey) => {
                if (!activeIssuePlan) return Promise.reject(new Error('Aktif sayı planı bulunamadı.'));
                return api.generateProductionOutput({
                  projectId: selectedProjectId,
                  planId: activeIssuePlan.planId,
                  layoutFileId,
                  idempotencyKey,
                });
              }}
              onLoadJobHistory={async (projectId) => (await api.listRenderJobs(projectId)).jobs}
              isBusy={isBusy}
            /></Suspense>
          )}

          {/* VIEW 09: AYARLAR */}
          {activeNav === 'ayarlar' && <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><SettingsView health={health} /></Suspense>}
        </main>
      </div>
    </div>
  );
}
