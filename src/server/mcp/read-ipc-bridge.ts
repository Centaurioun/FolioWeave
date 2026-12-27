import type { Readable, Writable } from 'node:stream';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  READ_IPC_MAX_FRAME, READ_IPC_REQUEST_MS,
  ReadIpcClientConfigSchema, type ReadIpcClientConfig, type ReadIpcFrameChannel,
} from './read-ipc-contract.ts';
import { createReadIpcRequestWindow, readIpcCancellationId } from './read-ipc-frames.ts';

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

// A response can retire its request timer before the downstream write drains.
// Bound each write independently, including notifications without a request ID.
async function boundedWrite(write: Promise<void>, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    await Promise.race([write, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Write timed out')), READ_IPC_REQUEST_MS);
      abort = () => reject(new Error('Bridge closed'));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
  }
}

// One reader per stream and one receiver per channel. A half-closed input may
// still receive its outstanding replies before the channel is closed.
export async function forwardReadIpcStdio(
  channel: ReadIpcFrameChannel, input: Readable, output: Writable,
): Promise<void> {
  let drained: (() => void) | undefined;
  let writesPending = 0;
  const lifetime = new AbortController();
  let fail: ((error: Error) => void) | undefined;
  const failure = new Promise<never>((_, reject) => { fail = reject; });
  const onOutputError = (error: Error) => fail?.(error);
  output.on('error', onOutputError);
  const timeout = () => fail?.(new Error('Request timed out'));
  const outgoing = createReadIpcRequestWindow(timeout);
  const incoming = createReadIpcRequestWindow(timeout);
  const notifyDrained = () => { if (!outgoing.size && !incoming.size && !writesPending) drained?.(); };
  const send = async (line: Buffer) => {
    const message = parseMessage(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)));
    const canceled = readIpcCancellationId(message);
    if (canceled !== undefined) {
      if (!outgoing.cancel(canceled)) return;
      notifyDrained();
    } else if ('method' in message && 'id' in message) outgoing.start(message.id);
    else if ('id' in message) {
      if (message.id === undefined || !incoming.complete(message.id)) return;
      notifyDrained();
    }
    await boundedWrite(channel.send(message), lifetime.signal);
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
    if (outgoing.size || incoming.size || writesPending) await new Promise<void>(resolve => { drained = resolve; });
  };
  const readChannel = async () => {
    for (;;) {
      const value = await channel.receive();
      const message = parseMessage(value);
      const canceled = readIpcCancellationId(message);
      if (canceled !== undefined) {
        if (!incoming.cancel(canceled)) continue;
      } else if ('method' in message && 'id' in message) incoming.start(message.id);
      else if ('id' in message) {
        if (message.id === undefined || !outgoing.complete(message.id)) continue;
      }
      const line = Buffer.from(JSON.stringify(message) + '\n', 'utf8');
      if (line.length - 1 > READ_IPC_MAX_FRAME) throw new Error('Output frame too large');
      writesPending++;
      try { await boundedWrite(writeLine(output, line), lifetime.signal); }
      catch (error) { output.destroy(); throw error; }
      finally { writesPending--; }
      notifyDrained();
    }
  };
  try {
    await Promise.race([readInput(), readChannel(), failure]);
  } finally {
    lifetime.abort();
    outgoing.clear();
    incoming.clear();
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
