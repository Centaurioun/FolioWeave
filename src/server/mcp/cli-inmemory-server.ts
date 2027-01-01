import { lstatSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { localDraftWriterRunning } from '../agent-proposal-store.ts';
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
import { createFolioWeaveMcpServer } from './server.ts';
import { isExplicitAutoLocalMode } from './standalone-auto-writer.ts';
import {
  McpPreflightError,
  preflightMcpDataDir,
  type PreflightMcpDataDirOptions,
  type ValidatedMcpDataDir,
} from './stdio-preflight.ts';
import { registerStyleHistory } from './style-history.ts';

export class CliWorkspaceNotInitializedError extends Error {
  readonly code = 'WORKSPACE_NOT_INITIALIZED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'CliWorkspaceNotInitializedError';
  }
}

export interface StartCliInMemoryMcpServerOptions extends PreflightMcpDataDirOptions {
  transport: Transport;
}

async function openInitializedReadOnlyRepository(preflight: ValidatedMcpDataDir): Promise<ProjectRepository> {
  const repository = new ProjectRepository(preflight.projectsRoot, undefined, { accessMode: 'read-only' });
  try {
    await repository.ensureInitialized();
    return repository;
  } catch (error) {
    if (error instanceof WorkspaceNotInitializedError) {
      throw new CliWorkspaceNotInitializedError(error.message);
    }
    throw error;
  }
}

function isSameRootIdentity(
  expectedRoot: string,
  actualRoot: string,
  expectedStat: { dev: number | bigint; ino: number | bigint },
  actualStat: { dev: number | bigint; ino: number | bigint },
): boolean {
  if (actualRoot !== expectedRoot) return false;
  if (actualStat.dev !== expectedStat.dev) return false;
  return actualStat.ino === expectedStat.ino;
}

function createPinnedSnapshotReader(preflight: ValidatedMcpDataDir): () => Promise<ProjectRepository> {
  const rootIdentity = lstatSync(preflight.projectsRoot);
  let loading: Promise<ProjectRepository> | undefined;
  async function openSnapshot(): Promise<ProjectRepository> {
    const fresh = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: preflight.canonicalDataDir } });
    const identity = lstatSync(fresh.projectsRoot);
    if (!isSameRootIdentity(preflight.projectsRoot, fresh.projectsRoot, rootIdentity, identity)) {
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

export async function startCliInMemoryMcpServer(
  options: StartCliInMemoryMcpServerOptions,
): Promise<{ server: McpServer; repository: ProjectRepository; preflight: ValidatedMcpDataDir }> {
  const env = options.env ?? process.env;
  const preflight = preflightMcpDataDir({ env, homeDir: options.homeDir });
  const repository = await openInitializedReadOnlyRepository(preflight);
  const read = createPinnedSnapshotReader(preflight);
  const server = createFolioWeaveMcpServer(repository, read);

  const proposalsEnabled = await shouldEnableProposals(env, preflight.canonicalDataDir);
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
  registerProduction(server, read, workflowSettings, submit, env);
  registerComposition(server, read, submit);
  registerImagePlanning(server, read, submit);
  if (inbox) await registerInbox(server, inbox, preflight.canonicalDataDir, submit);

  await server.connect(options.transport);
  return { server, repository, preflight };
}

export { McpPreflightError };
