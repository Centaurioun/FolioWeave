import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { READ_BOUNDARY, boundedReadJson } from './read-boundary.ts';

export type BoundaryId = string | number;
export type RequestCheck = 'ok' | 'tool-denied' | 'invalid';

export interface HostResponseContext {
  allowedTools: ReadonlySet<string>;
  serverName: string;
  offset: number;
  maxOutputBytes: number;
}

const emptyParams = z.object({}).strict();
const toolCallParams = z.object({ name: z.string(), arguments: z.unknown().optional() }).strict();
const promptGetParams = z.object({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.string()).optional(),
}).strict();
const hostListParams = z.object({ cursor: z.string().regex(/^\d{1,6}$/).optional() }).strict();
const cancelParams = z.object({
  requestId: z.union([z.string(), z.number()]),
  reason: z.string().max(128).optional(),
}).strict();

export const knownMethods = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'notifications/initialized',
  'notifications/cancelled',
]);

const envelopeKeys = new Set(['jsonrpc', 'id', 'method', 'params']);

export function invalidBoundaryError(): Error {
  return new Error('Invalid read boundary message');
}

export function isValidId(id: unknown): id is BoundaryId {
  if (typeof id === 'number') return Number.isSafeInteger(id);
  if (typeof id === 'string') return Buffer.byteLength(id) <= READ_BOUNDARY.idBytes;
  return false;
}

export function errorReply(id: BoundaryId, code: number): JSONRPCMessage {
  return { jsonrpc: '2.0', id, error: { code, message: 'Request rejected' } };
}

export function toolErrorReply(id: BoundaryId, payload: Record<string, unknown>): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    result: { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] },
  };
}

export function hasAllowedEnvelopeKeys(message: JSONRPCMessage): boolean {
  return Object.keys(message).every(key => envelopeKeys.has(key));
}

function validateSchemaWithId(message: JSONRPCMessage, schema: z.ZodTypeAny): RequestCheck {
  if (!('id' in message)) return 'invalid';
  const params = 'params' in message ? (message.params ?? {}) : {};
  return schema.safeParse(params).success ? 'ok' : 'invalid';
}

function validateInitializeRequest(message: JSONRPCMessage): RequestCheck {
  if (!('id' in message)) return 'invalid';
  return InitializeRequestSchema.safeParse(message).success ? 'ok' : 'invalid';
}

function validateInitializedNotification(message: JSONRPCMessage): RequestCheck {
  if ('id' in message) return 'invalid';
  const params = 'params' in message ? (message.params ?? {}) : {};
  return emptyParams.safeParse(params).success ? 'ok' : 'invalid';
}

function validateToolCallRequest(message: JSONRPCMessage, allowedTools: ReadonlySet<string>): RequestCheck {
  if (!('id' in message) || !('params' in message)) return 'invalid';
  const parsed = toolCallParams.safeParse(message.params);
  if (!parsed.success) return 'invalid';
  return allowedTools.has(parsed.data.name) ? 'ok' : 'tool-denied';
}

function validateCancelNotification(message: JSONRPCMessage): RequestCheck {
  if ('id' in message || !('params' in message)) return 'invalid';
  const parsed = cancelParams.safeParse(message.params);
  if (!parsed.success) return 'invalid';
  if (parsed.data.requestId === '' || !isValidId(parsed.data.requestId)) return 'invalid';
  return 'ok';
}

type MethodValidator = (message: JSONRPCMessage, allowedTools: ReadonlySet<string>) => RequestCheck;

const requestValidators: Record<string, MethodValidator> = {
  initialize: message => validateInitializeRequest(message),
  ping: message => validateSchemaWithId(message, emptyParams),
  'tools/list': message => validateSchemaWithId(message, hostListParams),
  'tools/call': (message, allowedTools) => validateToolCallRequest(message, allowedTools),
  'prompts/list': message => validateSchemaWithId(message, hostListParams),
  'prompts/get': message => validateSchemaWithId(message, promptGetParams),
  'notifications/initialized': message => validateInitializedNotification(message),
  'notifications/cancelled': message => validateCancelNotification(message),
};

export function validateHostRequest(message: JSONRPCMessage, allowedTools: ReadonlySet<string>): RequestCheck {
  if (!('method' in message)) return 'invalid';
  if (!Object.hasOwn(requestValidators, message.method)) return 'invalid';
  return requestValidators[message.method](message, allowedTools);
}

function buildToolPageEnvelope(id: BoundaryId, tools: unknown[], nextCursor?: string): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    result: nextCursor !== undefined ? { tools, nextCursor } : { tools },
  };
}

function paginateToolEntries(
  id: BoundaryId,
  entries: unknown[],
  offset: number,
  maxOutputBytes: number,
): JSONRPCMessage {
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  if (safeOffset >= entries.length) return buildToolPageEnvelope(id, []);
  const page: unknown[] = [];
  for (let i = safeOffset; i < entries.length; i++) {
    const nextCursor = i + 1 < entries.length ? String(i + 1) : undefined;
    const envelope = buildToolPageEnvelope(id, [...page, entries[i]], nextCursor);
    if (!boundedReadJson(envelope, maxOutputBytes, true)) {
      return page.length === 0 ? errorReply(id, -32603) : buildToolPageEnvelope(id, page, String(i));
    }
    page.push(entries[i]);
  }
  return buildToolPageEnvelope(id, page);
}

function isAllowedToolEntry(tool: unknown, allowedTools: ReadonlySet<string>): tool is Record<string, unknown> {
  if (!tool || typeof tool !== 'object') return false;
  const name = (tool as { name?: unknown }).name;
  return typeof name === 'string' && allowedTools.has(name);
}

function sanitizeToolEntry(tool: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = { name: tool.name };
  if (typeof tool.title === 'string') clean.title = tool.title;
  if (typeof tool.description === 'string') clean.description = tool.description;
  if (tool.inputSchema) clean.inputSchema = tool.inputSchema;
  if (tool.outputSchema) clean.outputSchema = tool.outputSchema;
  if (tool.annotations) clean.annotations = tool.annotations;
  return clean;
}

function formatToolsListResponse(
  id: BoundaryId,
  result: Record<string, unknown>,
  ctx: HostResponseContext,
): JSONRPCMessage {
  const entries = result.tools;
  if (!Array.isArray(entries)) return errorReply(id, -32603);
  if (!entries.every(tool => isAllowedToolEntry(tool, ctx.allowedTools))) return errorReply(id, -32603);
  const sanitized = entries.map(tool => sanitizeToolEntry(tool as Record<string, unknown>));
  return paginateToolEntries(id, sanitized, ctx.offset, ctx.maxOutputBytes);
}

function hasListChanged(section: unknown): boolean {
  if (!section || typeof section !== 'object') return false;
  return Boolean((section as { listChanged?: unknown }).listChanged);
}

function buildInitializeCapabilities(rawCaps: unknown): Record<string, unknown> {
  if (!rawCaps || typeof rawCaps !== 'object') {
    return { tools: { listChanged: false } };
  }
  const caps = rawCaps as { tools?: unknown; prompts?: unknown };
  const capabilities: Record<string, unknown> = {
    tools: { listChanged: hasListChanged(caps.tools) },
  };
  if (caps.prompts) {
    capabilities.prompts = { listChanged: hasListChanged(caps.prompts) };
  }
  return capabilities;
}

function formatInitializeResponse(
  id: BoundaryId,
  result: Record<string, unknown>,
  serverName: string,
): JSONRPCMessage {
  if (typeof result.protocolVersion !== 'string') return errorReply(id, -32603);
  const info = result.serverInfo as { name?: unknown; version?: unknown } | undefined;
  if (!info || info.name !== serverName) return errorReply(id, -32603);
  if (typeof info.version !== 'string') return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: result.protocolVersion,
      serverInfo: { name: info.name, version: info.version },
      capabilities: buildInitializeCapabilities(result.capabilities),
    },
  };
}

function extractResultRecord(value: JSONRPCMessage): Record<string, unknown> | undefined {
  return 'result' in value ? (value.result as Record<string, unknown> | undefined) : undefined;
}

function formatPromptsListResponse(id: BoundaryId, value: JSONRPCMessage, maxOutputBytes: number): JSONRPCMessage {
  if (!boundedReadJson(value, maxOutputBytes, true)) return errorReply(id, -32603);
  const result = extractResultRecord(value);
  if (!result || !Array.isArray(result.prompts)) return errorReply(id, -32603);
  return { jsonrpc: '2.0', id, result: { prompts: result.prompts } };
}

function formatPromptGetResponse(id: BoundaryId, value: JSONRPCMessage, maxOutputBytes: number): JSONRPCMessage {
  if (!boundedReadJson(value, maxOutputBytes, true)) return errorReply(id, -32603);
  const result = extractResultRecord(value);
  if (!result || !Array.isArray(result.messages)) return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      ...(typeof result.description === 'string' ? { description: result.description } : {}),
      messages: result.messages,
    },
  };
}

function formatToolCallResponse(id: BoundaryId, value: JSONRPCMessage, maxOutputBytes: number): JSONRPCMessage {
  if (!boundedReadJson(value, maxOutputBytes, true)) {
    return toolErrorReply(id, { error: 'RESULT_TOO_LARGE', maxBytes: maxOutputBytes });
  }
  const result = extractResultRecord(value);
  if (!result || !Array.isArray(result.content)) return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: result.content,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {}),
    },
  };
}

type ResultFormatter = (id: BoundaryId, value: JSONRPCMessage, ctx: HostResponseContext) => JSONRPCMessage;

const resultFormatters: Record<string, ResultFormatter> = {
  'tools/list': (id, value, ctx) => formatToolsListResponse(id, extractResultRecord(value) ?? {}, ctx),
  ping: id => ({ jsonrpc: '2.0', id, result: {} }),
  initialize: (id, value, ctx) => formatInitializeResponse(id, extractResultRecord(value) ?? {}, ctx.serverName),
  'tools/call': (id, value, ctx) => formatToolCallResponse(id, value, ctx.maxOutputBytes),
  'prompts/list': (id, value, ctx) => formatPromptsListResponse(id, value, ctx.maxOutputBytes),
  'prompts/get': (id, value, ctx) => formatPromptGetResponse(id, value, ctx.maxOutputBytes),
};

function buildResultResponse(
  id: BoundaryId,
  method: string,
  value: JSONRPCMessage,
  ctx: HostResponseContext,
): JSONRPCMessage {
  if (!Object.hasOwn(resultFormatters, method)) return errorReply(id, -32603);
  return resultFormatters[method](id, value, ctx);
}

export function buildHostResponse(
  id: BoundaryId,
  request: JSONRPCMessage,
  value: JSONRPCMessage,
  ctx: HostResponseContext,
): JSONRPCMessage {
  if ('error' in value) {
    const code = [-32601, -32602].includes(value.error.code) ? value.error.code : -32603;
    return errorReply(id, code);
  }
  if (!('result' in value) || !('method' in request)) return errorReply(id, -32603);
  return buildResultResponse(id, request.method, value, ctx);
}
