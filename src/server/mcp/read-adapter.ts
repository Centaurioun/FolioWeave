import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  READ_MAX_BYTES, READ_SCHEMA_VERSION, ReadId, ReadRequestSchema, ReadResultSchema,
  type ReadQueryClient, type ReadRequest, type ReadResult,
} from './read-contract.ts';

/** A transport facade over a trusted query client. Identity never comes from tool arguments. */
export function createReadOnlyMcpServer(client: ReadQueryClient): McpServer {
  const server = new McpServer({ name: 'folioweave-read-only', version: '1.0.0' });

  function failure(code: 'INVALID_INPUT' | 'INVALID_PROJECTION' | 'RESULT_TOO_LARGE' | 'UNAVAILABLE'): ReadResult {
    return {
      schemaVersion: READ_SCHEMA_VERSION, observedAt: new Date().toISOString(), status: 'ERROR',
      error: { code, retryable: code === 'UNAVAILABLE' },
    };
  }

  function encode(result: ReadResult) {
    const text = JSON.stringify(result);
    // The text block is retained for clients that do not consume structuredContent.
    return { content: [{ type: 'text' as const, text }], structuredContent: { ...result } };
  }

  async function query(request: ReadRequest) {
    const input = ReadRequestSchema.safeParse(request);
    if (!input.success) return { ...encode(failure('INVALID_INPUT')), isError: true };
    let raw: unknown;
    try {
      raw = await client.query(input.data);
    } catch {
      return encode(failure('UNAVAILABLE'));
    }
    const parsed = ReadResultSchema.safeParse(raw);
    if (!parsed.success) return encode(failure('INVALID_PROJECTION'));
    const result = parsed.data;
    if (result.status === 'OK' && (result.kind !== input.data.kind ||
      (input.data.kind === 'get_project_overview' && result.kind === 'get_project_overview' && result.data.projectId !== input.data.projectId) ||
      (input.data.kind === 'get_job_status' && result.kind === 'get_job_status' && result.data.jobId !== input.data.jobId))) {
      return encode(failure('INVALID_PROJECTION'));
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > READ_MAX_BYTES) return encode(failure('RESULT_TOO_LARGE'));
    return encode(result);
  }

  const empty = z.object({}).strict();
  server.registerTool('system_status', {
    title: 'System status', description: 'Return read-only service status.', inputSchema: empty,
  }, async () => query({ kind: 'system_status' }));
  server.registerTool('list_projects', {
    title: 'List projects', description: 'Return bounded project metadata visible to the current actor.', inputSchema: empty,
  }, async () => query({ kind: 'list_projects' }));
  server.registerTool('get_project_overview', {
    title: 'Project overview', description: 'Return bounded structural project metadata.',
    inputSchema: z.object({ projectId: ReadId }).strict(),
  }, async ({ projectId }) => query({ kind: 'get_project_overview', projectId }));
  server.registerTool('get_job_status', {
    title: 'Job status', description: 'Return the authoritative state of a visible job.',
    inputSchema: z.object({ jobId: ReadId }).strict(),
  }, async ({ jobId }) => query({ kind: 'get_job_status', jobId }));
  return server;
}
