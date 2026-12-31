import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readFileSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runReadIpcBridge } from './read-ipc-bridge.ts';
import { ReadIpcClientConfigSchema, type ReadIpcClientConfig } from './read-ipc-contract.ts';
import { MCP_READ_SESSION_FILENAME, READ_IPC_MAX_SOCKET_PATH_BYTES } from './read-ipc-host.ts';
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

const MAX_SESSION_DESCRIPTOR_BYTES = 4096;

export interface StartStdioMcpBridgeOptions extends PreflightMcpDataDirOptions {
  input?: Readable;
  output?: Writable;
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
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
    throw new McpPreflightError('DATA_DIR_NOT_PRIVATE', `${label} must not grant group or other permissions.`, source);
  }
  try {
    accessSync(dirPath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${label} is not readable and writable by the current OS user.`, source);
  }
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
    throw new McpPreflightError('DATA_DIR_NOT_PRIVATE', 'MCP session descriptor must not grant group or other permissions.', source);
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
