import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { localDraftWriterRunning } from '../agent-proposal-store.ts';
import { acquireLocalDataLease, LocalDataLeaseConflictError, type LocalDataLease } from '../local-backup.ts';
import { ProjectRepository, WorkspaceNotInitializedError } from '../repository.ts';
import { registerAgentProposals } from './agent-proposals.ts';
import { registerComposition } from './composition.ts';
import { registerEditorialDiagnostics } from './editorial-diagnostics.ts';
import { registerImagePlanning } from './image-planning.ts';
import { registerInbox } from './inbox.ts';
import { registerIssuePlanning } from './issue-planning.ts';
import { registerIssueWorkflow } from './issue-workflow.ts';
import { registerManuscriptTools } from './manuscripts.ts';
import { registerProduction } from './production.ts';
import { registerPublicationDesign } from './publication-design.ts';
import { enforceReadOnlyRegistrations } from './read-adapter.ts';
import { createReadBoundaryStdio } from './read-boundary-stdio.ts';
import { createHostMcpBoundaryTransport, READ_BOUNDARY } from './read-boundary.ts';
import { createFolioWeaveMcpServer } from './server.ts';
import { isExplicitAutoLocalMode } from './standalone-auto-writer.ts';
import {
  formatPreflightError,
  LEGACY_STDIO_MCP_OPT_IN_ENV,
  McpPreflightError,
  PREFLIGHT_ERROR_MESSAGES,
  preflightMcpDataDir,
  type McpDataDirSource,
  type McpPreflightErrorCode,
  type McpStdioErrorPayload,
  type PreflightMcpDataDirOptions,
  type ValidatedMcpDataDir,
} from './stdio-preflight.ts';
import { registerStyleHistory } from './style-history.ts';

export {
  formatPreflightError,
  LEGACY_STDIO_MCP_OPT_IN_ENV,
  McpPreflightError,
  preflightMcpDataDir,
  type McpDataDirSource,
  type McpPreflightErrorCode,
  type McpStdioErrorPayload,
  type PreflightMcpDataDirOptions,
  type ValidatedMcpDataDir,
};

export const STDIO_BOUNDARY_LIMITS = Object.freeze({
  frameBytes: 512 * 1024,
  inputBytes: 256 * 1024,
  outputBytes: 512 * 1024,
  toolsListPageBytes: READ_BOUNDARY.outputBytes,
  maxItems: 65_536,
  maxDepth: 24,
  requestTimeoutMs: 60_000,
});

export interface StartStdioMcpServerOptions extends PreflightMcpDataDirOptions {
  transport?: Transport;
  createTransport?: () => Transport;
}

function assertLegacyStdioOptIn(env: NodeJS.ProcessEnv | Record<string, string | undefined>): void {
  if (env[LEGACY_STDIO_MCP_OPT_IN_ENV] !== '1') {
    throw new McpPreflightError('LEGACY_STDIO_DISABLED', PREFLIGHT_ERROR_MESSAGES.LEGACY_STDIO_DISABLED);
  }
}

async function acquireReadOnlyStdioLease(preflight: ValidatedMcpDataDir): Promise<LocalDataLease> {
  try {
    return await acquireLocalDataLease(preflight.canonicalDataDir, {
      createRoot: false,
      adjustRootPermissions: false,
    });
  } catch (error) {
    if (error instanceof LocalDataLeaseConflictError) {
      throw new McpPreflightError('DATA_LEASE_CONFLICT', PREFLIGHT_ERROR_MESSAGES.DATA_LEASE_CONFLICT, preflight.source);
    }
    throw error;
  }
}

async function openInitializedReadOnlyRepository(preflight: ValidatedMcpDataDir): Promise<ProjectRepository> {
  const repository = new ProjectRepository(preflight.projectsRoot, undefined, { accessMode: 'read-only' });
  try {
    await repository.loadReadOnly();
    return repository;
  } catch (error) {
    if (error instanceof WorkspaceNotInitializedError) {
      throw new McpPreflightError(
        'WORKSPACE_NOT_INITIALIZED',
        PREFLIGHT_ERROR_MESSAGES.WORKSPACE_NOT_INITIALIZED,
        preflight.source,
      );
    }
    throw error;
  }
}

function createPinnedSnapshotReader(preflight: ValidatedMcpDataDir): () => Promise<ProjectRepository> {
  // Pin the operator-selected root even when the process environment changes.
  const rootIdentity = lstatSync(preflight.projectsRoot);
  let loading: Promise<ProjectRepository> | undefined;
  async function openSnapshot(): Promise<ProjectRepository> {
    const fresh = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: preflight.canonicalDataDir } });
    const identity = lstatSync(fresh.projectsRoot);
    const sameRoot = fresh.projectsRoot === preflight.projectsRoot;
    const sameInode = identity.dev === rootIdentity.dev && identity.ino === rootIdentity.ino;
    if (!sameRoot || !sameInode) {
      throw new Error('WORKSPACE_REPLACED');
    }
    const latest = new ProjectRepository(fresh.projectsRoot, undefined, { accessMode: 'read-only' });
    await latest.loadReadOnly();
    return latest;
  }
  return () => {
    loading ??= openSnapshot().finally(() => {
      loading = undefined;
    });
    return loading;
  };
}

function trackRegisteredTools(server: McpServer): Set<string> {
  const allowedTools = new Set<string>(['list_projects', 'get_project_overview']);
  const originalRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    allowedTools.add(name);
    return (originalRegisterTool as (...args: unknown[]) => unknown)(name, ...rest);
  }) as typeof server.registerTool;
  return allowedTools;
}

function resolveStdioTransport(options: StartStdioMcpServerOptions, allowedTools: ReadonlySet<string>): Transport {
  if (options.transport) return options.transport;
  if (options.createTransport) return options.createTransport();
  const stdio = createReadBoundaryStdio(process.stdin, process.stdout, {
    frameBytes: STDIO_BOUNDARY_LIMITS.frameBytes,
    maxItems: STDIO_BOUNDARY_LIMITS.maxItems,
    maxDepth: STDIO_BOUNDARY_LIMITS.maxDepth,
  });
  return createHostMcpBoundaryTransport(stdio, {
    allowedTools,
    serverName: 'folioweave-services',
    serverVersion: '1.0.0',
    ...STDIO_BOUNDARY_LIMITS,
  });
}

async function shouldEnableProposals(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  canonicalDataDir: string,
): Promise<boolean> {
  const proposalMode = env.FOLIOWEAVE_AGENT_PROPOSALS;
  if (proposalMode === '1') return true;
  if (proposalMode !== undefined) return false;
  if (isExplicitAutoLocalMode(env)) return true;
  return localDraftWriterRunning(canonicalDataDir);
}

function attachLeaseReleaseHooks(server: McpServer, transport: Transport, lease: LocalDataLease | undefined): void {
  if (!lease) return;
  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      lease.releaseSync();
    }
  };
  const previousOnClose = transport.onclose;
  transport.onclose = () => {
    lease.releaseSync();
    previousOnClose?.();
  };
}

async function registerStdioTools(params: {
  server: McpServer;
  read: () => Promise<ProjectRepository>;
  preflight: ValidatedMcpDataDir;
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  proposalsEnabled: boolean;
}): Promise<void> {
  const { server, read, preflight, env, proposalsEnabled } = params;
  if (!proposalsEnabled) enforceReadOnlyRegistrations(server);

  registerManuscriptTools(server, read);
  registerPublicationDesign(server, read);
  registerIssuePlanning(server, read);
  registerEditorialDiagnostics(server, read);

  const inbox = env.FOLIOWEAVE_INBOX_DIR;
  const submit = proposalsEnabled
    ? registerAgentProposals(server, preflight.canonicalDataDir, read, env)
    : undefined;
  if (submit) registerStyleHistory(server, read, preflight.canonicalDataDir);

  const workflowSettings = {
    root: preflight.canonicalDataDir,
    proposals: Boolean(submit),
    inbox: Boolean(inbox),
  };
  registerIssueWorkflow(server, read, workflowSettings);
  registerProduction(server, read, workflowSettings, submit);
  registerComposition(server, read, submit);
  registerImagePlanning(server, read, submit);
  if (inbox) await registerInbox(server, inbox, preflight.canonicalDataDir, submit);
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<{ server: McpServer; repository: ProjectRepository; preflight: ValidatedMcpDataDir; lease?: LocalDataLease }> {
  const env = options.env ?? process.env;
  assertLegacyStdioOptIn(env);
  const preflight = preflightMcpDataDir({ env, homeDir: options.homeDir });
  const proposalsEnabled = await shouldEnableProposals(env, preflight.canonicalDataDir);
  const lease = proposalsEnabled ? undefined : await acquireReadOnlyStdioLease(preflight);

  try {
    const repository = await openInitializedReadOnlyRepository(preflight);
    const read = createPinnedSnapshotReader(preflight);
    const server = createFolioWeaveMcpServer(repository, read);
    const allowedTools = trackRegisteredTools(server);

    await registerStdioTools({ server, read, preflight, env, proposalsEnabled });

    const transport = resolveStdioTransport(options, allowedTools);
    await server.connect(transport);
    attachLeaseReleaseHooks(server, transport, lease);
    return { server, repository, preflight, lease };
  } catch (error) {
    lease?.releaseSync();
    throw error;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun() && !['folioweave.js', 'folioweave.ts'].includes(path.basename(fileURLToPath(import.meta.url)))) {
  startStdioMcpServer()
    .then(({ server, lease }) => {
      const shutdown = (signal: NodeJS.Signals) => {
        void server.close().catch(() => undefined).finally(() => {
          lease?.releaseSync();
          process.kill(process.pid, signal);
        });
      };
      process.once('SIGTERM', () => shutdown('SIGTERM'));
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('exit', () => lease?.releaseSync());
    })
    .catch((error: unknown) => {
      const payload = formatPreflightError(error);
      process.stderr.write(`${JSON.stringify(payload)}\n`);
      process.exit(1);
    });
}
