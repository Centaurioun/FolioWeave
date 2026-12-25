import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { createReadOnlyMcpServer } from '../src/server/mcp/read-adapter.ts';
import { READ_MAX_BYTES, ReadId, ReadResultSchema, type ReadKind, type ReadResult } from '../src/server/mcp/read-contract.ts';

const kinds: ReadKind[] = ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'];
const project = { projectId: 'project', name: 'Synthetic', publicationTitle: 'Issue', createdAt: '2026-12-24', isSampleData: true, fileCount: 0, issuePlanCount: 0 };
const base = { schemaVersion: '1.0.0', observedAt: '2026-12-24T00:00:00.000Z', status: 'OK', workspaceId: 'workspace', revision: 'revision' };
const values: Record<ReadKind, ReadResult> = {
  system_status: ReadResultSchema.parse({ ...base, kind: 'system_status', data: { readOnly: true } }),
  list_projects: ReadResultSchema.parse({ ...base, kind: 'list_projects', data: [project] }),
  get_project_overview: ReadResultSchema.parse({ ...base, kind: 'get_project_overview', data: project }),
  get_job_status: ReadResultSchema.parse({ ...base, kind: 'get_job_status', data: { jobId: 'job', state: 'RUNNING' } }),
};
const args: Record<ReadKind, Record<string, string>> = {
  system_status: {}, list_projects: {}, get_project_overview: { projectId: 'project' }, get_job_status: { jobId: 'job' },
};

// Reproduce the former shared output schema through the SDK, without a
// dependency on another checkout. Metadata is the baseline tool contract.
function legacyServer() {
  const server = new McpServer({ name: 'folioweave-read-only', version: '1.0.0' });
  const metadata: Record<ReadKind, { title: string; description: string; inputSchema: z.ZodObject }> = {
    system_status: { title: 'System status', description: 'Return read-only service status.', inputSchema: z.object({}).strict() },
    list_projects: { title: 'List projects', description: 'Return bounded project metadata visible to the current actor.', inputSchema: z.object({}).strict() },
    get_project_overview: { title: 'Project overview', description: 'Return bounded structural project metadata.', inputSchema: z.object({ projectId: ReadId }).strict() },
    get_job_status: { title: 'Job status', description: 'Return the authoritative state of a visible job.', inputSchema: z.object({ jobId: ReadId }).strict() },
  };
  for (const kind of kinds) {
    server.registerTool(kind, { ...metadata[kind], outputSchema: z.object({ result: ReadResultSchema }).strict() },
      async () => ({ content: [{ type: 'text' as const, text: JSON.stringify(values[kind]) }], structuredContent: { result: values[kind] } }));
  }
  return server;
}

async function connect(server: McpServer) {
  const client = new Client({ name: 'synthetic-schema-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return { client, async close() { await client.close(); await server.close(); } };
}

test('R66 SDK discovery preserves metadata and reduces serialized UTF-8 bytes', async () => {
  const old = await connect(legacyServer());
  const candidate = await connect(createReadOnlyMcpServer({ query: async request => values[(request as { kind: ReadKind }).kind] }));
  try {
    const before = await old.client.listTools();
    const after = await candidate.client.listTools();
    assert.equal(before.tools.length, after.tools.length);
    for (const tool of before.tools) {
      const next = after.tools.find(t => t.name === tool.name);
      assert.ok(next);
      assert.equal(next.title, tool.title);
      assert.equal(next.description, tool.description);
      assert.deepEqual(next.inputSchema, tool.inputSchema);
      const oldCall = await old.client.callTool({ name: tool.name, arguments: args[tool.name as ReadKind] });
      const newCall = await candidate.client.callTool({ name: tool.name, arguments: args[tool.name as ReadKind] });
      assert.deepEqual(newCall, oldCall);
    }
    const baselineBytes = Buffer.byteLength(JSON.stringify(before), 'utf8');
    const candidateBytes = Buffer.byteLength(JSON.stringify(after), 'utf8');
    console.log('R66 SDK tools/list UTF-8 bytes:', { baselineBytes, candidateBytes });
    assert.ok(candidateBytes < baselineBytes);
  } finally { await candidate.close(); await old.close(); }
});

test('R66 SDK advertises only the corresponding success kind and shared failure', async () => {
  const server = createReadOnlyMcpServer({ query: async request => values[(request as { kind: ReadKind }).kind] });
  const client = new Client({ name: 'synthetic-schema-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const list = await client.listTools();
    for (const kind of kinds) {
      const tool = list.tools.find(t => t.name === kind);
      assert.ok(tool?.outputSchema);
      const schema = JSON.stringify(tool.outputSchema);
      assert.ok(schema.includes(kind));
      for (const other of kinds) if (other !== kind) assert.equal(schema.includes(other), false);
      const response = await client.callTool({ name: kind, arguments: args[kind] });
      assert.deepEqual(response.structuredContent, { result: values[kind] });
      assert.deepEqual(JSON.parse((response.content as Array<{ text: string }>)[0]!.text), values[kind]);
    }
    console.log('R66 tools/list UTF-8 bytes:', Buffer.byteLength(JSON.stringify(list)));
  } finally { await client.close(); await server.close(); }
});

test('R66 SDK rejects malformed, mismatched, oversized and unavailable results safely', async () => {
  let raw: unknown;
  let throws = false;
  let calls = 0;
  const server = createReadOnlyMcpServer({ query: async () => {
    calls++;
    if (throws) throw new Error('private detail');
    return raw as ReadResult;
  } });
  const client = new Client({ name: 'synthetic-schema-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const failure = { schemaVersion: '1.0.0', observedAt: base.observedAt, status: 'ERROR', error: { code: 'FORBIDDEN', retryable: false } };
    raw = failure;
    const denied = await client.callTool({ name: 'get_project_overview', arguments: args.get_project_overview });
    assert.equal(denied.isError, true);
    assert.deepEqual(denied.structuredContent, { result: failure });
    const cases = [
      { ...values.get_project_overview, extra: true },
      values.system_status,
      { ...values.get_project_overview, data: { ...project, projectId: 'other' } },
      { ...values.get_project_overview, data: { ...project, hidden: 'secret' } },
      { ...failure, error: { ...failure.error, extra: true } },
    ];
    for (raw of cases) {
      const response = await client.callTool({ name: 'get_project_overview', arguments: args.get_project_overview });
      assert.equal(response.isError, true);
      const result = ReadResultSchema.parse((response.structuredContent as { result: unknown }).result);
      assert.equal(result.status === 'ERROR' && result.error.code, 'INVALID_PROJECTION');
    }
    raw = { ...values.get_job_status, data: { jobId: 'other', state: 'RUNNING' } };
    let response = await client.callTool({ name: 'get_job_status', arguments: args.get_job_status });
    assert.equal((response.structuredContent as any).result.error.code, 'INVALID_PROJECTION');
    raw = { ...values.list_projects, data: Array.from({ length: 100 }, (_, i) => ({ ...project, projectId: 'p' + i, name: '"İ🙂\\'.repeat(40) })) };
    response = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal((response.structuredContent as any).result.error.code, 'RESULT_TOO_LARGE');
    assert.ok(Buffer.byteLength(JSON.stringify(response)) <= READ_MAX_BYTES);
    throws = true;
    response = await client.callTool({ name: 'system_status', arguments: {} });
    assert.equal((response.structuredContent as any).result.error.code, 'UNAVAILABLE');
    assert.equal(JSON.stringify(response).includes('private detail'), false);
    const before = calls;
    response = await client.callTool({ name: 'get_project_overview', arguments: { projectId: '../bad' } });
    assert.equal(response.isError, true);
    assert.equal(calls, before);
  } finally { await client.close(); await server.close(); }
});
