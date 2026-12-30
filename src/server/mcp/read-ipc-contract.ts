import type { Socket } from 'node:net';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { ReadBindingSchema, ReadId, type ReadBinding, type ReadSnapshotSource } from './read-contract.ts';
import type { createReadSessionAuthority } from './read-session-authority.ts';

// Synthetic local protocol. Frame length excludes the four-byte big-endian header.
export const READ_IPC_VERSION = 1 as const;
export const READ_IPC_MAX_FRAME = 40_960;
export const READ_IPC_SUITE_MAX_FRAME = 512 * 1024;
export const READ_IPC_MAX_PENDING = 16;
export const READ_IPC_MAX_CONNECTIONS = 8;
export const READ_IPC_HANDSHAKE_MS = 2_000;
export const READ_IPC_REQUEST_MS = 5_000;
export const ReadIpcSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const ReadIpcClientConfigSchema = z.object({
  socketPath: z.string().min(1).max(100), binding: ReadBindingSchema,
  sessionId: ReadId, secret: ReadIpcSecret,
}).strict();
export type ReadIpcClientConfig = z.infer<typeof ReadIpcClientConfigSchema>;
export type ReadIpcSession = { secret: string; readCredential: string };
export interface ReadIpcFrameChannel {
  receive(): Promise<unknown>;
  send(value: unknown): Promise<void>;
  close(): void;
}
// Implemented in read-ipc-frames.ts. Exactly one reader owns a socket.
export type ReadIpcFrameFactory = (socket: Socket, maxFrameBytes?: number) => ReadIpcFrameChannel;
export type ReadIpcTransportFactory = (channel: ReadIpcFrameChannel) => Transport;
export type ReadIpcHostOptions = {
  socketPath: string; binding: ReadBinding;
  authority: ReturnType<typeof createReadSessionAuthority>; source: ReadSnapshotSource;
  resolveSession(sessionId: string): ReadIpcSession | null | Promise<ReadIpcSession | null>;
  maxFrameBytes?: number;
  createReadOnlySession?: (options: {
    authority: ReturnType<typeof createReadSessionAuthority>;
    credential: string;
    binding: ReadBinding;
    transport: Transport;
  }) => Promise<{ close(): Promise<void> }>;
};
