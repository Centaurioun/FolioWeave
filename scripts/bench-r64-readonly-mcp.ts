import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createReadOnlyMcpServer } from '../src/server/mcp/read-adapter.ts';
import { createReadQueryService } from '../src/server/mcp/read-service.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import {
  READ_SCHEMA_VERSION, ReadResultSchema, type ReadBinding, type ReadIdentity,
  type ReadRequest, type ReadSnapshot,
} from '../src/server/mcp/read-contract.ts';

// Fixed synthetic data and bounded loops. No filesystem or network transport is used.
const WARM_REPEATS = 100;
const COLD_REPEATS = 10;
const binding: ReadBinding = {
  workspaceId: 'bench-workspace', serviceId: 'bench-service', runtimeVersion: 'bench-1',
  schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'bench-generation',
};
const identity: ReadIdentity = {
  binding, actorId: 'bench-actor', capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
  projectIds: ['bench-project'], jobIds: ['bench-job'],
};
const snapshot: ReadSnapshot = {
  binding, actorId: identity.actorId, revision: 'bench-revision',
  projects: [{ projectId: 'bench-project', name: 'Synthetic project', publicationTitle: 'Synthetic issue',
    createdAt: '2026-12-24T00:00:00.000Z', isSampleData: true, fileCount: 2, issuePlanCount: 1 }],
  jobs: [{ jobId: 'bench-job', projectId: 'bench-project', ownerActorId: identity.actorId, state: 'UNKNOWN_AFTER_DISPATCH' }],
};
const requests: ReadRequest[] = [
  { kind: 'system_status' }, { kind: 'list_projects' },
  { kind: 'get_project_overview', projectId: 'bench-project' }, { kind: 'get_job_status', jobId: 'bench-job' },
];
const now = () => new Date('2026-12-24T00:00:00.000Z');
const authority = createReadSessionAuthority({ binding, now: () => 0 });
const channel = authority.channel(authority.issue(identity, 300_000));
function service() {
  return createReadQueryService({ binding, now, channel,
    source: { read: async () => snapshot } });
}
function args(request: ReadRequest) {
  if (request.kind === 'get_project_overview') return { projectId: request.projectId };
  if (request.kind === 'get_job_status') return { jobId: request.jobId };
  return {};
}
function bytes(value: unknown) { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
function percentiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null;
  return { samples: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95) };
}
async function connect() {
  const server = createReadOnlyMcpServer(service());
  const client = new Client({ name: 'r64-synthetic-benchmark', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  } catch (error) {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    throw error;
  }
  return { client, close: async () => { try { await client.close(); } finally { await server.close(); } } };
}
async function main() {
  const failures: { phase: string; kind?: string }[] = [];
  const coldDirect: number[] = [], coldMcp: number[] = [], warmDirect: number[] = [], warmMcp: number[] = [];
  const sizes: Record<string, { directResult: number; mcpText: number; mcpResponse: number }> = {};
  let discoveryBytes: number | null = null;
  async function compare(request: ReadRequest, direct: ReturnType<typeof service>, client: Client, phase: string,
    directTimes: number[], mcpTimes: number[]) {
    try {
      let start = performance.now();
      const directResult = await direct.query(request);
      directTimes.push(performance.now() - start);
      start = performance.now();
      const response = await client.callTool({ name: request.kind, arguments: args(request) });
      mcpTimes.push(performance.now() - start);
      const content = response.content as { type: string; text?: string }[];
      const text = content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined;
      if (!text || response.isError) throw new Error('invalid response');
      const parsed = ReadResultSchema.parse(JSON.parse(text));
      if (parsed.status !== 'OK' || !isDeepStrictEqual(parsed, directResult)) throw new Error('result mismatch');
      sizes[request.kind] = { directResult: bytes(directResult), mcpText: Buffer.byteLength(text, 'utf8'), mcpResponse: bytes(response) };
    } catch { failures.push({ phase, kind: request.kind }); }
  }
  // Cold measures first query after fresh service construction and MCP connection.
  // Connection and discovery costs are measured separately from query latency.
  const connectionTimes: number[] = [], discoveryTimes: number[] = [];
  for (let i = 0; i < COLD_REPEATS; i++) {
    let pair: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      const direct = service();
      const start = performance.now();
      pair = await connect();
      connectionTimes.push(performance.now() - start);
      const discoveryStart = performance.now();
      const discovery = await pair.client.listTools();
      discoveryTimes.push(performance.now() - discoveryStart);
      discoveryBytes = bytes(discovery);
      if (discovery.tools.length !== requests.length) throw new Error('discovery mismatch');
      await compare(requests[i % requests.length]!, direct, pair.client, 'cold', coldDirect, coldMcp);
    } catch { failures.push({ phase: 'cold setup' }); }
    finally { if (pair) await pair.close().catch(() => { failures.push({ phase: 'cold close' }); }); }
  }
  const direct = service();
  let pair: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    pair = await connect();
    const discovery = await pair.client.listTools();
    discoveryBytes = bytes(discovery);
    if (discovery.tools.length !== requests.length) throw new Error('discovery mismatch');
    // Prime every request before collecting warm samples.
    for (const request of requests) await compare(request, direct, pair.client, 'warmup', [], []);
    for (let i = 0; i < WARM_REPEATS; i++) {
      for (const request of requests) await compare(request, direct, pair.client, 'warm', warmDirect, warmMcp);
    }
  } catch { failures.push({ phase: 'warm setup' }); }
  finally { if (pair) await pair.close().catch(() => { failures.push({ phase: 'warm close' }); }); }
  console.log(JSON.stringify({
    benchmark: 'R64 synthetic in-memory read-only MCP', repeats: { cold: COLD_REPEATS, warmPerKind: WARM_REPEATS },
    cold: { direct: percentiles(coldDirect), mcp: percentiles(coldMcp), connection: percentiles(connectionTimes), discovery: percentiles(discoveryTimes) },
    warm: { direct: percentiles(warmDirect), mcp: percentiles(warmMcp) }, discoveryBytes, sizes,
    rssBytes: process.memoryUsage().rss, peakRssKiB: process.resourceUsage().maxRSS,
    tokenizer: 'unavailable; no token count measured', failures,
  }, null, 2));
  if (failures.length) process.exitCode = 1;
}
main().finally(() => authority.close()).catch(() => { console.error('Synthetic benchmark failed'); process.exitCode = 1; });
