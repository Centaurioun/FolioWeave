import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ProjectRepository, WorkspaceNotInitializedError } from '../repository.ts';
import {
  getLeaseWriterFenceToken,
  tryAcquireProjectWriterLease,
  type WriterFencePolicy,
} from '../writer-authority.ts';
import { registerAgentProposals } from './agent-proposals.ts';
import { registerComposition } from './composition.ts';
import { registerEditorialDiagnostics } from './editorial-diagnostics.ts';
import { registerImagePlanning } from './image-planning.ts';
import { registerInbox } from './inbox.ts';
import { registerIssuePlanning } from './issue-planning.ts';
import { registerJointPlanning } from './joint-planning.ts';
import { registerIssueWorkflow } from './issue-workflow.ts';
import { registerManuscriptTools } from './manuscripts.ts';
import { registerProduction } from './production.ts';
import { registerProductionGuide } from './production-guide.ts';
import { registerPublicationDesign } from './publication-design.ts';
import { enforceReadOnlyRegistrations } from './read-adapter.ts';
import { createReadBoundaryStdio } from './read-boundary-stdio.ts';
import { createHostMcpBoundaryTransport, READ_BOUNDARY } from './read-boundary.ts';
import { createFolioWeaveMcpServer } from './server.ts';
import { automaticDraftMode } from './standalone-auto-writer.ts';
import {
  formatPreflightError,
  McpPreflightError,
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

async function openInitializedReadOnlyRepository(preflight: ValidatedMcpDataDir): Promise<ProjectRepository> {
  const repository = new ProjectRepository(preflight.projectsRoot, undefined, { accessMode: 'read-only' });
  try {
    await repository.ensureInitialized();
    return repository;
  } catch (error) {
    if (error instanceof WorkspaceNotInitializedError) {
      throw new McpPreflightError('WORKSPACE_NOT_INITIALIZED', error.message, preflight.source);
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
    if (
      fresh.projectsRoot !== preflight.projectsRoot ||
      identity.dev !== rootIdentity.dev ||
      identity.ino !== rootIdentity.ino
    ) {
      throw new Error('WORKSPACE_REPLACED');
    }
    const latest = new ProjectRepository(fresh.projectsRoot, undefined, { accessMode: 'read-only' });
    await latest.ensureInitialized();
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
  return automaticDraftMode(canonicalDataDir, env);
}

async function withShortLivedWriterFence<T>(
  root: string,
  work: (fencePolicy: WriterFencePolicy) => Promise<T>,
): Promise<T> {
  const lease = await tryAcquireProjectWriterLease(root, { createRoot: false });
  if (!lease.acquired) throw new Error('WORKSPACE_WRITER_BUSY');
  try {
    const fencePolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease.lease) };
    return await work(fencePolicy);
  } finally {
    await lease.lease.release();
  }
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<{ server: McpServer; repository: ProjectRepository; preflight: ValidatedMcpDataDir }> {
  const env = options.env ?? process.env;
  const preflight = preflightMcpDataDir({ env, homeDir: options.homeDir });
  const repository = await openInitializedReadOnlyRepository(preflight);
  const read = createPinnedSnapshotReader(preflight);
  const server = createFolioWeaveMcpServer(repository, read);
  const allowedTools = trackRegisteredTools(server);

  const proposalsEnabled = await shouldEnableProposals(env, preflight.canonicalDataDir);
  if (!proposalsEnabled) enforceReadOnlyRegistrations(server);

  registerManuscriptTools(server, read);
  registerPublicationDesign(server, read, {
    root: preflight.canonicalDataDir,
    writable: proposalsEnabled,
    inbox: env.FOLIOWEAVE_INBOX_DIR,
    withWriterFence: proposalsEnabled
      ? work => withShortLivedWriterFence(preflight.canonicalDataDir, work)
      : undefined,
  });
  registerIssuePlanning(server, read);
  registerJointPlanning(server, read);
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
  registerIssueWorkflow(server, read, workflowSettings, env);
  registerProduction(server, read, workflowSettings, submit, env);
  registerComposition(server, read, submit);
  registerImagePlanning(server, read, submit);
  if (inbox) await registerInbox(server, inbox, preflight.canonicalDataDir, submit, env, read);

  registerProductionGuide(server, workflowSettings, allowedTools, env);
  const transport = resolveStdioTransport(options, allowedTools);
  await server.connect(transport);
  return { server, repository, preflight };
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
  startStdioMcpServer().catch((error: unknown) => {
    const payload = formatPreflightError(error);
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exit(1);
  });
}
