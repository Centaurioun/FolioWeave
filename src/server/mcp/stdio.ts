import { localDraftWriterRunning } from '../agent-proposal-store.ts';
import { accessSync, constants as fsConstants, lstatSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { registerAgentProposalWriteTools } from './agent-proposals.ts';
import { registerCompositionWriteTools } from './composition.ts';
import { loadHostMcpSession } from './host-read-ipc.ts';
import { registerImagePlanningWriteTools } from './image-planning.ts';
import { registerInbox } from './inbox.ts';
import { createLoopbackWriteClient } from './loopback-write-client.ts';
import { registerProductionDraftWriteTools } from './production-drafts.ts';
import { registerProductionRunWriteTools } from './production-runs.ts';
import { connectReadIpc } from './read-ipc-auth.ts';
import { READ_IPC_SUITE_MAX_FRAME } from './read-ipc-contract.ts';
import { createReadIpcRpcTransport } from './read-ipc-frames.ts';

export type McpPreflightErrorCode =
  | 'DATA_DIR_MALFORMED'
  | 'DATA_DIR_NOT_ABSOLUTE'
  | 'DATA_DIR_NOT_FOUND'
  | 'DATA_DIR_NOT_DIRECTORY'
  | 'DATA_DIR_SYMLINK'
  | 'DATA_DIR_UNOWNED'
  | 'DATA_DIR_NOT_WRITABLE'
  | 'DATA_DIR_INSECURE_PERMISSIONS'
  | 'WORKSPACE_NOT_INITIALIZED'
  | 'HOST_UNAVAILABLE'
  | 'PROPOSAL_SESSION_REQUIRED';

export type McpDataDirSource = 'env' | 'default';

export interface McpStdioErrorPayload {
  error: 'MCP_STDIO_PREFLIGHT_FAILED';
  code: McpPreflightErrorCode | 'MCP_INIT_FAILED';
  message: string;
  envVar: 'FOLIOWEAVE_DATA_DIR';
  source?: McpDataDirSource;
}

export interface PreflightMcpDataDirOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  homeDir?: string;
}

export interface ValidatedMcpDataDir {
  rawInput: string;
  source: McpDataDirSource;
  dataDir: string;
  canonicalDataDir: string;
  projectsRoot: string;
}

export interface StartStdioMcpServerOptions extends PreflightMcpDataDirOptions {
  transport?: Transport;
  createTransport?: () => Transport;
}

export class McpPreflightError extends Error {
  readonly code: McpPreflightErrorCode;
  readonly source: McpDataDirSource;

  constructor(code: McpPreflightErrorCode, message: string, source: McpDataDirSource) {
    super(message);
    this.name = 'McpPreflightError';
    this.code = code;
    this.source = source;
  }
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function isPermittedDarwinSystemSymlink(prefix: string, stat: Stats): boolean {
  if (process.platform !== 'darwin' || stat.uid !== 0) return false;
  if (prefix !== '/var' && prefix !== '/tmp') return false;
  try {
    const linkTarget = readlinkSync(prefix);
    return (prefix === '/var' && linkTarget === 'private/var')
      || (prefix === '/tmp' && linkTarget === 'private/tmp');
  } catch {
    return false;
  }
}

function validateCanonicalPathString(rawValue: string, label: string, source: McpDataDirSource): string {
  if (typeof rawValue !== 'string' || rawValue.length === 0 || rawValue.trim().length === 0) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} must be a non-empty absolute directory path.`, source);
  }
  if (rawValue !== rawValue.trim()) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} must not contain leading or trailing whitespace.`, source);
  }
  if (/[\x00-\x1f\x7f]/.test(rawValue)) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} contains invalid control or NUL characters.`, source);
  }
  if (rawValue.includes('\\')) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} must use canonical POSIX path separators.`, source);
  }
  if (!path.posix.isAbsolute(rawValue) || !path.isAbsolute(rawValue)) {
    throw new McpPreflightError('DATA_DIR_NOT_ABSOLUTE', `${label} must be an absolute directory path.`, source);
  }
  const normalized = rawValue.length > 1 && rawValue.endsWith('/') && !rawValue.endsWith('//')
    ? rawValue.slice(0, -1)
    : rawValue;
  if (normalized === '/') {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} must not point to the filesystem root.`, source);
  }
  const segments = normalized.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new McpPreflightError(
      'DATA_DIR_MALFORMED',
      `${label} must be canonical without ".", "..", or duplicate path separators.`,
      source,
    );
  }
  if (path.posix.resolve(normalized) !== normalized) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} is not a canonical path.`, source);
  }
  return normalized;
}

function lstatOrThrow(targetPath: string, source: McpDataDirSource, label: string): Stats {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new McpPreflightError('DATA_DIR_NOT_FOUND', `${label} does not exist: ${targetPath}`, source);
    }
    if (code === 'ENOTDIR') {
      throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', `${label} has a non-directory path component: ${targetPath}`, source);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} is not accessible: ${targetPath}`, source);
    }
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} could not be inspected: ${targetPath}`, source);
  }
}

function assertWritableOwnedDirectory(dirPath: string, stat: Stats, source: McpDataDirSource, label: string): void {
  if (stat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `${label} must not be a symbolic link: ${dirPath}`, source);
  }
  if (!stat.isDirectory()) {
    throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', `${label} must be a directory: ${dirPath}`, source);
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', `${label} must be owned by the current OS user: ${dirPath}`, source);
  }
  if ((stat.mode & 0o700) !== 0o700) {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} must grant owner read/write/execute permissions: ${dirPath}`, source);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new McpPreflightError(
      'DATA_DIR_INSECURE_PERMISSIONS',
      `${label} must not grant group or world permissions (mode 0700 required): ${dirPath}`,
      source,
    );
  }
  try {
    accessSync(dirPath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} is not readable and writable by the current OS user: ${dirPath}`, source);
  }
}

function validateOptionalExistingChildDirectory(dirPath: string, expectedParentCanonical: string, source: McpDataDirSource, label: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') {
      throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', `${label} parent is not a directory: ${dirPath}`, source);
    }
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} cannot be inspected: ${dirPath}`, source);
  }
  assertWritableOwnedDirectory(dirPath, stat, source, label);
  const canonical = realpathSync(dirPath);
  if (path.dirname(canonical) !== expectedParentCanonical || path.basename(canonical) !== path.basename(dirPath)) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `${label} resolved outside the configured data root.`, source);
  }
  return true;
}

function validateOptionalExistingManifest(filePath: string, source: McpDataDirSource): void {
  let stat: Stats;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `Workspace manifest cannot be inspected: ${filePath}`, source);
  }
  if (stat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `Workspace manifest must not be a symbolic link: ${filePath}`, source);
  }
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `Workspace manifest must be a single-link regular file: ${filePath}`, source);
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', `Workspace manifest must be owned by the current OS user: ${filePath}`, source);
  }
  try {
    accessSync(filePath, fsConstants.R_OK);
  } catch {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `Workspace manifest is not readable: ${filePath}`, source);
  }
}

export function preflightMcpDataDir(options: PreflightMcpDataDirOptions = {}): ValidatedMcpDataDir {
  const env = options.env ?? process.env;
  const hasExplicitEnv = Object.prototype.hasOwnProperty.call(env, 'FOLIOWEAVE_DATA_DIR')
    && env.FOLIOWEAVE_DATA_DIR !== undefined;

  let source: McpDataDirSource;
  let rawInput: string;
  let candidatePath: string;

  if (hasExplicitEnv) {
    source = 'env';
    rawInput = env.FOLIOWEAVE_DATA_DIR as string;
    candidatePath = validateCanonicalPathString(rawInput, 'FOLIOWEAVE_DATA_DIR', source);
  } else {
    source = 'default';
    const hasExplicitHome = options.homeDir !== undefined
      || (Object.prototype.hasOwnProperty.call(env, 'HOME') && env.HOME !== undefined);
    const rawHome = options.homeDir ?? (hasExplicitHome ? (env.HOME as string) : os.homedir());
    const validatedHome = validateCanonicalPathString(rawHome, 'HOME', source);
    candidatePath = path.posix.join(validatedHome, '.local', 'share', 'folioweave');
    rawInput = candidatePath;
  }

  const segments = candidatePath.slice(1).split('/');
  let prefix = '';
  let targetStat: Stats | undefined;
  for (let index = 0; index < segments.length; index++) {
    prefix = `${prefix}/${segments[index]}`;
    const isLeaf = index === segments.length - 1;
    const stat = lstatOrThrow(prefix, source, isLeaf ? 'FOLIOWEAVE_DATA_DIR' : 'FOLIOWEAVE_DATA_DIR parent');
    if (stat.isSymbolicLink()) {
      if (isLeaf || !isPermittedDarwinSystemSymlink(prefix, stat)) {
        throw new McpPreflightError(
          'DATA_DIR_SYMLINK',
          `Symlinks are not permitted in FOLIOWEAVE_DATA_DIR path: ${prefix}`,
          source,
        );
      }
    } else if (!stat.isDirectory()) {
      throw new McpPreflightError(
        'DATA_DIR_NOT_DIRECTORY',
        `${isLeaf ? 'FOLIOWEAVE_DATA_DIR' : 'FOLIOWEAVE_DATA_DIR parent'} is not a directory: ${prefix}`,
        source,
      );
    }
    if (isLeaf) {
      targetStat = stat;
    }
  }

  if (!targetStat) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', 'FOLIOWEAVE_DATA_DIR could not be resolved.', source);
  }

  assertWritableOwnedDirectory(candidatePath, targetStat, source, 'FOLIOWEAVE_DATA_DIR');

  const canonicalDataDir = realpathSync(candidatePath);
  const canonicalStat = lstatOrThrow(canonicalDataDir, source, 'Canonical FOLIOWEAVE_DATA_DIR');
  assertWritableOwnedDirectory(canonicalDataDir, canonicalStat, source, 'Canonical FOLIOWEAVE_DATA_DIR');

  const projectsRoot = path.join(canonicalDataDir, 'projects-v1');
  if (validateOptionalExistingChildDirectory(projectsRoot, canonicalDataDir, source, 'projects-v1')) {
    validateOptionalExistingChildDirectory(path.join(projectsRoot, 'source-bytes'), projectsRoot, source, 'source-bytes');
    validateOptionalExistingManifest(path.join(projectsRoot, 'workspace-v1.json'), source);
  }

  return {
    rawInput,
    source,
    dataDir: candidatePath,
    canonicalDataDir,
    projectsRoot,
  };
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

export function formatPreflightError(error: unknown): McpStdioErrorPayload {
  if (error instanceof McpPreflightError) {
    return {
      error: 'MCP_STDIO_PREFLIGHT_FAILED',
      code: error.code,
      message: error.message,
      envVar: 'FOLIOWEAVE_DATA_DIR',
      source: error.source,
    };
  }
  return {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'MCP_INIT_FAILED',
    message: 'MCP stdio server failed to initialize.',
    envVar: 'FOLIOWEAVE_DATA_DIR',
  };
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
  const automaticProposalsEnabled =
    proposalMode === undefined &&
    hostSession.agentProposalsEnabled &&
    Boolean(hostSession.proposalSessionToken) &&
    (await localDraftWriterRunning(preflight.canonicalDataDir));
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
      (tool) => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
    );
    const hostReadToolNames = new Set(hostReadTools.map((tool) => tool.name));

    const writeClient = proposalsActive && hostSession.proposalSessionToken
      ? createLoopbackWriteClient({
          origin: hostSession.loopbackOrigin,
          token: hostSession.proposalSessionToken,
        })
      : undefined;

    if (writeClient) {
      registerAgentProposalWriteTools(localToolsServer, writeClient);
      registerProductionRunWriteTools(localToolsServer, writeClient);
      registerProductionDraftWriteTools(localToolsServer, writeClient);
      registerCompositionWriteTools(localToolsServer, writeClient);
      registerImagePlanningWriteTools(localToolsServer, writeClient);
    }

    const inbox = env.FOLIOWEAVE_INBOX_DIR;
    if (inbox) {
      await registerInbox(localToolsServer, inbox, preflight.canonicalDataDir, writeClient);
    }

    let localTools: Tool[] = [];
    if (writeClient || inbox) {
      const [localClientTransport, localServerTransport] = InMemoryTransport.createLinkedPair();
      await localToolsServer.connect(localServerTransport);
      await localToolsClient.connect(localClientTransport);
      const discoveredLocalTools = await listAllTools(localToolsClient);
      localTools = discoveredLocalTools.filter((tool) => !hostReadToolNames.has(tool.name));
    }
    const localToolNames = new Set(localTools.map((tool) => tool.name));

    const allTools: Tool[] = [...hostReadTools, ...localTools];

    const server = new Server(
      { name: 'folioweave-mcp', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: allTools }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const toolName = request.params.name;
      const args = request.params.arguments ?? {};
      if (hostReadToolNames.has(toolName)) {
        return await hostClient.callTool({ name: toolName, arguments: args });
      }
      if (localToolNames.has(toolName)) {
        return await localToolsClient.callTool({ name: toolName, arguments: args });
      }
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: 'UNKNOWN_TOOL' }) }],
      };
    });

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
