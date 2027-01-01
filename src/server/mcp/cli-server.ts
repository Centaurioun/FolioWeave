import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ProjectRepository, WorkspaceNotInitializedError } from '../repository.ts';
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
import { createFolioWeaveMcpServer } from './server.ts';
import { automaticDraftMode } from './standalone-auto-writer.ts';
import {
  McpPreflightError,
  preflightMcpDataDir,
  type PreflightMcpDataDirOptions,
  type ValidatedMcpDataDir,
} from './stdio-preflight.ts';
import { registerStyleHistory } from './style-history.ts';

export interface StartCliMcpServerOptions extends PreflightMcpDataDirOptions {
  transport: Transport;
}

export interface StartedCliMcpServer {
  server: McpServer;
  repository: ProjectRepository;
  preflight: ValidatedMcpDataDir;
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

async function shouldEnableProposals(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  canonicalDataDir: string,
): Promise<boolean> {
  const proposalMode = env.FOLIOWEAVE_AGENT_PROPOSALS;
  if (proposalMode === '1') return true;
  if (proposalMode !== undefined) return false;
  return automaticDraftMode(canonicalDataDir, env);
}

/**
 * In-memory MCP tool host for the local `tools/folioweave.ts` CLI (`bun run fw`).
 * Live `mcp:stdio` sessions remain strictly confined to `src/server/mcp/stdio.ts`
 * and the host-bound authenticated Unix IPC read stack.
 */
export async function startCliMcpServer(options: StartCliMcpServerOptions): Promise<StartedCliMcpServer> {
  const env = options.env ?? process.env;
  const preflight = preflightMcpDataDir({ env, homeDir: options.homeDir });
  const projectsRoot = preflight.projectsRoot;
  const repository = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
  try {
    await repository.ensureInitialized();
  } catch (error) {
    if (error instanceof WorkspaceNotInitializedError) {
      throw new McpPreflightError('WORKSPACE_NOT_INITIALIZED', error.message, preflight.source);
    }
    throw error;
  }
  // Pin the operator-selected root even when the process environment changes.
  const rootIdentity = lstatSync(projectsRoot);
  let loading: Promise<ProjectRepository> | undefined;
  async function openSnapshot() {
    const fresh = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: preflight.canonicalDataDir } });
    const freshProjectsRoot = path.join(fresh.canonicalDataDir, 'projects-v1');
    const identity = lstatSync(freshProjectsRoot);
    if (
      freshProjectsRoot !== projectsRoot
      || identity.dev !== rootIdentity.dev
      || identity.ino !== rootIdentity.ino
    ) {
      throw new Error('WORKSPACE_REPLACED');
    }
    const latest = new ProjectRepository(freshProjectsRoot, undefined, { accessMode: 'read-only' });
    await latest.ensureInitialized();
    return latest;
  }
  const read = () => {
    loading ??= openSnapshot().finally(() => {
      loading = undefined;
    });
    return loading;
  };

  const server = createFolioWeaveMcpServer(repository, read);
  const allowedTools = trackRegisteredTools(server);
  const proposalsEnabled = await shouldEnableProposals(env, preflight.canonicalDataDir);
  if (!proposalsEnabled) enforceReadOnlyRegistrations(server);

  registerManuscriptTools(server, read);
  registerPublicationDesign(server, read, {
    root: preflight.canonicalDataDir, writable: proposalsEnabled, inbox: env.FOLIOWEAVE_INBOX_DIR,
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
  await server.connect(options.transport);
  return { server, repository, preflight };
}
