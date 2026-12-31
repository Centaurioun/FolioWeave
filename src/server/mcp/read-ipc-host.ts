import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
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
  type ReadIdentity,
} from './read-contract.ts';
import { listenReadIpc } from './read-ipc-auth.ts';
import { ReadIpcClientConfigSchema, type ReadIpcClientConfig } from './read-ipc-contract.ts';
import { createRepositoryReadSnapshotSource } from './read-repository-projection.ts';
import { createReadSessionAuthority } from './read-session-authority.ts';

type ReadSessionAuthority = ReturnType<typeof createReadSessionAuthority>;

export const MCP_IPC_DIR_NAME = 'mcp-ipc' as const;
export const MCP_IPC_SOCKET_NAME = 'read.sock' as const;
export const MCP_IPC_SESSION_FILE_NAME = 'session.json' as const;

const MAX_SOCKET_PATH_BYTES = 100;
const BIND_SUFFIX_BYTES = 18; // "/." + 16 hex chars
const DEFAULT_HOST_SESSION_TTL_MS = 86_400_000;
const DEFAULT_HOST_ACTOR_ID = 'local-host-operator';
const DEFAULT_HOST_SERVICE_ID = 'folioweave-host';
const DEFAULT_HOST_RUNTIME_VERSION = '1.0.0';

const NATIVE_JOB_STATE_MAP: Record<NativeJobState, JobProjection['state']> = {
  queued: 'QUEUED',
  running: 'RUNNING',
  succeeded: 'SUCCEEDED',
  failed: 'FAILED',
  'unknown-outcome': 'UNKNOWN_AFTER_DISPATCH',
  'reconciliation-required': 'UNKNOWN_AFTER_DISPATCH',
};

const HOST_READ_CAPABILITIES = [
  'system_status',
  'list_projects',
  'get_project_overview',
  'get_job_status',
] as const;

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

interface FileIdentity {
  dev: number;
  ino: number;
}

interface SocketLocation {
  socketPath: string;
  ephemeralSocketDir?: string;
}

function ownedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function mapNativeJobState(state: NativeJobState): JobProjection['state'] {
  return NATIVE_JOB_STATE_MAP[state];
}

function isNonSymlinkDirectory(st: Stats): boolean {
  return !st.isSymbolicLink() && st.isDirectory();
}

async function assertPrivateOwnedDirectory(dirPath: string): Promise<void> {
  const st = await lstat(dirPath);
  if (!isNonSymlinkDirectory(st)) {
    throw new Error('Host MCP IPC directory must be a non-symlink directory');
  }
  if (!ownedByCurrentUser(st.uid)) {
    throw new Error('Host MCP IPC directory must be owned by the current OS user');
  }
  if ((st.mode & 0o777) !== 0o700) {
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

function assertRegularSingleLinkFile(st: Stats): void {
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Unsafe existing host MCP IPC session descriptor');
  }
  if (st.nlink !== 1) {
    throw new Error('Unsafe existing host MCP IPC session descriptor');
  }
}

function assertPrivateFileOwnership(st: Stats): void {
  if (!ownedByCurrentUser(st.uid)) {
    throw new Error('Unsafe existing host MCP IPC session descriptor');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error('Unsafe existing host MCP IPC session descriptor');
  }
}

async function assertSafeExistingSessionFile(sessionFilePath: string): Promise<void> {
  try {
    const existing = await lstat(sessionFilePath);
    assertRegularSingleLinkFile(existing);
    assertPrivateFileOwnership(existing);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function writePrivateSessionFile(
  sessionFilePath: string,
  config: ReadIpcClientConfig,
): Promise<FileIdentity> {
  await assertSafeExistingSessionFile(sessionFilePath);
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

function fitsDefaultSocketPath(ipcDir: string, defaultSocketPath: string): boolean {
  const maxDirBytes = MAX_SOCKET_PATH_BYTES - BIND_SUFFIX_BYTES;
  return (
    Buffer.byteLength(defaultSocketPath, 'utf8') <= MAX_SOCKET_PATH_BYTES &&
    Buffer.byteLength(ipcDir, 'utf8') <= maxDirBytes
  );
}

async function resolveHostSocketLocation(
  ipcDir: string,
  requestedSocketPath?: string,
): Promise<SocketLocation> {
  if (requestedSocketPath) {
    return { socketPath: requestedSocketPath };
  }
  const defaultSocketPath = path.join(ipcDir, MCP_IPC_SOCKET_NAME);
  if (fitsDefaultSocketPath(ipcDir, defaultSocketPath)) {
    return { socketPath: defaultSocketPath };
  }
  const tmpRoot = await realpath('/tmp');
  const ephemeralSocketDir = path.join(tmpRoot, `fw-ipc-${randomBytes(6).toString('hex')}`);
  await mkdir(ephemeralSocketDir, { recursive: false, mode: 0o700 });
  await assertPrivateOwnedDirectory(ephemeralSocketDir);
  return {
    socketPath: path.join(ephemeralSocketDir, MCP_IPC_SOCKET_NAME),
    ephemeralSocketDir,
  };
}

function createHostReadBinding(canonicalDataRoot: string, runtimeVersion?: string): ReadBinding {
  return {
    workspaceId: deriveWorkspaceId(canonicalDataRoot),
    serviceId: DEFAULT_HOST_SERVICE_ID,
    runtimeVersion: runtimeVersion ?? DEFAULT_HOST_RUNTIME_VERSION,
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: `gen-${randomBytes(8).toString('hex')}`,
  };
}

async function collectHostGrantIds(
  repository: ProjectRepository,
  jobStore?: NativeJobStore,
): Promise<{ projectIds: string[]; jobIds: string[] }> {
  const projectIds = repository
    .listProjects()
    .map((project) => project.projectId)
    .slice(0, READ_MAX_GRANTS);
  const jobIds = jobStore
    ? (await jobStore.list()).map((job) => job.jobId).slice(0, READ_MAX_GRANTS)
    : [];
  return { projectIds, jobIds };
}

function createHostJobReader(
  jobStore?: NativeJobStore,
): ((identity: ReadIdentity, jobId: string) => Promise<JobProjection | null>) | undefined {
  if (!jobStore) return undefined;
  return async (identity, jobId) => {
    const job = await jobStore.get(jobId);
    if (!job) return null;
    return {
      jobId: job.jobId,
      projectId: job.projectId,
      ownerActorId: identity.actorId,
      state: mapNativeJobState(job.state),
    };
  };
}

function matchesSessionFileIdentity(st: Stats, identity: FileIdentity): boolean {
  if (!st.isFile() || st.isSymbolicLink()) return false;
  return st.dev === identity.dev && st.ino === identity.ino;
}

async function unlinkOwnedSessionFile(
  sessionFilePath: string,
  identity: FileIdentity,
): Promise<void> {
  try {
    const current = await lstat(sessionFilePath);
    if (matchesSessionFileIdentity(current, identity)) {
      await unlink(sessionFilePath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function removeEphemeralSocketDir(ephemeralSocketDir?: string): Promise<void> {
  if (!ephemeralSocketDir) return;
  await rm(ephemeralSocketDir, { recursive: true, force: true }).catch(() => {});
}

async function cleanupFailedHostStartup(params: {
  authority: ReadSessionAuthority;
  listener?: Awaited<ReturnType<typeof listenReadIpc>>;
  ephemeralSocketDir?: string;
}): Promise<void> {
  params.authority.close();
  if (params.listener) {
    await params.listener.close().catch(() => {});
  }
  await removeEphemeralSocketDir(params.ephemeralSocketDir);
}

function createHostCloseHandler(params: {
  authority: ReadSessionAuthority;
  listener: Awaited<ReturnType<typeof listenReadIpc>>;
  sessionFilePath: string;
  sessionFileIdentity: FileIdentity;
  ephemeralSocketDir?: string;
}): () => Promise<void> {
  let closed = false;
  return async () => {
    if (closed) return;
    closed = true;
    try {
      params.authority.close();
      await params.listener.close();
    } finally {
      await unlinkOwnedSessionFile(params.sessionFilePath, params.sessionFileIdentity);
      await removeEphemeralSocketDir(params.ephemeralSocketDir);
    }
  };
}

export async function closeHostReadIpcSafely(handle: HostReadIpcHandle | undefined): Promise<void> {
  if (!handle) return;
  await handle.close().catch(() => undefined);
}

async function createHostSessionContext(
  options: StartHostReadIpcOptions,
  binding: ReadBinding,
) {
  const ttlMs = options.ttlMs ?? DEFAULT_HOST_SESSION_TTL_MS;
  const actorId = options.actorId ?? DEFAULT_HOST_ACTOR_ID;
  const authority = createReadSessionAuthority({
    binding,
    maxTtlMs: Math.max(ttlMs, DEFAULT_HOST_SESSION_TTL_MS),
  });
  const { projectIds, jobIds } = await collectHostGrantIds(options.repository, options.jobStore);
  const sessionId = `sess-${randomBytes(12).toString('hex')}`;
  const secret = randomBytes(32).toString('base64url');
  const readCredential = authority.issue(
    { binding, actorId, capabilities: [...HOST_READ_CAPABILITIES], projectIds, jobIds },
    ttlMs,
  );
  const source = createRepositoryReadSnapshotSource({
    repository: options.repository,
    binding,
    readJob: createHostJobReader(options.jobStore),
  });
  return { authority, sessionId, secret, readCredential, source };
}

export async function startHostReadIpcServer(options: StartHostReadIpcOptions): Promise<HostReadIpcHandle> {
  const resolvedRoot = path.resolve(options.dataRoot);
  await assertPrivateOwnedDirectory(resolvedRoot);
  const canonicalDataRoot = await realpath(resolvedRoot);
  await assertPrivateOwnedDirectory(canonicalDataRoot);

  const ipcDir = path.join(canonicalDataRoot, MCP_IPC_DIR_NAME);
  await ensurePrivateDirectory(ipcDir);
  const { socketPath, ephemeralSocketDir } = await resolveHostSocketLocation(ipcDir, options.socketPath);

  const binding = createHostReadBinding(canonicalDataRoot, options.runtimeVersion);
  const { authority, sessionId, secret, readCredential, source } = await createHostSessionContext(options, binding);
  const config = ReadIpcClientConfigSchema.parse({ socketPath, binding, sessionId, secret });
  const sessionFilePath = path.join(ipcDir, MCP_IPC_SESSION_FILE_NAME);

  let listener: Awaited<ReturnType<typeof listenReadIpc>> | undefined;
  let sessionFileIdentity: FileIdentity;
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
    await cleanupFailedHostStartup({ authority, listener, ephemeralSocketDir });
    throw error;
  }

  return {
    ipcDir,
    socketPath,
    sessionFilePath,
    binding,
    config,
    close: createHostCloseHandler({ authority, listener, sessionFilePath, sessionFileIdentity, ephemeralSocketDir }),
  };
}
