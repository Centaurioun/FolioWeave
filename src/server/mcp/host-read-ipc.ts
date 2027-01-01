import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  type Stats,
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
import { registerJointPlanning } from './joint-planning.ts';
import { registerManuscriptTools } from './manuscripts.ts';
import { registerProduction } from './production.ts';
import { registerPublicationDesign } from './publication-design.ts';
import { automaticDraftMode } from './standalone-auto-writer.ts';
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

const JOB_STATE_MAP: Readonly<Record<string, JobProjection['state']>> = {
  queued: 'QUEUED',
  running: 'RUNNING',
  succeeded: 'SUCCEEDED',
  'unknown-outcome': 'UNKNOWN_AFTER_DISPATCH',
  'reconciliation-required': 'UNKNOWN_AFTER_DISPATCH',
};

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

interface HostSessionInode {
  dev: number;
  ino: number;
}

interface IssuedHostSessions {
  sessions: Map<string, ReadIpcSession>;
  coreSessionId: string;
  coreSecret: string;
  suiteSessionId: string;
  suiteSecret: string;
}

interface HostCleanupResources {
  sessions: Map<string, ReadIpcSession>;
  authority: ReturnType<typeof createReadSessionAuthority>;
  coreListener?: { close(): Promise<void> };
  suiteListener?: { close(): Promise<void> };
  sessionFilePath: string;
  socketDir: string;
  writtenStat?: HostSessionInode;
}

function ownedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function deriveWorkspaceId(canonicalDataDir: string): string {
  const hash = createHash('sha256').update(canonicalDataDir, 'utf8').digest('hex').slice(0, 24);
  return `ws_${hash}`;
}

function isValidTcpPort(port: number): boolean {
  if (!Number.isInteger(port)) return false;
  return port >= 1 && port <= 65_535;
}

function validateHostReadIpcOptions(options: StartHostReadIpcOptions): void {
  if (!isValidTcpPort(options.port)) {
    throw new Error('INVALID_HOST_LOOPBACK_PORT');
  }
  if (options.agentProposalsEnabled && !isWellFormedLocalApiToken(options.proposalSessionToken)) {
    throw new Error('INVALID_PROPOSAL_SESSION_TOKEN');
  }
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

  const suiteFlags = {
    root: options.canonicalDataDir,
    proposals: options.agentProposalsEnabled,
    inbox: options.inboxConfigured,
  };
  const requiresEditorApproval = async () =>
    !(options.agentProposalsEnabled && await automaticDraftMode(options.canonicalDataDir, process.env));
  registerManuscriptTools(server, authorizedRead);
  registerPublicationDesign(server, authorizedRead, {
    root: options.canonicalDataDir,
    writable: false,
  });
  registerIssuePlanning(server, authorizedRead);
  registerJointPlanning(server, authorizedRead);
  registerEditorialDiagnostics(server, authorizedRead);
  registerIssueWorkflow(server, authorizedRead, suiteFlags);
  registerProduction(server, authorizedRead, suiteFlags, undefined);
  registerComposition(server, authorizedRead, undefined, requiresEditorApproval);
  registerImagePlanning(server, authorizedRead, undefined, requiresEditorApproval);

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
    return {
      jobId: job.jobId,
      projectId: job.projectId,
      ownerActorId: identity.actorId,
      state: JOB_STATE_MAP[job.state] ?? 'FAILED',
    };
  };
}

function collectValidGrantIds(ids: readonly string[]): string[] {
  return ids.filter((id) => ReadId.safeParse(id).success).slice(0, READ_MAX_GRANTS);
}

async function issueHostReadIpcSessions(
  authority: ReturnType<typeof createReadSessionAuthority>,
  binding: ReadBinding,
  repository: ProjectRepository,
  jobStore: NativeJobStore | undefined,
): Promise<IssuedHostSessions> {
  const projectIds = repository.isInitialized
    ? collectValidGrantIds(repository.listProjects().map((project) => project.projectId))
    : [];
  const jobIds = jobStore
    ? collectValidGrantIds((await jobStore.list()).map((job) => job.jobId))
    : [];
  const capabilities = ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'] as const;

  const coreSessionId = `core_${randomBytes(12).toString('hex')}`;
  const coreSecret = randomBytes(32).toString('base64url');
  const coreCredential = authority.issue(
    { binding, actorId: `host_core_${process.pid}`, capabilities: [...capabilities], projectIds, jobIds },
    HOST_SESSION_TTL_MS,
  );

  const suiteSessionId = `suite_${randomBytes(12).toString('hex')}`;
  const suiteSecret = randomBytes(32).toString('base64url');
  const suiteCredential = authority.issue(
    { binding, actorId: `host_suite_${process.pid}`, capabilities: [...capabilities], projectIds, jobIds },
    HOST_SESSION_TTL_MS,
  );

  const sessions = new Map<string, ReadIpcSession>([
    [coreSessionId, { secret: coreSecret, readCredential: coreCredential }],
    [suiteSessionId, { secret: suiteSecret, readCredential: suiteCredential }],
  ]);

  return { sessions, coreSessionId, coreSecret, suiteSessionId, suiteSecret };
}

async function writeHostSessionDescriptor(
  canonicalDataDir: string,
  sessionFilePath: string,
  descriptor: HostMcpSessionDescriptor,
): Promise<HostSessionInode> {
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
  return { dev: current.dev, ino: current.ino };
}

async function unlinkSessionFileIfSameInode(
  sessionFilePath: string,
  writtenStat: HostSessionInode | undefined,
): Promise<void> {
  if (!writtenStat) return;
  try {
    const latest = await stat(sessionFilePath);
    if (latest.dev === writtenStat.dev && latest.ino === writtenStat.ino) {
      await unlink(sessionFilePath);
    }
  } catch {
    /* ignore if already removed */
  }
}

async function closeHostReadIpcResources(resources: HostCleanupResources): Promise<void> {
  resources.sessions.clear();
  resources.authority.close();
  await Promise.allSettled([
    resources.suiteListener?.close(),
    resources.coreListener?.close(),
  ]);
  await unlinkSessionFileIfSameInode(resources.sessionFilePath, resources.writtenStat);
  await rm(resources.socketDir, { recursive: true, force: true }).catch(() => {});
}

function buildHostSessionDescriptor(input: {
  workspaceId: string;
  canonicalDataDir: string;
  coreReadIpc: ReadIpcClientConfig;
  suiteReadIpc: ReadIpcClientConfig;
  options: StartHostReadIpcOptions;
}): HostMcpSessionDescriptor {
  const tokenField = input.options.agentProposalsEnabled && input.options.proposalSessionToken
    ? { proposalSessionToken: input.options.proposalSessionToken }
    : {};
  return HostMcpSessionDescriptorSchema.parse({
    version: 1,
    pid: process.pid,
    workspaceId: input.workspaceId,
    dataRoot: input.canonicalDataDir,
    coreReadIpc: input.coreReadIpc,
    suiteReadIpc: input.suiteReadIpc,
    loopbackOrigin: `http://127.0.0.1:${input.options.port}`,
    agentProposalsEnabled: input.options.agentProposalsEnabled,
    ...tokenField,
  });
}

async function openHostReadIpcListeners(input: {
  coreSocketPath: string;
  suiteSocketPath: string;
  canonicalDataDir: string;
  binding: ReadBinding;
  authority: ReturnType<typeof createReadSessionAuthority>;
  issued: IssuedHostSessions;
  options: StartHostReadIpcOptions;
  resources: HostCleanupResources;
}): Promise<void> {
  const source = createRepositoryReadSnapshotSource({
    repository: input.options.repository,
    binding: input.binding,
    readJob: buildDynamicJobReader(input.options.jobStore),
  });
  const resolveSession = (id: string) => input.issued.sessions.get(id) ?? null;

  input.resources.coreListener = await listenReadIpc({
    socketPath: input.coreSocketPath,
    binding: input.binding,
    authority: input.authority,
    source,
    resolveSession,
  });

  input.resources.suiteListener = await listenReadIpc({
    socketPath: input.suiteSocketPath,
    binding: input.binding,
    authority: input.authority,
    source,
    maxFrameBytes: READ_IPC_SUITE_MAX_FRAME,
    resolveSession,
    createReadOnlySession: ({ authority: sessionAuthority, credential, transport }) =>
      createReadOnlySuiteHostSession({
        canonicalDataDir: input.canonicalDataDir,
        repository: input.options.repository,
        authority: sessionAuthority,
        credential,
        agentProposalsEnabled: input.options.agentProposalsEnabled,
        inboxConfigured: input.options.inboxConfigured === true,
        transport,
      }),
  });
}

export async function startHostReadIpc(
  options: StartHostReadIpcOptions,
): Promise<HostReadIpcHandle> {
  validateHostReadIpcOptions(options);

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
  const issued = await issueHostReadIpcSessions(authority, binding, options.repository, options.jobStore);
  const coreSocketPath = path.join(socketDir, 'core.sock');
  const suiteSocketPath = path.join(socketDir, 'suites.sock');
  const sessionFilePath = path.join(canonicalDataDir, MCP_HOST_SESSION_FILENAME);
  const resources: HostCleanupResources = { sessions: issued.sessions, authority, sessionFilePath, socketDir };

  try {
    await openHostReadIpcListeners({
      coreSocketPath,
      suiteSocketPath,
      canonicalDataDir,
      binding,
      authority,
      issued,
      options,
      resources,
    });
    const descriptor = buildHostSessionDescriptor({
      workspaceId,
      canonicalDataDir,
      coreReadIpc: { socketPath: coreSocketPath, binding, sessionId: issued.coreSessionId, secret: issued.coreSecret },
      suiteReadIpc: { socketPath: suiteSocketPath, binding, sessionId: issued.suiteSessionId, secret: issued.suiteSecret },
      options,
    });
    resources.writtenStat = await writeHostSessionDescriptor(canonicalDataDir, sessionFilePath, descriptor);

    let closePromise: Promise<void> | undefined;
    return {
      descriptor,
      sessionFilePath,
      close() {
        return (closePromise ??= closeHostReadIpcResources(resources));
      },
    };
  } catch (error) {
    await closeHostReadIpcResources(resources);
    try {
      if (resources.writtenStat) unlinkSync(sessionFilePath);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function buildSessionOpenFlags(): number {
  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW;
  if (typeof fsConstants.O_NONBLOCK === 'number') flags |= fsConstants.O_NONBLOCK;
  return flags;
}

function isOwnedPrivateRegularFile(metadata: Stats): boolean {
  if (!metadata.isFile()) return false;
  if (metadata.nlink !== 1) return false;
  if (!ownedByCurrentUser(metadata.uid)) return false;
  return (metadata.mode & 0o077) === 0;
}

function isValidSessionFileSize(size: number): boolean {
  return size > 0 && size <= MAX_SESSION_FILE_BYTES;
}

function closeFdQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    /* ignore */
  }
}

export function loadHostMcpSession(canonicalDataDir: string): HostMcpSessionDescriptor | null {
  const sessionFilePath = path.join(canonicalDataDir, MCP_HOST_SESSION_FILENAME);
  let fd: number | undefined;
  try {
    fd = openSync(sessionFilePath, buildSessionOpenFlags());
    const metadata = fstatSync(fd);
    if (!isOwnedPrivateRegularFile(metadata) || !isValidSessionFileSize(metadata.size)) {
      return null;
    }
    const raw = readFileSync(fd, 'utf8');
    const parsed = HostMcpSessionDescriptorSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return realpathSync(parsed.data.dataRoot) === canonicalDataDir ? parsed.data : null;
  } catch {
    return null;
  } finally {
    closeFdQuietly(fd);
  }
}
