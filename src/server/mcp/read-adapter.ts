import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  READ_MAX_BYTES, READ_SCHEMA_VERSION, ReadFailureSchema, ReadId, ReadRequestSchema, ReadResultSchema, ReadSuccessSchema,
  type ReadKind, type ReadQueryClient, type ReadRequest, type ReadResult,
} from './read-contract.ts';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

/** Enforce structurally that a read-only MCP host only registers read-only, non-destructive tools. */
export function enforceReadOnlyRegistrations(server: McpServer): void {
  const originalRegisterTool = server.registerTool.bind(server);
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } },
    callback: unknown,
  ) => {
    const annotations = config?.annotations;
    if (annotations?.readOnlyHint !== true || annotations?.destructiveHint === true) {
      throw new Error(`READ_IPC_WRITE_TOOL_FORBIDDEN:${name}`);
    }
    return originalRegisterTool(name, config as never, callback as never);
  }) as typeof server.registerTool;
}

/** A transport facade over a trusted query client. Identity never comes from tool arguments. */
export function createReadOnlyMcpServer(client: ReadQueryClient): McpServer {
  const server = new McpServer({ name: 'folioweave-read-only', version: '1.0.0' });
  enforceReadOnlyRegistrations(server);

  function failure(code: 'INVALID_INPUT' | 'INVALID_PROJECTION' | 'RESULT_TOO_LARGE' | 'UNAVAILABLE'): ReadResult {
    return {
      schemaVersion: READ_SCHEMA_VERSION, observedAt: new Date().toISOString(), status: 'ERROR',
      error: { code, retryable: code === 'UNAVAILABLE' },
    };
  }

  function encode(result: ReadResult) {
    const text = JSON.stringify(result);
    // The text block is retained for clients that do not consume structuredContent.
    return { content: [{ type: 'text' as const, text }], structuredContent: { result },
      ...(result.status === 'ERROR' ? { isError: true } : {}) };
  }

  function bounded(result: ReadResult) {
    const response = encode(result);
    if (Buffer.byteLength(JSON.stringify(response), 'utf8') <= READ_MAX_BYTES) return response;
    // The fixed size failure contains no fields from the oversized result.
    return encode(failure('RESULT_TOO_LARGE'));
  }

  async function query(request: ReadRequest, signal: AbortSignal) {
    const input = ReadRequestSchema.safeParse(request);
    if (!input.success) return bounded(failure('INVALID_INPUT'));
    let raw: unknown;
    try {
      raw = await client.query(input.data, signal);
    } catch {
      return bounded(failure('UNAVAILABLE'));
    }
    const parsed = ReadResultSchema.safeParse(raw);
    if (!parsed.success) return bounded(failure('INVALID_PROJECTION'));
    const result = parsed.data;
    if (result.status === 'OK' && (result.kind !== input.data.kind ||
      (input.data.kind === 'get_project_overview' && result.kind === 'get_project_overview' && result.data.projectId !== input.data.projectId) ||
      (input.data.kind === 'get_job_status' && result.kind === 'get_job_status' && result.data.jobId !== input.data.jobId))) {
      return bounded(failure('INVALID_PROJECTION'));
    }
    return bounded(result);
  }

  const empty = z.object({}).strict();
  // Advertise only this tool's success shape. Failures share the strict
  // domain schema; runtime validation above still uses ReadResultSchema.
  function outputSchema(kind: ReadKind) {
    const success = ReadSuccessSchema.options.find(option => option.shape.kind.value === kind);
    if (!success) throw new Error('Missing read success schema');
    return z.object({ result: z.union([success, ReadFailureSchema]) }).strict();
  }
  server.registerTool('system_status', {
    title: 'System status', description: 'Return read-only service status.', annotations: READ_ONLY_ANNOTATIONS, inputSchema: empty, outputSchema: outputSchema('system_status'),
  }, async (_args, extra) => query({ kind: 'system_status' }, extra.signal));
  server.registerTool('list_projects', {
    title: 'List projects', description: 'Return bounded project metadata visible to the current actor.', annotations: READ_ONLY_ANNOTATIONS, inputSchema: empty, outputSchema: outputSchema('list_projects'),
  }, async (_args, extra) => query({ kind: 'list_projects' }, extra.signal));
  server.registerTool('get_project_overview', {
    title: 'Project overview', description: 'Return bounded structural project metadata.', annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: z.object({ projectId: ReadId }).strict(), outputSchema: outputSchema('get_project_overview'),
  }, async ({ projectId }, extra) => query({ kind: 'get_project_overview', projectId }, extra.signal));
  server.registerTool('get_job_status', {
    title: 'Job status', description: 'Return the authoritative state of a visible job.', annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: z.object({ jobId: ReadId }).strict(), outputSchema: outputSchema('get_job_status'),
  }, async ({ jobId }, extra) => query({ kind: 'get_job_status', jobId }, extra.signal));
  return server;
}
