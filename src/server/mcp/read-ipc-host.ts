import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { NativeJobState } from '../../../packages/contracts/src/index.ts';
import type { NativeJobStore } from '../native-job-store.ts';
import type { ProjectRepository } from '../repository.ts';
import {
  READ_MAX_GRANTS,
  READ_SCHEMA_VERSION,
  type JobProjection,
  type ReadBinding,
} from './read-contract.ts';
import { listenReadIpc } from './read-ipc-auth.ts';
import { ReadIpcClientConfigSchema, type ReadIpcClientConfig } from './read-ipc-contract.ts';
import { createRepositoryReadSnapshotSource } from './read-repository-projection.ts';
import { createReadSessionAuthority } from './read-session-authority.ts';

export const MCP_IPC_DIR_NAME = 'mcp-ipc' as const;
export const MCP_IPC_SOCKET_NAME = 'read.sock' as const;
export const MCP_IPC_SESSION_FILE_NAME = 'session.json' as const;

const MAX_SOCKET_PATH_BYTES = 100;
const BIND_SUFFIX_BYTES = 18; // "/." + 16 hex chars
const DEFAULT_HOST_SESSION_TTL_MS = 86_400_000;
const DEFAULT_HOST_ACTOR_ID = 'local-host-operator';
const DEFAULT_HOST_SERVICE_ID = 'folioweave-host';
const DEFAULT_HOST_RUNTIME_VERSION = '1.0.0';

export interface StartHostReadIpcOptions {
  dataRoot: string;
  repository: ProjectRepository;
  jobStore?: NativeJobStore;
  socketPath?: string;
  actorId?: string;
  runtimeVersion?: string;
  ttlMs?: number;
}

export interface HostReadIpcHandle {
  readonly ipcDir: string;
  readonly socketPath: string;
  readonly sessionFilePath: string;
  readonly binding: ReadBinding;
  readonly config: ReadIpcClientConfig;
  close(): Promise<void>;
}

function ownedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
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

async function assertPrivateOwnedDirectory(dirPath: string): Promise<void> {
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('Host MCP IPC directory must be a non-symlink directory');
  }
  if (!ownedByCurrentUser(st.uid)) {
    throw new Error('Host MCP IPC directory must be owned by the current OS user');
  }
  if ((st.mode & 0o077) !== 0 || (st.mode & 0o700) !== 0o700) {
    throw new Error('Host MCP IPC directory must enforce 0700 owner-only permissions');
  }
}

async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  try {
    await lstat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(dirPath, { recursive: false, mode: 0o700 });
  }
  await assertPrivateOwnedDirectory(dirPath);
}

async function writePrivateSessionFile(
  sessionFilePath: string,
  config: ReadIpcClientConfig,
): Promise<{ dev: number; ino: number }> {
  try {
    const existing = await lstat(sessionFilePath);
    if (
      existing.isSymbolicLink() ||
      !existing.isFile() ||
      existing.nlink !== 1 ||
      !ownedByCurrentUser(existing.uid) ||
      (existing.mode & 0o077) !== 0
    ) {
      throw new Error('Unsafe existing host MCP IPC session descriptor');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    fsConstants.O_WRONLY |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fh = await open(sessionFilePath, flags, 0o600);
  try {
    await fh.chmod(0o600);
    await fh.writeFile(`${JSON.stringify(config)}\n`, 'utf8');
    await fh.sync();
    const st = await fh.stat();
    return { dev: st.dev, ino: st.ino };
  } finally {
    await fh.close();
  }
}

function deriveWorkspaceId(canonicalDataRoot: string): string {
  const digest = createHash('sha256').update(canonicalDataRoot, 'utf8').digest('hex').slice(0, 16);
  return `ws-${digest}`;
}

export async function startHostReadIpcServer(options: StartHostReadIpcOptions): Promise<HostReadIpcHandle> {
  const resolvedRoot = path.resolve(options.dataRoot);
  await assertPrivateOwnedDirectory(resolvedRoot);
  const canonicalDataRoot = await realpath(resolvedRoot);
  await assertPrivateOwnedDirectory(canonicalDataRoot);

  const ipcDir = path.join(canonicalDataRoot, MCP_IPC_DIR_NAME);
  await ensurePrivateDirectory(ipcDir);

  let socketPath: string;
  let ephemeralSocketDir: string | undefined;
  if (options.socketPath) {
    socketPath = options.socketPath;
  } else {
    const defaultSocketPath = path.join(ipcDir, MCP_IPC_SOCKET_NAME);
    const maxDirBytes = MAX_SOCKET_PATH_BYTES - BIND_SUFFIX_BYTES;
    if (
      Buffer.byteLength(defaultSocketPath, 'utf8') <= MAX_SOCKET_PATH_BYTES &&
      Buffer.byteLength(ipcDir, 'utf8') <= maxDirBytes
    ) {
      socketPath = defaultSocketPath;
    } else {
      const tmpRoot = await realpath('/tmp');
      ephemeralSocketDir = path.join(tmpRoot, `fw-ipc-${randomBytes(6).toString('hex')}`);
      await mkdir(ephemeralSocketDir, { recursive: false, mode: 0o700 });
      await assertPrivateOwnedDirectory(ephemeralSocketDir);
      socketPath = path.join(ephemeralSocketDir, MCP_IPC_SOCKET_NAME);
    }
  }

  const binding: ReadBinding = {
    workspaceId: deriveWorkspaceId(canonicalDataRoot),
    serviceId: DEFAULT_HOST_SERVICE_ID,
    runtimeVersion: options.runtimeVersion ?? DEFAULT_HOST_RUNTIME_VERSION,
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: `gen-${randomBytes(8).toString('hex')}`,
  };

  const ttlMs = options.ttlMs ?? DEFAULT_HOST_SESSION_TTL_MS;
  const actorId = options.actorId ?? DEFAULT_HOST_ACTOR_ID;
  const authority = createReadSessionAuthority({ binding, maxTtlMs: Math.max(ttlMs, DEFAULT_HOST_SESSION_TTL_MS) });

  const projectIds = options.repository
    .listProjects()
    .map((project) => project.projectId)
    .slice(0, READ_MAX_GRANTS);
  const jobIds = options.jobStore
    ? (await options.jobStore.list()).map((job) => job.jobId).slice(0, READ_MAX_GRANTS)
    : [];

  const sessionId = `sess-${randomBytes(12).toString('hex')}`;
  const secret = randomBytes(32).toString('base64url');
  const readCredential = authority.issue(
    {
      binding,
      actorId,
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
      projectIds,
      jobIds,
    },
    ttlMs,
  );

  const source = createRepositoryReadSnapshotSource({
    repository: options.repository,
    binding,
    readJob: options.jobStore
      ? async (identity, jobId) => {
          const job = await options.jobStore!.get(jobId);
          if (!job) return null;
          return {
            jobId: job.jobId,
            projectId: job.projectId,
            ownerActorId: identity.actorId,
            state: mapNativeJobState(job.state),
          };
        }
      : undefined,
  });

  const config = ReadIpcClientConfigSchema.parse({
    socketPath,
    binding,
    sessionId,
    secret,
  });

  let listener: Awaited<ReturnType<typeof listenReadIpc>> | undefined;
  const sessionFilePath = path.join(ipcDir, MCP_IPC_SESSION_FILE_NAME);
  let sessionFileIdentity: { dev: number; ino: number } | undefined;

  try {
    listener = await listenReadIpc({
      socketPath,
      binding,
      authority,
      source,
      resolveSession: (requestedSessionId) =>
        requestedSessionId === sessionId ? { secret, readCredential } : null,
    });
    sessionFileIdentity = await writePrivateSessionFile(sessionFilePath, config);
  } catch (error) {
    authority.close();
    if (listener) await listener.close().catch(() => {});
    if (ephemeralSocketDir) await rm(ephemeralSocketDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  let closed = false;
  return {
    ipcDir,
    socketPath,
    sessionFilePath,
    binding,
    config,
    async close() {
      if (closed) return;
      closed = true;
      try {
        authority.close();
        if (listener) await listener.close();
      } finally {
        if (sessionFileIdentity) {
          try {
            const current = await lstat(sessionFilePath);
            if (
              current.isFile() &&
              !current.isSymbolicLink() &&
              current.dev === sessionFileIdentity.dev &&
              current.ino === sessionFileIdentity.ino
            ) {
              await unlink(sessionFilePath);
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        if (ephemeralSocketDir) {
          await rm(ephemeralSocketDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
  };
}
