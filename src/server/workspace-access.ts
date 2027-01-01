import path from 'node:path';
import type { ApprovalClaimJournal } from './approval-claim-journal.ts';
import type { LocalApprovalStore } from './approval-store.ts';
import type { LocalArtifactStore } from './artifact-store.ts';
import type { NativeJobStore } from './native-job-store.ts';
import { ProjectRepository } from './repository.ts';
import {
  acquireProjectWriterLease,
  assertProjectRepositoryWritable,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  isProjectRepositoryBound,
  tryAcquireProjectWriterLease,
  withProjectWriterOperation,
  type ProjectWriterLease,
  type WriterFenceToken,
} from './writer-authority.ts';
import {
  initializeAutoModeAuthority,
  initializeBoundServerStores,
  inspectRestoreQuarantineMarker,
  resolveDefaultExecutionAuthorityRoot,
  verifyNonQuarantinedWorkspaceCapability,
  type RestoreQuarantineState,
  type VerifiedNonQuarantinedWorkspaceCapability,
} from '../../r01/server-startup-helpers.ts';

const READ_ONLY_WORKSPACE_BRAND = Symbol('FolioWeaveReadOnlyWorkspaceHandle');
const WRITABLE_WORKSPACE_BRAND = Symbol('FolioWeaveWritableWorkspaceHandle');

export type BoundServerStores = Awaited<ReturnType<typeof initializeBoundServerStores>>;

export interface WorkspaceStoreOverrides {
  now?: () => number;
  jobStore?: NativeJobStore;
  artifactStore?: LocalArtifactStore;
  approvalStore?: LocalApprovalStore;
  claimJournal?: ApprovalClaimJournal;
}

export interface OpenReadOnlyWorkspaceOptions extends WorkspaceStoreOverrides {
  projectsRoot?: string;
  repository?: ProjectRepository;
  ensureInitialized?: boolean;
  explicitExecutionAuthorityRoot?: string;
  initializeStores?: boolean;
}

export interface ReadOnlyWorkspaceHandle {
  readonly [READ_ONLY_WORKSPACE_BRAND]: true;
  readonly mode: 'read-only';
  readonly dataRoot: string;
  readonly projectsRoot: string;
  readonly repository: ProjectRepository;
  readonly restoreQuarantine: boolean;
  readonly quarantine: RestoreQuarantineState;
  readonly executionAuthorityRoot: string;
  readonly stores?: BoundServerStores;
}

export interface WritableAuthorityInitOptions {
  automaticLocal: boolean;
  explicitAuthorityRoot: boolean;
  envApprovalHmacKey?: string;
}

export interface OpenWritableWorkspaceParams extends WorkspaceStoreOverrides {
  dataRoot: string;
  projectsRoot?: string;
  repository?: ProjectRepository;
  createRoot?: boolean;
  adjustRootPermissions?: boolean;
  beforeAcquireLease?: () => Promise<void> | void;
  ensureInitialized?: boolean;
  explicitExecutionAuthorityRoot?: string;
  initializeAuthority?: WritableAuthorityInitOptions;
  initializeStores?: boolean;
  withinWriterOperation?: boolean;
}

export interface WritableWorkspaceHandle {
  readonly [WRITABLE_WORKSPACE_BRAND]: true;
  readonly mode: 'read-write';
  readonly dataRoot: string;
  readonly projectsRoot: string;
  readonly repository: ProjectRepository;
  readonly restoreQuarantine: false;
  readonly executionAuthorityRoot: string;
  readonly capability: VerifiedNonQuarantinedWorkspaceCapability;
  readonly lease?: ProjectWriterLease;
  readonly writerFenceToken: WriterFenceToken;
  readonly approvalHmacKey?: string;
  readonly stores?: BoundServerStores;
  release(): Promise<void>;
  releaseSync(): void;
}

export type TryOpenWritableWorkspaceResult =
  | { readonly acquired: true; readonly workspace: WritableWorkspaceHandle }
  | { readonly acquired: false; readonly reason: 'lock-held' | 'lock-unavailable'; readonly message: string };

export type OpenWorkspaceAccessParams =
  | ({ readonly mode: 'read-only'; readonly dataRoot: string } & OpenReadOnlyWorkspaceOptions)
  | ({ readonly mode: 'read-write' } & OpenWritableWorkspaceParams);

function resolveProjectsRoot(dataRoot: string, explicitProjectsRoot?: string): string {
  return path.resolve(explicitProjectsRoot ?? path.join(dataRoot, 'projects-v1'));
}

function resolveAuthorityRoot(
  dataRoot: string,
  quarantined: boolean,
  explicitAuthorityRoot?: string,
): string {
  const defaultRoot = resolveDefaultExecutionAuthorityRoot(dataRoot);
  if (quarantined) return path.resolve(defaultRoot);
  return path.resolve(explicitAuthorityRoot ?? defaultRoot);
}

function resolveReadOnlyRepository(
  projectsRoot: string,
  provided?: ProjectRepository,
): ProjectRepository {
  if (!provided) {
    return new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
  }
  if (!provided.isReadOnly) {
    throw new Error('PROJECT_READ_ONLY_REPOSITORY_REQUIRED');
  }
  return provided;
}

export async function openReadOnlyWorkspace(
  dataRoot: string,
  options: OpenReadOnlyWorkspaceOptions = {},
): Promise<ReadOnlyWorkspaceHandle> {
  const resolvedDataRoot = path.resolve(dataRoot);
  const quarantine = inspectRestoreQuarantineMarker(resolvedDataRoot);
  const projectsRoot = resolveProjectsRoot(resolvedDataRoot, options.projectsRoot);
  const repository = resolveReadOnlyRepository(projectsRoot, options.repository);
  if (options.ensureInitialized !== false) {
    await repository.ensureInitialized();
  }
  const executionAuthorityRoot = resolveAuthorityRoot(
    resolvedDataRoot,
    quarantine.quarantined,
    options.explicitExecutionAuthorityRoot,
  );
  const stores = options.initializeStores
    ? await initializeBoundServerStores({
        dataRoot: resolvedDataRoot,
        readOnly: true,
        repository,
        now: options.now,
        jobStore: options.jobStore,
        artifactStore: options.artifactStore,
        approvalStore: options.approvalStore,
        claimJournal: options.claimJournal,
      })
    : undefined;
  return Object.freeze({
    [READ_ONLY_WORKSPACE_BRAND]: true as const,
    mode: 'read-only' as const,
    dataRoot: resolvedDataRoot,
    projectsRoot,
    repository,
    restoreQuarantine: quarantine.quarantined,
    quarantine,
    executionAuthorityRoot,
    ...(stores ? { stores } : {}),
  });
}

async function initializeWritableState(params: {
  dataRoot: string;
  projectsRoot: string;
  executionAuthorityRoot: string;
  capability: VerifiedNonQuarantinedWorkspaceCapability;
  repository: ProjectRepository;
  writerFenceToken: WriterFenceToken;
  options: OpenWritableWorkspaceParams;
}): Promise<{ approvalHmacKey?: string; stores?: BoundServerStores }> {
  const { dataRoot, executionAuthorityRoot, capability, repository, writerFenceToken, options } = params;
  if (options.ensureInitialized !== false) {
    assertProjectRepositoryWritable(repository);
    await repository.ensureInitialized();
    assertProjectRepositoryWritable(repository);
  }
  const approvalHmacKey = options.initializeAuthority
    ? await initializeAutoModeAuthority({
        dataRoot,
        executionAuthorityRoot,
        explicitAuthorityRoot: options.initializeAuthority.explicitAuthorityRoot,
        envApprovalHmacKey: options.initializeAuthority.envApprovalHmacKey,
        automaticLocal: options.initializeAuthority.automaticLocal,
        readOnly: false,
        workspaceCapability: capability,
        repository,
        writerFenceToken,
      })
    : undefined;
  const stores = options.initializeStores
    ? await initializeBoundServerStores({
        dataRoot,
        readOnly: false,
        workspaceCapability: capability,
        writerFenceToken,
        repository,
        now: options.now,
        jobStore: options.jobStore,
        artifactStore: options.artifactStore,
        approvalStore: options.approvalStore,
        claimJournal: options.claimJournal,
      })
    : undefined;
  return { approvalHmacKey, stores };
}

function buildWritableHandle(params: {
  dataRoot: string;
  projectsRoot: string;
  executionAuthorityRoot: string;
  capability: VerifiedNonQuarantinedWorkspaceCapability;
  repository: ProjectRepository;
  lease?: ProjectWriterLease;
  writerFenceToken: WriterFenceToken;
  approvalHmacKey?: string;
  stores?: BoundServerStores;
}): WritableWorkspaceHandle {
  const { lease } = params;
  return Object.freeze({
    [WRITABLE_WORKSPACE_BRAND]: true as const,
    mode: 'read-write' as const,
    dataRoot: params.dataRoot,
    projectsRoot: params.projectsRoot,
    repository: params.repository,
    restoreQuarantine: false as const,
    executionAuthorityRoot: params.executionAuthorityRoot,
    capability: params.capability,
    ...(lease ? { lease } : {}),
    writerFenceToken: params.writerFenceToken,
    ...(params.approvalHmacKey !== undefined ? { approvalHmacKey: params.approvalHmacKey } : {}),
    ...(params.stores ? { stores: params.stores } : {}),
    release: async () => {
      if (lease) await lease.release();
    },
    releaseSync: () => {
      if (lease) lease.releaseSync();
    },
  });
}

async function finalizeWritableHandle(params: {
  dataRoot: string;
  projectsRoot: string;
  capability: VerifiedNonQuarantinedWorkspaceCapability;
  repository: ProjectRepository;
  lease?: ProjectWriterLease;
  writerFenceToken: WriterFenceToken;
  options: OpenWritableWorkspaceParams;
}): Promise<WritableWorkspaceHandle> {
  const executionAuthorityRoot = resolveAuthorityRoot(
    params.dataRoot,
    false,
    params.options.explicitExecutionAuthorityRoot,
  );
  const runInit = () => initializeWritableState({
    dataRoot: params.dataRoot,
    projectsRoot: params.projectsRoot,
    executionAuthorityRoot,
    capability: params.capability,
    repository: params.repository,
    writerFenceToken: params.writerFenceToken,
    options: params.options,
  });
  const initialized = params.options.withinWriterOperation
    ? await withProjectWriterOperation(params.repository, runInit)
    : await runInit();
  return buildWritableHandle({
    dataRoot: params.dataRoot,
    projectsRoot: params.projectsRoot,
    executionAuthorityRoot,
    capability: params.capability,
    repository: params.repository,
    lease: params.lease,
    writerFenceToken: params.writerFenceToken,
    approvalHmacKey: initialized.approvalHmacKey,
    stores: initialized.stores,
  });
}

async function openWithAcquiredLease(params: {
  dataRoot: string;
  projectsRoot: string;
  capability: VerifiedNonQuarantinedWorkspaceCapability;
  lease: ProjectWriterLease;
  options: OpenWritableWorkspaceParams;
}): Promise<WritableWorkspaceHandle> {
  try {
    const repository = new ProjectRepository(params.projectsRoot);
    bindProjectRepository(params.lease, repository);
    const writerFenceToken = getLeaseWriterFenceToken(params.lease);
    return await finalizeWritableHandle({
      dataRoot: params.dataRoot,
      projectsRoot: params.projectsRoot,
      capability: params.capability,
      repository,
      lease: params.lease,
      writerFenceToken,
      options: params.options,
    });
  } catch (error) {
    await params.lease.release();
    throw error;
  }
}

export async function openWritableWorkspace(
  params: OpenWritableWorkspaceParams,
): Promise<WritableWorkspaceHandle> {
  const dataRoot = path.resolve(params.dataRoot);
  const capability = verifyNonQuarantinedWorkspaceCapability(dataRoot);
  const projectsRoot = resolveProjectsRoot(dataRoot, params.projectsRoot);

  if (params.repository) {
    if (!isProjectRepositoryBound(params.repository)) {
      throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
    }
    return finalizeWritableHandle({
      dataRoot,
      projectsRoot,
      capability,
      repository: params.repository,
      writerFenceToken: getProjectWriterFenceToken(params.repository),
      options: params,
    });
  }

  if (params.beforeAcquireLease) {
    await params.beforeAcquireLease();
  }
  const lease = await acquireProjectWriterLease(dataRoot, {
    createRoot: params.createRoot,
    adjustRootPermissions: params.adjustRootPermissions,
  });
  return openWithAcquiredLease({ dataRoot, projectsRoot, capability, lease, options: params });
}

export async function tryOpenWritableWorkspace(
  params: OpenWritableWorkspaceParams,
): Promise<TryOpenWritableWorkspaceResult> {
  const dataRoot = path.resolve(params.dataRoot);
  const capability = verifyNonQuarantinedWorkspaceCapability(dataRoot);
  const projectsRoot = resolveProjectsRoot(dataRoot, params.projectsRoot);

  if (params.beforeAcquireLease) {
    await params.beforeAcquireLease();
  }
  const leaseAttempt = await tryAcquireProjectWriterLease(dataRoot, {
    createRoot: params.createRoot,
    adjustRootPermissions: params.adjustRootPermissions,
  });
  if (!leaseAttempt.acquired) {
    return leaseAttempt;
  }
  const workspace = await openWithAcquiredLease({
    dataRoot,
    projectsRoot,
    capability,
    lease: leaseAttempt.lease,
    options: params,
  });
  return { acquired: true, workspace };
}

export function openWorkspaceAccess(
  params: { readonly mode: 'read-only'; readonly dataRoot: string } & OpenReadOnlyWorkspaceOptions,
): Promise<ReadOnlyWorkspaceHandle>;
export function openWorkspaceAccess(
  params: { readonly mode: 'read-write' } & OpenWritableWorkspaceParams,
): Promise<WritableWorkspaceHandle>;
export function openWorkspaceAccess(
  params: OpenWorkspaceAccessParams,
): Promise<ReadOnlyWorkspaceHandle | WritableWorkspaceHandle> {
  if (params.mode === 'read-only') {
    return openReadOnlyWorkspace(params.dataRoot, params);
  }
  return openWritableWorkspace(params);
}
