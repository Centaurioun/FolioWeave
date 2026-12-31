import { lstatSync } from 'node:fs';
import path from 'node:path';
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
import { createFolioWeaveMcpServer } from './server.ts';
import { McpPreflightError, preflightMcpDataDir, type PreflightMcpDataDirOptions } from './stdio.ts';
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

export async function startCliInMemoryMcpServer(
  options: StartCliInMemoryMcpServerOptions,
): Promise<{ server: McpServer; repository: ProjectRepository }> {
  const preflight = preflightMcpDataDir({ env: options.env, homeDir: options.homeDir });
  const projectsRoot = path.join(preflight.canonicalDataDir, 'projects-v1');
  const repository = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
  try {
    await repository.ensureInitialized();
  } catch (error) {
    if (error instanceof WorkspaceNotInitializedError) {
      throw new CliWorkspaceNotInitializedError(error.message);
    }
    throw error;
  }

  const rootIdentity = lstatSync(projectsRoot);
  let loading: Promise<ProjectRepository> | undefined;
  async function openSnapshot(): Promise<ProjectRepository> {
    const fresh = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: preflight.canonicalDataDir } });
    const freshProjectsRoot = path.join(fresh.canonicalDataDir, 'projects-v1');
    const identity = lstatSync(freshProjectsRoot);
    if (
      freshProjectsRoot !== projectsRoot ||
      identity.dev !== rootIdentity.dev ||
      identity.ino !== rootIdentity.ino
    ) {
      throw new Error('WORKSPACE_REPLACED');
    }
    const latest = new ProjectRepository(freshProjectsRoot, undefined, { accessMode: 'read-only' });
    await latest.ensureInitialized();
    return latest;
  }

  const read = () => (loading ??= openSnapshot().finally(() => {
    loading = undefined;
  }));
  const server = createFolioWeaveMcpServer(repository, read);
  registerManuscriptTools(server, read);
  registerPublicationDesign(server, read);
  registerIssuePlanning(server, read);
  registerEditorialDiagnostics(server, read);

  const env = options.env ?? process.env;
  const inbox = env.FOLIOWEAVE_INBOX_DIR;
  const proposalMode = env.FOLIOWEAVE_AGENT_PROPOSALS;
  const proposalsEnabled =
    proposalMode === '1' ||
    (proposalMode === undefined && (await localDraftWriterRunning(preflight.canonicalDataDir)));
  const submit = proposalsEnabled ? registerAgentProposals(server, preflight.canonicalDataDir, read) : undefined;
  if (submit) registerStyleHistory(server, read, preflight.canonicalDataDir);
  registerIssueWorkflow(server, read, { root: preflight.canonicalDataDir, proposals: Boolean(submit), inbox: Boolean(inbox) });
  registerProduction(server, read, { root: preflight.canonicalDataDir, proposals: Boolean(submit), inbox: Boolean(inbox) }, submit);
  registerComposition(server, read, submit);
  registerImagePlanning(server, read, submit);
  if (inbox) await registerInbox(server, inbox, preflight.canonicalDataDir, submit);

  await server.connect(options.transport);
  return { server, repository };
}

export { McpPreflightError };
