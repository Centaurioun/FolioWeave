import { lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs';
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

function isCanonicalSocketPath(socketPath: string): boolean {
  if (!path.isAbsolute(socketPath)) return false;
  if (path.normalize(socketPath) !== socketPath) return false;
  if (socketPath.includes('\0')) return false;
  return Buffer.byteLength(socketPath, 'utf8') <= 100;
}

function inspectSocketDirectory(dir: string): { realDir: string; stat: Stats } {
  try {
    return { realDir: realpathSync(dir), stat: lstatSync(dir) };
  } catch {
    throw new HostMcpClientError('HOST_OFFLINE', 'Host IPC socket directory is unavailable.');
  }
}

function isPrivateOwnedDirectory(dir: string, realDir: string, stat: Stats): boolean {
  if (realDir !== dir) return false;
  if (!stat.isDirectory()) return false;
  if (!ownedByCurrentUser(stat.uid)) return false;
  return (stat.mode & 0o077) === 0;
}

export function assertPrivateSocketDirectory(socketPath: string): void {
  if (!isCanonicalSocketPath(socketPath)) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Invalid host IPC socket path.');
  }
  const dir = path.dirname(socketPath);
  const { realDir, stat } = inspectSocketDirectory(dir);
  if (!isPrivateOwnedDirectory(dir, realDir, stat)) {
    throw new HostMcpClientError(
      'SOCKET_DIR_PERMISSIONS_UNSAFE',
      'Host IPC socket directory must be owned and private (0o700).',
    );
  }
}

function parseExplicitIpcConfig(rawExplicit: string): ReadIpcClientConfig {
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

function statSessionDescriptor(sessionPath: string): Stats {
  try {
    return lstatSync(sessionPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HostMcpClientError('HOST_OFFLINE', 'FolioWeave local host is not running for this workspace.');
    }
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Unable to inspect host MCP session descriptor.');
  }
}

function isSafeSessionFileStat(stat: Stats): boolean {
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  if (!ownedByCurrentUser(stat.uid)) return false;
  return (stat.mode & 0o077) === 0;
}

function readHostSessionDescriptor(sessionPath: string): HostMcpSessionDescriptor {
  const stat = statSessionDescriptor(sessionPath);
  if (!isSafeSessionFileStat(stat)) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Host MCP session descriptor has unsafe ownership or permissions.');
  }
  try {
    const raw = readFileSync(sessionPath, 'utf8');
    return HostMcpSessionDescriptorSchema.parse(JSON.parse(raw));
  } catch {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Host MCP session descriptor is invalid.');
  }
}

function assertSocketReady(socketPath: string, configuredSocket?: string): void {
  const trimmedConfigured = configuredSocket?.trim();
  if (trimmedConfigured && trimmedConfigured !== socketPath) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Configured socket path does not match active host session.');
  }
  assertPrivateSocketDirectory(socketPath);
  let socketStat: Stats;
  try {
    socketStat = lstatSync(socketPath);
  } catch {
    throw new HostMcpClientError('HOST_OFFLINE', 'FolioWeave host IPC socket is not available.');
  }
  if (!socketStat.isSocket()) {
    throw new HostMcpClientError('HOST_SESSION_INVALID', 'Host IPC socket path is not a Unix socket.');
  }
}

function selectSessionGrant(descriptor: HostMcpSessionDescriptor, wantsProposals: boolean): ReadIpcClientConfig {
  const grant = wantsProposals ? descriptor.proposals : descriptor.readOnly;
  if (!grant) {
    throw new HostMcpClientError(
      'HOST_PROPOSALS_DISABLED',
      'Proposal mode requires a paired FolioWeave host running with FOLIOWEAVE_AGENT_PROPOSALS=1.',
    );
  }
  return ReadIpcClientConfigSchema.parse({
    socketPath: descriptor.socketPath,
    binding: descriptor.binding,
    sessionId: grant.sessionId,
    secret: grant.secret,
  });
}

export function isExplicitAutoLocalMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  const pairingSecret = typeof env.FOLIOWEAVE_LOCAL_PAIRING_SECRET === 'string'
    ? env.FOLIOWEAVE_LOCAL_PAIRING_SECRET.trim()
    : '';
  if (pairingSecret.length > 0) return false;
  const rawMode = typeof env.FOLIOWEAVE_LOCAL_MODE === 'string' ? env.FOLIOWEAVE_LOCAL_MODE.trim().toLowerCase() : '';
  return rawMode === 'auto';
}

function wantsProposalSession(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  if (env.FOLIOWEAVE_AGENT_PROPOSALS === '1') return true;
  if (env.FOLIOWEAVE_AGENT_PROPOSALS !== undefined) return false;
  return isExplicitAutoLocalMode(env);
}

export function loadHostMcpClientConfig(options: {
  canonicalDataDir: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}): ReadIpcClientConfig {
  const env = options.env ?? process.env;
  const rawExplicit = env.FW_READ_IPC_CONFIG?.trim();
  if (rawExplicit) {
    return parseExplicitIpcConfig(rawExplicit);
  }
  const sessionPath = path.join(options.canonicalDataDir, MCP_SESSION_FILE_NAME);
  const descriptor = readHostSessionDescriptor(sessionPath);
  assertSocketReady(descriptor.socketPath, env.FOLIOWEAVE_MCP_SOCKET_PATH);
  return selectSessionGrant(descriptor, wantsProposalSession(env));
}
