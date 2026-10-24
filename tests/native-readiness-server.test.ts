import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { projectRepository } from '../src/server/repository.ts';
import { createAppServer } from '../server.ts';

const SECRET = 'g1-native-readiness-test-secret-0123456789';
async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}
async function stop(server: Server) { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-native-readiness-'));
  const artifacts = new LocalArtifactStore(path.join(directory, 'artifacts'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(directory, 'jobs'));
  const project = projectRepository.createProject({ name: 'G1 readiness', publicationTitle: 'Synthetic only' });
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const ingested = await projectRepository.ingestBuffer(project.projectId, 'synthetic.idml', bytes, false);
  const source = await artifacts.putSource({ projectId: project.projectId, bytes, validationStatus: 'structural' });
  const plan = projectRepository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const app = await createAppServer({ artifactStore: artifacts, jobStore: jobs, pairingSecret: SECRET, materializationWorkspace: path.join(directory, 'materialized') });
  const target = await listen(app);
  return { directory, artifacts, jobs, project, source, file: ingested.file, plan, ...target };
}
async function pair(baseUrl: string) {
  const response = await fetch(`${baseUrl}/api/local-identity/pair`, { method: 'POST', headers: { Origin: baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify({ pairingSecret: SECRET }) });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0]!;
}
function request(f: Awaited<ReturnType<typeof fixture>>) {
  return { projectId: f.project.projectId, fileId: f.file.fileId, sourceArtifactId: f.source.artifactId,
    issuePlanId: f.plan.planId, expectedIssuePlanVersion: f.plan.version, idempotencyKey: 'readiness-once' };
}

test('native readiness route refuses unpaired and cross-origin requests before creating jobs', async () => {
  const f = await fixture();
  try {
    const body = request(f);
    const unpaired = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(unpaired.status, 401);
    const wrongOrigin = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: 'http://evil.example', Cookie: await pair(f.baseUrl), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(wrongOrigin.status, 403);
    assert.deepEqual(await f.jobs.list(), []);
  } finally { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); }
});

test('synthetic readiness binds the child receipt to current project identity and idempotently prevents replay', async () => {
  const f = await fixture();
  try {
    const cookie = await pair(f.baseUrl);
    const body = request(f);
    const send = () => fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const first = await send();
    const result = await first.json() as { status: string; nativeInspectionAvailable: boolean; nativeMutationEnabled: boolean; job: { state: string; workerSession?: { hostContacted: false; phase: string } } };
    assert.equal(first.status, 201, JSON.stringify(result));
    assert.equal(result.status, 'synthetic-readiness-dispatched');
    assert.equal(result.nativeInspectionAvailable, false);
    assert.equal(result.nativeMutationEnabled, false);
    assert.equal(result.job.state, 'succeeded');
    assert.equal(result.job.workerSession?.hostContacted, false);
    assert.equal(result.job.workerSession?.phase, 'worker-exited');
    const retry = await send();
    assert.equal(retry.status, 200);
    assert.equal((await f.jobs.list()).filter((job) => job.idempotencyKey === body.idempotencyKey).length, 1);
    assert.equal((await f.artifacts.list()).filter((artifact) => artifact.kind === 'derivative').length, 1);
  } finally { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); }
});

test('client paths or forged evidence are rejected without dispatch', async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: await pair(f.baseUrl), 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request(f), absolutePath: '/etc/passwd', trustedEvidence: { verified: true } }) });
    assert.equal(response.status, 409);
    const body = await response.json() as { error: string };
    assert.equal(body.error, 'NATIVE_READINESS_REFUSED');
    assert.equal(JSON.stringify(body).includes('/etc/passwd'), false);
    assert.deepEqual(await f.jobs.list(), []);
    assert.equal((await f.artifacts.list()).filter((artifact) => artifact.kind === 'derivative').length, 0);
  } finally { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); }
});
