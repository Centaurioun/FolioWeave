import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { createReadOnlyMcpServer } from '../src/server/mcp/read-adapter.ts';
import { ReadFailureSchema, ReadId, ReadSuccessSchema, type ReadKind } from '../src/server/mcp/read-contract.ts';

// Evaluate a tighter advertised schema without changing the registered adapter.
const tools = [
  ['system_status', 'Return read-only service status.', z.object({}).strict()],
  ['list_projects', 'Return bounded project metadata visible to the current actor.', z.object({}).strict()],
  ['get_project_overview', 'Return bounded structural project metadata.', z.object({ projectId: ReadId }).strict()],
  ['get_job_status', 'Return the authoritative state of a visible job.', z.object({ jobId: ReadId }).strict()],
] as const;

async function discover(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'schema-benchmark', version: '1.0.0' });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await client.listTools();
  } finally { await client.close(); await server.close(); }
}

async function main() {
  const baseline = createReadOnlyMcpServer({ async query() { throw new Error('Discovery only'); } });
  const candidate = new McpServer({ name: 'schema-benchmark', version: '1.0.0' });
  const base = { schemaVersion: '1.0.0', observedAt: '2026-12-24T00:00:00.000Z',
    status: 'OK', workspaceId: 'workspace', revision: 'revision' };
  const examples = [
    { ...base, kind: 'system_status', data: { readOnly: true } },
    { ...base, kind: 'list_projects', data: [] },
    { ...base, kind: 'get_project_overview', data: { projectId: 'project', name: 'Synthetic',
      publicationTitle: 'Issue', createdAt: '2026-01-01', isSampleData: true, fileCount: 0, issuePlanCount: 0 } },
    { ...base, kind: 'get_job_status', data: { jobId: 'job', state: 'UNKNOWN_AFTER_DISPATCH' } },
  ];
  for (const [kind, description, inputSchema] of tools) {
    const success = ReadSuccessSchema.options.find(s => s.shape.kind.value === kind);
    if (!success) throw new Error('Missing success schema');
    const result = z.union([success, ReadFailureSchema]);
    // Existing strict result validation remains in the adapter. This experiment
    // narrows each tool's advertised result to its own success kind plus errors.
    const failure = { schemaVersion: '1.0.0', observedAt: '2026-12-24T00:00:00.000Z',
      status: 'ERROR', error: { code: 'FORBIDDEN', retryable: false } };
    if (!result.safeParse(failure).success || result.safeParse({ ...failure, extra: true }).success) throw new Error('Error schema changed');
    for (const example of examples) {
      if (!ReadSuccessSchema.safeParse(example).success || result.safeParse(example).success !== (example.kind === kind)) {
        throw new Error('Success schema changed');
      }
    }
    candidate.registerTool(kind, { description, inputSchema,
      outputSchema: z.object({ result }).strict() }, async () => ({ content: [] }));
  }
  const [original, specialized] = await Promise.all([discover(baseline), discover(candidate)]);
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
  const originalBytes = bytes(original), specializedBytes = bytes(specialized);
  console.log(JSON.stringify({ experiment: 'discovery only; no production schema change',
    originalBytes, specializedBytes, reductionBytes: originalBytes - specializedBytes,
    reductionPercent: (100 * (originalBytes - specializedBytes) / originalBytes).toFixed(1),
    tools: tools.map(t => t[0] as ReadKind), tokenizer: 'unavailable; no token estimate' }, null, 2));
}
main().catch(() => { console.error('Synthetic schema experiment failed'); process.exitCode = 1; });
