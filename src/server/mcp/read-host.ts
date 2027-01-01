import { isDeepStrictEqual } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { ProjectRepository } from '../repository.ts';
import { createHostMcpBoundaryTransport } from './host-boundary.ts';
import { createReadBoundaryTransport } from './read-boundary.ts';
import { createReadOnlyMcpServer } from './read-adapter.ts';
import { createReadQueryService, type ReadSourceWorkGroup } from './read-service.ts';
import {
  PROPOSAL_WRITE_TOOLS,
  type McpCapabilityScope,
  type ReadBinding,
  type ReadSnapshotSource,
} from './read-contract.ts';
import type { createReadSessionAuthority } from './read-session-authority.ts';
import { createFolioWeaveMcpServer } from './server.ts';
import { registerManuscriptTools } from './manuscripts.ts';
import { registerPublicationDesign } from './publication-design.ts';
import { registerIssuePlanning } from './issue-planning.ts';
import { registerJointPlanning } from './joint-planning.ts';
import { registerEditorialDiagnostics } from './editorial-diagnostics.ts';
import { registerAgentProposals } from './agent-proposals.ts';
import { registerStyleHistory } from './style-history.ts';
import { registerIssueWorkflow } from './issue-workflow.ts';
import { registerProduction } from './production.ts';
import { registerProductionGuide } from './production-guide.ts';
import { registerComposition } from './composition.ts';
import { registerImagePlanning } from './image-planning.ts';
import { registerInbox } from './inbox.ts';

/** Connect one host-authenticated read session to a host-supplied transport.
 * This factory does not issue credentials or register a production endpoint.
 */
export async function createReadOnlyMcpHostSession(options: {
  authority: ReturnType<typeof createReadSessionAuthority>;
  credential: string;
  binding: ReadBinding;
  source: ReadSnapshotSource;
  transport: Transport;
  work?: ReadSourceWorkGroup;
}): Promise<{ close(): Promise<void> }> {
  const client = createReadQueryService({
    binding: options.binding,
    channel: options.authority.channel(options.credential),
    source: options.source,
    work: options.work,
  });
  const server = createReadOnlyMcpServer(client);
  await server.connect(createReadBoundaryTransport(options.transport));
  return { async close() {
    try { await server.close(); }
    finally { await client.close(); }
  } };
}

export interface ContainedMcpHostSessionOptions {
  authority: ReturnType<typeof createReadSessionAuthority>;
  credential: string;
  binding: ReadBinding;
  repository: ProjectRepository;
  readRepository?: () => Promise<ProjectRepository>;
  dataRoot: string;
  agentProposalsEnabled: boolean | (() => boolean);
  inboxDir?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  transport: Transport;
}

function errorToolResult(code: string) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: code }) }],
  };
}

/** Connect one host-authenticated full MCP session over the host's live
 * ProjectRepository. Enforces live session identity, per-suite read scopes,
 * and explicit proposal_write + agentProposalsEnabled checks on all 19
 * write-annotated proposal and recipe tools. */
export async function createContainedMcpHostSession(
  options: ContainedMcpHostSessionOptions,
): Promise<{ close(): Promise<void>; allowedTools: ReadonlySet<string> }> {
  const channel = options.authority.channel(options.credential);
  const initialIdentity = await channel.resolveIdentity();
  if (!initialIdentity || !isDeepStrictEqual(initialIdentity.binding, options.binding)) {
    throw new Error('UNAUTHENTICATED_MCP_SESSION');
  }

  const isProposalsEnabled = typeof options.agentProposalsEnabled === 'function'
    ? options.agentProposalsEnabled
    : () => options.agentProposalsEnabled as boolean;

  const initialScopes = new Set<McpCapabilityScope>(initialIdentity.scopes ?? []);
  const proposalsActive = isProposalsEnabled() && initialScopes.has('proposal_write');

  const allowedTools = new Set<string>();
  let activeSuiteScope: McpCapabilityScope = 'core_read';

  const readRepo = async (): Promise<ProjectRepository> => {
    const live = await channel.resolveIdentity();
    if (!live || !isDeepStrictEqual(live.binding, options.binding)) {
      throw new Error('UNAUTHENTICATED');
    }
    return options.readRepository ? await options.readRepository() : options.repository;
  };

  const server = initialScopes.has('core_read')
    ? createFolioWeaveMcpServer(options.repository, readRepo)
    : new McpServer({ name: 'folioweave-services', version: '1.0.0' });

  // Intercept tool registration to enforce live capability & proposal checks on every call.
  const rawRegisterTool = server.registerTool.bind(server);
  const gatedRegisterTool = (name: string, config: unknown, cb: (...args: unknown[]) => unknown) => {
    const suiteScope = activeSuiteScope;
    const isWriteTool = PROPOSAL_WRITE_TOOLS.has(name);
    allowedTools.add(name);
    return (rawRegisterTool as (...args: unknown[]) => unknown)(
      name,
      config,
      async (...args: unknown[]) => {
        const live = await channel.resolveIdentity();
        if (!live || !isDeepStrictEqual(live.binding, options.binding)) {
          return errorToolResult('UNAUTHENTICATED');
        }
        const liveScopes = new Set<McpCapabilityScope>(live.scopes ?? []);
        if (isWriteTool) {
          if (!isProposalsEnabled() || !liveScopes.has('proposal_write')) {
            return errorToolResult('PROPOSAL_CAPABILITY_REQUIRED');
          }
        } else if (!liveScopes.has(suiteScope)) {
          return errorToolResult('FORBIDDEN');
        }
        if ((name === 'list_projects' || name === 'get_project_overview') && !live.capabilities.includes(name)) {
          return errorToolResult('FORBIDDEN');
        }
        return await cb(...args);
      },
    );
  };

  // Core tools were already registered by createFolioWeaveMcpServer; mark them allowed
  // and guard them via a fresh McpServer wrapper so core tools are also live-checked.
  const gatedServer = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === 'registerTool') return gatedRegisterTool;
      return Reflect.get(target, prop, receiver);
    },
  }) as McpServer;

  // Register core tools only if core_read is granted; otherwise do not expose them.
  if (initialScopes.has('core_read')) {
    allowedTools.add('list_projects');
    allowedTools.add('get_project_overview');
  }

  const runSuite = <T>(scope: McpCapabilityScope, fn: () => T): T | undefined => {
    if (!initialScopes.has(scope)) return undefined;
    activeSuiteScope = scope;
    return fn();
  };

  const hostEnv = (options.env ?? process.env) as NodeJS.ProcessEnv;
  runSuite('manuscripts_read', () => registerManuscriptTools(gatedServer, readRepo));
  runSuite('publication_design_read', () =>
    registerPublicationDesign(gatedServer, readRepo, {
      root: options.dataRoot,
      writable: proposalsActive,
      inbox: options.inboxDir,
    }),
  );
  runSuite('issue_planning_read', () => {
    registerIssuePlanning(gatedServer, readRepo);
    registerJointPlanning(gatedServer, readRepo);
  });
  runSuite('editorial_diagnostics_read', () => registerEditorialDiagnostics(gatedServer, readRepo));

  const submit = proposalsActive
    ? runSuite('agent_proposals_read', () => registerAgentProposals(gatedServer, options.dataRoot, readRepo, options.env))
    : undefined;
  if (submit) {
    runSuite('style_history_read', () => registerStyleHistory(gatedServer, readRepo, options.dataRoot));
  }
  const workflowSettings = {
    root: options.dataRoot,
    proposals: Boolean(submit),
    inbox: Boolean(options.inboxDir),
  };
  runSuite('issue_workflow_read', () =>
    registerIssueWorkflow(gatedServer, readRepo, workflowSettings, hostEnv),
  );
  runSuite('production_read', () =>
    registerProduction(gatedServer, readRepo, workflowSettings, submit, hostEnv),
  );
  runSuite('composition_read', () => registerComposition(gatedServer, readRepo, submit));
  runSuite('image_planning_read', () => registerImagePlanning(gatedServer, readRepo, submit));
  if (options.inboxDir && initialScopes.has('inbox_read')) {
    activeSuiteScope = 'inbox_read';
    await registerInbox(gatedServer, options.inboxDir, options.dataRoot, submit, hostEnv, readRepo);
  }
  runSuite('production_read', () =>
    registerProductionGuide(gatedServer, workflowSettings, allowedTools, hostEnv),
  );

  const boundary = createHostMcpBoundaryTransport(options.transport, {
    allowedTools,
    serverName: 'folioweave-services',
  });
  await server.connect(boundary);
  return {
    allowedTools,
    async close() {
      await server.close();
    },
  };
}
