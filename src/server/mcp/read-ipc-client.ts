import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { ReadBindingSchema, ReadId } from './read-contract.ts';
import {
  READ_IPC_HANDSHAKE_MS,
  READ_IPC_VERSION,
  ReadIpcClientConfigSchema,
  ReadIpcSecret,
  type ReadIpcClientConfig,
  type ReadIpcFrameChannel,
} from './read-ipc-contract.ts';
import { createReadIpcFrameChannel } from './read-ipc-frames.ts';

export const ReadIpcTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine(
  (s) => Buffer.from(s, 'base64url').length === 32 && Buffer.from(s, 'base64url').toString('base64url') === s,
);

export const ReadIpcHelloSchema = z.object({
  type: z.literal('hello'),
  version: z.literal(READ_IPC_VERSION),
  binding: ReadBindingSchema,
  sessionId: ReadId,
  clientNonce: ReadIpcTokenSchema,
}).strict();

export const ReadIpcChallengeSchema = z.object({
  type: z.literal('challenge'),
  serverNonce: ReadIpcTokenSchema,
  proof: ReadIpcTokenSchema,
}).strict();

export const ReadIpcProofSchema = z.object({
  type: z.literal('proof'),
  proof: ReadIpcTokenSchema,
}).strict();

export const ReadIpcReadySchema = z.object({
  type: z.literal('ready'),
  proof: ReadIpcTokenSchema,
}).strict();

export function failReadIpcAuth(): never {
  throw new Error('Read IPC authentication failed');
}

export function computeReadIpcProof(
  secret: string,
  role: 'server' | 'client' | 'ready',
  binding: z.infer<typeof ReadBindingSchema>,
  sessionId: string,
  clientNonce: string,
  serverNonce: string,
): string {
  return createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(JSON.stringify(['fw-read-ipc-v1', role, binding, sessionId, clientNonce, serverNonce]))
    .digest('base64url');
}

export function equalReadIpcProof(a: string, b: string): boolean {
  const x = Buffer.from(a, 'base64url');
  const y = Buffer.from(b, 'base64url');
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y);
}

function isValidReadIpcSocketPath(socketPath: string): boolean {
  if (typeof process.getuid !== 'function') return false;
  if (!path.isAbsolute(socketPath)) return false;
  if (path.normalize(socketPath) !== socketPath) return false;
  if (socketPath.includes('\0')) return false;
  return Buffer.byteLength(socketPath) <= 100;
}

export async function assertPrivateReadIpcDirectory(socketPath: string): Promise<void> {
  if (!isValidReadIpcSocketPath(socketPath)) failReadIpcAuth();
  const dir = path.dirname(socketPath);
  if ((await realpath(dir)) !== dir) failReadIpcAuth();
  const st = await lstat(dir);
  if (!st.isDirectory()) failReadIpcAuth();
  if (st.uid !== process.getuid!()) failReadIpcAuth();
  if ((st.mode & 0o077) !== 0) failReadIpcAuth();
}

export async function withReadIpcDeadline<T>(socket: Socket, work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Read IPC handshake timed out'));
    }, READ_IPC_HANDSHAKE_MS);
  });
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function performClientHandshake(
  channel: ReadIpcFrameChannel,
  config: ReadIpcClientConfig,
): Promise<void> {
  const clientNonce = randomBytes(32).toString('base64url');
  await channel.send({
    type: 'hello',
    version: READ_IPC_VERSION,
    binding: config.binding,
    sessionId: config.sessionId,
    clientNonce,
  });
  const challenge = ReadIpcChallengeSchema.parse(await channel.receive());
  const args = [config.binding, config.sessionId, clientNonce, challenge.serverNonce] as const;
  if (!equalReadIpcProof(challenge.proof, computeReadIpcProof(config.secret, 'server', ...args))) {
    failReadIpcAuth();
  }
  await channel.send({ type: 'proof', proof: computeReadIpcProof(config.secret, 'client', ...args) });
  const ready = ReadIpcReadySchema.parse(await channel.receive());
  if (!equalReadIpcProof(ready.proof, computeReadIpcProof(config.secret, 'ready', ...args))) {
    failReadIpcAuth();
  }
}

export async function connectReadIpc(input: ReadIpcClientConfig): Promise<ReadIpcFrameChannel> {
  const config = ReadIpcClientConfigSchema.parse(input);
  ReadIpcSecret.parse(config.secret);
  await assertPrivateReadIpcDirectory(config.socketPath);
  const socket = createConnection(config.socketPath);
  socket.on('error', () => {});
  const channel = createReadIpcFrameChannel(socket);
  try {
    await withReadIpcDeadline(socket, () => performClientHandshake(channel, config));
    return channel;
  } catch {
    channel.close();
    socket.destroy();
    return failReadIpcAuth();
  }
}
