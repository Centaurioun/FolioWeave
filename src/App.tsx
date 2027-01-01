import { EditorialDashboard } from './components/EditorialDashboard.tsx';
import { RetouchedRevision } from './components/RetouchedRevision.tsx';
import { ProductionHandoff } from './components/ProductionHandoff.tsx';
import { PublicationTemplates } from './components/PublicationTemplates.tsx';
import { ContinuationRequest } from './components/ContinuationRequest.tsx';
import { IssueImagePicker } from './components/IssueImagePicker.tsx';
import { IssueImageReview } from './components/IssueImageReview.tsx';
import { StructuralDeliveries } from './components/StructuralDeliveries.tsx';
import { EditorIssueBuilder } from './components/EditorIssueBuilder.tsx';
import { EditorProposals } from './components/EditorProposals.tsx';
import React, { Suspense, lazy } from 'react';
import { lazyView } from './components/lazyView.tsx';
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
} from 'lucide-react';
import { GlobalRecoveryBanner } from './components/OperatorStatusAndDiagnosticsPanel.tsx';
import { SidebarIssuePlanSwitcher } from './components/SidebarIssuePlanSwitcher.tsx';
import type { HealthResponse } from './lib/api.ts';
import { normalizeHealthDiagnostics } from './lib/health-diagnostics.ts';
import {
  NAV_SECTIONS,
  TOP_NAV_LINKS,
  useFolioWeaveWorkbench,
  type NavSectionId,
} from './hooks/useFolioWeaveWorkbench.ts';

const IdmlInspectorView = lazy(() => import('./components/IdmlInspectorView.tsx').then((module) => ({ default: module.IdmlInspectorView })));
const ManuscriptLibraryView = lazy(() => import('./components/ManuscriptLibraryView.tsx').then((module) => ({ default: module.ManuscriptLibraryView })));
const IssuePlannerView = lazy(() => import('./components/IssuePlannerView.tsx').then((module) => ({ default: module.IssuePlannerView })));
const LayoutWorkspaceView = lazy(() => import('./components/LayoutWorkspaceView.tsx').then((module) => ({ default: module.LayoutWorkspaceView })));
const DesignDnaView = lazyView(async () => (await import('./components/r25/DesignDnaWorkspaceView.tsx')).DesignDnaView);
const QualityControlView = lazyView(async () => (await import('./components/r25/QualityControlPanel.tsx')).QualityControlView);
const ExportView = lazyView(async () => (await import('./components/r25/ExportWorkspaceView.tsx')).ExportView);
const SettingsView = lazyView(async () => (await import('./components/r25/SettingsDetailView.tsx')).SettingsView);

const NAV_ICONS: Record<NavSectionId, React.ComponentType<{ className?: string }>> = {
  'kontrol-merkezi': LayoutGrid,
  'dergi-arsivi': FileArchive,
  'tasarim-dnasi': Compass,
  'icerik-kutuphanesi': FileText,
  'sayi-planlayici': BookOpen,
  'mizanpaj-calisma-alani': Layers,
  'kalite-kontrol': ClipboardCheck,
  'disa-aktarim': Download,
  ayarlar: Settings,
};

export interface AppProps {
  initialHealth?: HealthResponse | null;
}

export default function App({ initialHealth }: AppProps) {
  const {
    activeNav,
    setHasUnsavedIssuePlanChanges,
    hasUnsavedIssuePlanChanges,
    refreshAfterProposal,
    health,
    projects,
    selectedProjectId,
    snapshot,
    overviewCounts,
    filesPagination,
    articlesPagination,
    isLoadingMoreFiles,
    isLoadingMoreArticles,
    hydratingArticleId,
    hydratingIdmlFileId,
    loadMoreFiles,
    loadMoreArticles,
    selectedFileId,
    selectArchiveFile,
    selectedIdmlFileId,
    setSelectedIdmlFileId,
    selectedPdfFileId,
    setSelectedPdfFileId,
    selectedArticleId,
    setSelectedArticleId,
    designerSelection,
    setDesignerSelection,
    aiProposals,
    isBusy,
    statusBanner,
    clearStatusBanner,
    showNewProjectForm,
    setShowNewProjectForm,
    newProjName,
    setNewProjName,
    newPubTitle,
    setNewPubTitle,
    newIssn,
    setNewIssn,
    activeIssuePlan,
    selectIssuePlan,
    requestNavigation,
    selectProject,
    openNewProjectPanel,
    handleUploadFile,
    handleImportFolder,
    handleLoadFixture,
    handleCreateProject,
    handleCreateIssuePlan,
    handleLoadIssuePlanTransitions,
    handleSaveIssuePlan,
    handlePreviewIssuePlanOptimization,
    handleComposeIssue,
    handleValidateOperation,
    openDesignerSelection,
    handleRequestAISuggestion,
    runRenderJob,
    generateProductionOutput,
    loadJobHistory,
    selectedDesignEraId,
    viewedDesignProfile,
    viewedDesignDna,
    isViewedDesignEraSynced,
    isLoadingDesignEra,
    designEraError,
    designDnaActionError,
    retryDesignEraLoad,
    clearDesignDnaActionError,
    handleExtractDesignDna,
    handleSelectDesignEra,
    handleReviewDesignDnaRule,
    handleReviewDesignDnaArchetype,
    handleRecordDesignDnaOverride,
  } = useFolioWeaveWorkbench();

  const effectiveHealth = health ?? initialHealth ?? null;
  const healthVm = normalizeHealthDiagnostics(effectiveHealth);
  const [guideTarget, setGuideTarget] = React.useState<NavSectionId | null>(null);
  function followGuide(section: NavSectionId) {
    if (requestNavigation(section)) setGuideTarget(section);
  }
  React.useEffect(() => {
    if (!guideTarget) return;
    if (guideTarget === activeNav && activeNav === 'icerik-kutuphanesi') return;
    if (guideTarget === activeNav) document.getElementById('fw-workspace-view')?.focus();
    setGuideTarget(null);
  }, [activeNav, guideTarget]);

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
          {TOP_NAV_LINKS.map((link) => (
            <button
              key={link.id}
              type="button"
              onClick={() => requestNavigation(link.id)}
              className={`hover:text-[#1C1917] transition-colors whitespace-nowrap shrink-0 ${
                activeNav === link.id ? 'text-[#9A3412] underline underline-offset-4' : ''
              }`}
            >
              {link.label}
            </button>
          ))}
        </nav>

        {/* Zone 3: 1 primary action */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={() => openNewProjectPanel('toggle')}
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
                disabled={!projects.length}
                value={selectedProjectId}
                onChange={(e) => {
                  selectProject(e.target.value);
                }}
                className="w-full px-2.5 py-2 text-xs font-medium bg-white border border-[#D6CEBE] rounded-md text-[#1C1917] focus:outline-none focus:border-[#9A3412]"
              >
                {!projects.length && <option value="">{health ? 'Yayın seçilmedi' : 'Yayınlar yükleniyor…'}</option>}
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

            {/* Active Issue Plan Switcher */}
            {snapshot && (
              <SidebarIssuePlanSwitcher
                issuePlans={snapshot.issuePlans}
                activeIssuePlan={activeIssuePlan}
                onSelectIssuePlan={selectIssuePlan}
              />
            )}

            {/* 9 Editorial Navigation Items */}
            <nav aria-label="Ana Çalışma Alanı Bölümleri" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-2 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
              {NAV_SECTIONS.map((item) => {
                const Icon = NAV_ICONS[item.id];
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
            <div className="break-words [overflow-wrap:anywhere]">Faz: {healthVm.phaseLabel}</div>
            <div>
              AI Durumu:{' '}
              <span className={healthVm.aiStatus.available ? 'text-[#137A3B]' : 'text-[#625C56]'}>
                {healthVm.aiStatus.label}
              </span>
            </div>
            <div>InDesign UXP: {healthVm.indesignRenderer.label}</div>
            <div className="break-words [overflow-wrap:anywhere]">Depolama: {healthVm.storageModeLabel}</div>
          </div>
        </aside>

        {/* Main Content Viewport */}
        <main id="main-content" tabIndex={-1} className="flex-1 min-w-0 p-6 lg:p-8 max-w-7xl w-full mx-auto space-y-6">
          {snapshot && <ProductionHandoff plans={snapshot.issuePlans} records={snapshot.issueCompositions}
            blocked={isBusy || hasUnsavedIssuePlanChanges} open={planId=>{
              if (!requestNavigation('disa-aktarim')) return false;
              selectIssuePlan(planId);
              return true;
            }} />}
          {snapshot && activeIssuePlan?.derivedFrom?.purpose==='manuscript-revision' &&
            <RetouchedRevision key={activeIssuePlan.planId+':'+activeIssuePlan.version} plan={activeIssuePlan}
              files={snapshot.files} disabled={isBusy||hasUnsavedIssuePlanChanges} />}
          {snapshot && snapshot.issuePlans.length > 1 && activeIssuePlan && (
            <section className="flex flex-wrap items-center gap-3 rounded border bg-white px-4 py-3 text-sm">
              <label className="flex flex-wrap items-center gap-2 font-semibold">Çalışılan sayı
                <select id="fw-active-issue" className="max-w-full rounded border px-2 py-1 font-normal"
                  value={activeIssuePlan.planId} disabled={isBusy || hasUnsavedIssuePlanChanges}
                  onChange={event => selectIssuePlan(event.target.value)}>
                  {snapshot.issuePlans.map(plan => <option key={plan.planId} value={plan.planId}>
                    {plan.issueNumber} · {plan.issueTitle} · Sürüm {plan.version}
                  </option>)}
                </select>
              </label>
              <span>{activeIssuePlan.articles.length} yazı · {activeIssuePlan.targetPageBudget} sayfa hedefi</span>
              {activeIssuePlan.publicationTemplate && <div className="w-full">
                <p>Seçilen şablon · <bdi>{snapshot.files.find(f => f.fileId === activeIssuePlan.publicationTemplate?.layoutFileId &&
                  f.sha256 === activeIssuePlan.publicationTemplate?.layoutSha256)?.sanitizedName ?? 'Kaynak bulunamadı'}</bdi>
                  {' · '}{activeIssuePlan.publicationTemplate.referenceHashes.length} referans sayı</p>
                {snapshot.designDna?.stateVersion !== activeIssuePlan.publicationTemplate.designVersion &&
                  <p>Yayın profili değişmiş veya erişilemiyor. Bu taslak ilk seçimdeki şablonu koruyor.</p>}
              </div>}
              {activeIssuePlan.derivedFrom && <details className="w-full">
                <summary className="cursor-pointer">Taslağın kaynağı ve değişen yazılar</summary>
                {snapshot.issuePlans.filter(parent => parent.planId === activeIssuePlan.derivedFrom?.planId &&
                  parent.projectId === activeIssuePlan.projectId && parent.planId !== activeIssuePlan.planId).map(parent =>
                  <div key={parent.planId} className="space-y-1 py-2">
                    <p><bdi>{parent.issueTitle}</bdi> · Kaynak sürüm {activeIssuePlan.derivedFrom?.version}</p>
                    {parent.version !== activeIssuePlan.derivedFrom?.version && <p>Kaynak plan daha sonra değişti. Güncel sürüm {parent.version}.</p>}
                    <button type="button" disabled={isBusy || hasUnsavedIssuePlanChanges} className="underline"
                      onClick={() => selectIssuePlan(parent.planId)}>Kaynak planın güncel sürümüne dön</button>
                  </div>)}
                {activeIssuePlan.derivedFrom.purpose === 'profile-template' && <p>Yayın şablonundan oluşturulan taslak</p>}
                {activeIssuePlan.derivedFrom.purpose === 'continuation' && <p>Devam sayfası taslağı</p>}
                {activeIssuePlan.derivedFrom.changes.map(change => <p key={change.position}>
                  {change.position}. yazı · <bdi>{snapshot.files.find(f => f.sha256 === change.originalSha256)?.sanitizedName ?? 'Kaynak bulunamadı'}</bdi>
                  {' → '}<bdi>{snapshot.files.find(f => f.sha256 === change.replacementSha256)?.sanitizedName ?? 'Yeni dosya bulunamadı'}</bdi>
                </p>)}
              </details>}
              {hasUnsavedIssuePlanChanges && <p>Sayı değiştirmeden önce planı kaydedin veya değişiklikleri geri alın.</p>}
            </section>
          )}
          {effectiveHealth?.agentProposalsEnabled && effectiveHealth.automaticLocal && snapshot && !snapshot.project.isSampleData &&
            <EditorIssueBuilder key={snapshot.project.projectId} automatic snapshot={snapshot}
              disabled={isBusy || hasUnsavedIssuePlanChanges} review={refreshAfterProposal} />}
          {effectiveHealth?.agentProposalsEnabled && !effectiveHealth.automaticLocal && (
            <EditorProposals snapshot={snapshot} disabled={isBusy || hasUnsavedIssuePlanChanges} onChanged={refreshAfterProposal} />
          )}
          {/* Conditional Global Recovery Diagnostics Banner */}
          <GlobalRecoveryBanner
            health={effectiveHealth}
            onOpenSettings={() => requestNavigation('ayarlar')}
          />

          {/* Prominent Sample Data Separation Banner (Rule 8) */}
          {snapshot?.project.isSampleData && (
            <div className="p-3.5 bg-[#FFFBEB] border border-[#F59E0B] rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-[#92400E]">
              <div>
                <strong>ÖRNEK VERİ (SAMPLE DATA):</strong> Şu anda sentetik test fikstürleriyle oluşturulan örnek dergi projesini inceliyorsunuz. Bu veriler kullanıcı dosyalarından üretilmiş gibi sunulmaz. Kendi gerçek dosyalarınızla çalışmak için dosya yükleyebilir veya temiz bir proje açabilirsiniz.
              </div>
              <button
                type="button"
                onClick={() => openNewProjectPanel('open')}
                className="px-3 py-1.5 text-xs font-medium text-[#92400E] border border-[#D97706] bg-white hover:bg-[#FEF3C7] rounded whitespace-nowrap shrink-0"
              >
                Temiz Proje Oluştur
              </button>
            </div>
          )}

          {/* Global Status / Error Notification Banner */}
          {statusBanner && (
            <div
              id="global-status-banner"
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
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <span>{statusBanner.text}</span>
                  {statusBanner.type === 'error' && !snapshot && (
                    <button type="button" disabled={isBusy} className="block mt-2 underline"
                      onClick={() => { clearStatusBanner(); void refreshAfterProposal(); }}>
                      Yayınları yeniden yükle
                    </button>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={clearStatusBanner}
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
                    autoFocus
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

          {!snapshot && health && !projects.length && !isBusy && !showNewProjectForm && statusBanner?.type !== 'error' && (
            <section className="space-y-3 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-5">
              <h1 className="text-2xl font-semibold">İlk sayınızı hazırlayın</h1>
              <p className="text-sm text-[#57534E]">
                Yayın projesi oluşturun. Ardından Word belgelerini, görselleri ve önceki sayıların IDML kopyalarını seçin.
              </p>
              <button type="button" className="rounded bg-stone-900 px-3 py-2 text-sm text-white"
                onClick={() => openNewProjectPanel('open')}>İlk yayını oluştur</button>
            </section>
          )}

          <div id="fw-workspace-view" tabIndex={-1} className="space-y-6"
            role="group" aria-label={NAV_SECTIONS.find(section => section.id === activeNav)?.label}>
          {/* VIEW 01: KONTROL MERKEZİ */}
          {activeNav === 'kontrol-merkezi' && snapshot && (
            <EditorialDashboard
              snapshot={snapshot}
              activeIssuePlan={activeIssuePlan}
              statusBanner={Boolean(statusBanner)}
              isBusy={isBusy}
              canDraft={Boolean(effectiveHealth?.agentProposalsEnabled)}
              handleUploadFile={handleUploadFile}
              handleLoadFixture={handleLoadFixture}
              followGuide={followGuide}
              totalFilesCount={overviewCounts?.files ?? filesPagination?.total}
              hasMoreFiles={Boolean(filesPagination?.hasMore)}
              isLoadingMoreFiles={isLoadingMoreFiles}
              onLoadMoreFiles={loadMoreFiles}
            />
          )}

          {/* VIEW 02: DERGİ ARŞİVİ & IDML INSPECTOR */}
          {activeNav === 'dergi-arsivi' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><IdmlInspectorView
              files={snapshot.files}
              idmlReports={snapshot.idmlReports}
              selectedFileId={selectedFileId}
              onSelectFile={selectArchiveFile}
              onUploadFile={handleUploadFile}
              onLoadFixture={handleLoadFixture}
              isBusy={isBusy}
              totalFilesCount={overviewCounts?.files}
              hasMoreFiles={Boolean(filesPagination?.hasMore)}
              isLoadingMoreFiles={isLoadingMoreFiles}
              onLoadMoreFiles={loadMoreFiles}
              hydratingFileId={hydratingIdmlFileId}
            /></Suspense>
          )}

          {/* VIEW 03: TASARIM DNA'SI */}
          {activeNav === 'tasarim-dnasi' && snapshot && effectiveHealth?.agentProposalsEnabled && !snapshot.project.isSampleData &&
            <PublicationTemplates snapshot={snapshot} plan={activeIssuePlan}
              automatic={effectiveHealth.automaticLocal} onChanged={refreshAfterProposal} disabled={isBusy || hasUnsavedIssuePlanChanges}
              key={[snapshot.project.projectId, snapshot.designDna?.stateVersion, activeIssuePlan?.planId,
                activeIssuePlan?.version, snapshot.files.length, snapshot.issuePlans.length].join(':')} />}
          {activeNav === 'tasarim-dnasi' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><DesignDnaView
              designProfile={viewedDesignProfile ?? snapshot.designProfile}
              designDna={viewedDesignDna ?? snapshot.designDna}
              articles={snapshot.articles}
              idmlCount={overviewCounts?.idmlReports ?? Object.keys(snapshot.idmlReports).length}
              isBusy={isBusy}
              selectedEraId={selectedDesignEraId}
              isLoadingEra={isLoadingDesignEra}
              isEraSynced={isViewedDesignEraSynced}
              eraError={designEraError}
              actionError={designDnaActionError}
              onRetryEraLoad={retryDesignEraLoad}
              onDismissActionError={clearDesignDnaActionError}
              onExtractDesignDna={handleExtractDesignDna}
              onSelectEra={handleSelectDesignEra}
              onReviewRule={handleReviewDesignDnaRule}
              onReviewArchetype={handleReviewDesignDnaArchetype}
              onRecordOverride={handleRecordDesignDnaOverride}
            /></Suspense>
          )}

          {/* VIEW 04: İÇERİK KÜTÜPHANESİ (DOCX) */}
          {activeNav === 'icerik-kutuphanesi' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><ManuscriptLibraryView
              projectId={selectedProjectId}
              articles={snapshot.articles}
              selectedArticleId={selectedArticleId}
              onSelectArticle={setSelectedArticleId}
              onUploadDocx={handleUploadFile}
              onImportFolder={handleImportFolder}
              focusFolder={guideTarget === 'icerik-kutuphanesi'}
              onReviewImport={() => followGuide('kontrol-merkezi')}
              onLoadFixture={handleLoadFixture}
              onRequestAISuggestion={handleRequestAISuggestion}
              aiProposalsByArticleId={aiProposals}
              aiAvailable={Boolean(health?.aiProvider.available)}
              aiNotice={health?.aiProvider.notice ?? ''}
              isBusy={isBusy}
              totalArticlesCount={overviewCounts?.articles}
              hasMoreArticles={Boolean(articlesPagination?.hasMore)}
              isLoadingMoreArticles={isLoadingMoreArticles}
              onLoadMoreArticles={loadMoreArticles}
              hydratingArticleId={hydratingArticleId}
              onReviewArchetypes={() => requestNavigation('sayi-planlayici')}
            /></Suspense>
          )}

          {/* VIEW 05: SAYI PLANLAYICI */}
          {activeNav === 'sayi-planlayici' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><IssuePlannerView key={activeIssuePlan?.planId}
              plan={activeIssuePlan}
              issuePlans={snapshot.issuePlans}
              isSampleProject={snapshot.project.isSampleData}
              articles={snapshot.articles}
              archetypes={snapshot.archetypes}
              idmlReports={snapshot.idmlReports}
              onSelectIssuePlan={selectIssuePlan}
              onCreateIssuePlan={handleCreateIssuePlan}
              onLoadTransitions={handleLoadIssuePlanTransitions}
              onSavePlan={handleSaveIssuePlan}
              onPreviewOptimization={handlePreviewIssuePlanOptimization}
              onUnsavedChangesChange={setHasUnsavedIssuePlanChanges}
              onOpenLayoutSelection={openDesignerSelection}
              isBusy={isBusy}
            /></Suspense>
          )}

          {/* VIEW 06: MİZANPAJ ÇALIŞMA ALANI */}
          {activeNav === 'mizanpaj-calisma-alani' && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><LayoutWorkspaceView
              projectId={selectedProjectId}
              files={snapshot?.files ?? []}
              idmlReports={snapshot?.idmlReports ?? {}}
              articles={snapshot?.articles ?? []}
              selectedIdmlFileId={selectedIdmlFileId}
              onSelectIdmlFile={setSelectedIdmlFileId}
              selectedPdfFileId={selectedPdfFileId}
              onSelectPdfFile={setSelectedPdfFileId}
              onValidateOperation={handleValidateOperation}
              onRequestAISuggestion={handleRequestAISuggestion}
              aiAvailable={Boolean(health?.aiProvider.available)}
              isBusy={isBusy}
              plan={activeIssuePlan ?? undefined}
              issueCompositions={snapshot?.issueCompositions}
              onComposeIssue={handleComposeIssue}
              workspaceSelection={designerSelection}
              onWorkspaceSelectionChange={setDesignerSelection}
            /></Suspense>
          )}

          {activeNav === 'kalite-kontrol' && snapshot && activeIssuePlan && effectiveHealth?.agentProposalsEnabled &&
            <ContinuationRequest key={activeIssuePlan.planId + ':' + activeIssuePlan.version}
              plan={activeIssuePlan} snapshot={snapshot} automatic={effectiveHealth.automaticLocal}
              onChanged={refreshAfterProposal} disabled={isBusy || hasUnsavedIssuePlanChanges} />}

          {activeNav === 'kalite-kontrol' && snapshot && activeIssuePlan && effectiveHealth?.agentProposalsEnabled &&
            <IssueImagePicker key={activeIssuePlan.planId + ':' + activeIssuePlan.version} plan={activeIssuePlan}
              articles={snapshot.articles} files={snapshot.files} disabled={isBusy || hasUnsavedIssuePlanChanges}
              onChanged={refreshAfterProposal} />}

          {activeNav === 'kalite-kontrol' && snapshot && activeIssuePlan && !hasUnsavedIssuePlanChanges &&
            <IssueImageReview key={activeIssuePlan.planId + ':' + activeIssuePlan.version} plan={activeIssuePlan} />}

          {/* VIEW 07: KALİTE KONTROL */}
          {activeNav === 'kalite-kontrol' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><QualityControlView key={activeIssuePlan?.planId}
              idmlReports={snapshot.idmlReports}
              articles={snapshot.articles}
              articleTypographyAudits={snapshot.articleTypographyAudits}
              plan={activeIssuePlan}
              onOpenFinding={openDesignerSelection}
            /></Suspense>
          )}

          {activeNav === 'disa-aktarim' && snapshot && activeIssuePlan && (
            <StructuralDeliveries key={activeIssuePlan.planId + ':' + activeIssuePlan.version}
              plan={activeIssuePlan} records={snapshot.issueCompositions} reports={snapshot.idmlReports} files={snapshot.files} />
          )}

          {/* VIEW 08: DIŞA AKTARIM */}
          {activeNav === 'disa-aktarim' && snapshot && (
            <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><ExportView key={activeIssuePlan?.planId}
              projectId={selectedProjectId}
              plan={activeIssuePlan}
              idmlReports={snapshot.idmlReports}
              files={snapshot.files}
              health={effectiveHealth}
              onRunRenderJob={runRenderJob}
              onGenerateProductionOutput={generateProductionOutput}
              onLoadJobHistory={loadJobHistory}
              isBusy={isBusy}
            /></Suspense>
          )}

          {/* VIEW 09: AYARLAR */}
          {activeNav === 'ayarlar' && <Suspense fallback={<p role="status">Bölüm yükleniyor…</p>}><SettingsView health={effectiveHealth} /></Suspense>}
          </div>
        </main>
      </div>
    </div>
  );
}
