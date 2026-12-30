import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ReadBindingSchema, ReadId } from './read-contract.ts';
import { ReadIpcClientConfigSchema, ReadIpcSecret, type ReadIpcClientConfig } from './read-ipc-contract.ts';

export const MCP_SESSION_FILE_NAME = 'mcp-session-v1.json';
export const MCP_SOCKET_FILE_NAME = 'mcp.sock';

const SessionGrantSchema = z.object({
  sessionId: ReadId,
  secret: ReadIpcSecret,
}).strict();

export const HostMcpSessionDescriptorSchema = z.object({
  version: z.literal(1),
  socketPath: z.string().min(1).max(100),
  binding: ReadBindingSchema,
  readOnly: SessionGrantSchema,
  proposals: SessionGrantSchema.optional(),
}).strict();

export type HostMcpSessionDescriptor = z.infer<typeof HostMcpSessionDescriptorSchema>;

export type HostMcpClientErrorCode =
  | 'HOST_OFFLINE'
  | 'HOST_PROPOSALS_DISABLED'
  | 'HOST_SESSION_INVALID'
  | 'SOCKET_DIR_PERMISSIONS_UNSAFE';

export class HostMcpClientError extends Error {
  readonly code: HostMcpClientErrorCode;

  constructor(code: HostMcpClientErrorCode, message: string) {
    super(message);
    this.name = 'HostMcpClientError';
    this.code = code;
  }
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

export function assertPrivateSocketDirectory(socketPath: string): void {
  if (!path.isAbsolute(socketPath) || path.normalize(socketPath) !== socketPath ||
      socketPath.includes('\0') || Buffer.byteLength(socketPath, 'utf8') > 100) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Invalid host IPC socket path.');
  }
  const dir = path.dirname(socketPath);
  let realDir: string;
  let stat;
  try {
    realDir = realpathSync(dir);
    stat = lstatSync(dir);
  } catch {
    throw new HostMcpClientError('HOST_OFFLINE', 'Host IPC socket directory is unavailable.');
  }
  if (realDir !== dir || !stat.isDirectory() || !ownedByCurrentUser(stat.uid) || (stat.mode & 0o077) !== 0) {
    throw new HostMcpClientError('SOCKET_DIR_PERMISSIONS_UNSAFE', 'Host IPC socket directory must be owned and private (0o700).');
  }
}

export function loadHostMcpClientConfig(options: {
  canonicalDataDir: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}): ReadIpcClientConfig {
  const env = options.env ?? process.env;
  const rawExplicit = env.FW_READ_IPC_CONFIG;
  if (rawExplicit !== undefined && rawExplicit.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawExplicit);
    } catch {
      throw new HostMcpClientError('HOST_SESSION_INVALID', 'Malformed FW_READ_IPC_CONFIG.');
    }
    const parsed = ReadIpcClientConfigSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new HostMcpClientError('HOST_SESSION_INVALID', 'Invalid FW_READ_IPC_CONFIG.');
    }
    assertPrivateSocketDirectory(parsed.data.socketPath);
    return parsed.data;
  }

  const sessionPath = path.join(options.canonicalDataDir, MCP_SESSION_FILE_NAME);
  let stat;
  try {
    stat = lstatSync(sessionPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HostMcpClientError('HOST_OFFLINE', 'FolioWeave local host is not running for this workspace.');
    }
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Unable to inspect host MCP session descriptor.');
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 ||
      !ownedByCurrentUser(stat.uid) || (stat.mode & 0o077) !== 0) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Host MCP session descriptor has unsafe ownership or permissions.');
  }

  let descriptor: HostMcpSessionDescriptor;
  try {
    const raw = readFileSync(sessionPath, 'utf8');
    descriptor = HostMcpSessionDescriptorSchema.parse(JSON.parse(raw));
  } catch {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Host MCP session descriptor is invalid.');
  }

  const configuredSocket = env.FOLIOWEAVE_MCP_SOCKET_PATH;
  if (configuredSocket !== undefined && configuredSocket.trim().length > 0 && configuredSocket !== descriptor.socketPath) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Configured socket path does not match active host session.');
  }

  assertPrivateSocketDirectory(descriptor.socketPath);
  let socketStat;
  try {
    socketStat = lstatSync(descriptor.socketPath);
  } catch {
    throw new HostMcpClientError('HOST_OFFLINE', 'FolioWeave host IPC socket is not available.');
  }
  if (!socketStat.isSocket()) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Host IPC socket path is not a Unix socket.');
  }

  const wantsProposals = env.FOLIOWEAVE_AGENT_PROPOSALS === '1';
  if (wantsProposals) {
    if (!descriptor.proposals) {
      throw new HostMcpClientError(
        'HOST_PROPOSALS_DISABLED',
        'Proposal mode requires a paired FolioWeave host running with FOLIOWEAVE_AGENT_PROPOSALS=1.',
      );
    }
    return ReadIpcClientConfigSchema.parse({
      socketPath: descriptor.socketPath,
      binding: descriptor.binding,
      sessionId: descriptor.proposals.sessionId,
      secret: descriptor.proposals.secret,
    });
  }

  return ReadIpcClientConfigSchema.parse({
    socketPath: descriptor.socketPath,
    binding: descriptor.binding,
    sessionId: descriptor.readOnly.sessionId,
    secret: descriptor.readOnly.secret,
  });
}
