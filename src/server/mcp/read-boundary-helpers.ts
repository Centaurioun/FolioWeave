import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ReadId, ReadResultSchema } from './read-contract.ts';

export const READ_BOUNDARY = {
  frameBytes: 40_960,
  inputBytes: 2_048,
  outputBytes: 32_768,
  errorBytes: 512,
  depth: 16,
  items: 2_048,
  pending: 16,
  idBytes: 128,
} as const;

export const TOOLS_LIST_MAX_PAGE_BYTES = READ_BOUNDARY.outputBytes;

export interface BoundedJsonLimits {
  readonly items?: number;
  readonly depth?: number;
}

export interface ReadBoundaryOptions {
  readonly mode?: 'read-only-strict' | 'stdio-service';
  readonly allowedTools?: ReadonlySet<string>;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly frameBytes?: number;
  readonly inputBytes?: number;
  readonly outputBytes?: number;
  readonly maxItems?: number;
  readonly maxDepth?: number;
  readonly requestTimeoutMs?: number;
  readonly paginateToolsList?: boolean;
  readonly toolsListPageBytes?: number;
}

export interface NormalizedBoundaryConfig {
  readonly mode: 'read-only-strict' | 'stdio-service';
  readonly allowedTools?: ReadonlySet<string>;
  readonly expectedServerName: string;
  readonly expectedServerVersion: string;
  readonly frameBytes: number;
  readonly inputBytes: number;
  readonly outputBytes: number;
  readonly requestTimeoutMs: number;
  readonly jsonLimits: BoundedJsonLimits;
  readonly paginateToolsList: boolean;
  readonly toolsListPageBytes: number;
}

export type BoundaryId = string | number;

const emptySchema = z.object({}).strict();
const strictTools = new Map<string, z.ZodTypeAny>([
  ['system_status', emptySchema],
  ['list_projects', emptySchema],
  ['get_project_overview', z.object({ projectId: ReadId }).strict()],
  ['get_job_status', z.object({ jobId: ReadId }).strict()],
]);
const toolCallSchema = z.object({ name: z.string().min(1).max(128), arguments: z.unknown().optional() }).strict();
const listCursorSchema = z.object({ cursor: z.string().regex(/^\d{1,6}$/).optional() }).strict();
const cancelSchema = z
  .object({ requestId: z.union([z.string(), z.number()]), reason: z.string().max(128).optional() })
  .strict();
const supportedMethods = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'notifications/initialized',
  'notifications/cancelled',
]);

export function normalizeBoundaryConfig(options: ReadBoundaryOptions): NormalizedBoundaryConfig {
  const mode = options.mode ?? 'read-only-strict';
  const defaultName = mode === 'stdio-service' ? 'folioweave-services' : 'folioweave-read-only';
  return {
    mode,
    allowedTools: options.allowedTools,
    expectedServerName: options.serverName ?? defaultName,
    expectedServerVersion: options.serverVersion ?? '1.0.0',
    frameBytes: options.frameBytes ?? READ_BOUNDARY.frameBytes,
    inputBytes: options.inputBytes ?? READ_BOUNDARY.inputBytes,
    outputBytes: options.outputBytes ?? READ_BOUNDARY.outputBytes,
    requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
    jsonLimits: { items: options.maxItems, depth: options.maxDepth },
    paginateToolsList: options.paginateToolsList ?? false,
    toolsListPageBytes: Math.min(options.toolsListPageBytes ?? TOOLS_LIST_MAX_PAGE_BYTES, TOOLS_LIST_MAX_PAGE_BYTES),
  };
}

export function validBoundaryId(id: unknown): id is BoundaryId {
  if (typeof id === 'number') return Number.isSafeInteger(id);
  return typeof id === 'string' && Buffer.byteLength(id) <= READ_BOUNDARY.idBytes;
}

export function isSupportedBoundaryMethod(method: string): boolean {
  return supportedMethods.has(method);
}

export function errorReply(id: BoundaryId, code: number): JSONRPCMessage {
  const message = code === -32601 ? 'Method not found' : code === -32602 ? 'Invalid params' : 'Internal error';
  return { jsonrpc: '2.0', id, error: { code, message } };
}

interface JsonWalkState {
  items: number;
  bytes: number;
  readonly maxItems: number;
  readonly maxDepth: number;
  readonly maxBytes: number;
  readonly allowOptionalUndefined: boolean;
  readonly seen: Set<object>;
}

function checkPrimitiveJson(v: unknown, state: JsonWalkState): boolean | null {
  if (v === null || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'string') return null;
  if (v.length > state.maxBytes) return false;
  state.bytes += Buffer.byteLength(v);
  return state.bytes <= state.maxBytes;
}

function isPlainJsonObjectOrArray(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  if (Array.isArray(v)) return proto === Array.prototype;
  return proto === Object.prototype || proto === null;
}

function isOptionalUndefinedProperty(v: object, descriptor: PropertyDescriptor, allowOptionalUndefined: boolean): boolean {
  if (!allowOptionalUndefined) return false;
  return !Array.isArray(v) && descriptor.value === undefined;
}

function validateJsonProperty(v: object, key: string, depth: number, state: JsonWalkState): boolean {
  state.bytes += Buffer.byteLength(key);
  if (state.bytes > state.maxBytes) return false;
  const descriptor = Object.getOwnPropertyDescriptor(v, key);
  if (!descriptor || !('value' in descriptor)) return false;
  if (isOptionalUndefinedProperty(v, descriptor, state.allowOptionalUndefined)) return true;
  return visitJsonValue(descriptor.value, depth + 1, state);
}

function checkJsonObjectValue(v: object, depth: number, state: JsonWalkState): boolean {
  if (state.seen.has(v) || !isPlainJsonObjectOrArray(v)) return false;
  state.seen.add(v);
  const keys = Object.keys(v);
  if (keys.length > state.maxItems) return false;
  if (Array.isArray(v) && v.length !== keys.length) return false;
  for (const key of keys) {
    if (!validateJsonProperty(v, key, depth, state)) return false;
  }
  state.seen.delete(v);
  return true;
}

function visitJsonValue(v: unknown, depth: number, state: JsonWalkState): boolean {
  if (++state.items > state.maxItems || depth > state.maxDepth) return false;
  const primitive = checkPrimitiveJson(v, state);
  if (primitive !== null) return primitive;
  if (typeof v !== 'object' || v === null) return false;
  return checkJsonObjectValue(v, depth, state);
}

// Check structure before JSON.stringify or SDK schema traversal. Accessors and
// non-JSON values are never evaluated. Final encoding accounts for escaping.
export function boundedReadJson(
  value: unknown,
  maxBytes: number,
  allowOptionalUndefined = false,
  limits: BoundedJsonLimits = {},
): boolean {
  const state: JsonWalkState = {
    items: 0,
    bytes: 0,
    maxItems: limits.items ?? READ_BOUNDARY.items,
    maxDepth: limits.depth ?? READ_BOUNDARY.depth,
    maxBytes,
    allowOptionalUndefined,
    seen: new Set<object>(),
  };
  try {
    return visitJsonValue(value, 0, state) && Buffer.byteLength(JSON.stringify(value)) <= maxBytes;
  } catch {
    return false;
  }
}

function isPlainArgsRecord(args: unknown): boolean {
  if (args === undefined) return true;
  return typeof args === 'object' && args !== null && !Array.isArray(args);
}

function validToolCallRequest(params: unknown, config: NormalizedBoundaryConfig): boolean {
  const parsed = toolCallSchema.safeParse(params);
  if (!parsed.success) return false;
  if (config.mode === 'stdio-service') {
    if (config.allowedTools && !config.allowedTools.has(parsed.data.name)) return false;
    return isPlainArgsRecord(parsed.data.arguments);
  }
  const schema = strictTools.get(parsed.data.name);
  if (!schema) return false;
  return schema.safeParse(parsed.data.arguments ?? {}).success;
}

function validCancelledParams(params: unknown): boolean {
  const parsed = cancelSchema.safeParse(params);
  if (!parsed.success) return false;
  return parsed.data.requestId !== '' && validBoundaryId(parsed.data.requestId);
}

type InboundMethodMessage = JSONRPCMessage & { method: string; params?: Record<string, unknown> };
type RequestValidator = (message: InboundMethodMessage, config: NormalizedBoundaryConfig) => boolean;

const REQUEST_VALIDATORS: Readonly<Record<string, RequestValidator>> = {
  initialize: (msg) => 'id' in msg && InitializeRequestSchema.safeParse(msg).success,
  ping: (msg) => 'id' in msg && emptySchema.safeParse(msg.params ?? {}).success,
  'tools/list': (msg, cfg) => {
    if (!('id' in msg)) return false;
    const schema = cfg.mode === 'stdio-service' ? listCursorSchema : emptySchema;
    return schema.safeParse(msg.params ?? {}).success;
  },
  'tools/call': (msg, cfg) => 'id' in msg && validToolCallRequest(msg.params, cfg),
  'notifications/initialized': (msg) => !('id' in msg) && emptySchema.safeParse(msg.params ?? {}).success,
  'notifications/cancelled': (msg) => !('id' in msg) && validCancelledParams(msg.params),
};

export function validBoundaryRequest(message: JSONRPCMessage, config: NormalizedBoundaryConfig): boolean {
  if (!('method' in message)) return false;
  const validator = REQUEST_VALIDATORS[message.method];
  return validator ? validator(message as InboundMethodMessage, config) : false;
}

function isAllowedToolCallName(params: unknown, config: NormalizedBoundaryConfig): boolean {
  const parsed = toolCallSchema.safeParse(params);
  if (!parsed.success) return false;
  if (!config.allowedTools) return true;
  return config.allowedTools.has(parsed.data.name);
}

export function matchDisallowedStdioToolCall(
  value: unknown,
  message: JSONRPCMessage,
  config: NormalizedBoundaryConfig,
): BoundaryId | null {
  if (config.mode !== 'stdio-service') return null;
  if (!('id' in message) || !('method' in message) || message.method !== 'tools/call') return null;
  if (!boundedReadJson(value, config.inputBytes, false, config.jsonLimits)) return null;
  const msg = message as InboundMethodMessage;
  if (isAllowedToolCallName(msg.params, config)) return null;
  return toolCallSchema.safeParse(msg.params).success ? message.id : null;
}

function isStdioToolContentItem(item: unknown): item is { type: string; text?: string; data?: string; mimeType?: string } {
  if (!item || typeof item !== 'object') return false;
  const entry = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
  if (entry.type === 'text') return typeof entry.text === 'string';
  if (entry.type === 'image') return typeof entry.data === 'string' && typeof entry.mimeType === 'string';
  return false;
}

function sanitizeStdioToolCallResponse(id: BoundaryId, result: Record<string, unknown> | undefined): JSONRPCMessage {
  const content = result?.content;
  if (!Array.isArray(content) || !content.every(isStdioToolContentItem)) return errorReply(id, -32603);
  const sanitized = content.map((item) =>
    item.type === 'text'
      ? { type: 'text' as const, text: item.text! }
      : { type: 'image' as const, mimeType: item.mimeType!, data: item.data! },
  );
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: sanitized,
      ...(result?.isError === true ? { isError: true } : {}),
    },
  };
}

function matchesStrictProjectionIdentity(
  projection: NonNullable<ReturnType<typeof ReadResultSchema.safeParse>['data']>,
  reqParams: { name?: string; arguments?: Record<string, unknown> } | undefined,
): boolean {
  if (projection.status === 'ERROR') return true;
  if (projection.kind !== reqParams?.name) return false;
  if (projection.kind === 'get_project_overview') return projection.data.projectId === reqParams.arguments?.projectId;
  if (projection.kind === 'get_job_status') return projection.data.jobId === reqParams.arguments?.jobId;
  return true;
}

function matchesStrictToolProjection(
  request: JSONRPCMessage,
  result: Record<string, unknown> | undefined,
): ReturnType<typeof ReadResultSchema.safeParse>['data'] | null {
  const structured = result?.structuredContent as { result?: unknown } | undefined;
  const parsed = ReadResultSchema.safeParse(structured?.result);
  if (!parsed.success) return null;
  const projection = parsed.data;
  const reqParams = 'params' in request ? (request.params as { name?: string; arguments?: Record<string, unknown> } | undefined) : undefined;
  if (!matchesStrictProjectionIdentity(projection, reqParams)) return null;
  const content = result?.content as Array<{ type?: string; text?: string }> | undefined;
  if (!Array.isArray(content) || content.length !== 1) return null;
  if (content[0]?.type !== 'text' || content[0].text !== JSON.stringify(projection)) return null;
  if (!!result?.isError !== (projection.status === 'ERROR')) return null;
  return projection;
}

function sanitizeStrictToolCallResponse(
  id: BoundaryId,
  request: JSONRPCMessage,
  result: Record<string, unknown> | undefined,
): JSONRPCMessage {
  const projection = matchesStrictToolProjection(request, result);
  if (!projection) return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(projection) }],
      structuredContent: { result: projection },
      ...(projection.status === 'ERROR' ? { isError: true } : {}),
    },
  };
}

export function paginateToolEntries(
  id: BoundaryId,
  entries: readonly unknown[],
  offset: number,
  maxOutputBytes: number,
): JSONRPCMessage {
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  if (safeOffset >= entries.length) {
    return { jsonrpc: '2.0', id, result: { tools: [] } };
  }
  const page: unknown[] = [];
  for (let i = safeOffset; i < entries.length; i += 1) {
    const candidate = entries[i];
    const hasMore = i + 1 < entries.length;
    const nextPage = [...page, candidate];
    const envelope: JSONRPCMessage = {
      jsonrpc: '2.0',
      id,
      result: {
        tools: nextPage,
        ...(hasMore ? { nextCursor: String(i + 1) } : {}),
      },
    };
    if (!boundedReadJson(envelope, maxOutputBytes, true)) {
      if (page.length === 0) return errorReply(id, -32603);
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: page, nextCursor: String(i) },
      };
    }
    page.push(candidate);
  }
  return { jsonrpc: '2.0', id, result: { tools: page } };
}

function sanitizeToolMetadata(tool: unknown, allowed: ReadonlySet<string> | undefined) {
  if (!tool || typeof tool !== 'object') return null;
  const entry = tool as Record<string, unknown>;
  if (typeof entry.name !== 'string') return null;
  if (allowed && !allowed.has(entry.name)) return null;
  if (typeof entry.description !== 'string' || !entry.inputSchema) return null;
  return {
    name: entry.name,
    ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
    description: entry.description,
    inputSchema: entry.inputSchema,
    ...(entry.outputSchema ? { outputSchema: entry.outputSchema } : {}),
    ...(entry.annotations && typeof entry.annotations === 'object' ? { annotations: entry.annotations } : {}),
  };
}

function collectUniqueToolMetadata(
  entries: unknown,
  allowed: ReadonlySet<string> | undefined,
): ReturnType<typeof sanitizeToolMetadata>[] | null {
  if (!Array.isArray(entries)) return null;
  const sanitized = [];
  const seen = new Set<string>();
  for (const item of entries) {
    const clean = sanitizeToolMetadata(item, allowed);
    if (!clean || seen.has(clean.name)) return null;
    seen.add(clean.name);
    sanitized.push(clean);
  }
  return sanitized;
}

function sanitizeStdioToolsListResponse(
  id: BoundaryId,
  entries: unknown,
  config: NormalizedBoundaryConfig,
  cursorOffset: number | undefined,
): JSONRPCMessage {
  const sanitized = collectUniqueToolMetadata(entries, config.allowedTools);
  if (!sanitized) return errorReply(id, -32603);
  if (config.paginateToolsList || cursorOffset !== undefined) {
    return paginateToolEntries(id, sanitized, cursorOffset ?? 0, config.toolsListPageBytes);
  }
  return { jsonrpc: '2.0', id, result: { tools: sanitized } };
}

function hasRequiredStrictToolStrings(tool: Record<string, unknown>, seen: Set<string>): boolean {
  if (typeof tool.name !== 'string' || !strictTools.has(tool.name) || seen.has(tool.name)) return false;
  return typeof tool.title === 'string' && typeof tool.description === 'string';
}

function sanitizeStrictToolEntry(raw: unknown, seen: Set<string>) {
  if (!raw || typeof raw !== 'object') return null;
  const tool = raw as Record<string, unknown>;
  if (!hasRequiredStrictToolStrings(tool, seen)) return null;
  if (!tool.inputSchema || !tool.outputSchema) return null;
  seen.add(tool.name as string);
  return {
    name: tool.name as string,
    title: tool.title as string,
    description: tool.description as string,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
  };
}

function sanitizeStrictToolsListResponse(id: BoundaryId, entries: unknown): JSONRPCMessage {
  if (!Array.isArray(entries) || entries.length !== strictTools.size) return errorReply(id, -32603);
  const seen = new Set<string>();
  const tools = [];
  for (const raw of entries) {
    const entry = sanitizeStrictToolEntry(raw, seen);
    if (!entry) return errorReply(id, -32603);
    tools.push(entry);
  }
  return { jsonrpc: '2.0', id, result: { tools } };
}

function sanitizeInitResponse(
  id: BoundaryId,
  result: Record<string, unknown>,
  config: NormalizedBoundaryConfig,
): JSONRPCMessage {
  if (typeof result.protocolVersion !== 'string') return errorReply(id, -32603);
  const info = result.serverInfo as { name?: unknown; version?: unknown } | undefined;
  const caps = result.capabilities as { tools?: { listChanged?: unknown } } | undefined;
  if (info?.name !== config.expectedServerName || info.version !== config.expectedServerVersion) {
    return errorReply(id, -32603);
  }
  if (caps?.tools?.listChanged !== true) return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: result.protocolVersion,
      serverInfo: { name: info.name, version: info.version },
      capabilities: { tools: { listChanged: true } },
    },
  };
}

export interface BuildBoundaryResponseInput {
  readonly id: BoundaryId;
  readonly request: JSONRPCMessage;
  readonly value: JSONRPCMessage;
  readonly config: NormalizedBoundaryConfig;
  readonly cursorOffset?: number;
}

function buildResultResponse(input: BuildBoundaryResponseInput, request: JSONRPCMessage & { method: string }, value: JSONRPCMessage & { result: Record<string, unknown> }): JSONRPCMessage {
  const { id, config, cursorOffset } = input;
  switch (request.method) {
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'initialize':
      return sanitizeInitResponse(id, value.result, config);
    case 'tools/list': {
      const entries = (value.result as { tools?: unknown }).tools;
      return config.mode === 'stdio-service'
        ? sanitizeStdioToolsListResponse(id, entries, config, cursorOffset)
        : sanitizeStrictToolsListResponse(id, entries);
    }
    case 'tools/call':
      return config.mode === 'stdio-service'
        ? sanitizeStdioToolCallResponse(id, value.result)
        : sanitizeStrictToolCallResponse(id, request, value.result);
    default:
      return errorReply(id, -32603);
  }
}

export function buildBoundaryResponse(input: BuildBoundaryResponseInput): JSONRPCMessage {
  const { id, request, value } = input;
  if ('error' in value) {
    const code = value.error.code === -32601 || value.error.code === -32602 ? value.error.code : -32603;
    return errorReply(id, code);
  }
  if (!('result' in value) || !('method' in request)) return errorReply(id, -32603);
  return buildResultResponse(input, request, value as JSONRPCMessage & { result: Record<string, unknown> });
}
