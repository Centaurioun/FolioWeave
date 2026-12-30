import { accessSync, constants as fsConstants, lstatSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  HostMcpClientError,
  loadHostMcpClientConfig,
  type HostMcpClientErrorCode,
} from './ipc-client-config.ts';
import { connectReadIpc } from './read-ipc-auth.ts';
import { forwardReadIpcStdio } from './read-ipc-bridge.ts';
import { createReadIpcRpcTransport } from './read-ipc-frames.ts';
import type { ReadIpcClientConfig, ReadIpcFrameChannel } from './read-ipc-contract.ts';

export type McpPreflightErrorCode =
  | 'DATA_DIR_MALFORMED'
  | 'DATA_DIR_NOT_ABSOLUTE'
  | 'DATA_DIR_NOT_FOUND'
  | 'DATA_DIR_NOT_DIRECTORY'
  | 'DATA_DIR_SYMLINK'
  | 'DATA_DIR_UNOWNED'
  | 'DATA_DIR_NOT_WRITABLE'
  | 'DATA_DIR_PERMISSIONS_UNSAFE'
  | 'WORKSPACE_NOT_INITIALIZED'
  | HostMcpClientErrorCode;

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
  input?: Readable;
  output?: Writable;
  transport?: Transport;
  createTransport?: () => Transport;
}

export interface StartedStdioMcpBridge {
  preflight: ValidatedMcpDataDir;
  ipcConfig: ReadIpcClientConfig;
  close(): Promise<void>;
  done: Promise<void>;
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
    throw new McpPreflightError('DATA_DIR_PERMISSIONS_UNSAFE', `${label} must not grant group or world permissions (0o077): ${dirPath}`, source);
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
  if (error instanceof HostMcpClientError) {
    return {
      error: 'MCP_STDIO_PREFLIGHT_FAILED',
      code: error.code,
      message: error.message,
      envVar: 'FOLIOWEAVE_DATA_DIR',
    };
  }
  return {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'MCP_INIT_FAILED',
    message: 'MCP bridge initialization failed.',
    envVar: 'FOLIOWEAVE_DATA_DIR',
  };
}

async function bridgeTransportToIpcChannel(
  transport: Transport,
  channel: ReadIpcFrameChannel,
): Promise<{ close(): Promise<void>; done: Promise<void> }> {
  const ipcTransport = createReadIpcRpcTransport(channel);
  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });

  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([transport.close(), ipcTransport.close()]);
    resolveDone();
  };

  transport.onmessage = message => {
    void ipcTransport.send(message).catch(() => { void close(); });
  };
  ipcTransport.onmessage = message => {
    void transport.send(message).catch(() => { void close(); });
  };
  transport.onclose = () => { void close(); };
  ipcTransport.onclose = () => { void close(); };
  transport.onerror = () => { void close(); };
  ipcTransport.onerror = () => { void close(); };

  await ipcTransport.start();
  try {
    await transport.start();
  } catch (error) {
    await close();
    throw error;
  }
  return { close, done };
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<StartedStdioMcpBridge> {
  const preflight = preflightMcpDataDir({ env: options.env, homeDir: options.homeDir });
  let ipcConfig: ReadIpcClientConfig;
  try {
    ipcConfig = loadHostMcpClientConfig({
      canonicalDataDir: preflight.canonicalDataDir,
      env: options.env,
    });
  } catch (error) {
    if (error instanceof HostMcpClientError) {
      throw new McpPreflightError(error.code, error.message, preflight.source);
    }
    throw error;
  }

  let channel: ReadIpcFrameChannel;
  try {
    channel = await connectReadIpc(ipcConfig);
  } catch {
    throw new McpPreflightError(
      'HOST_OFFLINE',
      'Failed to authenticate with the local FolioWeave host over Unix IPC.',
      preflight.source,
    );
  }

  const customTransport = options.transport ?? (options.createTransport ? options.createTransport() : undefined);
  if (customTransport) {
    const bridged = await bridgeTransportToIpcChannel(customTransport, channel);
    return { preflight, ipcConfig, close: bridged.close, done: bridged.done };
  }

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const done = forwardReadIpcStdio(channel, input, output).catch(() => {});
  return {
    preflight,
    ipcConfig,
    async close() {
      channel.close();
      await done;
    },
    done,
  };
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

if (isDirectRun() && !['folioweave.js','folioweave.ts'].includes(path.basename(fileURLToPath(import.meta.url)))) {
  startStdioMcpServer()
    .then(bridge => bridge.done)
    .catch((error: unknown) => {
      const payload = formatPreflightError(error);
      process.stderr.write(`${JSON.stringify(payload)}\n`);
      process.exit(1);
    });
}
