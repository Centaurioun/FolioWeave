import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, lstatSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createReadOnlyMcpHostSession } from '../src/server/mcp/read-host.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { createRepositoryReadSnapshotSource } from '../src/server/mcp/read-repository-projection.ts';
import {
  READ_SCHEMA_VERSION, ReadResultSchema, type ReadBinding, type ReadIdentity, type ReadSnapshotSource,
} from '../src/server/mcp/read-contract.ts';

function tree(root: string): unknown[] {
  const entries: unknown[] = [];
  function visit(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = lstatSync(file);
      entries.push({
        path: path.relative(root, file), mode: stat.mode, mtimeMs: stat.mtimeMs,
        hash: stat.isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : null,
      });
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(root);
  return entries;
}

test('host sessions isolate concurrent project scopes and revoke a pending read without writes', { timeout: 10000 }, async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fw-r64-host-'));
  const binding: ReadBinding = {
    workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
    schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1',
  };
  const authority = createReadSessionAuthority({ binding });
  const cleanups: Array<() => Promise<void>> = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let repository: ProjectRepository | undefined;
  try {
    repository = await createLeasedTestProjectRepository(temp);
    await repository.ensureInitialized();
    const a = await repository.createProject({ name: 'Synthetic Alice private', publicationTitle: 'Alice issue' });
    const b = await repository.createProject({ name: 'Synthetic Bob private', publicationTitle: 'Bob issue' });
    const projection = createRepositoryReadSnapshotSource({ repository, binding });
    const arrivals: string[] = [];
    let bothStarted!: () => void;
    const started = new Promise<void>(resolve => { bothStarted = resolve; });
    const source: ReadSnapshotSource = {
      read: async (identity, request) => {
        arrivals.push(identity.actorId);
        if (arrivals.length === 2) bothStarted();
        await gate;
        return projection.read(identity, request);
      },
    };
    function identity(actorId: string, projectId: string): ReadIdentity {
      return { binding, actorId, capabilities: ['get_project_overview'], projectIds: [projectId], jobIds: [] };
    }
    const alice = authority.issue(identity('alice', a.projectId), 60_000);
    const bob = authority.issue(identity('bob', b.projectId), 60_000);
    async function connect(credential: string) {
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
      const host = await createReadOnlyMcpHostSession({ authority, credential, source, binding, transport: serverTransport });
      cleanups.push(() => host.close());
      const client = new Client({ name: 'synthetic-host-test', version: '1.0.0' });
      await client.connect(clientTransport);
      cleanups.push(() => client.close());
      return client;
    }
    const aliceClient = await connect(alice);
    const bobClient = await connect(bob);
    const before = tree(temp);
    const aCall = aliceClient.callTool({ name: 'get_project_overview', arguments: { projectId: a.projectId } });
    const bCall = bobClient.callTool({ name: 'get_project_overview', arguments: { projectId: b.projectId } });
    await started;
    assert.deepEqual(arrivals.sort(), ['alice', 'bob']);
    authority.revoke(alice);
    release();
    const [aResult, bResult] = await Promise.all([aCall, bCall]);
    function decode(response: typeof aResult) {
      const text = (response.content as Array<{ text?: string }>)[0]?.text;
      return ReadResultSchema.parse(JSON.parse(text ?? ''));
    }
    const denied = decode(aResult);
    assert.equal(aResult.isError, true);
    assert.equal(denied.status, 'ERROR');
    if (denied.status === 'ERROR') assert.ok(['UNAUTHENTICATED', 'IDENTITY_MISMATCH'].includes(denied.error.code));
    assert.equal(JSON.stringify(aResult).includes(a.name), false);
    const allowed = decode(bResult);
    assert.equal(allowed.status, 'OK');
    if (allowed.status === 'OK' && allowed.kind === 'get_project_overview') {
      assert.equal(allowed.data.projectId, b.projectId);
      assert.equal(allowed.data.name, b.name);
    } else assert.fail('expected scoped overview');
    assert.equal(JSON.stringify(bResult).includes(a.name), false);
    const cross = await bobClient.callTool({ name: 'get_project_overview', arguments: { projectId: a.projectId } });
    assert.equal(cross.isError, true);
    const crossResult = decode(cross);
    assert.equal(crossResult.status, 'ERROR');
    if (crossResult.status === 'ERROR') assert.equal(crossResult.error.code, 'FORBIDDEN');
    assert.equal(JSON.stringify(cross).includes(a.name), false);
    assert.deepEqual(tree(temp), before);
  } finally {
    release();
    for (const cleanup of cleanups.reverse()) await cleanup();
    authority.close();
    if (repository) await releaseLeasedTestProjectRepository(repository);
    rmSync(temp, { recursive: true, force: true });
  }
});

test('disconnect aborts a cooperative pending host read', { timeout: 5000 }, async () => {
  const binding: ReadBinding = {
    workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
    schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1',
  };
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({
    binding, actorId: 'alice', capabilities: ['system_status'], projectIds: [], jobIds: [],
  }, 60_000);
  let markStarted!: (signal: AbortSignal | undefined) => void;
  const started = new Promise<AbortSignal | undefined>(resolve => { markStarted = resolve; });
  let release!: () => void;
  const source: ReadSnapshotSource = {
    read: async (_identity, _request, signal?: AbortSignal) => {
      markStarted(signal);
      await new Promise<void>(resolve => {
        release = resolve;
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return null;
    },
  };
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const host = await createReadOnlyMcpHostSession({ authority, credential, source, binding, transport: serverTransport });
  const client = new Client({ name: 'cancel-test', version: '1.0.0' });
  try {
    await client.connect(clientTransport);
    const pending = client.callTool({ name: 'system_status', arguments: {} });
    const rejected = assert.rejects(pending);
    const signal = await started;
    assert.ok(signal, 'source must receive the SDK request signal');
    assert.equal(signal.aborted, false);
    await client.close();
    await rejected;
    assert.equal(signal.aborted, true);
  } finally {
    release?.();
    await client.close();
    await host.close();
    authority.close();
  }
});
