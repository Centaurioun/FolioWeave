import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { mkdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { isWellFormedLocalApiToken } from '../local-api-token.ts';
import type { NativeJobStore } from '../native-job-store.ts';
import type { ProjectRepository } from '../repository.ts';
import { registerAgentProposalReadTools } from './agent-proposals.ts';
import { registerComposition } from './composition.ts';
import { registerEditorialDiagnostics } from './editorial-diagnostics.ts';
import { registerImagePlanning } from './image-planning.ts';
import { registerIssuePlanning } from './issue-planning.ts';
import { registerIssueWorkflow } from './issue-workflow.ts';
import { registerManuscriptTools } from './manuscripts.ts';
import { registerProduction } from './production.ts';
import { registerPublicationDesign } from './publication-design.ts';
import {
  READ_MAX_GRANTS,
  READ_SCHEMA_VERSION,
  ReadId,
  type JobProjection,
  type ReadBinding,
  type ReadIdentity,
} from './read-contract.ts';
import { listenReadIpc } from './read-ipc-auth.ts';
import {
  READ_IPC_SUITE_MAX_FRAME,
  ReadIpcClientConfigSchema,
  type ReadIpcClientConfig,
  type ReadIpcSession,
} from './read-ipc-contract.ts';
import { createRepositoryReadSnapshotSource } from './read-repository-projection.ts';
import { createReadSessionAuthority } from './read-session-authority.ts';
import { createFolioWeaveMcpServer } from './server.ts';
import { registerStyleHistory } from './style-history.ts';

export const MCP_HOST_SESSION_FILENAME = 'mcp-host-session-v1.json';
const MAX_SESSION_FILE_BYTES = 32_768;
const HOST_SESSION_TTL_MS = 86_400_000;
const RUNTIME_VERSION = 'folioweave-host-1';

const LoopbackOriginSchema = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:(?:[1-9][0-9]{0,4})$/);

const ProposalTokenSchema = z
  .string()
  .refine((value) => isWellFormedLocalApiToken(value), 'INVALID_PROPOSAL_TOKEN');

export const HostMcpSessionDescriptorSchema = z
  .object({
    version: z.literal(1),
    pid: z.number().int().positive(),
    workspaceId: ReadId,
    dataRoot: z.string().min(1),
    coreReadIpc: ReadIpcClientConfigSchema,
    suiteReadIpc: ReadIpcClientConfigSchema,
    loopbackOrigin: LoopbackOriginSchema,
    agentProposalsEnabled: z.boolean(),
    proposalSessionToken: ProposalTokenSchema.optional(),
  })
  .strict();

export type HostMcpSessionDescriptor = z.infer<typeof HostMcpSessionDescriptorSchema>;

export interface StartHostReadIpcOptions {
  dataRoot: string;
  repository: ProjectRepository;
  jobStore?: NativeJobStore;
  port: number;
  agentProposalsEnabled: boolean;
  proposalSessionToken?: string;
  inboxConfigured?: boolean;
}

export interface HostReadIpcHandle {
  readonly descriptor: HostMcpSessionDescriptor;
  readonly sessionFilePath: string;
  close(): Promise<void>;
}

function ownedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function deriveWorkspaceId(canonicalDataDir: string): string {
  const hash = createHash('sha256').update(canonicalDataDir, 'utf8').digest('hex').slice(0, 24);
  return `ws_${hash}`;
}

function enforceReadOnlyRegistrations(server: McpServer): void {
  const originalRegisterTool = server.registerTool.bind(server);
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } },
    callback: unknown,
  ) => {
    const annotations = config?.annotations;
    if (annotations?.readOnlyHint !== true || annotations?.destructiveHint === true) {
      throw new Error(`READ_IPC_WRITE_TOOL_FORBIDDEN:${name}`);
    }
    return originalRegisterTool(name, config as never, callback as never);
  }) as typeof server.registerTool;
}

async function createReadOnlySuiteHostSession(options: {
  canonicalDataDir: string;
  repository: ProjectRepository;
  authority: ReturnType<typeof createReadSessionAuthority>;
  credential: string;
  agentProposalsEnabled: boolean;
  inboxConfigured: boolean;
  transport: Transport;
}): Promise<{ close(): Promise<void> }> {
  const authorizedRead = async (): Promise<ProjectRepository> => {
    const identity = await options.authority.channel(options.credential).resolveIdentity();
    if (!identity) throw new Error('READ_SESSION_UNAUTHENTICATED');
    if (!options.repository.isInitialized) throw new Error('WORKSPACE_NOT_INITIALIZED');
    return options.repository;
  };

  const server = createFolioWeaveMcpServer(options.repository, authorizedRead);
  enforceReadOnlyRegistrations(server);

  registerManuscriptTools(server, authorizedRead);
  registerPublicationDesign(server, authorizedRead);
  registerIssuePlanning(server, authorizedRead);
  registerEditorialDiagnostics(server, authorizedRead);
  registerIssueWorkflow(server, authorizedRead, {
    root: options.canonicalDataDir,
    proposals: options.agentProposalsEnabled,
    inbox: options.inboxConfigured,
  });
  registerProduction(
    server,
    authorizedRead,
    {
      root: options.canonicalDataDir,
      proposals: options.agentProposalsEnabled,
      inbox: options.inboxConfigured,
    },
    undefined,
  );
  registerComposition(server, authorizedRead, undefined);
  registerImagePlanning(server, authorizedRead, undefined);

  if (options.agentProposalsEnabled) {
    registerAgentProposalReadTools(server, options.canonicalDataDir, authorizedRead);
    registerStyleHistory(server, authorizedRead, options.canonicalDataDir);
  }

  await server.connect(options.transport);
  return {
    close: async () => {
      await server.close();
    },
  };
}

function buildDynamicJobReader(jobStore: NativeJobStore | undefined) {
  if (!jobStore) return undefined;
  return async (
    identity: ReadIdentity,
    jobId: string,
    signal?: AbortSignal,
  ): Promise<JobProjection | null> => {
    if (signal?.aborted) return null;
    const job = await jobStore.get(jobId);
    if (!job) return null;
    const state: JobProjection['state'] =
      job.state === 'queued'
        ? 'QUEUED'
        : job.state === 'running'
          ? 'RUNNING'
          : job.state === 'succeeded'
            ? 'SUCCEEDED'
            : job.state === 'unknown-outcome' || job.state === 'reconciliation-required'
              ? 'UNKNOWN_AFTER_DISPATCH'
              : 'FAILED';
    return {
      jobId: job.jobId,
      projectId: job.projectId,
      ownerActorId: identity.actorId,
      state,
    };
  };
}

export async function startHostReadIpc(
  options: StartHostReadIpcOptions,
): Promise<HostReadIpcHandle> {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error('INVALID_HOST_LOOPBACK_PORT');
  }
  if (options.agentProposalsEnabled && !isWellFormedLocalApiToken(options.proposalSessionToken)) {
    throw new Error('INVALID_PROPOSAL_SESSION_TOKEN');
  }

  const canonicalDataDir = await realpath(options.dataRoot);
  const canonicalTmpDir = await realpath(os.tmpdir());
  const workspaceId = deriveWorkspaceId(canonicalDataDir);
  const dirTag = createHash('sha256').update(canonicalDataDir, 'utf8').digest('hex').slice(0, 8);
  const socketDir = path.join(canonicalTmpDir, `fw-ipc-${dirTag}-${randomBytes(4).toString('hex')}`);
  await mkdir(socketDir, { mode: 0o700 });

  const binding: ReadBinding = {
    workspaceId,
    serviceId: 'folioweave_host',
    runtimeVersion: RUNTIME_VERSION,
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: `pid_${process.pid}_${randomBytes(4).toString('hex')}`,
  };

  const authority = createReadSessionAuthority({ binding, maxTtlMs: HOST_SESSION_TTL_MS });
  const projectIds = options.repository.isInitialized
    ? options.repository
        .listProjects()
        .map((project) => project.projectId)
        .filter((id) => ReadId.safeParse(id).success)
        .slice(0, READ_MAX_GRANTS)
    : [];
  const jobIds = options.jobStore
    ? (await options.jobStore.list())
        .map((job) => job.jobId)
        .filter((id) => ReadId.safeParse(id).success)
        .slice(0, READ_MAX_GRANTS)
    : [];

  const coreSessionId = `core_${randomBytes(12).toString('hex')}`;
  const coreSecret = randomBytes(32).toString('base64url');
  const coreCredential = authority.issue(
    {
      binding,
      actorId: `host_core_${process.pid}`,
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
      projectIds,
      jobIds,
    },
    HOST_SESSION_TTL_MS,
  );

  const suiteSessionId = `suite_${randomBytes(12).toString('hex')}`;
  const suiteSecret = randomBytes(32).toString('base64url');
  const suiteCredential = authority.issue(
    {
      binding,
      actorId: `host_suite_${process.pid}`,
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
      projectIds,
      jobIds,
    },
    HOST_SESSION_TTL_MS,
  );

  const sessions = new Map<string, ReadIpcSession>([
    [coreSessionId, { secret: coreSecret, readCredential: coreCredential }],
    [suiteSessionId, { secret: suiteSecret, readCredential: suiteCredential }],
  ]);

  const source = createRepositoryReadSnapshotSource({
    repository: options.repository,
    binding,
    readJob: buildDynamicJobReader(options.jobStore),
  });

  const coreSocketPath = path.join(socketDir, 'core.sock');
  const suiteSocketPath = path.join(socketDir, 'suites.sock');

  let coreListener: { close(): Promise<void> } | undefined;
  let suiteListener: { close(): Promise<void> } | undefined;
  const sessionFilePath = path.join(canonicalDataDir, MCP_HOST_SESSION_FILENAME);
  let writtenStat: { dev: number; ino: number } | undefined;

  try {
    coreListener = await listenReadIpc({
      socketPath: coreSocketPath,
      binding,
      authority,
      source,
      resolveSession: (id) => sessions.get(id) ?? null,
    });

    suiteListener = await listenReadIpc({
      socketPath: suiteSocketPath,
      binding,
      authority,
      source,
      maxFrameBytes: READ_IPC_SUITE_MAX_FRAME,
      resolveSession: (id) => sessions.get(id) ?? null,
      createReadOnlySession: ({ authority: sessionAuthority, credential, transport }) =>
        createReadOnlySuiteHostSession({
          canonicalDataDir,
          repository: options.repository,
          authority: sessionAuthority,
          credential,
          agentProposalsEnabled: options.agentProposalsEnabled,
          inboxConfigured: options.inboxConfigured === true,
          transport,
        }),
    });

    const coreReadIpc: ReadIpcClientConfig = {
      socketPath: coreSocketPath,
      binding,
      sessionId: coreSessionId,
      secret: coreSecret,
    };
    const suiteReadIpc: ReadIpcClientConfig = {
      socketPath: suiteSocketPath,
      binding,
      sessionId: suiteSessionId,
      secret: suiteSecret,
    };

    const descriptor: HostMcpSessionDescriptor = HostMcpSessionDescriptorSchema.parse({
      version: 1,
      pid: process.pid,
      workspaceId,
      dataRoot: canonicalDataDir,
      coreReadIpc,
      suiteReadIpc,
      loopbackOrigin: `http://127.0.0.1:${options.port}`,
      agentProposalsEnabled: options.agentProposalsEnabled,
      ...(options.agentProposalsEnabled && options.proposalSessionToken
        ? { proposalSessionToken: options.proposalSessionToken }
        : {}),
    });

    const tempPath = path.join(
      canonicalDataDir,
      `.${MCP_HOST_SESSION_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    await writeFile(tempPath, `${JSON.stringify(descriptor, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    await rename(tempPath, sessionFilePath);
    const current = await stat(sessionFilePath);
    writtenStat = { dev: current.dev, ino: current.ino };

    let closePromise: Promise<void> | undefined;
    return {
      descriptor,
      sessionFilePath,
      close() {
        return (closePromise ??= (async () => {
          sessions.clear();
          authority.close();
          await Promise.allSettled([
            suiteListener?.close(),
            coreListener?.close(),
          ]);
          if (writtenStat) {
            try {
              const latest = await stat(sessionFilePath);
              if (latest.dev === writtenStat.dev && latest.ino === writtenStat.ino) {
                await unlink(sessionFilePath);
              }
            } catch {
              /* ignore if already removed */
            }
          }
          await rm(socketDir, { recursive: true, force: true }).catch(() => {});
        })());
      },
    };
  } catch (error) {
    sessions.clear();
    authority.close();
    await Promise.allSettled([suiteListener?.close(), coreListener?.close()]);
    if (writtenStat) {
      try {
        unlinkSync(sessionFilePath);
      } catch {
        /* ignore */
      }
    }
    await rm(socketDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export function loadHostMcpSession(canonicalDataDir: string): HostMcpSessionDescriptor | null {
  const sessionFilePath = path.join(canonicalDataDir, MCP_HOST_SESSION_FILENAME);
  let fd: number | undefined;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0) |
      (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
    fd = openSync(sessionFilePath, flags);
    const metadata = fstatSync(fd);
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      !ownedByCurrentUser(metadata.uid) ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.size === 0 ||
      metadata.size > MAX_SESSION_FILE_BYTES
    ) {
      return null;
    }
    const raw = readFileSync(fd, 'utf8');
    const parsed = HostMcpSessionDescriptorSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (realpathSync(parsed.data.dataRoot) !== canonicalDataDir) return null;
    return parsed.data;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}
