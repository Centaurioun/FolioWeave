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
  agentProposalsEnabled: boolean | (() => boolean);
  inboxDir?: string;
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

function removeStaleHostSocketIfOwned(socketPath: string): void {
  try {
    const stat = lstatSync(socketPath);
    const owned = process.getuid === undefined || stat.uid === process.getuid();
    if (stat.isSocket() && owned) {
      unlinkSync(socketPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function writePrivateSessionFile(sessionFilePath: string, descriptor: HostMcpSessionDescriptor): void {
  const tempPath = `${sessionFilePath}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(descriptor, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, sessionFilePath);
}

/** Start the host-owned authenticated Unix IPC listener inside server.ts (or tests).
 * All ProjectRepository reads and all agent-proposals-v1 / production-recipes-v1
 * writes stay inside this host process behind session capabilities. */
export async function startHostMcpIpc(options: StartHostMcpIpcOptions): Promise<HostMcpIpcHandle> {
  const canonicalDataRoot = realpathSync(options.dataRoot);
  const socketPath = options.socketPath ?? path.join(canonicalDataRoot, MCP_SOCKET_FILE_NAME);
  const sessionFilePath = path.join(canonicalDataRoot, MCP_SESSION_FILE_NAME);

  const isProposalsEnabled = typeof options.agentProposalsEnabled === 'function'
    ? options.agentProposalsEnabled
    : () => options.agentProposalsEnabled as boolean;

  const binding: ReadBinding = {
    workspaceId: workspaceIdForRoot(canonicalDataRoot),
    serviceId: 'folioweave-host-mcp',
    runtimeVersion: options.runtimeVersion ?? '1.0.0',
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: randomBytes(12).toString('hex'),
  };

  const ttlMs = options.ttlMs ?? DEFAULT_HOST_SESSION_TTL_MS;
  const authority = createReadSessionAuthority({
    binding,
    maxTtlMs: Math.max(ttlMs, DEFAULT_HOST_SESSION_TTL_MS),
    ...(options.now ? { now: options.now } : {}),
  });

  const sessions = new Map<string, ReadIpcSession>();
  const projectIds = options.repository.isInitialized
    ? options.repository.listProjects().map(p => p.projectId)
    : [];

  const readOnlyId = `ro-${randomBytes(12).toString('hex')}`;
  const readOnlySecret = randomBytes(32).toString('base64url');
  const readOnlyCredential = authority.issue({
    binding,
    actorId: 'local-mcp-readonly',
    capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
    projectIds,
    jobIds: [],
    scopes: [...ALL_READ_SCOPES],
  }, ttlMs);
  sessions.set(readOnlyId, { secret: readOnlySecret, readCredential: readOnlyCredential });

  let proposalsGrant: { sessionId: string; secret: string } | undefined;
  if (isProposalsEnabled()) {
    const proposalsId = `prop-${randomBytes(12).toString('hex')}`;
    const proposalsSecret = randomBytes(32).toString('base64url');
    const proposalsCredential = authority.issue({
      binding,
      actorId: 'local-mcp-proposals',
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
      projectIds,
      jobIds: [],
      scopes: [...ALL_PROPOSAL_SCOPES],
    }, ttlMs);
    sessions.set(proposalsId, { secret: proposalsSecret, readCredential: proposalsCredential });
    proposalsGrant = { sessionId: proposalsId, secret: proposalsSecret };
  }

  removeStaleHostSocketIfOwned(socketPath);

  const source = createRepositoryReadSnapshotSource({ repository: options.repository, binding });
  const listener = await listenReadIpc({
    socketPath,
    binding,
    authority,
    source,
    resolveSession: id => sessions.get(id) ?? null,
    createSession: ({ authority: sessionAuthority, credential, binding: sessionBinding, transport }) =>
      createContainedMcpHostSession({
        authority: sessionAuthority,
        credential,
        binding: sessionBinding,
        repository: options.repository,
        dataRoot: canonicalDataRoot,
        agentProposalsEnabled: isProposalsEnabled,
        inboxDir: options.inboxDir,
        transport,
      }),
  });

  const descriptor = HostMcpSessionDescriptorSchema.parse({
    version: 1,
    socketPath,
    binding,
    readOnly: { sessionId: readOnlyId, secret: readOnlySecret },
    ...(proposalsGrant ? { proposals: proposalsGrant } : {}),
  });

  try {
    writePrivateSessionFile(sessionFilePath, descriptor);
  } catch (error) {
    await listener.close().catch(() => {});
    authority.close();
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    sessionFilePath,
    binding,
    descriptor,
    authority,
    revokeSession(sessionId: string) {
      const entry = sessions.get(sessionId);
      if (entry) {
        authority.revoke(entry.readCredential);
        sessions.delete(sessionId);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      try { unlinkSync(sessionFilePath); } catch { /* ignore if already removed */ }
      try {
        await listener.close();
      } finally {
        sessions.clear();
        authority.close();
      }
    },
  };
}
