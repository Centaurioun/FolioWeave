import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';

test('R83 canonical render route retains the lease until pending NativeJobStore work settles', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-r83-writer-route-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const source = snapshot.files.find((file) => file.kind === 'idml' && file.status === 'parsed')!;
  const plan = snapshot.issuePlans[0]!;
  const jobStoreRoot = path.join(root, 'native-jobs-v1');
  const originalLoad = NativeJobStore.prototype.load;
  const originalTransition = NativeJobStore.prototype.transition;
  let jobStore: NativeJobStore | undefined;
  NativeJobStore.prototype.load = async function () {
    if (!jobStore && this.getRoot() === jobStoreRoot) jobStore = this;
    return originalLoad.call(this);
  };
  let releaseTransition!: () => void;
  let signalTransition!: () => void;
  let signalPersisted!: () => void;
  let signalClose!: () => void;
  const transitionGate = new Promise<void>((resolve) => { releaseTransition = resolve; });
  const transitionEntered = new Promise<void>((resolve) => { signalTransition = resolve; });
  const persisted = new Promise<void>((resolve) => { signalPersisted = resolve; });
  const responseClosed = new Promise<void>((resolve) => { signalClose = resolve; });
  NativeJobStore.prototype.transition = async function (jobId, state, patch) {
    if (this.getRoot() === jobStoreRoot && state === 'succeeded') {
      jobStore = this;
      signalTransition();
      await transitionGate;
    }
    const result = await originalTransition.call(this, jobId, state, patch);
    if (this.getRoot() === jobStoreRoot && state === 'succeeded') signalPersisted();
    return result;
  };
  const token = randomBytes(32).toString('base64url');
  const app = await createAppServer({ dataRoot: root, projectRepository: repository, localApiToken: token });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    releaseTransition();
    await lease.release().catch(() => undefined);
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
    NativeJobStore.prototype.load = originalLoad;
    NativeJobStore.prototype.transition = originalTransition;
    await rm(root, { recursive: true, force: true });
  });
  assert.ok(jobStore, 'actual application must construct and load its default NativeJobStore');
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  listener.on('request', (_request, response) => response.once('close', signalClose));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const controller = new AbortController();
  const request = fetch(`${origin}/api/render-jobs`, {
    method: 'POST',
    signal: controller.signal,
    headers: { Origin: origin, 'Content-Type': 'application/json', [LOCAL_API_TOKEN_HEADER]: token },
    body: JSON.stringify({
      adapterId: 'dry-run-structural-validator',
      projectId: project.projectId,
      issuePlanId: plan.planId,
      sourceFileId: source.fileId,
      idempotencyKey: `r83-${randomBytes(12).toString('hex')}`,
    }),
  });
  await transitionEntered;
  controller.abort();
  await assert.rejects(request);
  await responseClosed;
  let releaseSettled = false;
  const release = lease.release().then(() => { releaseSettled = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(releaseSettled, false, 'candidate should retain lease while handler persistence is pending');
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  releaseTransition();
  await release;
  await persisted;
  await acquireProjectWriterLease(root, { adjustRootPermissions: false }).then((next) => next.releaseSync());
  const completedJob = (await jobStore.list())[0]!;
  const directWrite = jobStore.create({
    projectId: completedJob.projectId,
    idempotencyKey: `direct-${randomBytes(12).toString('hex')}`,
    requestDigest: 'a'.repeat(64),
    mode: completedJob.mode,
    documentId: completedJob.documentId,
    sourceArtifactId: completedJob.sourceArtifactId,
    sourceSha256: completedJob.sourceSha256,
    issuePlanId: completedJob.issuePlanId,
    issuePlanVersion: completedJob.issuePlanVersion,
  });
  await assert.rejects(directWrite, /PROJECT_WRITER_AUTHORITY_RELEASED/);
});
