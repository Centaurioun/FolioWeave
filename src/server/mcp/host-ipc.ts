import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ProjectRepository } from '../repository.ts';
import {
  ALL_PROPOSAL_SCOPES,
  ALL_READ_SCOPES,
  READ_SCHEMA_VERSION,
  type ReadBinding,
} from './read-contract.ts';
import { createContainedMcpHostSession } from './read-host.ts';
import { listenReadIpc } from './read-ipc-auth.ts';
import type { ReadIpcSession } from './read-ipc-contract.ts';
import { createRepositoryReadSnapshotSource } from './read-repository-projection.ts';
import { createReadSessionAuthority } from './read-session-authority.ts';
import {
  HostMcpSessionDescriptorSchema,
  MCP_SESSION_FILE_NAME,
  MCP_SOCKET_FILE_NAME,
  type HostMcpSessionDescriptor,
} from './ipc-client-config.ts';

const DEFAULT_HOST_SESSION_TTL_MS = 86_400_000;

export interface StartHostMcpIpcOptions {
  dataRoot: string;
  repository: ProjectRepository;
  readRepository?: () => Promise<ProjectRepository>;
  agentProposalsEnabled: boolean | (() => boolean);
  inboxDir?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  socketPath?: string;
  runtimeVersion?: string;
  ttlMs?: number;
  now?: () => number;
}

export interface HostMcpIpcHandle {
  socketPath: string;
  sessionFilePath: string;
  binding: ReadBinding;
  descriptor: HostMcpSessionDescriptor;
  authority: ReturnType<typeof createReadSessionAuthority>;
  revokeSession(sessionId: string): void;
  close(): Promise<void>;
}

function workspaceIdForRoot(canonicalDataRoot: string): string {
  const hash = createHash('sha256').update(canonicalDataRoot, 'utf8').digest('hex').slice(0, 24);
  return `ws-${hash}`;
}

function isOwnedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function removeStaleHostSocketIfOwned(socketPath: string): void {
  let stat;
  try {
    stat = lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSocket() && isOwnedByCurrentUser(stat.uid)) {
    unlinkSync(socketPath);
  }
}

function writePrivateSessionFile(sessionFilePath: string, descriptor: HostMcpSessionDescriptor): void {
  const tempPath = `${sessionFilePath}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(descriptor, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, sessionFilePath);
}

function issueHostSessionGrant(params: {
  authority: ReturnType<typeof createReadSessionAuthority>;
  sessions: Map<string, ReadIpcSession>;
  binding: ReadBinding;
  projectIds: string[];
  ttlMs: number;
  prefix: string;
  actorId: string;
  scopes: readonly (typeof ALL_PROPOSAL_SCOPES)[number][];
}): { sessionId: string; secret: string } {
  const sessionId = `${params.prefix}-${randomBytes(12).toString('hex')}`;
  const secret = randomBytes(32).toString('base64url');
  const readCredential = params.authority.issue({
    binding: params.binding,
    actorId: params.actorId,
    capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
    projectIds: params.projectIds,
    jobIds: [],
    scopes: [...params.scopes],
  }, params.ttlMs);
  params.sessions.set(sessionId, { secret, readCredential });
  return { sessionId, secret };
}

export function resolveAgentProposalsEnabled(params: {
  readOnly: boolean;
  localPairingEnabled: boolean;
  automaticLocal: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (params.readOnly || !params.localPairingEnabled) return false;
  const flag = (params.env ?? process.env).FOLIOWEAVE_AGENT_PROPOSALS;
  return params.automaticLocal ? flag !== '0' : flag === '1';
}

export function startHostMcpIpcForServer(params: {
  dataRoot: string;
  repository: ProjectRepository;
  agentProposalsEnabled: unknown;
}): Promise<HostMcpIpcHandle> {
  return startHostMcpIpc({
    dataRoot: params.dataRoot,
    repository: params.repository,
    agentProposalsEnabled: Boolean(params.agentProposalsEnabled),
    inboxDir: process.env.FOLIOWEAVE_INBOX_DIR,
    socketPath: process.env.FOLIOWEAVE_MCP_SOCKET_PATH || undefined,
  });
}

export async function closeHostMcpIpcSafely(handle: HostMcpIpcHandle | undefined): Promise<void> {
  if (!handle) return;
  try {
    await handle.close();
  } catch {
    // Best-effort cleanup on startup abort or shutdown.
  }
}

export function combineShutdownHooks(
  first?: () => Promise<void>,
  second?: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    await Promise.all([
      Promise.resolve(first?.()).catch(() => undefined),
      Promise.resolve(second?.()).catch(() => undefined),
    ]);
  };
}

function createHostBinding(canonicalDataRoot: string, runtimeVersion?: string): ReadBinding {
  return {
    workspaceId: workspaceIdForRoot(canonicalDataRoot),
    serviceId: 'folioweave-host-mcp',
    runtimeVersion: runtimeVersion ?? '1.0.0',
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: randomBytes(12).toString('hex'),
  };
}

function createHostIpcHandle(params: {
  socketPath: string;
  sessionFilePath: string;
  binding: ReadBinding;
  descriptor: HostMcpSessionDescriptor;
  authority: ReturnType<typeof createReadSessionAuthority>;
  sessions: Map<string, ReadIpcSession>;
  listener: { close(): Promise<void> };
}): HostMcpIpcHandle {
  let closed = false;
  return {
    socketPath: params.socketPath,
    sessionFilePath: params.sessionFilePath,
    binding: params.binding,
    descriptor: params.descriptor,
    authority: params.authority,
    revokeSession(sessionId: string) {
      const entry = params.sessions.get(sessionId);
      if (entry) {
        params.authority.revoke(entry.readCredential);
        params.sessions.delete(sessionId);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      try { unlinkSync(params.sessionFilePath); } catch { /* ignore if already removed */ }
      try { await params.listener.close(); } finally { params.sessions.clear(); params.authority.close(); }
    },
  };
}

function createProposalsGate(flag: boolean | (() => boolean)): () => boolean {
  return typeof flag === 'function' ? flag : () => flag;
}

function listCurrentProjectIds(repository: ProjectRepository): string[] {
  return repository.isInitialized ? repository.listProjects().map(p => p.projectId) : [];
}

/** Start the host-owned authenticated Unix IPC listener inside server.ts (or tests).
 * All ProjectRepository reads and all agent-proposals-v1 / production-recipes-v1
 * writes stay inside this host process behind session capabilities. */
export async function startHostMcpIpc(options: StartHostMcpIpcOptions): Promise<HostMcpIpcHandle> {
  const canonicalDataRoot = realpathSync(options.dataRoot);
  const socketPath = options.socketPath ?? path.join(canonicalDataRoot, MCP_SOCKET_FILE_NAME);
  const sessionFilePath = path.join(canonicalDataRoot, MCP_SESSION_FILE_NAME);
  const isProposalsEnabled = createProposalsGate(options.agentProposalsEnabled);

  const binding = createHostBinding(canonicalDataRoot, options.runtimeVersion);
  const ttlMs = options.ttlMs ?? DEFAULT_HOST_SESSION_TTL_MS;
  const authority = createReadSessionAuthority({
    binding,
    maxTtlMs: Math.max(ttlMs, DEFAULT_HOST_SESSION_TTL_MS),
    ...(options.now ? { now: options.now } : {}),
  });

  const sessions = new Map<string, ReadIpcSession>();
  const projectIds = listCurrentProjectIds(options.repository);
  const readOnly = issueHostSessionGrant({
    authority, sessions, binding, projectIds, ttlMs,
    prefix: 'ro', actorId: 'local-mcp-readonly', scopes: ALL_READ_SCOPES,
  });
  const proposals = isProposalsEnabled()
    ? issueHostSessionGrant({
        authority, sessions, binding, projectIds, ttlMs,
        prefix: 'prop', actorId: 'local-mcp-proposals', scopes: ALL_PROPOSAL_SCOPES,
      })
    : undefined;

  removeStaleHostSocketIfOwned(socketPath);
  const source = createRepositoryReadSnapshotSource({ repository: options.repository, binding });
  const listener = await listenReadIpc({
    socketPath, binding, authority, source,
    resolveSession: id => sessions.get(id) ?? null,
    createSession: ({ authority: sessionAuthority, credential, binding: sessionBinding, transport }) =>
      createContainedMcpHostSession({
        authority: sessionAuthority, credential, binding: sessionBinding,
        repository: options.repository, readRepository: options.readRepository, dataRoot: canonicalDataRoot,
        agentProposalsEnabled: isProposalsEnabled, inboxDir: options.inboxDir, env: options.env, transport,
      }),
  });

  const descriptor = HostMcpSessionDescriptorSchema.parse({
    version: 1, socketPath, binding, readOnly, ...(proposals ? { proposals } : {}),
  });
  try {
    writePrivateSessionFile(sessionFilePath, descriptor);
  } catch (error) {
    await listener.close().catch(() => {});
    authority.close();
    throw error;
  }

  return createHostIpcHandle({ socketPath, sessionFilePath, binding, descriptor, authority, sessions, listener });
}
