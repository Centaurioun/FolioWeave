import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NativeJobState } from '../../../packages/contracts/src/index.ts';
import type { NativeJobStore } from '../native-job-store.ts';
import type { ProjectRepository } from '../repository.ts';
import {
  READ_MAX_GRANTS,
  READ_SCHEMA_VERSION,
  ReadBindingSchema,
  ReadId,
  type JobProjection,
  type ReadBinding,
} from './read-contract.ts';
import { listenReadIpc } from './read-ipc-auth.ts';
import {
  ReadIpcClientConfigSchema,
  type ReadIpcClientConfig,
  type ReadIpcSession,
} from './read-ipc-contract.ts';
import { createRepositoryReadSnapshotSource } from './read-repository-projection.ts';
import { createReadSessionAuthority } from './read-session-authority.ts';

export const MCP_READ_SESSION_FILENAME = 'mcp-read-session.json';
export const READ_IPC_MAX_SOCKET_PATH_BYTES = 100;

// listenReadIpc binds `.${randomBytes(8).toString('hex')}` (17 bytes) inside path.dirname(socketPath).
const BIND_PATH_BASENAME_BYTES = 17;
const MAX_SOCKET_DIR_BYTES = READ_IPC_MAX_SOCKET_PATH_BYTES - 1 - BIND_PATH_BASENAME_BYTES;
const SOCKET_FILENAME = 'read.sock';
const DEFAULT_RUNTIME_VERSION = '0.1.5-phase-a5';
const DEFAULT_ACTOR_ID = 'local-operator';
const DEFAULT_SESSION_TTL_MS = 86_400_000;
const MAX_ACTIVE_SESSIONS = 64;

export interface StartHostReadIpcOptions {
  dataRoot: string;
  repository: ProjectRepository;
  jobStore?: NativeJobStore;
  runtimeVersion?: string;
  sessionTtlMs?: number;
  now?: () => number;
}

export interface HostReadIpcHandle {
  readonly binding: ReadBinding;
  readonly socketPath: string;
  readonly socketDir: string;
  readonly sessionDescriptorPath: string;
  refresh(): Promise<ReadIpcClientConfig>;
  close(): Promise<void>;
  cleanupSync(): void;
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function assertPrivateOwnedDir(dirPath: string): void {
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('MCP_READ_IPC_DIR_INVALID');
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new Error('MCP_READ_IPC_DIR_UNOWNED');
  }
  if ((stat.mode & 0o700) !== 0o700 || (stat.mode & 0o077) !== 0) {
    throw new Error('MCP_READ_IPC_DIR_PERMISSIONS_UNSAFE');
  }
  if (realpathSync(dirPath) !== dirPath) {
    throw new Error('MCP_READ_IPC_DIR_NOT_CANONICAL');
  }
}

function mapNativeJobState(state: NativeJobState): JobProjection['state'] {
  switch (state) {
    case 'queued':
      return 'QUEUED';
    case 'running':
      return 'RUNNING';
    case 'succeeded':
      return 'SUCCEEDED';
    case 'failed':
      return 'FAILED';
    case 'unknown-outcome':
    case 'reconciliation-required':
      return 'UNKNOWN_AFTER_DISPATCH';
  }
}

function tryAllocateTempSocketDir(parentDir: string, prefix: string): { socketDir: string; socketPath: string } | null {
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(parentDir);
  } catch {
    return null;
  }
  const estimatedDirBytes = Buffer.byteLength(path.join(canonicalParent, `${prefix}XXXXXX`), 'utf8');
  if (estimatedDirBytes > MAX_SOCKET_DIR_BYTES) {
    return null;
  }
  const created = mkdtempSync(path.join(canonicalParent, prefix));
  try {
    chmodSync(created, 0o700);
    const canonicalDir = realpathSync(created);
    assertPrivateOwnedDir(canonicalDir);
    const socketPath = path.join(canonicalDir, SOCKET_FILENAME);
    if (
      Buffer.byteLength(canonicalDir, 'utf8') > MAX_SOCKET_DIR_BYTES
      || Buffer.byteLength(socketPath, 'utf8') > READ_IPC_MAX_SOCKET_PATH_BYTES
    ) {
      rmSync(canonicalDir, { recursive: true, force: true });
      return null;
    }
    return { socketDir: canonicalDir, socketPath };
  } catch (error) {
    try { rmSync(created, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
    throw error;
  }
}

function allocatePrivateSocketDir(canonicalDataRoot: string): { socketDir: string; socketPath: string } {
  const inWorkspaceParent = path.join(canonicalDataRoot, 'mcp-ipc');
  const estimatedInWorkspace = Buffer.byteLength(path.join(inWorkspaceParent, 's-XXXXXX'), 'utf8');
  if (estimatedInWorkspace <= MAX_SOCKET_DIR_BYTES) {
    mkdirSync(inWorkspaceParent, { recursive: true, mode: 0o700 });
    assertPrivateOwnedDir(inWorkspaceParent);
    const allocated = tryAllocateTempSocketDir(inWorkspaceParent, 's-');
    if (allocated) return allocated;
  }

  const fromOsTmp = tryAllocateTempSocketDir(os.tmpdir(), 'fw-mcp-');
  if (fromOsTmp) return fromOsTmp;

  const fromSystemTmp = tryAllocateTempSocketDir('/tmp', 'fw-mcp-');
  if (fromSystemTmp) return fromSystemTmp;

  throw new Error('MCP_READ_IPC_SOCKET_PATH_TOO_LONG');
}

async function writePrivateDescriptorAtomically(
  canonicalDataRoot: string,
  descriptorPath: string,
  config: ReadIpcClientConfig,
): Promise<void> {
  assertPrivateOwnedDir(canonicalDataRoot);
  const tmpPath = path.join(canonicalDataRoot, `.${MCP_READ_SESSION_FILENAME}.${randomBytes(6).toString('hex')}.tmp`);
  const payload = `${JSON.stringify(config)}\n`;
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await open(tmpPath, flags, 0o600);
  try {
    await handle.writeFile(payload, 'utf8');
    await handle.chmod(0o600);
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmpPath, descriptorPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function startHostReadIpc(options: StartHostReadIpcOptions): Promise<HostReadIpcHandle> {
  const canonicalDataRoot = realpathSync(path.resolve(options.dataRoot));
  assertPrivateOwnedDir(canonicalDataRoot);

  const workspaceHash = createHash('sha256').update(canonicalDataRoot, 'utf8').digest('hex').slice(0, 16);
  const binding = ReadBindingSchema.parse({
    workspaceId: `ws-${workspaceHash}`,
    serviceId: 'folioweave-host',
    runtimeVersion: options.runtimeVersion ?? DEFAULT_RUNTIME_VERSION,
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: `gen-${randomBytes(8).toString('hex')}`,
  });

  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const authority = createReadSessionAuthority({
    binding,
    maxTtlMs: Math.max(sessionTtlMs, DEFAULT_SESSION_TTL_MS),
    ...(options.now ? { now: options.now } : {}),
  });

  const source = createRepositoryReadSnapshotSource({
    repository: options.repository,
    binding,
    ...(options.jobStore
      ? {
          readJob: async (identity, jobId, signal) => {
            if (signal?.aborted) return null;
            let job;
            try {
              job = await options.jobStore!.get(jobId);
            } catch {
              return null;
            }
            if (!job || signal?.aborted) return null;
            return {
              jobId: job.jobId,
              projectId: job.projectId,
              ownerActorId: identity.actorId,
              state: mapNativeJobState(job.state),
            };
          },
        }
      : {}),
  });

  const { socketDir, socketPath } = allocatePrivateSocketDir(canonicalDataRoot);
  const sessionDescriptorPath = path.join(canonicalDataRoot, MCP_READ_SESSION_FILENAME);
  const sessions = new Map<string, ReadIpcSession>();
  const sessionOrder: string[] = [];
  let closed = false;

  let ipcServer: Awaited<ReturnType<typeof listenReadIpc>> | undefined;

  const removeDescriptorSync = () => {
    try { unlinkSync(sessionDescriptorPath); } catch { /* ignore if already removed */ }
  };

  const removeSocketDirSync = () => {
    try { rmSync(socketDir, { recursive: true, force: true }); } catch { /* ignore if already removed */ }
  };

  async function issueAndPublishSession(): Promise<ReadIpcClientConfig> {
    if (closed) throw new Error('MCP_READ_IPC_HOST_CLOSED');
    const rawProjectIds = options.repository.isInitialized
      ? options.repository.listProjects().map((project) => project.projectId)
      : [];
    const projectIds = [...new Set(rawProjectIds)]
      .filter((id) => ReadId.safeParse(id).success)
      .slice(0, READ_MAX_GRANTS);

    let rawJobIds: string[] = [];
    if (options.jobStore) {
      try {
        rawJobIds = (await options.jobStore.list()).map((job) => job.jobId);
      } catch {
        rawJobIds = [];
      }
    }
    const jobIds = [...new Set(rawJobIds)]
      .filter((id) => ReadId.safeParse(id).success)
      .slice(0, READ_MAX_GRANTS);

    const sessionId = `sess-${randomBytes(12).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const readCredential = authority.issue(
      {
        binding,
        actorId: DEFAULT_ACTOR_ID,
        capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
        projectIds,
        jobIds,
      },
      sessionTtlMs,
    );

    sessions.set(sessionId, { secret, readCredential });
    sessionOrder.push(sessionId);
    while (sessionOrder.length > MAX_ACTIVE_SESSIONS) {
      const oldest = sessionOrder.shift();
      if (!oldest) break;
      const evicted = sessions.get(oldest);
      sessions.delete(oldest);
      if (evicted) authority.revoke(evicted.readCredential);
    }

    const config = ReadIpcClientConfigSchema.parse({
      socketPath,
      binding,
      sessionId,
      secret,
    });
    await writePrivateDescriptorAtomically(canonicalDataRoot, sessionDescriptorPath, config);
    return config;
  }

  try {
    ipcServer = await listenReadIpc({
      socketPath,
      binding,
      authority,
      source,
      resolveSession: (sessionId) => (closed ? null : sessions.get(sessionId) ?? null),
    });
    await issueAndPublishSession();
  } catch (error) {
    closed = true;
    removeDescriptorSync();
    authority.close();
    sessions.clear();
    if (ipcServer) {
      await ipcServer.close().catch(() => {});
    }
    removeSocketDirSync();
    throw error;
  }

  let closePromise: Promise<void> | undefined;

  return {
    binding,
    socketPath,
    socketDir,
    sessionDescriptorPath,
    refresh: () => issueAndPublishSession(),
    close() {
      return closePromise ??= (async () => {
        closed = true;
        removeDescriptorSync();
        authority.close();
        sessions.clear();
        try {
          await ipcServer?.close();
        } finally {
          removeSocketDirSync();
        }
      })();
    },
    cleanupSync() {
      closed = true;
      removeDescriptorSync();
      authority.close();
      sessions.clear();
      removeSocketDirSync();
    },
  };
}
