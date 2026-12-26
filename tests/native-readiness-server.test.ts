import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createAppServer } from '../server.ts';

const SECRET = 'g1-native-readiness-test-secret-0123456789';
async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, tokenHeader: { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) } };
}
async function stop(server: Server) { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
async function fixture(options: { now?: () => number; readinessSnapshotLookup?: (repository: ProjectRepository, projectId: string) => ReturnType<ProjectRepository['getWorkspaceSnapshot']> } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-native-readiness-'));
  const dataRoot = path.join(directory, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(directory, 'artifacts'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(directory, 'jobs'), options.now ? { now: options.now } : {});
  const project = await repository.createProject({ name: 'G1 readiness', publicationTitle: 'Synthetic only' });
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const ingested = await repository.ingestBuffer(project.projectId, 'synthetic.idml', bytes, false);
  const source = await artifacts.putSource({ projectId: project.projectId, bytes, validationStatus: 'structural' });
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const app = await createAppServer({ projectRepository: repository, artifactStore: artifacts, jobStore: jobs, pairingSecret: SECRET, materializationWorkspace: path.join(directory, 'materialized'), dataRoot, ...(options.now ? { now: options.now } : {}), ...(options.readinessSnapshotLookup ? { readinessSnapshotLookup: (projectId) => options.readinessSnapshotLookup!(repository, projectId) } : {}) });
  const target = await listen(app);
  return { directory, repository, artifacts, jobs, project, source, file: ingested.file, plan, ...target };
}
async function cleanup(f: Awaited<ReturnType<typeof fixture>>) {
  await stop(f.server);
  await releaseLeasedTestProjectRepository(f.repository);
  await rm(f.directory, { recursive: true, force: true });
}
async function pair(f: Awaited<ReturnType<typeof fixture>>) {
  const response = await fetch(`${f.baseUrl}/api/local-identity/pair`, { method: 'POST', headers: { Origin: f.baseUrl, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify({ pairingSecret: SECRET }) });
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
    const unpaired = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify(body) });
    assert.equal(unpaired.status, 401);
    const wrongOrigin = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: 'http://evil.example', Cookie: await pair(f), 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify(body) });
    assert.equal(wrongOrigin.status, 403);
    assert.deepEqual(await f.jobs.list(), []);
  } finally { await cleanup(f); }
});

test('synthetic readiness binds the child receipt to current project identity and idempotently prevents replay', async () => {
  const f = await fixture();
  try {
    const cookie = await pair(f);
    const body = request(f);
    const send = () => fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: cookie, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify(body) });
    const first = await send();
    const result = await first.json() as { status: string; nativeInspectionAvailable: boolean; nativeMutationEnabled: boolean; job: { jobId: string; state: string; workerSession?: { hostContacted: false; phase: string } }; syntheticPilotEvidence?: Record<string, any> };
    assert.equal(first.status, 201, JSON.stringify(result));
    assert.equal(result.status, 'synthetic-readiness-dispatched');
    assert.equal(result.nativeInspectionAvailable, false);
    assert.equal(result.nativeMutationEnabled, false);
    assert.equal(result.job.state, 'succeeded');
    assert.equal(result.job.workerSession?.hostContacted, false);
    assert.equal(result.job.workerSession?.phase, 'worker-exited');
    assert.equal(result.syntheticPilotEvidence?.classification, 'synthetic-structural-idml-not-native-validated');
    assert.equal(result.syntheticPilotEvidence?.readinessJobId, result.job.jobId);
    assert.equal(result.syntheticPilotEvidence?.materialization?.sha256, result.syntheticPilotEvidence?.derivative?.sha256);
    assert.equal(result.syntheticPilotEvidence?.materialization?.linkCount, 1);
    assert.equal(result.syntheticPilotEvidence?.worker?.hostContacted, false);
    assert.equal(result.syntheticPilotEvidence?.worker?.phase, 'worker-exited');
    const retry = await send();
    assert.equal(retry.status, 200);
    assert.equal((await f.jobs.list()).filter((job) => job.idempotencyKey === body.idempotencyKey).length, 1);
    assert.equal((await f.artifacts.list()).filter((artifact) => artifact.kind === 'derivative').length, 1);
  } finally { await cleanup(f); }
});

test('client paths or forged evidence are rejected without dispatch', async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: await pair(f), 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify({ ...request(f), absolutePath: '/etc/passwd', trustedEvidence: { verified: true } }) });
    assert.equal(response.status, 409);
    const body = await response.json() as { error: string };
    assert.equal(body.error, 'NATIVE_READINESS_REFUSED');
    assert.equal(JSON.stringify(body).includes('/etc/passwd'), false);
    assert.deepEqual(await f.jobs.list(), []);
    assert.equal((await f.artifacts.list()).filter((artifact) => artifact.kind === 'derivative').length, 0);
  } finally { await cleanup(f); }
});

test('catalog revalidation failure after running marks the readiness job failed without worker dispatch', async () => {
  let lookupCount = 0;
  const f = await fixture({ readinessSnapshotLookup: (repository, projectId) => {
    const originalLookup = repository.getWorkspaceSnapshot.bind(repository);
    lookupCount += 1;
    return lookupCount >= 3 ? null : originalLookup(projectId);
  } });
  try {
    const cookie = await pair(f);
    const send = () => fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: cookie, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify(request(f)) });
    const response = await send();
    assert.equal(response.status, 409);
    const readinessJob = (await f.jobs.list()).find(job => job.idempotencyKey === 'readiness-once');
    assert.ok(readinessJob);
    assert.equal(readinessJob.state, 'failed');
    assert.equal(readinessJob.failureCode, 'worker-not-dispatched');
    assert.equal(readinessJob.workerSession, undefined, 'no worker lifecycle or termination evidence exists before dispatch');
    assert.equal(lookupCount, 3, 'failure must be injected at the final pre-dispatch catalog resolution');
    assert.equal((await readdir(path.join(f.directory, 'materialized')).catch(() => [] as string[])).length, 0, 'worker lock/materialization directory must not be created before revalidation');
    const derivativeJob = (await f.jobs.list()).find(job => job.idempotencyKey.startsWith('readiness-derivative:'));
    assert.equal(derivativeJob?.state, 'succeeded', 'completed derivative lineage remains intact');
    assert.equal(derivativeJob?.resultArtifactIds?.length, 1);
    const derivative = await f.artifacts.get(derivativeJob!.resultArtifactIds![0]!);
    assert.equal(derivative?.kind, 'derivative');
    assert.equal(derivative?.sourceArtifactId, f.source.artifactId);
    assert.equal(derivative?.jobId, derivativeJob?.jobId);
    const replay = await send();
    assert.equal(replay.status, 409, 'same idempotency key refuses a retry of the failed job');
    assert.equal((await f.jobs.list()).filter(job => job.idempotencyKey === 'readiness-once').length, 1);
    assert.equal((await readdir(path.join(f.directory, 'materialized')).catch(() => [] as string[])).length, 0);
  } finally {
    await cleanup(f);
  }
});

test('failure to persist the pre-dispatch failed state is never reported as a terminal job', async () => {
  const f = await fixture();
  const originalRecordMaterialization = f.artifacts.recordMaterialization.bind(f.artifacts);
  const originalTransition = f.jobs.transition.bind(f.jobs);
  f.artifacts.recordMaterialization = async () => { throw new Error('SIMULATED_MATERIALIZATION_MANIFEST_FAILURE'); };
  f.jobs.transition = (jobId, state, details) => state === 'failed'
    ? Promise.reject(new Error('SIMULATED_JOB_JOURNAL_FAILURE'))
    : originalTransition(jobId, state, details);
  try {
    const response = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: await pair(f), 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify(request(f)) });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'NATIVE_READINESS_REFUSED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    const readinessJob = (await f.jobs.list()).find(job => job.idempotencyKey === 'readiness-once');
    assert.equal(readinessJob?.state, 'running', 'the route must not claim a failed terminal transition that did not persist');
    assert.equal(readinessJob?.workerSession, undefined);
    const recovered = new NativeJobStore(path.join(f.directory, 'jobs'));
    await recovered.load();
    assert.equal((await recovered.recover())[0]?.state, 'reconciliation-required', 'startup reconciliation resolves the interrupted durable running record without retry');
  } finally {
    f.artifacts.recordMaterialization = originalRecordMaterialization;
    f.jobs.transition = originalTransition;
    await cleanup(f);
  }
});

test('dispatched route timeout persists unknown outcome and reconciliation without host termination claims', async () => {
  const base = Date.parse('2026-10-24T00:00:00.000Z');
  let nowCalls = 0;
  const now = () => {
    nowCalls += 1;
    return nowCalls >= 18 ? base + 20_000 : base + nowCalls;
  };
  const f = await fixture({ now });
  try {
    const response = await fetch(`${f.baseUrl}/api/native-readiness`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: await pair(f), 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify(request(f)) });
    assert.equal(response.status, 409);
    const readinessJob = (await f.jobs.list()).find(job => job.idempotencyKey === 'readiness-once');
    assert.ok(readinessJob);
    assert.equal(readinessJob.state, 'reconciliation-required');
    assert.equal(readinessJob.workerSession?.phase, 'reconciliation-required');
    assert.equal(readinessJob.workerSession?.hostContacted, false);
    assert.equal(readinessJob.workerSession?.terminationAcknowledged, true, 'this acknowledges only the synthetic child close');
    assert.ok(nowCalls >= 18);
    assert.equal((await f.jobs.list()).filter(job => job.idempotencyKey === 'readiness-once').length, 1, 'uncertain outcome is not automatically retried');
    await access(path.join(f.directory, 'data', 'native-worker', 'worker.lock'));
  } finally { await cleanup(f); }
});
