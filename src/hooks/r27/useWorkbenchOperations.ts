import {
  useCallback,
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
import type { StatusBannerState } from './workbenchMetadata.ts';
import type {
  WorkspaceOperationHandle,
  WorkspaceSessionController,
  WorkspaceSessionToken,
} from './workspaceSessionController.ts';
import {
  evaluateIssuePlanSwitch,
  resolveActiveIssuePlan,
  resolveActiveIssuePlanTransitions,
} from '../workbench-transitions.ts';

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

  const activeIssuePlan = resolveActiveIssuePlan(activeSnapshot);
  const activeIssuePlanTransitions = resolveActiveIssuePlanTransitions(
    activeSnapshot,
    activeIssuePlan
  );

  const selectIssuePlan = async (planId: string): Promise<boolean> => {
    if (!activeSnapshot || !selectedProjectId || isBusy || activeIssuePlan?.planId === planId) {
      return false;
    }
    const switchDecision = evaluateIssuePlanSwitch({
      nextPlanId: planId,
      hasUnsavedIssuePlanChanges,
    });
    if (!switchDecision.allowed) {
      setStatusBanner({
        type: 'error',
        text: switchDecision.blockedMessage,
      });
      return false;
    }
    if (activeSnapshot.project.isSampleData) {
      setStatusBanner({
        type: 'info',
        text: 'Örnek proje salt okunurdur; aktif sayı planı değiştirilemez.',
      });
      return false;
    }
    const plan = activeSnapshot.issuePlans.find(
      (p) => p.planId === planId && p.projectId === selectedProjectId
    );
    if (!plan) return false;

    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.setActiveIssuePlan(op.session.projectId, planId);
      if (!op.isCurrent()) return false;
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return false;
      setDesignerSelection(null);
      const first = [...plan.articles].sort((a, b) => a.position - b.position)[0];
      setSelectedArticleId(first?.articleId ?? null);
      const layouts = new Set(
        plan.articles.flatMap((a) => (a.targetIssueFileId ? [a.targetIssueFileId] : []))
      );
      const layout = layouts.size === 1 ? [...layouts][0] : undefined;
      if (layout && activeSnapshot.idmlReports[layout]) setSelectedIdmlFileId(layout);
      setSelectedPdfFileId('');
      setStatusBanner({
        type: 'success',
        text: `Aktif sayı planı güncellendi: ${res.plan?.issueTitle ?? plan.issueTitle}.`,
      });
      return true;
    } catch (err) {
      if (!op.isCurrent()) return false;
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
      return false;
    } finally {
      op.finish();
    }
  };

  const handleCreateIssuePlan = async (input: {
    issueTitle: string;
    issueNumber: string;
    targetPageBudget: number;
    activate?: boolean;
  }): Promise<VersionedIssuePlan> => {
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.createIssuePlan({
        projectId: op.session.projectId,
        issueTitle: input.issueTitle,
        issueNumber: input.issueNumber,
        targetPageBudget: input.targetPageBudget,
        activate: input.activate ?? true,
      });
      if (op.isCurrent()) {
        await refreshWorkspace(op.session.projectId, op.session);
      }
      if (op.isCurrent()) {
        setStatusBanner({
          type: 'success',
          text:
            input.activate === false
              ? `Yeni sayı planı oluşturuldu: ${res.plan.issueTitle}.`
              : `Yeni sayı planı oluşturuldu ve etkinleştirildi: ${res.plan.issueTitle}.`,
        });
      }
      return res.plan;
    } finally {
      op.finish();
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
    activeIssuePlanTransitions,
    selectIssuePlan,
    handleUploadFile,
    handleImportFolder,
    handleLoadFixture,
    handleCreateProject,
    handleCreateIssuePlan,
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
