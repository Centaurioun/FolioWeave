import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runReadIpcBridge } from './read-ipc-bridge.ts';
import { ReadIpcClientConfigSchema, type ReadIpcClientConfig } from './read-ipc-contract.ts';
import { MCP_READ_SESSION_FILENAME, READ_IPC_MAX_SOCKET_PATH_BYTES } from './read-ipc-host.ts';

const MAX_SESSION_DESCRIPTOR_BYTES = 4096;
const STATIC_INIT_FAILED_MESSAGE = 'FolioWeave MCP STDIO bridge failed to connect to the local host.';

export type McpPreflightErrorCode =
  | 'DATA_DIR_MALFORMED'
  | 'DATA_DIR_NOT_ABSOLUTE'
  | 'DATA_DIR_NOT_FOUND'
  | 'DATA_DIR_NOT_DIRECTORY'
  | 'DATA_DIR_SYMLINK'
  | 'DATA_DIR_UNOWNED'
  | 'DATA_DIR_NOT_WRITABLE'
  | 'DATA_DIR_UNSAFE_PERMISSIONS'
  | 'HOST_UNAVAILABLE'
  | 'SESSION_CONFIG_INVALID'
  | 'WORKSPACE_NOT_INITIALIZED';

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
  sessionDescriptorPath: string;
}

export interface StartStdioMcpBridgeOptions extends PreflightMcpDataDirOptions {
  input?: Readable;
  output?: Writable;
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
      throw new McpPreflightError('DATA_DIR_NOT_FOUND', `${label} does not exist.`, source);
    }
    if (code === 'ENOTDIR') {
      throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', `${label} has a non-directory path component.`, source);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} is not accessible.`, source);
    }
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${label} could not be inspected.`, source);
  }
}

function assertPrivateOwnedDirectory(dirPath: string, stat: Stats, source: McpDataDirSource, label: string): void {
  if (stat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `${label} must not be a symbolic link.`, source);
  }
  if (!stat.isDirectory()) {
    throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', `${label} must be a directory.`, source);
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', `${label} must be owned by the current OS user.`, source);
  }
  if ((stat.mode & 0o700) !== 0o700) {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} must grant owner read/write/execute permissions.`, source);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new McpPreflightError('DATA_DIR_UNSAFE_PERMISSIONS', `${label} must not grant group or other permissions.`, source);
  }
  try {
    accessSync(dirPath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} is not readable and writable by the current OS user.`, source);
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
          'Symlinks are not permitted in FOLIOWEAVE_DATA_DIR path.',
          source,
        );
      }
    } else if (!stat.isDirectory()) {
      throw new McpPreflightError(
        'DATA_DIR_NOT_DIRECTORY',
        `${isLeaf ? 'FOLIOWEAVE_DATA_DIR' : 'FOLIOWEAVE_DATA_DIR parent'} is not a directory.`,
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

  assertPrivateOwnedDirectory(candidatePath, targetStat, source, 'FOLIOWEAVE_DATA_DIR');

  const canonicalDataDir = realpathSync(candidatePath);
  const canonicalStat = lstatOrThrow(canonicalDataDir, source, 'Canonical FOLIOWEAVE_DATA_DIR');
  assertPrivateOwnedDirectory(canonicalDataDir, canonicalStat, source, 'Canonical FOLIOWEAVE_DATA_DIR');

  const sessionDescriptorPath = path.join(canonicalDataDir, MCP_READ_SESSION_FILENAME);
  return {
    rawInput,
    source,
    dataDir: candidatePath,
    canonicalDataDir,
    sessionDescriptorPath,
  };
}

function validatePrivateSocketDirectory(socketPath: string, source: McpDataDirSource): void {
  if (
    !path.isAbsolute(socketPath)
    || path.normalize(socketPath) !== socketPath
    || socketPath.includes('\0')
    || Buffer.byteLength(socketPath, 'utf8') > READ_IPC_MAX_SOCKET_PATH_BYTES
  ) {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP IPC socket path is invalid.', source);
  }
  const socketDir = path.dirname(socketPath);
  let stat: Stats;
  try {
    stat = lstatSync(socketDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new McpPreflightError('HOST_UNAVAILABLE', 'FolioWeave local host socket directory does not exist.', source);
    }
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP IPC socket directory cannot be inspected.', source);
  }
  assertPrivateOwnedDirectory(socketDir, stat, source, 'MCP IPC socket directory');
  let canonicalDir: string;
  try {
    canonicalDir = realpathSync(socketDir);
  } catch {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP IPC socket directory could not be resolved.', source);
  }
  if (canonicalDir !== socketDir) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', 'MCP IPC socket directory must not traverse a symbolic link.', source);
  }
}

export function loadReadIpcClientConfig(preflight: ValidatedMcpDataDir): ReadIpcClientConfig {
  const { sessionDescriptorPath, canonicalDataDir, source } = preflight;
  let stat: Stats;
  try {
    stat = lstatSync(sessionDescriptorPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new McpPreflightError('HOST_UNAVAILABLE', 'FolioWeave local host is not running for this workspace.', source);
    }
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor cannot be inspected.', source);
  }
  if (stat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', 'MCP session descriptor must not be a symbolic link.', source);
  }
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor must be a single-link regular file.', source);
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', 'MCP session descriptor must be owned by the current OS user.', source);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new McpPreflightError('DATA_DIR_UNSAFE_PERMISSIONS', 'MCP session descriptor must not grant group or other permissions.', source);
  }
  if (stat.size <= 0 || stat.size > MAX_SESSION_DESCRIPTOR_BYTES) {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor size is invalid.', source);
  }

  let canonicalDescriptor: string;
  try {
    canonicalDescriptor = realpathSync(sessionDescriptorPath);
  } catch {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor could not be resolved.', source);
  }
  if (
    path.dirname(canonicalDescriptor) !== canonicalDataDir
    || path.basename(canonicalDescriptor) !== MCP_READ_SESSION_FILENAME
  ) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', 'MCP session descriptor resolved outside the configured data root.', source);
  }

  let rawText: string;
  try {
    rawText = readFileSync(canonicalDescriptor, 'utf8');
  } catch {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor could not be read.', source);
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_SESSION_DESCRIPTOR_BYTES) {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor size is invalid.', source);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor contains invalid JSON.', source);
  }

  const parsedConfig = ReadIpcClientConfigSchema.safeParse(parsedJson);
  if (!parsedConfig.success) {
    throw new McpPreflightError('SESSION_CONFIG_INVALID', 'MCP session descriptor failed schema validation.', source);
  }

  validatePrivateSocketDirectory(parsedConfig.data.socketPath, source);
  return parsedConfig.data;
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
    message: STATIC_INIT_FAILED_MESSAGE,
    envVar: 'FOLIOWEAVE_DATA_DIR',
  };
}

export async function startStdioMcpBridge(options: StartStdioMcpBridgeOptions = {}): Promise<void> {
  const preflight = preflightMcpDataDir({ env: options.env, homeDir: options.homeDir });
  const config = loadReadIpcClientConfig(preflight);
  await runReadIpcBridge(config, options.input, options.output);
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
  startStdioMcpBridge().catch((error: unknown) => {
    const payload = formatPreflightError(error);
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exit(1);
  });
}
