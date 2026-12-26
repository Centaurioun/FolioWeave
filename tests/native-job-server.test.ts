import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createAppServer } from '../server.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, tokenHeader: { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) } };
}

function uploadBlob(bytes: Buffer): Blob {
  const copy = Uint8Array.from(bytes);
  return new Blob([copy.buffer as ArrayBuffer]);
}

async function stop(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

test('validated uploads persist immutable source artifacts before returning success', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-g0-state-'));
  const dataRoot = path.join(directory, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const artifactStore = new LocalArtifactStore(path.join(directory, 'artifacts'));
  const jobStore = new NativeJobStore(path.join(directory, 'jobs'));
  const project = await repository.createProject({ name: 'G0-State test', publicationTitle: 'Synthetic test' });
  const app = await createAppServer({ artifactStore, jobStore, pairingSecret: '', dataRoot, projectRepository: repository });
  const { server, baseUrl, tokenHeader } = await listen(app);
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  try {
    const form = new FormData();
    form.set('file', uploadBlob(bytes), 'synthetic.idml');
    const response = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, { method: 'POST', headers: tokenHeader, body: form });
    assert.equal(response.status, 201);
    const body = await response.json() as { file: { sha256: string }; artifact: { artifactId: string; sha256: string } };
    assert.equal(body.artifact.sha256, body.file.sha256);
    const artifact = await artifactStore.get(body.artifact.artifactId);
    assert.equal(artifact?.kind, 'source');
    assert.deepEqual(await artifactStore.read(body.artifact.artifactId), bytes);
    assert.deepEqual(await jobStore.list(), []);
  } finally {
    await stop(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('render job requests with stable idempotency keys persist a single read-only job', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-g0-state-'));
  const dataRoot = path.join(directory, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const artifactStore = new LocalArtifactStore(path.join(directory, 'artifacts'));
  const jobStore = new NativeJobStore(path.join(directory, 'jobs'));
  const project = await repository.createProject({ name: 'G0-State jobs', publicationTitle: 'Synthetic test' });
  const app = await createAppServer({ artifactStore, jobStore, pairingSecret: '', dataRoot, projectRepository: repository });
  const { server, baseUrl, tokenHeader } = await listen(app);
  try {
    const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
    const form = new FormData();
    form.set('file', uploadBlob(bytes), 'synthetic.idml');
    const upload = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, { method: 'POST', headers: tokenHeader, body: form });
    const uploaded = await upload.json() as { file: { fileId: string }; artifact: { artifactId: string } };
    assert.equal(upload.status, 201);
    const request = {
      adapterId: 'dry-run-structural',
      projectId: project.projectId,
      issuePlanId: `plan-${project.projectId}-01`,
      sourceFileId: uploaded.file.fileId,
      idempotencyKey: 'retry-key-1',
    };
    const first = await fetch(`${baseUrl}/api/render-jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...tokenHeader }, body: JSON.stringify(request) });
    const firstBody = await first.json() as { job?: { jobId: string; state: string; resultArtifactIds?: string[] }; artifacts: Array<{ fileId: string; sha256: string }>; nativeMutationEnabled?: boolean };
    const retry = await fetch(`${baseUrl}/api/render-jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...tokenHeader }, body: JSON.stringify(request) });
    const retryBody = await retry.json() as { job?: { jobId: string; state: string }; artifacts: Array<{ fileId: string; sha256: string }>; nativeMutationEnabled?: boolean };
    assert.equal(first.status, 201);
    assert.equal(retry.status, 200);
    assert.equal(firstBody.job?.jobId, retryBody.job?.jobId);
    assert.equal(firstBody.job?.state, 'succeeded');
    assert.equal(firstBody.nativeMutationEnabled, false);
    assert.equal(retryBody.nativeMutationEnabled, false);
    assert.equal((await jobStore.list()).length, 1);
    assert.equal(firstBody.artifacts.length, 1);
    assert.equal(retryBody.artifacts[0]?.fileId, firstBody.artifacts[0]?.fileId);
    const storedReport = await artifactStore.read(firstBody.artifacts[0]!.fileId);
    assert.match(storedReport.toString('utf8'), /folio-weave-dry-run-summary/);
    assert.equal((await artifactStore.get(firstBody.artifacts[0]!.fileId))?.sha256, firstBody.artifacts[0]!.sha256);

    const conflict = await fetch(`${baseUrl}/api/render-jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...tokenHeader }, body: JSON.stringify({ ...request, adapterId: 'different-dry-run' }) });
    assert.equal(conflict.status, 409);
  } finally {
    await stop(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('server startup recovers interrupted running jobs without retrying them', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-g0-state-'));
  const dataRoot = path.join(directory, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const jobRoot = path.join(directory, 'jobs');
  const writer = new NativeJobStore(jobRoot);
  const project = await repository.createProject({ name: 'G0 recovery history', publicationTitle: 'Synthetic test' });
  await writer.load();
  const created = await writer.create({
    projectId: project.projectId,
    idempotencyKey: 'restart-1',
    requestDigest: 'a'.repeat(64),
    mode: 'inspect',
    documentId: 'doc-restart',
    sourceArtifactId: 'source-restart',
    sourceSha256: 'b'.repeat(64),
    issuePlanId: 'plan-restart',
    issuePlanVersion: 1,
  });
  await writer.transition(created.jobId, 'running');
  await writer.recordWorkerLifecycle(created.jobId, {
    workerKind: 'synthetic-readiness', sessionId: '1'.repeat(32), childPid: 12345,
    requestDigest: 'a'.repeat(64), nonceDigest: 'c'.repeat(64), phase: 'starting',
    deadlineAt: '2026-10-26T10:00:00.000Z', updatedAt: '2026-10-26T09:59:00.000Z', hostContacted: false,
  });
  const restarted = new NativeJobStore(jobRoot);
  const app = await createAppServer({ jobStore: restarted, artifactStore: new LocalArtifactStore(path.join(directory, 'artifacts')), pairingSecret: '', dataRoot, projectRepository: repository });
  const { server, baseUrl, tokenHeader } = await listen(app);
  try {
    const job = await restarted.get(created.jobId);
    assert.equal(job?.state, 'reconciliation-required');
    assert.equal(job?.jobVersion, 6);
    assert.equal(restarted.getRecoveryDiagnostics().length, 0);
    const response = await fetch(`${baseUrl}/api/render-jobs?projectId=${encodeURIComponent(project.projectId)}`, { headers: tokenHeader });
    assert.equal(response.status, 200);
    const body = await response.json() as { jobs: Array<Record<string, unknown>> };
    assert.equal(body.jobs.length, 1);
    assert.deepEqual(body.jobs[0], {
      jobId: created.jobId,
      state: 'reconciliation-required',
      jobVersion: 6,
      createdAt: job!.createdAt,
      updatedAt: job!.updatedAt,
      resultArtifactIds: [],
    });
    const otherProjectRecord = await repository.createProject({ name: 'G0 other project', publicationTitle: 'Synthetic test' });
    const otherProject = await fetch(`${baseUrl}/api/render-jobs?projectId=${encodeURIComponent(otherProjectRecord.projectId)}`, { headers: tokenHeader });
    assert.deepEqual(await otherProject.json(), { jobs: [] });
  } finally {
    await stop(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('native adapter selection never enables native mutation or dispatches a mutation job', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-g0-state-'));
  const dataRoot = path.join(directory, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const artifactStore = new LocalArtifactStore(path.join(directory, 'artifacts'));
  const jobStore = new NativeJobStore(path.join(directory, 'jobs'));
  const app = await createAppServer({ artifactStore, jobStore, pairingSecret: '', dataRoot, projectRepository: repository });
  const { server, baseUrl, tokenHeader } = await listen(app);
  try {
    const response = await fetch(`${baseUrl}/api/render-jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...tokenHeader }, body: JSON.stringify({ adapterId: 'adobe-indesign-uxp-bridge' }) });
    const body = await response.json() as { status: string; nativeMutationEnabled: boolean };
    assert.equal(body.status, 'not-configured');
    assert.equal(body.nativeMutationEnabled, false);
    assert.deepEqual(await jobStore.list(), []);
  } finally {
    await stop(server);
    await rm(directory, { recursive: true, force: true });
  }
});
