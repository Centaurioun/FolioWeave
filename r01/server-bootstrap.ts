import path from 'node:path';
import type { ProjectRepository } from '../src/server/repository.ts';
import type { LocalArtifactStore } from '../src/server/artifact-store.ts';
import {
  assertArtifactStoreWriterFenceBinding,
  bindArtifactStoreWriterFence,
} from '../src/server/artifact-store.ts';
import type { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  assertNativeJobStoreWriterFenceBinding,
  bindNativeJobStoreWriterFence,
} from '../src/server/native-job-store.ts';
import type { LocalApprovalStore } from '../src/server/approval-store.ts';
import {
  assertApprovalStoreWriterFenceBinding,
  bindApprovalStoreWriterFence,
} from '../src/server/approval-store.ts';
import type { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import {
  assertApprovalClaimJournalWriterFenceBinding,
  bindApprovalClaimJournalWriterFence,
} from '../src/server/approval-claim-journal.ts';
import type { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import {
  assertProjectRepositoryWritable,
  isProjectRepositoryBound,
  isProjectWriterAuthorityError,
  type ProjectWriterLease,
  type WriterFenceToken,
} from '../src/server/writer-authority.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from '../src/server/graceful-shutdown.ts';
import type {
  EnsureSourceArtifactForFileFn,
  PersistCommittedSourceArtifactFn,
} from './server-context.ts';

export interface BoundPersistenceStores {
  jobStore: NativeJobStore;
  artifactStore: LocalArtifactStore;
  approvalStore: LocalApprovalStore;
  claimJournal: ApprovalClaimJournal;
}

export interface WritableServerStores extends BoundPersistenceStores {
  nativeDiscovery: NativeDiscoverySessionStore;
}

export function isValidPortNumber(port: number): boolean {
  if (!Number.isInteger(port)) return false;
  return port >= 1 && port <= 65_535;
}

export function parseEnvServerPort(rawPort: string | undefined): number {
  const port = rawPort ? Number(rawPort) : 3000;
  if (!isValidPortNumber(port)) {
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }
  return port;
}

export function assertServerRepositoryAccess(readOnly: boolean, repository: ProjectRepository): void {
  if (readOnly) {
    if (!repository.isReadOnly) {
      throw new Error('PROJECT_READ_ONLY_REPOSITORY_REQUIRED');
    }
    return;
  }
  if (!isProjectRepositoryBound(repository)) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
}

export function bindPersistenceStoreFences(
  stores: BoundPersistenceStores,
  writerFenceToken: WriterFenceToken | undefined,
): void {
  if (!writerFenceToken) return;
  // Validate every injected persistence dependency before mutating any instance's
  // binding. A late mismatch must not strand earlier stores on a partial setup.
  assertNativeJobStoreWriterFenceBinding(stores.jobStore, writerFenceToken);
  assertArtifactStoreWriterFenceBinding(stores.artifactStore, writerFenceToken);
  assertApprovalStoreWriterFenceBinding(stores.approvalStore, writerFenceToken);
  assertApprovalClaimJournalWriterFenceBinding(stores.claimJournal, writerFenceToken);
  bindNativeJobStoreWriterFence(stores.jobStore, writerFenceToken);
  bindArtifactStoreWriterFence(stores.artifactStore, writerFenceToken);
  bindApprovalStoreWriterFence(stores.approvalStore, writerFenceToken);
  bindApprovalClaimJournalWriterFence(stores.claimJournal, writerFenceToken);
}

export async function loadWritableServerStores(
  repository: ProjectRepository,
  stores: WritableServerStores,
): Promise<void> {
  await Promise.all([stores.artifactStore.load(), stores.jobStore.load()]);
  assertProjectRepositoryWritable(repository);
  await stores.jobStore.recover();
  assertProjectRepositoryWritable(repository);
  await stores.approvalStore.load();
  assertProjectRepositoryWritable(repository);
  await stores.claimJournal.load();
  assertProjectRepositoryWritable(repository);
  await stores.claimJournal.reconcileApprovalClaims({
    approvalStore: stores.approvalStore,
    jobStore: stores.jobStore,
  });
  assertProjectRepositoryWritable(repository);
  await stores.nativeDiscovery.load();
  assertProjectRepositoryWritable(repository);
}

function matchesSourceArtifact(
  item: { kind: string; projectId: string; sha256: string; sizeBytes: number },
  projectId: string,
  sha256: string,
  sizeBytes?: number,
): boolean {
  if (item.kind !== 'source') return false;
  if (item.projectId !== projectId) return false;
  if (item.sha256 !== sha256) return false;
  if (sizeBytes !== undefined && item.sizeBytes !== sizeBytes) return false;
  return true;
}

async function storeCommittedSourceArtifact(
  artifactStore: LocalArtifactStore,
  assertWritable: () => void,
  projectId: string,
  file: { sha256: string; sizeBytes: number },
  bytes: Buffer,
) {
  const artifacts = await artifactStore.list();
  const existing = artifacts.find((item) => matchesSourceArtifact(item, projectId, file.sha256, file.sizeBytes));
  if (existing) {
    return { artifact: existing, artifactStorage: { status: 'stored' as const, artifactId: existing.artifactId, alreadyPresent: true } };
  }
  assertWritable();
  const artifact = await artifactStore.putSource({ projectId, bytes });
  if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
    throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
  }
  return { artifact, artifactStorage: { status: 'stored' as const, artifactId: artifact.artifactId, alreadyPresent: false } };
}

function formatSourceArtifactFailure(err: unknown) {
  if (isProjectWriterAuthorityError(err)) throw err;
  const message = (err as Error).message;
  return { artifact: null, artifactStorage: { status: 'failed' as const, retryable: !/poisoned/i.test(message), error: message } };
}

function createPersistCommittedSourceArtifact(
  artifactStore: LocalArtifactStore,
  assertWritable: () => void,
): PersistCommittedSourceArtifactFn {
  return async (projectId, file, bytes) => {
    try {
      return await storeCommittedSourceArtifact(artifactStore, assertWritable, projectId, file, bytes);
    } catch (err) {
      return formatSourceArtifactFailure(err);
    }
  };
}

function createEnsureSourceArtifactForFile(
  repository: ProjectRepository,
  artifactStore: LocalArtifactStore,
  assertWritable: () => void,
): EnsureSourceArtifactForFileFn {
  return async (file) => {
    const artifacts = await artifactStore.list();
    const existing = artifacts.find((item) => matchesSourceArtifact(item, file.projectId, file.sha256));
    if (existing) return existing;
    const bytes = repository.getFileBuffer(file.fileId);
    if (!bytes) throw new Error('SOURCE_ARTIFACT_NOT_FOUND');
    assertWritable();
    const created = await artifactStore.putSource({ projectId: file.projectId, bytes });
    if (created.sha256 !== file.sha256) throw new Error('SOURCE_ARTIFACT_IDENTITY_MISMATCH');
    return created;
  };
}

export function createSourceArtifactHelpers(
  repository: ProjectRepository,
  artifactStore: LocalArtifactStore,
  assertWritable: () => void,
): {
  persistCommittedSourceArtifact: PersistCommittedSourceArtifactFn;
  ensureSourceArtifactForFile: EnsureSourceArtifactForFileFn;
} {
  return {
    persistCommittedSourceArtifact: createPersistCommittedSourceArtifact(artifactStore, assertWritable),
    ensureSourceArtifactForFile: createEnsureSourceArtifactForFile(repository, artifactStore, assertWritable),
  };
}

function logShutdownFailure(error: unknown): void {
  const phase = error instanceof ServerShutdownPhaseError ? error.phase : 'shutdown';
  console.error(
    `FolioWeave shutdown failed during ${phase}; process termination was withheld and writer authority was not confirmed released.`,
    error,
  );
}

export function registerServerShutdownHandlers(params: {
  listener: { listening: boolean; close(callback: (error?: Error) => void): unknown; once(event: 'close', cb: () => void): unknown };
  spa: { close: () => Promise<void> };
  lease: ProjectWriterLease;
  cleanupTokenFile: () => void;
  onShutdownStart?: () => void;
  beforeDrain?: () => void | Promise<void>;
}): void {
  const { listener, spa, lease, cleanupTokenFile, onShutdownStart, beforeDrain } = params;
  const cleanup = () => {
    cleanupTokenFile();
    lease.releaseSync();
  };
  let shutdownStarted = false;
  let shutdownKeepAlive: NodeJS.Timeout | undefined;
  const finishShutdown = (signal: NodeJS.Signals, spaError: unknown) => {
    if (shutdownKeepAlive) clearInterval(shutdownKeepAlive);
    if (spaError !== undefined) {
      console.error('FolioWeave SPA shutdown reported an error after the writer lease drained.', spaError);
    }
    process.removeListener('SIGTERM', handleSignal);
    process.removeListener('SIGINT', handleInterrupt);
    process.kill(process.pid, signal);
  };
  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    onShutdownStart?.();
    shutdownKeepAlive = setInterval(() => {
      console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
    }, 30_000);
    void Promise.resolve(beforeDrain?.())
      .catch(() => undefined)
      .then(() => closeServerAndDrainWriter(listener, spa, lease, { beforeLeaseRelease: cleanupTokenFile }))
      .then(({ spaError }) => finishShutdown(signal, spaError), logShutdownFailure);
  };
  const handleSignal = () => shutdown('SIGTERM');
  const handleInterrupt = () => shutdown('SIGINT');
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleInterrupt);
  listener.once('close', cleanupTokenFile);
  process.once('exit', cleanup);
}

export function resolveMaterializationWorkspace(dataRoot: string, configured?: string): string {
  return path.resolve(configured ?? path.join(dataRoot, 'native-materializations'));
}
