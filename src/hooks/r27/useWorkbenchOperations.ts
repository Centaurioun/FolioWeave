import {
  useCallback,
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from 'react';
import type {
  AIArticleProposal,
  EditOperation,
  IssueCompositionRequest,
  IssuePlanArticleItem,
  ReviewedSectionTransition,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';
import { folderDigest, type ImportFolder } from '../../components/IssueFolderImport.tsx';
import type {
  api,
  HealthResponse,
  IssuePlanOptimizePreviewPayload,
  WorkspaceSnapshot,
} from '../../lib/api.ts';
import type { CreateIssuePlanRequestPayload } from '../../lib/issuePlanCloning.ts';
import {
  evaluateIssuePlanSwitch,
  resolveActiveIssuePlan,
} from '../../lib/workbenchIssuePlanState.ts';
import type { StatusBannerState } from './workbenchMetadata.ts';
import type {
  WorkspaceOperationHandle,
  WorkspaceSessionController,
  WorkspaceSessionToken,
} from './workspaceSessionController.ts';

function readStoredIssuePlanId(storageKey: string): string | null {
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    /* Session-only selection. */
    return null;
  }
}

function persistIssuePlanId(storageKey: string, planId: string): void {
  try {
    window.localStorage.setItem(storageKey, planId);
  } catch {
    /* Session-only selection. */
  }
}

function assertComposeIssuePreconditions(
  activeSnapshot: WorkspaceSnapshot | null,
  activeIssuePlan: VersionedIssuePlan | null,
  targetProjectId: string,
  input: IssueCompositionRequest
): void {
  if (!activeSnapshot || activeSnapshot.project.isSampleData) {
    throw new Error('Gerçek bir yayın projesi seçilmelidir; örnek proje salt okunurdur.');
  }
  const layout = activeSnapshot.files.find(
    (file) => file.fileId === input.idmlSourceFileId && file.kind === 'idml'
  );
  if (
    !activeIssuePlan ||
    activeIssuePlan.projectId !== targetProjectId ||
    activeIssuePlan.planId !== input.planId ||
    activeIssuePlan.version !== input.planVersion ||
    input.projectId !== targetProjectId ||
    !layout ||
    layout.sha256 !== input.idmlSourceSha256
  ) {
    throw new Error('Proje, kaynak IDML veya sayı planı onaylanan tekliften sonra değişti.');
  }
  for (const item of input.articles) {
    const article = activeSnapshot.articles.find(
      (candidate) => candidate.articleId === item.articleId
    );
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
}

export interface UseWorkbenchOperationsOptions {
  apiClient: typeof api;
  sessionController: WorkspaceSessionController;
  selectedProjectId: string;
  activeSnapshot: WorkspaceSnapshot | null;
  health: HealthResponse | null;
  isBusy: boolean;
  hasUnsavedIssuePlanChanges: boolean;
  refreshWorkspace: (projectId: string, boundSession?: WorkspaceSessionToken) => Promise<boolean>;
  resetProjectSelectionState: () => void;
  activateProjectSession: (nextProjectId: string) => void;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
  setSelectedFileId: Dispatch<SetStateAction<string | null>>;
  setSelectedIdmlFileId: Dispatch<SetStateAction<string>>;
  setSelectedPdfFileId: Dispatch<SetStateAction<string>>;
  setSelectedArticleId: Dispatch<SetStateAction<string | null>>;
  setDesignerSelection: Dispatch<SetStateAction<DesignerWorkspaceSelection | null>>;
  setAiProposals: Dispatch<SetStateAction<Record<string, AIArticleProposal>>>;
  newProjName: string;
  newPubTitle: string;
  newIssn: string;
  setNewProjName: Dispatch<SetStateAction<string>>;
  setNewPubTitle: Dispatch<SetStateAction<string>>;
  setNewIssn: Dispatch<SetStateAction<string>>;
  setShowNewProjectForm: Dispatch<SetStateAction<boolean>>;
  selectedPlanId?: string | null;
  onSelectedPlanIdChange?: (planId: string | null) => void;
}

export function useWorkbenchOperations({
  apiClient,
  sessionController,
  selectedProjectId,
  activeSnapshot,
  health,
  isBusy,
  hasUnsavedIssuePlanChanges,
  refreshWorkspace,
  resetProjectSelectionState,
  activateProjectSession,
  setStatusBanner,
  setSelectedFileId,
  setSelectedIdmlFileId,
  setSelectedPdfFileId,
  setSelectedArticleId,
  setDesignerSelection,
  setAiProposals,
  newProjName,
  newPubTitle,
  newIssn,
  setNewProjName,
  setNewPubTitle,
  setNewIssn,
  setShowNewProjectForm,
  selectedPlanId = null,
  onSelectedPlanIdChange,
}: UseWorkbenchOperationsOptions) {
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
    [
      refreshWorkspace,
      setSelectedArticleId,
      setSelectedFileId,
      setSelectedIdmlFileId,
      setSelectedPdfFileId,
      setStatusBanner,
    ]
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
    [refreshWorkspace, setStatusBanner]
  );

  const handleImportFolder: ImportFolder = async (projectId, items, signal, notify) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    try {
      if (op.session.projectId !== projectId || !op.isCurrent() || signal.aborted) return;
      const workspace = await apiClient.getProjectSnapshot(projectId, signal);
      const known = new Set(
        workspace.files
          .filter((file) => file.status === 'parsed' || file.status === 'partially-parsed')
          .map((file) => file.sha256)
      );
      for (const item of items) {
        if (signal.aborted || !op.isCurrent()) break;
        if (known.has(item.sha256)) {
          notify(item.position, 'duplicate');
          continue;
        }
        let copy: File;
        try {
          copy = new File([await item.file.arrayBuffer()], item.file.name, { type: item.file.type });
          if ((await folderDigest(copy)) !== item.sha256) {
            notify(item.position, 'changed');
            continue;
          }
        } catch {
          notify(item.position, 'changed');
          continue;
        }
        if (signal.aborted || !op.isCurrent()) break;
        try {
          const result = await apiClient.uploadFile(projectId, copy);
          if (!op.isCurrent()) break;
          if (result.file.projectId !== projectId || result.file.sha256 !== item.sha256) {
            notify(item.position, 'uncertain');
            break;
          }
          if (result.file.status !== 'parsed' && result.file.status !== 'partially-parsed') {
            notify(item.position, 'rejected');
            continue;
          }
          known.add(item.sha256);
          notify(
            item.position,
            result.artifactStorage?.status === 'failed'
              ? 'storage'
              : result.file.status === 'partially-parsed'
                ? 'partial'
                : 'added'
          );
        } catch {
          if (op.isCurrent()) notify(item.position, 'uncertain');
          break;
        }
      }
    } finally {
      try {
        if (op.isCurrent() && op.session.projectId === projectId) {
          await refreshWorkspace(projectId, op.session);
        }
      } finally {
        op.finish();
      }
    }
  };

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
      onSelectedPlanIdChange?.(null);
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

  const [issueSelection, setIssueSelection] = useState<{
    projectId: string;
    planId: string;
  } | null>(null);
  const issueStorageKey = 'folioweave.activeIssue.' + selectedProjectId;
  const preferredId =
    selectedPlanId ??
    (issueSelection?.projectId === selectedProjectId
      ? issueSelection.planId
      : selectedProjectId
        ? readStoredIssuePlanId(issueStorageKey)
        : null);
  const activeIssuePlan = resolveActiveIssuePlan(activeSnapshot?.issuePlans, preferredId);

  const selectIssuePlan = useCallback(
    (planId: string): boolean => {
      const outcome = evaluateIssuePlanSwitch({
        currentPlanId: activeIssuePlan?.planId ?? selectedPlanId,
        nextPlanId: planId,
        hasUnsavedIssuePlanChanges,
      });
      if (!outcome.allowed) {
        setStatusBanner({ type: 'info', text: outcome.blockedMessage });
        return false;
      }
      if (isBusy) return false;
      if (activeIssuePlan?.planId === planId) return true;
      const plan = activeSnapshot?.issuePlans.find(
        (p) => p.planId === planId && p.projectId === selectedProjectId
      );
      if (!plan) return false;
      setStatusBanner(null);
      setIssueSelection({ projectId: selectedProjectId, planId });
      persistIssuePlanId(issueStorageKey, planId);
      onSelectedPlanIdChange?.(planId);
      setDesignerSelection(null);
      const first = [...plan.articles].sort((a, b) => a.position - b.position)[0];
      setSelectedArticleId(first?.articleId ?? null);
      const layouts = new Set(
        plan.articles.flatMap((a) => (a.targetIssueFileId ? [a.targetIssueFileId] : []))
      );
      const layout = layouts.size === 1 ? [...layouts][0] : undefined;
      if (layout && activeSnapshot?.idmlReports[layout]) setSelectedIdmlFileId(layout);
      setSelectedPdfFileId('');
      return true;
    },
    [
      activeIssuePlan?.planId,
      activeSnapshot?.idmlReports,
      activeSnapshot?.issuePlans,
      hasUnsavedIssuePlanChanges,
      isBusy,
      issueStorageKey,
      onSelectedPlanIdChange,
      selectedPlanId,
      selectedProjectId,
      setDesignerSelection,
      setSelectedArticleId,
      setSelectedIdmlFileId,
      setSelectedPdfFileId,
      setStatusBanner,
    ]
  );

  const handleCreateIssuePlan = async (payload: CreateIssuePlanRequestPayload) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    try {
      const res = await apiClient.createIssuePlan(payload);
      if (op.isCurrent()) {
        setStatusBanner(null);
        await refreshWorkspace(op.session.projectId, op.session);
        if (op.isCurrent()) {
          setIssueSelection({ projectId: op.session.projectId, planId: res.plan.planId });
          persistIssuePlanId('folioweave.activeIssue.' + op.session.projectId, res.plan.planId);
          onSelectedPlanIdChange?.(res.plan.planId);
        }
      }
      return res;
    } finally {
      op.finish();
    }
  };

  const handleListIssuePlanTransitions = useCallback(
    (planId: string) => apiClient.listIssuePlanTransitions(planId),
    [apiClient]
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
      assertComposeIssuePreconditions(activeSnapshot, activeIssuePlan, targetProjectId, input);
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

  return {
    activeIssuePlan,
    selectIssuePlan,
    handleCreateIssuePlan,
    handleListIssuePlanTransitions,
    handleUploadFile,
    handleImportFolder,
    handleLoadFixture,
    handleCreateProject,
    handleSaveIssuePlan,
    handlePreviewIssuePlanOptimization,
    handleComposeIssue,
    handleValidateOperation,
    handleRequestAISuggestion,
    runRenderJob,
    generateProductionOutput,
    loadJobHistory,
  };
}
