import { localDraftWriterRunning } from '../agent-proposal-store.ts';
import { registerProduction } from './production.ts';
import { registerStyleHistory } from './style-history.ts';
import { registerIssueWorkflow } from './issue-workflow.ts';
import { registerImagePlanning } from './image-planning.ts';
import { registerEditorialDiagnostics } from './editorial-diagnostics.ts';
import { registerComposition } from './composition.ts';
import { accessSync, constants as fsConstants, lstatSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { acquireLocalDataLease, LocalDataLeaseConflictError, type LocalDataLease } from '../local-backup.ts';
import { ProjectRepository, WorkspaceNotInitializedError } from '../repository.ts';
import { registerIssuePlanning } from './issue-planning.ts';
import { registerPublicationDesign } from './publication-design.ts';
import { registerAgentProposals } from './agent-proposals.ts';
import { registerInbox } from './inbox.ts';
import { registerManuscriptTools } from './manuscripts.ts';
import { createFolioWeaveMcpServer } from './server.ts';

export const LEGACY_STDIO_MCP_OPT_IN_ENV = 'FOLIOWEAVE_ENABLE_LEGACY_STDIO_MCP' as const;

export type McpPreflightErrorCode =
  | 'LEGACY_STDIO_DISABLED'
  | 'DATA_DIR_MALFORMED'
  | 'DATA_DIR_NOT_ABSOLUTE'
  | 'DATA_DIR_NOT_FOUND'
  | 'DATA_DIR_NOT_DIRECTORY'
  | 'DATA_DIR_SYMLINK'
  | 'DATA_DIR_UNOWNED'
  | 'DATA_DIR_NOT_WRITABLE'
  | 'DATA_DIR_PERMISSIONS'
  | 'WORKSPACE_NOT_INITIALIZED'
  | 'DATA_LEASE_CONFLICT';

export type McpDataDirSource = 'env' | 'default';

export interface McpStdioErrorPayload {
  error: 'MCP_STDIO_PREFLIGHT_FAILED';
  code: McpPreflightErrorCode | 'MCP_INIT_FAILED';
  message: string;
  envVar: 'FOLIOWEAVE_DATA_DIR' | typeof LEGACY_STDIO_MCP_OPT_IN_ENV;
  source?: McpDataDirSource;
}

const PREFLIGHT_ERROR_MESSAGES: Readonly<Record<McpPreflightErrorCode | 'MCP_INIT_FAILED', string>> = Object.freeze({
  LEGACY_STDIO_DISABLED: 'Legacy standalone STDIO MCP server is disabled by default; set FOLIOWEAVE_ENABLE_LEGACY_STDIO_MCP=1 to opt in.',
  DATA_DIR_MALFORMED: 'FOLIOWEAVE_DATA_DIR must be a valid canonical absolute directory path.',
  DATA_DIR_NOT_ABSOLUTE: 'FOLIOWEAVE_DATA_DIR must be an absolute directory path.',
  DATA_DIR_NOT_FOUND: 'FOLIOWEAVE_DATA_DIR does not exist.',
  DATA_DIR_NOT_DIRECTORY: 'FOLIOWEAVE_DATA_DIR must be a directory.',
  DATA_DIR_SYMLINK: 'FOLIOWEAVE_DATA_DIR and its workspace entries must not be symbolic links.',
  DATA_DIR_UNOWNED: 'FOLIOWEAVE_DATA_DIR and its workspace entries must be owned by the current OS user.',
  DATA_DIR_NOT_WRITABLE: 'FOLIOWEAVE_DATA_DIR and its workspace entries must be accessible to the current OS user.',
  DATA_DIR_PERMISSIONS: 'FOLIOWEAVE_DATA_DIR and its workspace entries must not grant group or world permissions.',
  WORKSPACE_NOT_INITIALIZED: 'Workspace is not initialized; an existing projects-v1/workspace-v1.json is required for read-only MCP startup.',
  DATA_LEASE_CONFLICT: 'Workspace local data lease is currently held by another process or has a stale lock.',
  MCP_INIT_FAILED: 'Failed to initialize legacy STDIO MCP server.',
});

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
  readonly source?: McpDataDirSource;

  constructor(code: McpPreflightErrorCode, message: string, source?: McpDataDirSource) {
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
    throw new McpPreflightError('DATA_DIR_PERMISSIONS', `${label} must not grant group or world permissions: ${dirPath}`, source);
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
  if ((stat.mode & 0o077) !== 0) {
    throw new McpPreflightError('DATA_DIR_PERMISSIONS', `Workspace manifest must not grant group or world permissions: ${filePath}`, source);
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

export function formatPreflightError(error: unknown): McpStdioErrorPayload {
  if (error instanceof McpPreflightError) {
    return {
      error: 'MCP_STDIO_PREFLIGHT_FAILED',
      code: error.code,
      message: PREFLIGHT_ERROR_MESSAGES[error.code],
      envVar: error.code === 'LEGACY_STDIO_DISABLED' ? LEGACY_STDIO_MCP_OPT_IN_ENV : 'FOLIOWEAVE_DATA_DIR',
      ...(error.source ? { source: error.source } : {}),
    };
  }
  return {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'MCP_INIT_FAILED',
    message: PREFLIGHT_ERROR_MESSAGES.MCP_INIT_FAILED,
    envVar: 'FOLIOWEAVE_DATA_DIR',
  };
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<{ server: McpServer; repository: ProjectRepository; preflight: ValidatedMcpDataDir; lease: LocalDataLease }> {
  const env = options.env ?? process.env;
  if (env[LEGACY_STDIO_MCP_OPT_IN_ENV] !== '1') {
    throw new McpPreflightError(
      'LEGACY_STDIO_DISABLED',
      PREFLIGHT_ERROR_MESSAGES.LEGACY_STDIO_DISABLED,
    );
  }

  const preflight = preflightMcpDataDir({ env, homeDir: options.homeDir });
  let lease: LocalDataLease;
  try {
    lease = await acquireLocalDataLease(preflight.canonicalDataDir, {
      createRoot: false,
      adjustRootPermissions: false,
    });
  } catch (error) {
    if (error instanceof LocalDataLeaseConflictError) {
      throw new McpPreflightError(
        'DATA_LEASE_CONFLICT',
        PREFLIGHT_ERROR_MESSAGES.DATA_LEASE_CONFLICT,
        preflight.source,
      );
    }
    throw error;
  }
  try {
    const repository = new ProjectRepository(preflight.projectsRoot, undefined, { accessMode: 'read-only' });
    try {
      await repository.loadReadOnly();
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

    // Pin the operator-selected root even when the process environment changes.
    const rootIdentity = lstatSync(preflight.projectsRoot);
    let loading: Promise<ProjectRepository> | undefined;
    async function openSnapshot() {
      const fresh = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: preflight.canonicalDataDir } });
      const identity = lstatSync(fresh.projectsRoot);
      if (fresh.projectsRoot !== preflight.projectsRoot || identity.dev !== rootIdentity.dev ||
          identity.ino !== rootIdentity.ino) throw new Error('WORKSPACE_REPLACED');
      const latest = new ProjectRepository(fresh.projectsRoot, undefined, { accessMode: 'read-only' });
      await latest.loadReadOnly();
      return latest;
    }
    const read = () => loading ??= openSnapshot().finally(() => { loading = undefined; });
    const server = createFolioWeaveMcpServer(repository, read);
    registerManuscriptTools(server, read);
    registerPublicationDesign(server, read);
    registerIssuePlanning(server, read);
    registerEditorialDiagnostics(server, read);
    const inbox = env.FOLIOWEAVE_INBOX_DIR;
    const proposalMode = env.FOLIOWEAVE_AGENT_PROPOSALS;
    const submit = proposalMode === '1' || (proposalMode === undefined && await localDraftWriterRunning(preflight.canonicalDataDir))
      ? registerAgentProposals(server, preflight.canonicalDataDir, read) : undefined;
    if (submit) registerStyleHistory(server, read, preflight.canonicalDataDir);
    registerIssueWorkflow(server, read, { root: preflight.canonicalDataDir, proposals: Boolean(submit), inbox: Boolean(inbox) });
    registerProduction(server, read, { root: preflight.canonicalDataDir, proposals: Boolean(submit), inbox: Boolean(inbox) }, submit);
    registerComposition(server, read, submit);
    registerImagePlanning(server, read, submit);
    if (inbox) await registerInbox(server, inbox, preflight.canonicalDataDir, submit);

    const transport = options.transport ?? (options.createTransport ? options.createTransport() : new StdioServerTransport());
    await server.connect(transport);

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

    return { server, repository, preflight, lease };
  } catch (error) {
    lease.releaseSync();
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
          lease.releaseSync();
          process.kill(process.pid, signal);
        });
      };
      process.once('SIGTERM', () => shutdown('SIGTERM'));
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('exit', lease.releaseSync);
    })
    .catch((error: unknown) => {
      const payload = formatPreflightError(error);
      process.stderr.write(`${JSON.stringify(payload)}\n`);
      process.exit(1);
    });
}
