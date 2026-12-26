import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createRepositoryReadSnapshotSource } from '../src/server/mcp/read-repository-projection.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_SCHEMA_VERSION, ReadResultSchema, type ReadBinding } from '../src/server/mcp/read-contract.ts';

const binding: ReadBinding = { workspaceId: 'workspace-1', serviceId: 'service-1',
  runtimeVersion: 'runtime-1', schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1' };

function tree(root: string) {
  const entries: unknown[] = [];
  function visit(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = lstatSync(file);
      entries.push({ path: path.relative(root, file), mode: stat.mode, mtimeMs: stat.mtimeMs,
        hash: stat.isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : null });
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(root);
  return entries;
}

test('R65 real bridge reads initialized repository without opening editorial material or changing storage', { timeout: 25000 }, async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw-r65-repo-')));
  const repository = await createLeasedTestProjectRepository(root);
  const authority = createReadSessionAuthority({ binding });
  let host: Awaited<ReturnType<typeof listenReadIpc>> | undefined;
  const client = new Client({ name: 'r65-repository-test', version: '1.0.0' });
  try {
    await repository.ensureInitialized();
    const visible = repository.createProject({ name: 'Synthetic visible', publicationTitle: 'Visible issue' });
    const hidden = repository.createProject({ name: 'Synthetic hidden', publicationTitle: 'Hidden issue' });
    const ingested = await repository.ingestBuffer(visible.projectId, 'synthetic.docx', await buildSyntheticDocxBuffer('plain-article'), true);
    assert.ok(ingested.article, 'fixture must contain a parsed editorial article');
    let editorialReads = 0;
    repository.getWorkspaceSnapshot = () => { editorialReads++; throw new Error('Editorial snapshot forbidden'); };
    repository.getFileBuffer = () => { editorialReads++; throw new Error('Source bytes forbidden'); };
    const source = createRepositoryReadSnapshotSource({ repository, binding,
      readJob: async (_identity, jobId) => ({ jobId, projectId: visible.projectId, ownerActorId: 'actor-1', state: 'SUCCEEDED' }),
    });
    const readCredential = authority.issue({ binding, actorId: 'actor-1',
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
      projectIds: [visible.projectId], jobIds: ['job-1'] }, 60_000);
    const secret = randomBytes(32).toString('base64url');
    const socketPath = path.join(root, 'read.sock');
    host = await listenReadIpc({ socketPath, binding, authority, source,
      resolveSession: id => id === 'session-1' ? { secret, readCredential } : null });
    const before = tree(path.join(root, 'projects-v1'));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--experimental-strip-types', path.resolve('scripts/r65-read-ipc-bridge.ts')],
      env: { ...process.env, FW_READ_IPC_CONFIG: JSON.stringify({ socketPath, binding, sessionId: 'session-1', secret }) } as Record<string, string>,
      stderr: 'pipe' }), { timeout: 5000 });
    for (const [name, args, expected] of [
      ['system_status', {}, 'OK'], ['list_projects', {}, 'OK'],
      ['get_project_overview', { projectId: visible.projectId }, 'OK'],
      ['get_job_status', { jobId: 'job-1' }, 'OK'],
      ['get_project_overview', { projectId: hidden.projectId }, 'ERROR'],
    ] as const) {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 6000 });
      const text = (response.content as Array<{ text?: string }>)[0]?.text;
      const result = ReadResultSchema.parse(JSON.parse(text ?? ''));
      assert.equal(result.status, expected);
      const serialized = JSON.stringify(response);
      for (const forbidden of ['İstanbul kıyısında yeni eşikler', 'Kıyı belleği', 'Synthetic hidden', hidden.projectId, 'synthetic.docx']) {
        assert.equal(serialized.includes(forbidden), false, 'must not disclose ' + forbidden);
      }
    }
    assert.equal(editorialReads, 0);
    assert.deepEqual(tree(path.join(root, 'projects-v1')), before);
  } finally {
    await client.close().catch(() => {});
    await host?.close();
    authority.close();
    await releaseLeasedTestProjectRepository(repository);
    rmSync(root, { recursive: true, force: true });
  }
});

test('R65 real bridge refuses uninitialized repository without creating it', { timeout: 15000 }, async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw-r65-empty-')));
  const dataRoot = path.join(root, 'missing');
  const repository = new ProjectRepository(dataRoot);
  const authority = createReadSessionAuthority({ binding });
  let host: Awaited<ReturnType<typeof listenReadIpc>> | undefined;
  const client = new Client({ name: 'r65-empty-repository-test', version: '1.0.0' });
  try {
    const source = createRepositoryReadSnapshotSource({ repository, binding });
    const readCredential = authority.issue({ binding, actorId: 'actor-1', capabilities: ['system_status'],
      projectIds: [], jobIds: [] }, 60_000);
    const secret = randomBytes(32).toString('base64url');
    const socketPath = path.join(root, 'read.sock');
    host = await listenReadIpc({ socketPath, binding, authority, source,
      resolveSession: id => id === 'session-1' ? { secret, readCredential } : null });
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--experimental-strip-types', path.resolve('scripts/r65-read-ipc-bridge.ts')],
      env: { ...process.env, FW_READ_IPC_CONFIG: JSON.stringify({ socketPath, binding, sessionId: 'session-1', secret }) } as Record<string, string>,
      stderr: 'pipe' }), { timeout: 5000 });
    const response = await client.callTool({ name: 'system_status', arguments: {} }, undefined, { timeout: 6000 });
    const text = (response.content as Array<{ text?: string }>)[0]?.text;
    const result = ReadResultSchema.parse(JSON.parse(text ?? ''));
    assert.equal(result.status, 'ERROR');
    assert.equal(repository.isInitialized, false);
    assert.equal(existsSync(dataRoot), false);
  } finally {
    await client.close().catch(() => {});
    await host?.close();
    authority.close();
    rmSync(root, { recursive: true, force: true });
  }
});
