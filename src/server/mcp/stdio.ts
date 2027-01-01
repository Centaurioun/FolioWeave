import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { registerAgentProposalWriteTools } from './agent-proposals.ts';
import { registerCompositionWriteTools } from './composition.ts';
import { loadHostMcpSession } from './host-read-ipc.ts';
import { registerImagePlanningWriteTools } from './image-planning.ts';
import { registerInbox } from './inbox.ts';
import { createLoopbackWriteClient } from './loopback-write-client.ts';
import { registerNativeStageExecutionWriteTools } from './neon106/native-stage-tools.ts';
import { registerProductionDraftWriteTools } from './production-drafts.ts';
import { registerProductionGuide } from './production-guide.ts';
import { registerProductionRunWriteTools } from './production-runs.ts';
import { registerPublicationDesignWriteTools } from './publication-design.ts';
import { READ_BOUNDARY } from './read-boundary.ts';
import { connectReadIpc } from './read-ipc-auth.ts';
import { READ_IPC_SUITE_MAX_FRAME } from './read-ipc-contract.ts';
import { createReadIpcRpcTransport } from './read-ipc-frames.ts';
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

function assertWorkspaceInitializedMarker(preflight: ValidatedMcpDataDir): void {
  const manifestPath = path.join(preflight.projectsRoot, 'workspace-v1.json');
  const blobsDir = path.join(preflight.projectsRoot, 'source-bytes');
  try {
    const manifestStat = lstatSync(manifestPath);
    const blobsStat = lstatSync(blobsDir);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || !blobsStat.isDirectory() || blobsStat.isSymbolicLink()) {
      throw new McpPreflightError(
        'WORKSPACE_NOT_INITIALIZED',
        'Workspace is not initialized. Open FolioWeave locally to initialize the selected workspace.',
        preflight.source,
      );
    }
  } catch (error) {
    if (error instanceof McpPreflightError) throw error;
    throw new McpPreflightError(
      'WORKSPACE_NOT_INITIALIZED',
      'Workspace is not initialized. Open FolioWeave locally to initialize the selected workspace.',
      preflight.source,
    );
  }
}

const PROPOSAL_GATED_READ_TOOLS = new Set([
  'list_issue_runs',
  'inspect_native_draft',
  'get_proposal_status',
  'lookup_proposal_key',
  'list_interrupted_requests',
  'inspect_proposal_effects',
]);

type ToolCallReply = Awaited<ReturnType<Client['callTool']>>;

function parseNextIssueStepReply(reply: ToolCallReply): Record<string, unknown> | null {
  if (reply.isError || !Array.isArray(reply.content)) return null;
  if (reply.content.length !== 1) return null;
  const first = reply.content[0] as { type?: string; text?: string };
  if (first?.type !== 'text' || typeof first.text !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
}

function alignPendingCreationStep(
  parsed: Record<string, unknown>,
  pending: Array<{ state?: string }>,
  clientAutomatic: boolean,
): void {
  const uncertain = clientAutomatic || pending.some((item) => item.state !== 'pending');
  parsed.step = uncertain ? 'reconcile-creation' : 'await-editor';
  const tools = uncertain ? ['get_proposal_status', 'inspect_proposal_effects'] : ['get_proposal_status'];
  if (typeof parsed.publications === 'number' && parsed.publications > 0) {
    tools.push('list_project_page');
  }
  parsed.tools = tools;
}

function alignPendingIssueStep(parsed: Record<string, unknown>, clientAutomatic: boolean): void {
  if (!Array.isArray(parsed.pending) || parsed.pending.length === 0) return;
  if (typeof parsed.projectId === 'string') {
    parsed.step = clientAutomatic ? 'reconcile-request' : 'await-editor';
    return;
  }
  alignPendingCreationStep(parsed, parsed.pending as Array<{ state?: string }>, clientAutomatic);
}

function alignNextIssueStepReply(reply: ToolCallReply, clientAutomatic: boolean): ToolCallReply {
  const parsed = parseNextIssueStepReply(reply);
  if (!parsed) return reply;
  const features = parsed.features as Record<string, unknown> | undefined;
  if (!features || typeof features.automaticLocal !== 'boolean') return reply;
  if (features.automaticLocal === clientAutomatic) return reply;
  features.automaticLocal = clientAutomatic;
  alignPendingIssueStep(parsed, clientAutomatic);
  return { ...reply, content: [{ type: 'text', text: JSON.stringify(parsed) }] };
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor && tools.length < 512);
  return tools;
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<{ server: Server; preflight: ValidatedMcpDataDir; close: () => Promise<void> }> {
  const env = options.env ?? process.env;
  const preflight = preflightMcpDataDir({ env, homeDir: options.homeDir });
  assertWorkspaceInitializedMarker(preflight);

  const hostSession = loadHostMcpSession(preflight.canonicalDataDir);
  if (!hostSession) {
    throw new McpPreflightError(
      'HOST_UNAVAILABLE',
      'Local FolioWeave host is not running or has no active read-IPC session for this workspace.',
      preflight.source,
    );
  }

  const proposalMode = env.FOLIOWEAVE_AGENT_PROPOSALS;
  const proposalsRequested = proposalMode === '1';
  if (proposalsRequested && (!hostSession.agentProposalsEnabled || !hostSession.proposalSessionToken)) {
    throw new McpPreflightError(
      'PROPOSAL_SESSION_REQUIRED',
      'Agent proposal writes require a running local FolioWeave host with paired editor mode and a host-issued proposal session token.',
      preflight.source,
    );
  }
  const automaticMode = await automaticDraftMode(preflight.canonicalDataDir, env);
  const automaticProposalsEnabled =
    proposalMode === undefined &&
    hostSession.agentProposalsEnabled &&
    Boolean(hostSession.proposalSessionToken) &&
    automaticMode;
  const proposalsActive = proposalsRequested || automaticProposalsEnabled;

  let ipcChannel: Awaited<ReturnType<typeof connectReadIpc>>;
  try {
    ipcChannel = await connectReadIpc(hostSession.suiteReadIpc, {
      maxFrameBytes: READ_IPC_SUITE_MAX_FRAME,
    });
  } catch {
    throw new McpPreflightError(
      'HOST_UNAVAILABLE',
      'Could not connect to the local FolioWeave host read-IPC socket.',
      preflight.source,
    );
  }

  const hostClient = new Client({ name: 'folioweave-stdio-read-bridge', version: '1.0.0' });
  const localToolsServer = new McpServer({ name: 'folioweave-stdio-local-tools', version: '1.0.0' });
  const localToolsClient = new Client({ name: 'folioweave-stdio-local-client', version: '1.0.0' });

  const cleanupInternal = async () => {
    await Promise.allSettled([
      localToolsClient.close(),
      localToolsServer.close(),
      hostClient.close(),
    ]);
    ipcChannel.close();
  };
  try {
    await hostClient.connect(createReadIpcRpcTransport(ipcChannel));
    const discoveredHostTools = await listAllTools(hostClient);
    const hostReadTools = discoveredHostTools.filter(
      (tool) =>
        tool.annotations?.readOnlyHint === true &&
        tool.annotations?.destructiveHint !== true &&
        (proposalsActive || !PROPOSAL_GATED_READ_TOOLS.has(tool.name)),
    );
    const hostReadToolNames = new Set(hostReadTools.map((tool) => tool.name));

    const writeClient = proposalsActive && hostSession.proposalSessionToken
      ? createLoopbackWriteClient({
          origin: hostSession.loopbackOrigin,
          token: hostSession.proposalSessionToken,
          manualOnly: !automaticMode,
        })
      : undefined;

    if (writeClient) {
      registerAgentProposalWriteTools(localToolsServer, writeClient);
      registerProductionRunWriteTools(localToolsServer, writeClient);
      registerProductionDraftWriteTools(localToolsServer, writeClient);
      registerCompositionWriteTools(localToolsServer, writeClient);
      registerImagePlanningWriteTools(localToolsServer, writeClient);
      registerNativeStageExecutionWriteTools(localToolsServer, writeClient);
      registerPublicationDesignWriteTools(localToolsServer, writeClient);
    }

    const inbox = env.FOLIOWEAVE_INBOX_DIR;
    if (inbox) {
      await registerInbox(localToolsServer, inbox, preflight.canonicalDataDir, writeClient);
    }

    const registeredTools = new Set<string>(hostReadToolNames);
    registerProductionGuide(
      localToolsServer,
      { root: preflight.canonicalDataDir, proposals: proposalsActive, inbox: Boolean(inbox) },
      registeredTools,
      env,
    );

    const [localClientTransport, localServerTransport] = InMemoryTransport.createLinkedPair();
    await localToolsServer.connect(localServerTransport);
    await localToolsClient.connect(localClientTransport);
    const discoveredLocalTools = await listAllTools(localToolsClient);
    const localTools = discoveredLocalTools.filter((tool) => !hostReadToolNames.has(tool.name));
    const localToolNames = new Set(localTools.map((tool) => tool.name));
    for (const name of localToolNames) registeredTools.add(name);

    const allTools: Tool[] = [...hostReadTools, ...localTools];

    const server = new Server(
      { name: 'folioweave-mcp', version: '1.0.0' },
      { capabilities: { tools: {}, prompts: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: allTools }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const toolName = request.params.name;
      const args = request.params.arguments ?? {};
      if (hostReadToolNames.has(toolName)) {
        const reply = await hostClient.callTool({ name: toolName, arguments: args });
        return toolName === 'next_issue_step'
          ? alignNextIssueStepReply(reply, proposalsActive && automaticMode)
          : reply;
      }
      if (localToolNames.has(toolName)) {
        return await localToolsClient.callTool({ name: toolName, arguments: args });
      }
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: 'UNKNOWN_TOOL' }) }],
      };
    });
    server.setRequestHandler(ListPromptsRequestSchema, async () => localToolsClient.listPrompts());
    server.setRequestHandler(GetPromptRequestSchema, async (request) =>
      localToolsClient.getPrompt({ name: request.params.name, arguments: request.params.arguments }),
    );

    const originalClose = server.close.bind(server);
    let closePromise: Promise<void> | undefined;
    const close = () =>
      (closePromise ??= Promise.allSettled([originalClose(), cleanupInternal()]).then(() => undefined));
    server.close = close;

    const transport =
      options.transport ??
      (options.createTransport ? options.createTransport() : new StdioServerTransport());
    await server.connect(transport);
    return { server, preflight, close };
  } catch (error) {
    await cleanupInternal();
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
  startStdioMcpServer().catch((error: unknown) => {
    const payload = formatPreflightError(error);
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exit(1);
  });
}
