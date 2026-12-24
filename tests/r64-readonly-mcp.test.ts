import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  READ_MAX_BYTES, READ_SCHEMA_VERSION, ReadResultSchema,
  type ReadBinding, type ReadIdentity, type ReadSnapshot,
} from '../src/server/mcp/read-contract.ts';
import { createReadQueryService } from '../src/server/mcp/read-service.ts';
import { createReadOnlyMcpServer } from '../src/server/mcp/read-adapter.ts';

const binding: ReadBinding = {
  workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
  schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1',
};
const identity: ReadIdentity = {
  binding, actorId: 'actor-1',
  capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
  projectIds: ['project-1'], jobIds: ['job-1'],
};
const project = {
  projectId: 'project-1', name: 'Synthetic', publicationTitle: 'Synthetic issue',
  createdAt: '2026-12-24T00:00:00.000Z', isSampleData: true, fileCount: 1, issuePlanCount: 2,
};
const job = { jobId: 'job-1', projectId: 'project-1', ownerActorId: 'actor-1', state: 'UNKNOWN_AFTER_DISPATCH' as const };
const snapshot: ReadSnapshot = { binding, actorId: identity.actorId, revision: 'rev-1', projects: [project], jobs: [job] };
const now = () => new Date('2026-12-24T00:00:00.000Z');

function fixture() {
  let currentIdentity: ReadIdentity | null = structuredClone(identity);
  let currentSnapshot: ReadSnapshot | null = structuredClone(snapshot);
  let reads = 0;
  const client = createReadQueryService({
    binding, now,
    channel: { resolveIdentity: async () => currentIdentity },
    source: { read: async () => { reads++; return currentSnapshot; } },
  });
  return {
    client, reads: () => reads,
    identity: (value: ReadIdentity | null) => { currentIdentity = value; },
    snapshot: (value: ReadSnapshot | null) => { currentSnapshot = value; },
  };
}

async function code(client: ReturnType<typeof fixture>['client'], request: unknown) {
  const result = ReadResultSchema.parse(await client.query(request));
  assert.equal(result.status, 'ERROR');
  if (result.status !== 'ERROR') throw new Error('expected error');
  assert.deepEqual(Object.keys(result.error).sort(), ['code', 'retryable']);
  assert.equal('workspaceId' in result, false);
  return result.error.code;
}

test('strict requests and trusted identity gate reads before source access', async () => {
  const f = fixture();
  assert.equal(await code(f.client, { kind: 'list_projects', actorId: 'actor-2' }), 'INVALID_INPUT');
  assert.equal(await code(f.client, { kind: 'get_project_overview', projectId: '../private' }), 'INVALID_INPUT');
  f.identity(null);
  assert.equal(await code(f.client, { kind: 'system_status' }), 'UNAUTHENTICATED');
  f.identity({ ...identity, capabilities: ['system_status'] });
  assert.equal(await code(f.client, { kind: 'list_projects' }), 'FORBIDDEN');
  f.identity({ ...identity, binding: { ...binding, workspaceId: 'other' } });
  assert.equal(await code(f.client, { kind: 'system_status' }), 'IDENTITY_MISMATCH');
  assert.equal(f.reads(), 0);
});

test('snapshot binding, actor, scope, ownership and missing jobs fail closed', async () => {
  const f = fixture();
  assert.equal(await code(f.client, { kind: 'get_project_overview', projectId: 'other' }), 'FORBIDDEN');
  assert.equal(await code(f.client, { kind: 'get_job_status', jobId: 'other' }), 'FORBIDDEN');
  f.snapshot({ ...snapshot, binding: { ...binding, authorityGeneration: 'other' } });
  assert.equal(await code(f.client, { kind: 'system_status' }), 'IDENTITY_MISMATCH');
  f.snapshot({ ...snapshot, actorId: 'actor-2' });
  assert.equal(await code(f.client, { kind: 'system_status' }), 'IDENTITY_MISMATCH');
  f.snapshot({ ...snapshot, jobs: [{ ...job, ownerActorId: 'actor-2' }] });
  assert.equal(await code(f.client, { kind: 'get_job_status', jobId: 'job-1' }), 'FORBIDDEN');
  f.snapshot({ ...snapshot, jobs: [] });
  assert.equal(await code(f.client, { kind: 'get_job_status', jobId: 'job-1' }), 'UNAVAILABLE');
  f.snapshot(null);
  assert.equal(await code(f.client, { kind: 'system_status' }), 'UNAVAILABLE');
});

test('projections retain unknown dispatch, reject extra fields and never truncate oversized results', async () => {
  const f = fixture();
  const result = ReadResultSchema.parse(await f.client.query({ kind: 'get_job_status', jobId: 'job-1' }));
  assert.equal(result.status, 'OK');
  if (result.status === 'OK' && result.kind === 'get_job_status') {
    assert.deepEqual(result.data, { jobId: 'job-1', state: 'UNKNOWN_AFTER_DISPATCH' });
  } else assert.fail('expected job result');
  f.snapshot({ ...snapshot, projects: [{ ...project, secret: 'private' } as typeof project] });
  assert.equal(await code(f.client, { kind: 'get_project_overview', projectId: 'project-1' }), 'INVALID_PROJECTION');
  const projects = Array.from({ length: 101 }, (_, i) => ({ ...project, projectId: 'p' + i }));
  f.identity({ ...identity, projectIds: projects.map(p => p.projectId) });
  f.snapshot({ ...snapshot, projects });
  assert.equal(await code(f.client, { kind: 'list_projects' }), 'RESULT_TOO_LARGE');
});

test('SDK discovers only read tools, carries strict bounded results, handles concurrent calls and reconnect', async () => {
  const f = fixture();
  async function connect() {
    const server = createReadOnlyMcpServer(f.client);
    const client = new Client({ name: 'synthetic-test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    return { server, client };
  }
  const pair = await connect();
  try {
    const tools = await pair.client.listTools();
    assert.deepEqual(tools.tools.map(t => t.name).sort(), [
      'get_job_status', 'get_project_overview', 'list_projects', 'system_status',
    ]);
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      pair.client.callTool({ name: 'get_project_overview', arguments: { projectId: 'project-1' } })));
    for (const response of results) {
      const content = response.content as Array<{ type: string; text?: string }>;
      assert.equal(content.length, 1);
      const text = content[0]?.text ?? '';
      assert.ok(Buffer.byteLength(text) <= READ_MAX_BYTES);
      const parsed = ReadResultSchema.parse(JSON.parse(text));
      assert.equal(parsed.status, 'OK');
      assert.equal(text.includes('ownerActorId'), false);
    }
    const injected = await pair.client.callTool({ name: 'list_projects', arguments: { actorId: 'actor-2' } });
    assert.equal(injected.isError, true);
  } finally {
    await pair.client.close();
    await pair.server.close();
  }
  f.identity(null);
  const restarted = await connect();
  try {
    const response = await restarted.client.callTool({ name: 'system_status', arguments: {} });
    const content = response.content as Array<{ text?: string }>;
    const result = ReadResultSchema.parse(JSON.parse(content[0]?.text ?? ''));
    assert.equal(result.status, 'ERROR');
    if (result.status === 'ERROR') assert.equal(result.error.code, 'UNAUTHENTICATED');
  } finally {
    await restarted.client.close();
    await restarted.server.close();
  }
});
