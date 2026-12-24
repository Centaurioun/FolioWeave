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
function encode(value: unknown): Buffer {
  let budget = READ_IPC_MAX_FRAME;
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
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > READ_IPC_MAX_FRAME) throw invalid();
  const payload = Buffer.from(json);
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length);
  payload.copy(frame, 4);
  return frame;
}

export function createReadIpcFrameChannel(socket: Socket): ReadIpcFrameChannel {
  const header = Buffer.alloc(4);
  let headerOffset = 0;
  let body: Buffer | undefined;
  let bodyOffset = 0;
  let ended = false;
  const queue: unknown[] = [];
  let waiter: { resolve(value: unknown): void; reject(error: Error): void } | undefined;
  const writes = new Set<(error: Error) => void>();

  function close() {
    if (ended) return;
    ended = true;
    queue.length = 0;
    body = undefined;
    waiter?.reject(invalid());
    waiter = undefined;
    for (const reject of writes) reject(invalid());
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
          if (!size || size > READ_IPC_MAX_FRAME) throw invalid();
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
      try { frame = encode(value); } catch { close(); return Promise.reject(invalid()); }
      return new Promise<void>((resolve, reject) => {
        writes.add(reject);
        try {
          socket.write(frame, error => {
            writes.delete(reject);
            if (error) { reject(invalid()); close(); } else resolve();
          });
        } catch { writes.delete(reject); reject(invalid()); close(); }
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

export function createReadIpcRpcTransport(channel: ReadIpcFrameChannel): Transport {
  let started = false;
  let closed = false;
  const outgoing = new Map<string | number, ReturnType<typeof setTimeout>>();
  const incoming = new Map<string | number, ReturnType<typeof setTimeout>>();
  function finish() {
    if (closed) return;
    closed = true;
    for (const timer of [...outgoing.values(), ...incoming.values()]) clearTimeout(timer);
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
  function track(map: Map<string | number, ReturnType<typeof setTimeout>>, id: string | number) {
    if (map.has(id) || map.size >= READ_IPC_MAX_PENDING) throw invalid();
    map.set(id, setTimeout(fail, READ_IPC_REQUEST_MS));
  }
  function complete(map: Map<string | number, ReturnType<typeof setTimeout>>, id: string | number) {
    const timer = map.get(id);
    if (!timer) throw invalid();
    clearTimeout(timer);
    map.delete(id);
  }
  const transport: Transport = {
    async start() {
      if (started || closed) throw invalid();
      started = true;
      void (async () => {
        try {
          while (!closed) {
            const message = checkedMessage(await channel.receive());
            if ('method' in message && 'id' in message) track(incoming, message.id);
            else if ('id' in message) {
              if (message.id === undefined) throw invalid();
              complete(outgoing, message.id);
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
        if ('method' in message && 'id' in message) track(outgoing, message.id);
        else if ('id' in message) {
          if (message.id === undefined) throw invalid();
          complete(incoming, message.id);
        }
        await channel.send(message);
      } catch { fail(); throw invalid(); }
    },
    async close() { finish(); },
  };
  return transport;
}
