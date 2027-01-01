import {
  useCallback,
  useState,
  type Dispatch,
  type FormEvent,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type {
  AIArticleProposal,
  EditOperation,
  IdmlInspectionReport,
  IssueCompositionRequest,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  ReviewedSectionTransition,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';
import { folderDigest, type ImportFolder } from '../../components/IssueFolderImport.tsx';
import {
  ApiHttpError,
  type api,
  type HealthResponse,
  type IssuePlanOptimizePreviewPayload,
  type WorkspaceSnapshot,
} from '../../lib/api.ts';
import {
  hasRevisionGap,
  patchStoreWithComposition,
  patchStoreWithIngestedFile,
  patchStoreWithIssuePlan,
  type NormalizedProjectStore,
} from '../../lib/workspace-store.ts';
import {
  DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE,
  evaluateIssuePlanSwitch,
  reconcileActiveIssuePlanSelection,
} from '../workbenchIssuePlanState.ts';
import type { NavSectionId, StatusBannerState } from './workbenchMetadata.ts';
import type {
  WorkspaceOperationHandle,
  WorkspaceSessionController,
  WorkspaceSessionToken,
} from './workspaceSessionController.ts';
import type { ReloadSlicesOptions } from './useProjectLoader.ts';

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

function resolvePreferredIssuePlanId(
  issueSelection: { projectId: string; planId: string } | null,
  selectedProjectId: string,
  issueStorageKey: string
): string | null {
  if (issueSelection?.projectId === selectedProjectId) return issueSelection.planId;
  if (!selectedProjectId) return null;
  return readStoredIssuePlanId(issueStorageKey);
}

function findFirstPlanArticleId(plan: VersionedIssuePlan): string | null {
  const first = [...plan.articles].sort((a, b) => a.position - b.position)[0];
  return first?.articleId ?? null;
}

function resolveSingleTargetLayout(
  plan: VersionedIssuePlan,
  activeSnapshot: WorkspaceSnapshot | null
): string | undefined {
  const layouts = new Set(
    plan.articles.flatMap((article) =>
      article.targetIssueFileId ? [article.targetIssueFileId] : []
    )
  );
  if (layouts.size !== 1) return undefined;
  const [layout] = layouts;
  return layout && activeSnapshot?.idmlReports[layout] ? layout : undefined;
}

function isPlanAndLayoutAligned(
  activeIssuePlan: VersionedIssuePlan | null,
  targetProjectId: string,
  input: IssueCompositionRequest,
  layout: UploadedFileRecord | undefined
): boolean {
  if (!activeIssuePlan || !layout) return false;
  if (activeIssuePlan.projectId !== targetProjectId || input.projectId !== targetProjectId) {
    return false;
  }
  if (activeIssuePlan.planId !== input.planId || activeIssuePlan.version !== input.planVersion) {
    return false;
  }
  return layout.sha256 === input.idmlSourceSha256;
}

function assertArticleMatchesSnapshot(
  activeSnapshot: WorkspaceSnapshot,
  item: IssueCompositionRequest['articles'][number]
): void {
  const article = activeSnapshot.articles.find(
    (candidate) => candidate.articleId === item.articleId
  );
  const docx = activeSnapshot.files.find(
    (file) => file.fileId === item.docxFileId && file.kind === 'docx'
  );
  const mismatch =
    !article ||
    !docx ||
    article.sourceFileId !== item.docxFileId ||
    article.sourceSha256 !== item.docxSha256 ||
    docx.sha256 !== item.docxSha256;
  if (mismatch) {
    throw new Error(`Makale ${item.articleId} kaynağı onaylanan tekliften sonra değişti.`);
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
  if (!isPlanAndLayoutAligned(activeIssuePlan, targetProjectId, input, layout)) {
    throw new Error('Proje, kaynak IDML veya sayı planı onaylanan tekliften sonra değişti.');
  }
  for (const item of input.articles) {
    assertArticleMatchesSnapshot(activeSnapshot, item);
  }
}

type ImportFolderItem = Parameters<ImportFolder>[1][number];
type ImportFolderNotify = Parameters<ImportFolder>[3];

async function readStableFileCopy(item: ImportFolderItem): Promise<File | null> {
  try {
    const copy = new File([await item.file.arrayBuffer()], item.file.name, {
      type: item.file.type,
    });
    return (await folderDigest(copy)) === item.sha256 ? copy : null;
  } catch {
    return null;
  }
}

function classifyUploadOutcome(result: {
  file: UploadedFileRecord;
  artifactStorage?: { status?: string };
}): 'rejected' | 'storage' | 'partial' | 'added' {
  if (result.file.status !== 'parsed' && result.file.status !== 'partially-parsed') {
    return 'rejected';
  }
  if (result.artifactStorage?.status === 'failed') return 'storage';
  if (result.file.status === 'partially-parsed') return 'partial';
  return 'added';
}

async function importSingleFolderItem(
  context: {
    apiClient: typeof api;
    projectId: string;
    op: WorkspaceOperationHandle;
    signal: AbortSignal;
    known: Set<string>;
    notify: ImportFolderNotify;
  },
  item: ImportFolderItem
): Promise<boolean> {
  const { apiClient, projectId, op, signal, known, notify } = context;
  if (signal.aborted || !op.isCurrent()) return false;
  if (known.has(item.sha256)) {
    notify(item.position, 'duplicate');
    return true;
  }
  const copy = await readStableFileCopy(item);
  if (!copy) {
    notify(item.position, 'changed');
    return true;
  }
  if (signal.aborted || !op.isCurrent()) return false;
  try {
    const result = await apiClient.uploadFile(projectId, copy);
    if (!op.isCurrent()) return false;
    if (result.file.projectId !== projectId || result.file.sha256 !== item.sha256) {
      notify(item.position, 'uncertain');
      return false;
    }
    const outcome = classifyUploadOutcome(result);
    if (outcome !== 'rejected') known.add(item.sha256);
    notify(item.position, outcome);
    return true;
  } catch {
    if (op.isCurrent()) notify(item.position, 'uncertain');
    return false;
  }
}

export interface UseWorkbenchOperationsOptions {
  apiClient: typeof api;
  sessionController: WorkspaceSessionController;
  activeNav: NavSectionId;
  selectedProjectId: string;
  activeSnapshot: WorkspaceSnapshot | null;
  projectStoreRef: MutableRefObject<NormalizedProjectStore | null>;
  setProjectStore: Dispatch<SetStateAction<NormalizedProjectStore | null>>;
  health: HealthResponse | null;
  isBusy: boolean;
  hasUnsavedIssuePlanChanges: boolean;
  refreshOverview: (
    projectId: string,
    boundSession?: WorkspaceSessionToken,
    reloadSlices?: ReloadSlicesOptions
  ) => Promise<boolean>;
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
  activeNav,
  selectedProjectId,
  activeSnapshot,
  projectStoreRef,
  setProjectStore,
  health,
  isBusy,
  hasUnsavedIssuePlanChanges,
  refreshOverview,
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
      res: {
        file: UploadedFileRecord;
        idmlReport?: IdmlInspectionReport;
        article?: StructuredArticle;
        designDnaExtraction?:
          | { status: 'completed'; stateVersion: number }
          | { status: 'failed'; retryable: boolean; error: string }
          | { status: 'skipped' };
        projectRevision?: number;
      },
      banner: StatusBannerState
    ) => {
      if (!op.isCurrent()) return;
      const previousRevision = projectStoreRef.current?.projectRevision ?? 0;
      setProjectStore((prev) =>
        prev && prev.projectId === op.session.projectId
          ? patchStoreWithIngestedFile(prev, res)
          : prev
      );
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

      const expectedRevisionStep = res.designDnaExtraction?.status === 'completed' ? 2 : 1;
      if (
        res.designDnaExtraction?.status === 'completed' ||
        res.file.kind === 'idml' ||
        hasRevisionGap(previousRevision, res.projectRevision, expectedRevisionStep)
      ) {
        await refreshOverview(op.session.projectId, op.session);
      }
    },
    [
      projectStoreRef,
      refreshOverview,
      setProjectStore,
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
      await refreshOverview(op.session.projectId, op.session, { files: true });
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: errorText,
      });
    },
    [refreshOverview, setStatusBanner]
  );

  const handleImportFolder: ImportFolder = async (projectId, items, signal, notify) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    try {
      if (op.session.projectId !== projectId || !op.isCurrent() || signal.aborted) return;
      const known = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        const page = await apiClient.listProjectFiles(projectId, { limit: 100, cursor, signal });
        for (const file of page.items) {
          if (file.status === 'parsed' || file.status === 'partially-parsed') {
            known.add(file.sha256);
          }
        }
        if (!page.hasMore || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const context = { apiClient, projectId, op, signal, known, notify };
      for (const item of items) {
        const shouldContinue = await importSingleFolderItem(context, item);
        if (!shouldContinue) break;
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

  const [issueSelection, setIssueSelection] = useState<{
    projectId: string;
    planId: string;
  } | null>(null);
  const issueStorageKey = 'folioweave.activeIssue.' + selectedProjectId;
  const preferredId = resolvePreferredIssuePlanId(
    issueSelection,
    selectedProjectId,
    issueStorageKey
  );
  const resolvedPlanId = reconcileActiveIssuePlanSelection(
    activeSnapshot?.issuePlans ?? [],
    preferredId
  );
  const activeIssuePlan =
    (resolvedPlanId
      ? activeSnapshot?.issuePlans.find((plan) => plan.planId === resolvedPlanId)
      : null) ?? null;

  function selectIssuePlan(planId: string): boolean {
    const outcome = evaluateIssuePlanSwitch({
      activeNav,
      currentPlanId: activeIssuePlan?.planId ?? null,
      nextPlanId: planId,
      hasUnsavedIssuePlanChanges,
    });
    if (!outcome.allowed) {
      setStatusBanner({ type: 'info', text: outcome.blockedMessage });
      return false;
    }
    if (isBusy) return false;
    if (outcome.nextPlanId === activeIssuePlan?.planId) return true;
    const plan = activeSnapshot?.issuePlans.find(
      (p) => p.planId === outcome.nextPlanId && p.projectId === selectedProjectId
    );
    if (!plan) return false;
    setIssueSelection({ projectId: selectedProjectId, planId: outcome.nextPlanId });
    persistIssuePlanId(issueStorageKey, outcome.nextPlanId);
    setStatusBanner(null);
    setDesignerSelection(null);
    setSelectedArticleId(findFirstPlanArticleId(plan));
    const singleLayout = resolveSingleTargetLayout(plan, activeSnapshot);
    if (singleLayout) setSelectedIdmlFileId(singleLayout);
    setSelectedPdfFileId('');
    return true;
  }

  const handleCreateIssuePlan = useCallback(
    async (payload: {
      issueTitle: string;
      issueNumber: string;
      targetPageBudget: number;
    }): Promise<{ plan: VersionedIssuePlan; warnings: string[] } | null> => {
      if (!activeSnapshot || activeSnapshot.project.isSampleData) {
        const message =
          'Örnek projede yeni sayı planı oluşturulamaz; önce gerçek bir yayın projesi seçin.';
        setStatusBanner({ type: 'error', text: message });
        throw new Error(message);
      }
      if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
        setStatusBanner({ type: 'info', text: DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE });
        return null;
      }
      const op = sessionController.beginOperation({ trackBusy: true });
      setStatusBanner(null);
      try {
        const targetProjectId = op.session.projectId;
        const res = await apiClient.createIssuePlan({
          projectId: targetProjectId,
          publicationId: activeIssuePlan?.publicationId ?? `pub-${targetProjectId}`,
          issueTitle: payload.issueTitle.trim(),
          issueNumber: payload.issueNumber.trim(),
          targetPageBudget: payload.targetPageBudget,
        });
        if (!op.isCurrent()) return null;
        setIssueSelection({ projectId: targetProjectId, planId: res.plan.planId });
        persistIssuePlanId('folioweave.activeIssue.' + targetProjectId, res.plan.planId);
        await refreshWorkspace(targetProjectId, op.session);
        if (!op.isCurrent()) return null;
        setStatusBanner({
          type: 'success',
          text: `Yeni sayı planı oluşturuldu: Sayı ${res.plan.issueNumber} — ${res.plan.issueTitle} (${res.plan.planId}).`,
        });
        return res;
      } catch (err) {
        if (op.isCurrent()) {
          setStatusBanner({ type: 'error', text: (err as Error).message });
        }
        throw err;
      } finally {
        op.finish();
      }
    },
    [
      activeIssuePlan?.publicationId,
      activeNav,
      activeSnapshot,
      apiClient,
      hasUnsavedIssuePlanChanges,
      refreshWorkspace,
      sessionController,
      setStatusBanner,
    ]
  );

  const handleLoadIssuePlanTransitions = useCallback(
    async (planId: string): Promise<IssuePlanTransitionAuditRecord[] | null> => {
      if (!planId) return [];
      const op = sessionController.beginOperation({ trackBusy: false });
      try {
        const res = await apiClient.listIssuePlanTransitions(planId);
        if (!op.isCurrent()) return null;
        return res.transitions;
      } finally {
        op.finish();
      }
    },
    [apiClient, sessionController]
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
      const previousRevision = projectStoreRef.current?.projectRevision ?? 0;
      const res = await apiClient.updateIssuePlan(planId, payload);
      if (op.isCurrent()) {
        setStatusBanner(null);
        setProjectStore((prev) =>
          prev && prev.projectId === op.session.projectId
            ? patchStoreWithIssuePlan(prev, res.plan, res.projectRevision)
            : prev
        );
        if (hasRevisionGap(previousRevision, res.projectRevision)) {
          await refreshOverview(op.session.projectId, op.session);
        }
      }
      return { warnings: res.warnings, plan: res.plan, transitionRecord: res.transitionRecord };
    } catch (err) {
      if (
        op.isCurrent() &&
        ((err instanceof ApiHttpError && err.status === 409) ||
          (err instanceof Error && err.message.includes('SURUM_CAKISMASI')))
      ) {
        await refreshOverview(op.session.projectId, op.session, { issuePlans: true });
      }
      throw err;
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
      const previousRevision = projectStoreRef.current?.projectRevision ?? 0;
      const result = await apiClient.composeIdml(input);
      if (op.isCurrent()) {
        setProjectStore((prev) =>
          prev && prev.projectId === targetProjectId
            ? patchStoreWithComposition(prev, result.composition, result.projectRevision)
            : prev
        );
        if (hasRevisionGap(previousRevision, result.projectRevision)) {
          await refreshOverview(targetProjectId, op.session);
        }
      }
      return result;
    } catch (err) {
      if (op.isCurrent() && err instanceof ApiHttpError && err.status === 409) {
        await refreshOverview(op.session.projectId, op.session, { compositions: true });
      }
      throw err;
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
      const message = (err as Error).message;
      setStatusBanner({
        type: 'info',
        text:
          message === 'AI_CONSENT_CANCELLED'
            ? 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.'
            : message,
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
    selectedPlanId: resolvedPlanId,
    activeIssuePlan,
    selectIssuePlan,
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
    handleRequestAISuggestion,
    runRenderJob,
    generateProductionOutput,
    loadJobHistory,
  };
}
