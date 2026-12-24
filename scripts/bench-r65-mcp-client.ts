import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { READ_SCHEMA_VERSION, ReadResultSchema, type ReadBinding, type ReadIdentity, type ReadRequest } from '../src/server/mcp/read-contract.ts';
import { createReadQueryService } from '../src/server/mcp/read-service.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';

// Synthetic only: no ordinary config, credentials, repository or native host.
const binding: ReadBinding = { workspaceId: 'bench-workspace', serviceId: 'bench-service',
  runtimeVersion: 'bench-1', schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'bench-generation' };
const identity: ReadIdentity = { binding, actorId: 'bench-actor', projectIds: ['bench-project'], jobIds: ['bench-job'],
  capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'] };
const project = { projectId: 'bench-project', name: 'Synthetic project', publicationTitle: 'Synthetic issue',
  createdAt: '2026-12-24T00:00:00.000Z', isSampleData: true, fileCount: 2, issuePlanCount: 1 };
const source = { async read() { return { binding, actorId: identity.actorId, revision: 'bench-revision',
  projects: [project], jobs: [{ jobId: 'bench-job', projectId: project.projectId,
    ownerActorId: identity.actorId, state: 'UNKNOWN_AFTER_DISPATCH' as const }] }; } };
const requests: ReadRequest[] = [{ kind: 'system_status' }, { kind: 'list_projects' },
  { kind: 'get_project_overview', projectId: 'bench-project' }, { kind: 'get_job_status', jobId: 'bench-job' }];
const args = (r: ReadRequest) => r.kind === 'get_project_overview' ? { projectId: r.projectId }
  : r.kind === 'get_job_status' ? { jobId: r.jobId } : {};
const stats = (a: number[]) => {
  const sorted = [...a].sort((x, y) => x - y);
  const p = (n: number) => sorted[Math.max(0, Math.ceil(sorted.length * n) - 1)] ?? null;
  return { samples: a.length, p50Ms: p(.5), p95Ms: p(.95) };
};
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

async function main() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw65-b-')));
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue(identity, 60_000);
  const secret = randomBytes(32).toString('base64url');
  const socketPath = path.join(root, 's');
  const host = await listenReadIpc({ socketPath, binding, authority, source,
    resolveSession: id => id === 'bench-session' ? { secret, readCredential: credential } : null });
  const direct = createReadQueryService({ binding, channel: authority.channel(credential), source });
  const config = { socketPath, binding, sessionId: 'bench-session', secret };
  const cold: number[] = [], discovery: number[] = [], warmDirect: number[] = [], warmMcp: number[] = [];
  const sizes: Record<string, unknown> = {};
  let discoveryBytes = 0, childRssKiB: number | null = null, reconnects = 0;
  async function connect() {
    const client = new Client({ name: 'r65-benchmark', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ['--import', 'tsx', path.resolve('scripts/r65-read-ipc-bridge.ts')],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', FW_READ_IPC_CONFIG: JSON.stringify(config) }, stderr: 'pipe' });
    try { await client.connect(transport, { timeout: 6000 }); }
    catch (e) { await client.close().catch(() => {}); throw e; }
    return { client, transport };
  }
  let pair: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      pair = await connect(); cold.push(performance.now() - start);
      const t = performance.now();
      const list = await pair.client.listTools(undefined, { timeout: 6000 });
      discovery.push(performance.now() - t); discoveryBytes = bytes(list);
      if (list.tools.length !== 4) throw new Error('Discovery mismatch');
      if (pair.transport.pid) {
        try { childRssKiB = Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pair.transport.pid)], { encoding: 'utf8' }).trim()); }
        catch { childRssKiB = null; }
      }
      await pair.client.close(); pair = undefined; reconnects++;
    }
    pair = await connect();
    for (const r of requests) await pair.client.callTool({ name: r.kind, arguments: args(r) }, undefined, { timeout: 6000 });
    for (let i = 0; i < 100; i++) for (const r of requests) {
      let t = performance.now(); const d = await direct.query(r); warmDirect.push(performance.now() - t);
      t = performance.now(); const response = await pair.client.callTool({ name: r.kind, arguments: args(r) }, undefined, { timeout: 6000 });
      warmMcp.push(performance.now() - t);
      const text = (response.content as { text?: string }[])[0]?.text;
      const parsed = ReadResultSchema.parse(JSON.parse(text ?? ''));
      if (d.status !== 'OK' || parsed.status !== 'OK' || d.kind !== parsed.kind || JSON.stringify(d.data) !== JSON.stringify(parsed.data)) {
        throw new Error('Result mismatch');
      }
      sizes[r.kind] = { directBytes: bytes(d), compatibilityTextBytes: Buffer.byteLength(text!, 'utf8'),
        structuredBytes: bytes(response.structuredContent), toolResultBytes: bytes(response) };
    }
    console.log(JSON.stringify({ benchmark: 'R65 synthetic process boundary', coldConnections: stats(cold),
      discovery: stats(discovery), discoveryBytes, warmDirect: stats(warmDirect), warmMcp: stats(warmMcp),
      callsPerPath: 400, reconnects, sizes, parentRssBytes: process.memoryUsage().rss,
      parentPeakRssKiB: process.resourceUsage().maxRSS, childRssKiB,
      tokenizer: 'unavailable; no token estimate', failures: 0 }, null, 2));
  } finally {
    await pair?.client.close().catch(() => {});
    await host.close(); authority.close(); rmSync(root, { recursive: true, force: true });
  }
}
main().catch(() => { console.error('Synthetic R65 benchmark failed'); process.exitCode = 1; });
