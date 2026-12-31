import {
  accessSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { connectReadIpc } from './read-ipc-auth.ts';
import { forwardReadIpcStdio } from './read-ipc-bridge.ts';
import { ReadIpcClientConfigSchema, type ReadIpcClientConfig } from './read-ipc-contract.ts';
import { MCP_IPC_DIR_NAME, MCP_IPC_SESSION_FILE_NAME } from './read-ipc-host.ts';

const MAX_IPC_CONFIG_BYTES = 4096;

export type McpPreflightErrorCode =
  | 'DATA_DIR_MALFORMED'
  | 'DATA_DIR_NOT_ABSOLUTE'
  | 'DATA_DIR_NOT_FOUND'
  | 'DATA_DIR_NOT_DIRECTORY'
  | 'DATA_DIR_SYMLINK'
  | 'DATA_DIR_UNOWNED'
  | 'DATA_DIR_PERMISSIONS_INVALID'
  | 'DATA_DIR_NOT_READABLE'
  | 'UNAVAILABLE'
  | 'UNAUTHENTICATED';

export type McpDataDirSource = 'env' | 'default' | 'ipc-config';

export interface McpStdioErrorPayload {
  error: 'MCP_STDIO_PREFLIGHT_FAILED';
  code: McpPreflightErrorCode;
  domainCode: 'UNAVAILABLE' | 'UNAUTHENTICATED';
  message: string;
  envVar: 'FOLIOWEAVE_DATA_DIR' | 'FW_READ_IPC_CONFIG';
  source?: McpDataDirSource;
}

export interface PreflightMcpDataDirOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  homeDir?: string;
}

export interface ValidatedMcpDataDir {
  rawInput: string;
  source: 'env' | 'default';
  dataDir: string;
  canonicalDataDir: string;
  ipcDir: string;
  sessionFilePath: string;
}

export interface ResolvedStdioIpcConfig {
  config: ReadIpcClientConfig;
  source: McpDataDirSource;
  preflight?: ValidatedMcpDataDir;
}

export interface StartStdioMcpServerOptions extends PreflightMcpDataDirOptions {
  input?: Readable;
  output?: Writable;
}

const REDACTED_PREFLIGHT_MESSAGES: Readonly<Record<McpPreflightErrorCode, string>> = Object.freeze({
  DATA_DIR_MALFORMED: 'Configured data directory path is malformed.',
  DATA_DIR_NOT_ABSOLUTE: 'Configured data directory path must be absolute.',
  DATA_DIR_NOT_FOUND: 'Configured data directory does not exist.',
  DATA_DIR_NOT_DIRECTORY: 'Configured data directory path is not a directory.',
  DATA_DIR_SYMLINK: 'Configured data directory path must not contain symbolic links.',
  DATA_DIR_UNOWNED: 'Configured data directory must be owned by the current OS user.',
  DATA_DIR_PERMISSIONS_INVALID: 'Configured data directory or IPC directory must enforce 0700 owner-only permissions.',
  DATA_DIR_NOT_READABLE: 'Configured data directory or IPC session descriptor is not accessible.',
  UNAVAILABLE: 'FolioWeave host-bound MCP IPC service is unavailable.',
  UNAUTHENTICATED: 'FolioWeave host-bound MCP IPC authentication failed.',
});

function domainCodeFor(code: McpPreflightErrorCode): 'UNAVAILABLE' | 'UNAUTHENTICATED' {
  return code === 'UNAUTHENTICATED' ? 'UNAUTHENTICATED' : 'UNAVAILABLE';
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

function validateCanonicalPathString(rawValue: string, source: 'env' | 'default'): string {
  if (typeof rawValue !== 'string' || rawValue.length === 0 || rawValue.trim().length === 0) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
  if (rawValue !== rawValue.trim()) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
  if (/[\x00-\x1f\x7f]/.test(rawValue)) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
  if (rawValue.includes('\\')) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
  if (!path.posix.isAbsolute(rawValue) || !path.isAbsolute(rawValue)) {
    throw new McpPreflightError('DATA_DIR_NOT_ABSOLUTE', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_ABSOLUTE, source);
  }
  const normalized = rawValue.length > 1 && rawValue.endsWith('/') && !rawValue.endsWith('//')
    ? rawValue.slice(0, -1)
    : rawValue;
  if (normalized === '/') {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
  const segments = normalized.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
  if (path.posix.resolve(normalized) !== normalized) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
  return normalized;
}

function lstatOrThrow(targetPath: string, source: 'env' | 'default'): Stats {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new McpPreflightError('DATA_DIR_NOT_FOUND', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_FOUND, source);
    }
    if (code === 'ENOTDIR') {
      throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_DIRECTORY, source);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new McpPreflightError('DATA_DIR_NOT_READABLE', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_READABLE, source);
    }
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }
}

function assertPrivateOwnedDirectory(dirPath: string, stat: Stats, source: 'env' | 'default'): void {
  if (stat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_SYMLINK, source);
  }
  if (!stat.isDirectory()) {
    throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_DIRECTORY, source);
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_UNOWNED, source);
  }
  if ((stat.mode & 0o077) !== 0 || (stat.mode & 0o700) !== 0o700) {
    throw new McpPreflightError(
      'DATA_DIR_PERMISSIONS_INVALID',
      REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_PERMISSIONS_INVALID,
      source,
    );
  }
  try {
    accessSync(dirPath, fsConstants.R_OK | fsConstants.X_OK);
  } catch {
    throw new McpPreflightError('DATA_DIR_NOT_READABLE', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_READABLE, source);
  }
}

export function preflightMcpDataDir(options: PreflightMcpDataDirOptions = {}): ValidatedMcpDataDir {
  const env = options.env ?? process.env;
  const hasExplicitEnv = Object.prototype.hasOwnProperty.call(env, 'FOLIOWEAVE_DATA_DIR')
    && env.FOLIOWEAVE_DATA_DIR !== undefined;

  let source: 'env' | 'default';
  let rawInput: string;
  let candidatePath: string;

  if (hasExplicitEnv) {
    source = 'env';
    rawInput = env.FOLIOWEAVE_DATA_DIR as string;
    candidatePath = validateCanonicalPathString(rawInput, source);
  } else {
    source = 'default';
    const hasExplicitHome = options.homeDir !== undefined
      || (Object.prototype.hasOwnProperty.call(env, 'HOME') && env.HOME !== undefined);
    const rawHome = options.homeDir ?? (hasExplicitHome ? (env.HOME as string) : os.homedir());
    const validatedHome = validateCanonicalPathString(rawHome, source);
    candidatePath = path.posix.join(validatedHome, '.local', 'share', 'folioweave');
    rawInput = candidatePath;
  }

  const segments = candidatePath.slice(1).split('/');
  let prefix = '';
  let targetStat: Stats | undefined;
  for (let index = 0; index < segments.length; index++) {
    prefix = `${prefix}/${segments[index]}`;
    const isLeaf = index === segments.length - 1;
    const stat = lstatOrThrow(prefix, source);
    if (stat.isSymbolicLink()) {
      if (isLeaf || !isPermittedDarwinSystemSymlink(prefix, stat)) {
        throw new McpPreflightError('DATA_DIR_SYMLINK', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_SYMLINK, source);
      }
    } else if (!stat.isDirectory()) {
      throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_DIRECTORY, source);
    }
    if (isLeaf) {
      targetStat = stat;
    }
  }

  if (!targetStat) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_MALFORMED, source);
  }

  assertPrivateOwnedDirectory(candidatePath, targetStat, source);

  const canonicalDataDir = realpathSync(candidatePath);
  const canonicalStat = lstatOrThrow(canonicalDataDir, source);
  assertPrivateOwnedDirectory(canonicalDataDir, canonicalStat, source);

  const ipcDir = path.join(canonicalDataDir, MCP_IPC_DIR_NAME);
  const sessionFilePath = path.join(ipcDir, MCP_IPC_SESSION_FILE_NAME);

  return {
    rawInput,
    source,
    dataDir: candidatePath,
    canonicalDataDir,
    ipcDir,
    sessionFilePath,
  };
}

function readHostSessionFile(preflight: ValidatedMcpDataDir): ReadIpcClientConfig {
  let ipcDirStat: Stats;
  try {
    ipcDirStat = lstatSync(preflight.ipcDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new McpPreflightError('UNAVAILABLE', REDACTED_PREFLIGHT_MESSAGES.UNAVAILABLE, preflight.source);
    }
    throw new McpPreflightError('DATA_DIR_NOT_READABLE', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_READABLE, preflight.source);
  }
  assertPrivateOwnedDirectory(preflight.ipcDir, ipcDirStat, preflight.source);
  const canonicalIpcDir = realpathSync(preflight.ipcDir);
  if (canonicalIpcDir !== preflight.ipcDir) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_SYMLINK, preflight.source);
  }

  let sessionStat: Stats;
  try {
    sessionStat = lstatSync(preflight.sessionFilePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new McpPreflightError('UNAVAILABLE', REDACTED_PREFLIGHT_MESSAGES.UNAVAILABLE, preflight.source);
    }
    throw new McpPreflightError('DATA_DIR_NOT_READABLE', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_NOT_READABLE, preflight.source);
  }
  if (sessionStat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_SYMLINK, preflight.source);
  }
  if (!sessionStat.isFile() || sessionStat.nlink !== 1) {
    throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, preflight.source);
  }
  if (!ownedByCurrentUser(sessionStat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_UNOWNED, preflight.source);
  }
  if ((sessionStat.mode & 0o077) !== 0) {
    throw new McpPreflightError(
      'DATA_DIR_PERMISSIONS_INVALID',
      REDACTED_PREFLIGHT_MESSAGES.DATA_DIR_PERMISSIONS_INVALID,
      preflight.source,
    );
  }
  if (sessionStat.size <= 0 || sessionStat.size > MAX_IPC_CONFIG_BYTES) {
    throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, preflight.source);
  }

  let raw: string;
  try {
    const fd = openSync(preflight.sessionFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new McpPreflightError('UNAVAILABLE', REDACTED_PREFLIGHT_MESSAGES.UNAVAILABLE, preflight.source);
  }

  if (Buffer.byteLength(raw, 'utf8') > MAX_IPC_CONFIG_BYTES) {
    throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, preflight.source);
  }
  try {
    const parsed = ReadIpcClientConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, preflight.source);
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof McpPreflightError) throw error;
    throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, preflight.source);
  }
}

export function resolveStdioIpcConfig(options: PreflightMcpDataDirOptions = {}): ResolvedStdioIpcConfig {
  const env = options.env ?? process.env;
  const rawConfig = env.FW_READ_IPC_CONFIG;
  if (rawConfig !== undefined) {
    if (typeof rawConfig !== 'string' || rawConfig.length === 0 || Buffer.byteLength(rawConfig, 'utf8') > MAX_IPC_CONFIG_BYTES) {
      throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, 'ipc-config');
    }
    try {
      const parsed = ReadIpcClientConfigSchema.safeParse(JSON.parse(rawConfig));
      if (!parsed.success) {
        throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, 'ipc-config');
      }
      return { config: parsed.data, source: 'ipc-config' };
    } catch (error) {
      if (error instanceof McpPreflightError) throw error;
      throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, 'ipc-config');
    }
  }

  const preflight = preflightMcpDataDir(options);
  const config = readHostSessionFile(preflight);
  return { config, source: preflight.source, preflight };
}

export function formatPreflightError(error: unknown): McpStdioErrorPayload {
  if (error instanceof McpPreflightError) {
    return {
      error: 'MCP_STDIO_PREFLIGHT_FAILED',
      code: error.code,
      domainCode: domainCodeFor(error.code),
      message: REDACTED_PREFLIGHT_MESSAGES[error.code],
      envVar: error.source === 'ipc-config' ? 'FW_READ_IPC_CONFIG' : 'FOLIOWEAVE_DATA_DIR',
      source: error.source,
    };
  }
  return {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'UNAVAILABLE',
    domainCode: 'UNAVAILABLE',
    message: REDACTED_PREFLIGHT_MESSAGES.UNAVAILABLE,
    envVar: 'FOLIOWEAVE_DATA_DIR',
  };
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<ResolvedStdioIpcConfig> {
  const resolved = resolveStdioIpcConfig({ env: options.env, homeDir: options.homeDir });
  let socketStat: Stats;
  try {
    socketStat = lstatSync(resolved.config.socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new McpPreflightError('UNAVAILABLE', REDACTED_PREFLIGHT_MESSAGES.UNAVAILABLE, resolved.source);
    }
    throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, resolved.source);
  }
  if (!socketStat.isSocket()) {
    throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, resolved.source);
  }

  let channel;
  try {
    channel = await connectReadIpc(resolved.config);
  } catch {
    throw new McpPreflightError('UNAUTHENTICATED', REDACTED_PREFLIGHT_MESSAGES.UNAUTHENTICATED, resolved.source);
  }

  await forwardReadIpcStdio(channel, options.input ?? process.stdin, options.output ?? process.stdout);
  return resolved;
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
