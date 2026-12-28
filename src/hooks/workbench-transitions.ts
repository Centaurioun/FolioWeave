import type {
  IssuePlanTransitionAuditRecord,
  ProjectRecord,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';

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

export const DIRTY_PLAN_NAV_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı var. Taslağı kaydedin veya güncel planı yükleyip taslağı bırakın; diğer bölümlere geçiş bu sırada engellendi.';

export const DIRTY_PLAN_PROJECT_SWITCH_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı var. Proje değiştirmeden önce taslağı kaydedin veya güncel planı yükleyip taslağı bırakın.';

export const DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı var. Aktif sayı planını değiştirmeden önce taslağı kaydedin veya güncel planı yükleyip taslağı bırakın.';

export const DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı varken Story Flow ve mizanpaj incelemesine geçilemez.';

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
  nextPlanId: string;
  hasUnsavedIssuePlanChanges: boolean;
}): IssuePlanSwitchResult {
  if (input.hasUnsavedIssuePlanChanges) {
    return {
      allowed: false,
      blockedMessage: DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE,
    };
  }
  return {
    allowed: true,
    nextPlanId: input.nextPlanId,
  };
}

export function resolveActiveIssuePlan(
  snapshot: Pick<WorkspaceSnapshot, 'project' | 'issuePlans'> | null | undefined,
): VersionedIssuePlan | null {
  if (!snapshot || snapshot.issuePlans.length === 0) return null;
  const activeId = snapshot.project.activeIssuePlanId;
  if (activeId) {
    const matched = snapshot.issuePlans.find((plan) => plan.planId === activeId);
    if (matched) return matched;
  }
  return snapshot.issuePlans[0] ?? null;
}

export function resolveActiveIssuePlanTransitions(
  snapshot: Pick<WorkspaceSnapshot, 'issuePlanTransitionsByPlanId'> | null | undefined,
  activePlan: VersionedIssuePlan | null,
): IssuePlanTransitionAuditRecord[] {
  if (!snapshot || !activePlan) return [];
  return snapshot.issuePlanTransitionsByPlanId?.[activePlan.planId] ?? [];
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
  current: WorkspaceFileSelection,
): WorkspaceFileSelection {
  const archiveFiles = files.filter(
    (file) => file.kind === 'idml' || file.kind === 'pdf' || file.kind === 'unsupported',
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
  current: WorkspaceFileSelection,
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
  storedPreferredId: string | null,
): string {
  if (projects.some((project) => project.projectId === currentProjectId)) {
    return currentProjectId;
  }
  if (storedPreferredId && projects.some((project) => project.projectId === storedPreferredId)) {
    return storedPreferredId;
  }
  return projects[0]?.projectId ?? '';
}
