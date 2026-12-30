import type { Socket } from 'node:net';
import { TextDecoder } from 'node:util';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  READ_IPC_MAX_FRAME, READ_IPC_MAX_PENDING, READ_IPC_REQUEST_MS,
  type ReadIpcFrameChannel,
} from './read-ipc-contract.ts';

const invalid = () => new Error('Invalid or closed read IPC channel');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Bound traversal before serialization, including strings, nesting and cyclic values.
function encode(value: unknown, maxFrameBytes: number): Buffer {
  let budget = maxFrameBytes;
  const seen = new Set<object>();
  function visit(item: unknown, depth: number): void {
    if (depth > 64 || --budget < 0) throw invalid();
    if (item === null) return;
    if (typeof item === 'string') {
      budget -= Buffer.byteLength(item, 'utf8');
    } else if (typeof item === 'object' && item !== null) {
      if (seen.has(item)) throw invalid();
      seen.add(item);
      if (Array.isArray(item)) {
        if (item.length > budget) throw invalid();
        for (const entry of item) visit(entry, depth + 1);
      } else {
        const proto = Object.getPrototypeOf(item);
        if (proto !== Object.prototype && proto !== null) throw invalid();
        for (const key of Object.keys(item)) {
          budget -= Buffer.byteLength(key, 'utf8');
          if (budget < 0) throw invalid();
          visit((item as Record<string, unknown>)[key], depth + 1);
        }
      }
      seen.delete(item);
    } else if (typeof item !== 'boolean' && typeof item !== 'number' && item !== undefined) {
      throw invalid();
    }
    if (budget < 0) throw invalid();
  }
  visit(value, 0);
  const json = JSON.stringify(value);
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > maxFrameBytes) throw invalid();
  const payload = Buffer.from(json);
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length);
  payload.copy(frame, 4);
  return frame;
}

export function createReadIpcFrameChannel(socket: Socket, maxFrameBytes: number = READ_IPC_MAX_FRAME): ReadIpcFrameChannel {
  const header = Buffer.alloc(4);
  let headerOffset = 0;
  let body: Buffer | undefined;
  let bodyOffset = 0;
  let ended = false;
  const queue: unknown[] = [];
  let waiter: { resolve(value: unknown): void; reject(error: Error): void } | undefined;
  const writes = new Map<(error: Error) => void, ReturnType<typeof setTimeout>>();

  function close() {
    if (ended) return;
    ended = true;
    queue.length = 0;
    body = undefined;
    waiter?.reject(invalid());
    waiter = undefined;
    for (const [reject, timer] of writes) { clearTimeout(timer); reject(invalid()); }
    writes.clear();
    socket.destroy();
  }

  socket.on('error', close);
  socket.on('close', close);
  socket.on('end', close);
  socket.on('data', (chunk: Buffer) => {
    let offset = 0;
    try {
      while (!ended && offset < chunk.length) {
        if (!body) {
          const count = Math.min(4 - headerOffset, chunk.length - offset);
          chunk.copy(header, headerOffset, offset, offset + count);
          offset += count;
          headerOffset += count;
          if (headerOffset < 4) continue;
          const size = header.readUInt32BE();
          if (!size || size > maxFrameBytes) throw invalid();
          body = Buffer.allocUnsafe(size);
          bodyOffset = 0;
          headerOffset = 0;
        }
        const count = Math.min(body.length - bodyOffset, chunk.length - offset);
        chunk.copy(body, bodyOffset, offset, offset + count);
        offset += count;
        bodyOffset += count;
        if (bodyOffset === body.length) {
          const value: unknown = JSON.parse(decoder.decode(body));
          body = undefined;
          if (waiter) {
            const current = waiter;
            waiter = undefined;
            current.resolve(value);
          } else {
            if (queue.length >= READ_IPC_MAX_PENDING) throw invalid();
            queue.push(value);
          }
        }
      }
    } catch { close(); }
  });
  if (socket.destroyed) close();

  return {
    receive() {
      if (ended || waiter) {
        close();
        return Promise.reject(invalid());
      }
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    },
    send(value) {
      if (ended || writes.size >= READ_IPC_MAX_PENDING) {
        close();
        return Promise.reject(invalid());
      }
      let frame: Buffer;
      try { frame = encode(value, maxFrameBytes); } catch { close(); return Promise.reject(invalid()); }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(close, READ_IPC_REQUEST_MS);
        writes.set(reject, timer);
        try {
          socket.write(frame, error => {
            clearTimeout(timer);
            writes.delete(reject);
            if (error) { reject(invalid()); close(); } else resolve();
          });
        } catch { clearTimeout(timer); writes.delete(reject); reject(invalid()); close(); }
      });
    },
    close,
  };
}

function checkedMessage(value: unknown): JSONRPCMessage {
  const parsed = JSONRPCMessageSchema.safeParse(value);
  if (!parsed.success) throw invalid();
  const message = parsed.data;
  if ('id' in message) {
    const id = message.id;
    if (typeof id === 'number' ? !Number.isSafeInteger(id) :
      typeof id !== 'string' || Buffer.byteLength(id, 'utf8') > 128) throw invalid();
  }
  return message;
}

type RequestId = string | number;

/** Completed and canceled IDs stay retired for the entire connection. A late or duplicate
 * response can then never be mistaken for a newer request using the same ID. */
export function createReadIpcRequestWindow(onTimeout: () => void) {
  const active = new Map<RequestId, ReturnType<typeof setTimeout>>();
  const retired = new Set<RequestId>();
  return {
    get size() { return active.size; },
    start(id: RequestId) {
      if (active.has(id) || retired.has(id) || active.size >= READ_IPC_MAX_PENDING ||
        active.size + retired.size >= READ_IPC_MAX_PENDING * 16) throw invalid();
      active.set(id, setTimeout(onTimeout, READ_IPC_REQUEST_MS));
    },
    cancel(id: RequestId) {
      const timer = active.get(id);
      if (!timer) return false;
      if (retired.size >= READ_IPC_MAX_PENDING * 16) throw invalid();
      clearTimeout(timer);
      active.delete(id);
      retired.add(id);
      return true;
    },
    complete(id: RequestId) {
      if (retired.has(id)) return false;
      const timer = active.get(id);
      if (!timer) throw invalid();
      clearTimeout(timer);
      active.delete(id);
      retired.add(id);
      return true;
    },
    clear() {
      for (const timer of active.values()) clearTimeout(timer);
      active.clear();
      retired.clear();
    },
  };
}

/** Return the canceled request ID only for a valid MCP cancellation notification. */
export function readIpcCancellationId(message: JSONRPCMessage): RequestId | undefined {
  if (!('method' in message) || message.method !== 'notifications/cancelled') return undefined;
  if ('id' in message || !message.params || typeof message.params !== 'object') throw invalid();
  const id = (message.params as Record<string, unknown>).requestId;
  // Empty string IDs remain unsupported for cancellation. The host boundary
  // translates numeric zero before delivering cancellation to the SDK.
  if (id === '') throw invalid();
  if (typeof id === 'number' ? !Number.isSafeInteger(id) :
    typeof id !== 'string' || Buffer.byteLength(id, 'utf8') > 128) throw invalid();
  return id as RequestId;
}

export function createReadIpcRpcTransport(channel: ReadIpcFrameChannel): Transport {
  let started = false;
  let closed = false;
  const outgoing = createReadIpcRequestWindow(fail);
  const incoming = createReadIpcRequestWindow(fail);
  function finish() {
    if (closed) return;
    closed = true;
    outgoing.clear();
    incoming.clear();
    channel.close();
    transport.onclose?.();
  }
  function fail() {
    if (closed) return;
    transport.onerror?.(invalid());
    finish();
  }
  const transport: Transport = {
    async start() {
      if (started || closed) throw invalid();
      started = true;
      void (async () => {
        try {
          while (!closed) {
            const message = checkedMessage(await channel.receive());
            const canceled = readIpcCancellationId(message);
            if (canceled !== undefined) {
              if (!incoming.cancel(canceled)) continue;
            } else if ('method' in message && 'id' in message) incoming.start(message.id);
            else if ('id' in message) {
              if (message.id === undefined) throw invalid();
              if (!outgoing.complete(message.id)) continue;
            }
            transport.onmessage?.(message);
          }
        } catch { fail(); }
      })();
    },
    async send(raw) {
      try {
        if (!started || closed) throw invalid();
        const message = checkedMessage(raw);
        const canceled = readIpcCancellationId(message);
        if (canceled !== undefined) {
          if (!outgoing.cancel(canceled)) return;
        } else if ('method' in message && 'id' in message) outgoing.start(message.id);
        else if ('id' in message) {
          if (message.id === undefined) throw invalid();
          if (!incoming.complete(message.id)) return;
        }
        await channel.send(message);
      } catch { fail(); throw invalid(); }
    },
    async close() { finish(); },
  };
  return transport;
}
