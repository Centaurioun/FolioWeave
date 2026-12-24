import type { Readable, Writable } from 'node:stream';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  READ_IPC_MAX_FRAME, READ_IPC_MAX_PENDING, READ_IPC_REQUEST_MS,
  ReadIpcClientConfigSchema, type ReadIpcClientConfig, type ReadIpcFrameChannel,
} from './read-ipc-contract.ts';

function parseMessage(value: unknown): JSONRPCMessage {
  const message = JSONRPCMessageSchema.parse(value);
  if (!('method' in message) && !('id' in message && message.id !== undefined)) {
    throw new Error('Missing JSON-RPC ID');
  }
  if ('id' in message && !(typeof message.id === 'number'
    ? Number.isSafeInteger(message.id)
    : typeof message.id === 'string' && Buffer.byteLength(message.id, 'utf8') <= 128)) {
    throw new Error('Invalid JSON-RPC ID');
  }
  return message;
}

function writeLine(output: Writable, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    output.write(bytes, error => error ? reject(error) : resolve());
  });
}

// One reader per stream and one receiver per channel. A half-closed input may
// still receive its outstanding replies before the channel is closed.
export async function forwardReadIpcStdio(
  channel: ReadIpcFrameChannel, input: Readable, output: Writable,
): Promise<void> {
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  let drained: (() => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  const failure = new Promise<never>((_, reject) => { fail = reject; });
  const onOutputError = (error: Error) => fail?.(error);
  output.on('error', onOutputError);
  const key = (id: string | number) => JSON.stringify(id);
  const send = async (line: Buffer) => {
    const message = parseMessage(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)));
    if ('method' in message && 'id' in message) {
      const id = key(message.id);
      if (pending.has(id) || pending.size >= READ_IPC_MAX_PENDING) throw new Error('Invalid request window');
      const timer = setTimeout(() => fail?.(new Error('Request timed out')), READ_IPC_REQUEST_MS);
      pending.set(id, timer);
    }
    await channel.send(message);
  };
  const readInput = async () => {
    let parts: Buffer[] = [];
    let length = 0;
    for await (const chunk of input) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start);
        const end = newline < 0 ? bytes.length : newline;
        const size = end - start;
        if (length + size > READ_IPC_MAX_FRAME) throw new Error('Input frame too large');
        if (size) parts.push(bytes.subarray(start, end));
        length += size;
        if (newline < 0) break;
        await send(Buffer.concat(parts, length));
        parts = [];
        length = 0;
        start = newline + 1;
      }
    }
    if (length) throw new Error('Incomplete input frame');
    if (pending.size) await new Promise<void>(resolve => { drained = resolve; });
  };
  const readChannel = async () => {
    for (;;) {
      const value = await channel.receive();
      const message = parseMessage(value);
      const line = Buffer.from(JSON.stringify(message) + '\n', 'utf8');
      if (line.length - 1 > READ_IPC_MAX_FRAME) throw new Error('Output frame too large');
      await writeLine(output, line);
      if ('id' in message && message.id !== undefined && !('method' in message)) {
        const id = key(message.id);
        const timer = pending.get(id);
        if (timer) {
          clearTimeout(timer);
          pending.delete(id);
          if (!pending.size) drained?.();
        }
      }
    }
  };
  try {
    await Promise.race([readInput(), readChannel(), failure]);
  } finally {
    for (const timer of pending.values()) clearTimeout(timer);
    channel.close();
    if (!input.readableEnded) input.destroy();
    output.off('error', onOutputError);
  }
}

export async function runReadIpcBridge(
  config: ReadIpcClientConfig, input: Readable = process.stdin, output: Writable = process.stdout,
): Promise<void> {
  const parsed = ReadIpcClientConfigSchema.parse(config);
  const { connectReadIpc } = await import('./read-ipc-auth.ts');
  const channel = await connectReadIpc(parsed);
  await forwardReadIpcStdio(channel, input, output);
}
