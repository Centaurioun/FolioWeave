import type { Readable, Writable } from 'node:stream';
import { TextDecoder } from 'node:util';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { boundedReadJson, READ_BOUNDARY } from './read-boundary-helpers.ts';

export interface ReadBoundaryStdioOptions {
  readonly frameBytes?: number;
  readonly maxItems?: number;
  readonly maxDepth?: number;
}

/** Newline-delimited UTF-8 transport for the read-only or stdio-service host.
 * Pair with createReadBoundaryTransport to enforce request and response policy. */
export function createReadBoundaryStdio(
  input: Readable,
  output: Writable,
  options: ReadBoundaryStdioOptions = {},
): Transport {
  const frameBytes = options.frameBytes ?? READ_BOUNDARY.frameBytes;
  const jsonLimits = { items: options.maxItems, depth: options.maxDepth };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let started = false;
  let closed = false;
  let parts: Buffer[] = [];
  let size = 0;

  function finish() {
    if (closed) return;
    closed = true;
    input.off('data', data);
    input.off('end', end);
    input.off('error', fail);
    output.off('error', fail);
    parts = [];
    size = 0;
    transport.onclose?.();
  }
  function fail() {
    if (closed) return;
    transport.onerror?.(new Error('Invalid read transport'));
    finish();
  }
  function end() {
    if (size) fail();
    else finish();
  }
  function data(chunk: Buffer | string) {
    if (closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    try {
      while (offset < bytes.length) {
        const newline = bytes.indexOf(10, offset);
        const stop = newline < 0 ? bytes.length : newline;
        if (size + stop - offset > frameBytes) throw new Error();
        if (stop > offset) parts.push(bytes.subarray(offset, stop));
        size += stop - offset;
        if (newline < 0) return;
        const message: unknown = JSON.parse(decoder.decode(Buffer.concat(parts, size)));
        JSONRPCMessageSchema.parse(message);
        parts = [];
        size = 0;
        transport.onmessage?.(message as JSONRPCMessage);
        if (closed) return;
        offset = newline + 1;
      }
    } catch {
      fail();
    }
  }
  const transport: Transport = {
    async start() {
      if (started || closed) throw new Error('Invalid read transport');
      started = true;
      input.on('data', data);
      input.on('end', end);
      input.on('error', fail);
      output.on('error', fail);
    },
    async send(message) {
      if (!started || closed || !boundedReadJson(message, frameBytes, true, jsonLimits)) {
        throw new Error('Invalid read transport');
      }
      const line = Buffer.from(JSON.stringify(message) + '\n');
      await new Promise<void>((resolve, reject) =>
        output.write(line, (error) => (error ? reject(new Error('Invalid read transport')) : resolve())),
      );
    },
    async close() {
      finish();
    },
  };
  return transport;
}
