import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { attachSpaFrontend, createAppServer } from '../server.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from '../src/server/graceful-shutdown.ts';
import { LocalArtifactStore, bindArtifactStoreWriterFence } from '../src/server/artifact-store.ts';
import { ApprovalClaimJournal, bindApprovalClaimJournalWriterFence } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, bindApprovalStoreWriterFence } from '../src/server/approval-store.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { NativeJobStore, bindNativeJobStoreWriterFence } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository, getLeaseWriterFenceToken, withProjectWriterOperation } from '../src/server/writer-authority.ts';

test('ProjectRepository refuses unleased initialization and mutation before filesystem changes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-unleased-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  await assert.rejects(repository.ensureInitialized(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  assert.throws(() => repository.createProject({ name: 'Blocked', publicationTitle: 'Blocked' }), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(root), []);
});

test('one genuine lease binds one exact repository and release permanently removes write authority', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-bound-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  assert.ok(repository.listProjects().length > 0, 'leased initialization seeds the established demo workspace');
  assert.throws(() => bindProjectRepository(lease, new ProjectRepository(path.join(root, 'projects-v1'))), /PROJECT_WRITER_LEASE_ALREADY_BOUND/);
  lease.releaseSync();
  assert.throws(() => repository.createProject({ name: 'After release', publicationTitle: 'Blocked' }), /PROJECT_WRITER_AUTHORITY_RELEASED/);
});

test('a bound repository cannot be redirected to a store outside its lease root', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-bound-root-'));
  const alternateRoot = path.join(root, 'alternate-projects-v1');
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  assert.throws(() => repository.configureDataRoot(alternateRoot), /PROJECT_WRITER_STORE_ROOT_MISMATCH/);
  assert.equal(repository.writerAuthorityDataRoot(), path.join(root, 'projects-v1'));
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(root), []);
});

test('an admitted repository scope cannot authorize a different repository', async (t) => {
  const rootA = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-scope-a-'));
  const rootB = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-scope-b-'));
  const leaseA = await acquireProjectWriterLease(rootA, { adjustRootPermissions: false });
  const leaseB = await acquireProjectWriterLease(rootB, { adjustRootPermissions: false });
  const repositoryA = new ProjectRepository(path.join(rootA, 'projects-v1'));
  const repositoryB = new ProjectRepository(path.join(rootB, 'projects-v1'));
  bindProjectRepository(leaseA, repositoryA);
  bindProjectRepository(leaseB, repositoryB);
  t.after(async () => {
    leaseA.releaseSync();
    leaseB.releaseSync();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  });
  await withProjectWriterOperation(repositoryA, async () => {
    assert.throws(() => repositoryB.createProject({ name: 'Cross repository', publicationTitle: 'Blocked' }), /PROJECT_WRITER_OPERATION_REPOSITORY_MISMATCH/);
    await assert.rejects(withProjectWriterOperation(repositoryB, async () => undefined), /PROJECT_WRITER_OPERATION_REPOSITORY_MISMATCH/);
  });
  assert.equal(repositoryB.isInitialized, false);
});

test('application startup drains admitted auxiliary load before releasing the physical writer lock', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-startup-race-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  let auxiliaryStoreStarted = false;
  let finishLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => { finishLoad = resolve; });
  const jobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'));
  const originalLoad = jobStore.load.bind(jobStore);
  jobStore.load = async () => {
    auxiliaryStoreStarted = true;
    await loadGate;
    await originalLoad();
  };
  const startup = createAppServer({
    dataRoot: root,
    projectRepository: repository,
    jobStore,
    artifactStore: new LocalArtifactStore(path.join(root, 'artifacts-v1')),
  });
  while (!auxiliaryStoreStarted) await new Promise((resolve) => setImmediate(resolve));
  lease.releaseSync();
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  finishLoad();
  const app = await startup;
  assert.ok(app);
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('draining lease rejects new scopes, admits nested calls, and releases after the active scope settles', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-drain-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const admitted = withProjectWriterOperation(repository, async () => {
    await gate;
    await withProjectWriterOperation(repository, async () => {
      assert.doesNotThrow(() => repository.createProject({ name: 'Admitted', publicationTitle: 'Admitted' }));
    });
  });
  lease.releaseSync();
  await assert.rejects(withProjectWriterOperation(repository, async () => undefined), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  finish();
  await admitted;
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('direct repository ingestion is counted for its full async lifetime', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-repository-drain-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  let reachedInternal!: () => void;
  let finish!: () => void;
  const reached = new Promise<void>((resolve) => { reachedInternal = resolve; });
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const internal = repository as unknown as {
    ingestBufferInternal: (...args: Parameters<ProjectRepository['ingestBuffer']>) => ReturnType<ProjectRepository['ingestBuffer']>;
  };
  internal.ingestBufferInternal = async () => {
    reachedInternal();
    await gate;
    return { file: {} as Awaited<ReturnType<ProjectRepository['ingestBuffer']>>['file'] };
  };
  const ingest = repository.ingestBuffer('project', 'sample.docx', Buffer.from('fixture'), false);
  await reached;
  lease.releaseSync();
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  finish();
  await ingest;
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('async release from inside its own operation rejects instead of deadlocking', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-self-release-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  await assert.rejects(withProjectWriterOperation(repository, () => lease.release()), /PROJECT_WRITER_RELEASE_FROM_ACTIVE_OPERATION/);
  assert.doesNotThrow(() => repository.createProject({ name: 'Still active', publicationTitle: 'Still active' }));
  lease.releaseSync();
});

test('async release timeout keeps the lock while admitted work drains, then completes on retry', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-drain-timeout-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const admitted = withProjectWriterOperation(repository, () => gate);

  await assert.rejects(lease.release({ timeoutMs: 5 }), /PROJECT_WRITER_RELEASE_DRAIN_TIMEOUT/);
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  const releaseAgain = lease.release();
  const secondWaiter = lease.release();
  lease.releaseSync();
  finish();
  await admitted;
  await Promise.all([releaseAgain, secondWaiter]);
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('lease identity loss invalidates admitted work and never unlinks a replacement lock', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-identity-loss-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  const { unlink, writeFile, access } = await import('node:fs/promises');
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  await unlink(lockPath);
  await writeFile(lockPath, 'replacement');
  await assert.rejects(withProjectWriterOperation(repository, async () => {
    assert.throws(() => repository.createProject({ name: 'Blocked', publicationTitle: 'Blocked' }), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  }), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await access(lockPath);
});

test('integrity loss during an admitted operation blocks its next repository side effect', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-integrity-boundary-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  const { unlink, writeFile, readFile, access } = await import('node:fs/promises');
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  const manifestPath = path.join(root, 'projects-v1', 'workspace-v1.json');
  const before = await readFile(manifestPath);
  let reachedBoundary!: () => void;
  let continueOperation!: () => void;
  const reached = new Promise<void>((resolve) => { reachedBoundary = resolve; });
  const gate = new Promise<void>((resolve) => { continueOperation = resolve; });
  const operation = withProjectWriterOperation(repository, async () => {
    reachedBoundary();
    await gate;
    repository.createProject({ name: 'Must not persist', publicationTitle: 'Must not persist' });
  });
  await reached;
  await unlink(lockPath);
  await writeFile(lockPath, 'replacement');
  let releaseSettled = false;
  const release = lease.release().then(() => { releaseSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releaseSettled, false, 'async release waits for already-admitted scopes even after identity loss');
  continueOperation();
  await assert.rejects(operation, /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await release;
  assert.equal(releaseSettled, true);
  assert.deepEqual(await readFile(manifestPath), before);
  await access(lockPath);
});

test('an admitted HTTP request keeps the lease until its response completes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-request-drain-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  const app = await createAppServer({ dataRoot: root, projectRepository: repository });
  let requestEntered!: () => void;
  let finishResponse!: () => void;
  const entered = new Promise<void>((resolve) => { requestEntered = resolve; });
  const responseGate = new Promise<void>((resolve) => { finishResponse = resolve; });
  app.get('/__writer-lease-test', async (_req, res) => {
    requestEntered();
    await responseGate;
    res.status(200).send('complete');
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const request = fetch(`http://127.0.0.1:${address.port}/__writer-lease-test`);
  await entered;
  lease.releaseSync();
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  const rejected = await fetch(`http://127.0.0.1:${address.port}/__writer-lease-test`);
  assert.equal(rejected.status, 503);
  finishResponse();
  assert.equal(await (await request).text(), 'complete');
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('concurrent independent HTTP requests each retain their own drain reservation', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-concurrent-requests-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  const app = await createAppServer({ dataRoot: root, projectRepository: repository });
  const enteredResolvers: Array<() => void> = [];
  const gates: Array<Promise<void>> = [];
  const gateResolvers: Array<() => void> = [];
  const entered = [0, 1].map(() => new Promise<void>((resolve) => enteredResolvers.push(resolve)));
  for (let index = 0; index < 2; index += 1) gates.push(new Promise<void>((resolve) => gateResolvers.push(resolve)));
  app.get('/__writer-concurrent/:id', async (req, res) => {
    const index = Number(req.params.id);
    enteredResolvers[index]!();
    await gates[index]!;
    res.status(200).send(`request-${index}`);
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const requests = [0, 1].map((index) => fetch(`http://127.0.0.1:${address.port}/__writer-concurrent/${index}`));
  await Promise.all(entered);
  lease.releaseSync();
  gateResolvers[0]!();
  assert.equal(await (await requests[0]!).text(), 'request-0');
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  gateResolvers[1]!();
  assert.equal(await (await requests[1]!).text(), 'request-1');
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('graceful shutdown waits for disconnected nested repository ingestion before releasing the writer lock', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-disconnect-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  let ingestionEntered!: () => void;
  let continueIngestion!: () => void;
  let handlerSettled!: () => void;
  let responseClosed!: () => void;
  const entered = new Promise<void>((resolve) => { ingestionEntered = resolve; });
  const ingestGate = new Promise<void>((resolve) => { continueIngestion = resolve; });
  const settled = new Promise<void>((resolve) => { handlerSettled = resolve; });
  const closed = new Promise<void>((resolve) => { responseClosed = resolve; });
  let spaCloseEntered!: () => void;
  let finishSpaClose!: () => void;
  const spaEntered = new Promise<void>((resolve) => { spaCloseEntered = resolve; });
  const spaGate = new Promise<void>((resolve) => { finishSpaClose = resolve; });
  const internal = repository as unknown as {
    ingestBufferInternal: (...args: Parameters<ProjectRepository['ingestBuffer']>) => ReturnType<ProjectRepository['ingestBuffer']>;
  };
  internal.ingestBufferInternal = async () => {
    ingestionEntered();
    await ingestGate;
    repository.createProject({ name: 'Completed after disconnect', publicationTitle: 'Completed after disconnect' });
    return { file: {} as Awaited<ReturnType<ProjectRepository['ingestBuffer']>>['file'] };
  };
  const app = await createAppServer({ dataRoot: root, projectRepository: repository });
  app.post('/__writer-disconnect-test', async (_req, res) => {
    res.once('close', responseClosed);
    try {
      await repository.ingestBuffer('project', 'sample.docx', Buffer.from('fixture'), false);
      if (!res.destroyed) res.status(204).end();
    } finally {
      handlerSettled();
    }
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => { if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${address.port}/__writer-disconnect-test`, { method: 'POST', signal: controller.signal }).catch(() => undefined);
  await entered;
  controller.abort();
  await closed;
  const shutdown = closeServerAndDrainWriter(listener, { close: async () => { spaCloseEntered(); await spaGate; } }, lease);
  await spaEntered;
  let shutdownSettled = false;
  void shutdown.then(() => { shutdownSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownSettled, false, 'shutdown must continue holding the lease until nested ingestion settles');
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  continueIngestion();
  await settled;
  await request;
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  finishSpaClose();
  await shutdown;
  assert.ok(repository.listProjects().some((project) => project.name === 'Completed after disconnect'));
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('already-closed listener error is safe only when listener state proves admission stopped, then writer work drains', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-shutdown-closed-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  assert.equal(listener.listening, false);

  let finishWork!: () => void;
  const workGate = new Promise<void>((resolve) => { finishWork = resolve; });
  const admitted = withProjectWriterOperation(repository, () => workGate);
  const shutdown = closeServerAndDrainWriter(listener, { close: async () => undefined }, lease);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
  finishWork();
  await admitted;
  await shutdown;
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('listener-close failure with admission still possible reports its phase and retains the writer lock', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-shutdown-failed-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { await lease.release(); await rm(root, { recursive: true, force: true }); });

  let spaClosed = false;
  const listener = {
    listening: true,
    close(callback: (error?: Error) => void) {
      const error = Object.assign(new Error('synthetic listener close failure'), { code: 'EIO' });
      callback(error);
    },
  };
  await assert.rejects(
    closeServerAndDrainWriter(listener, { close: async () => { spaClosed = true; } }, lease),
    (error: unknown) => error instanceof ServerShutdownPhaseError && error.phase === 'listener-close',
  );
  assert.equal(spaClosed, false);
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));
});

test('detached async work inherited from an ended scope cannot persist after the parent settles', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-detached-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  let continueDetached!: () => void;
  const gate = new Promise<void>((resolve) => { continueDetached = resolve; });
  let detached!: Promise<void>;
  await withProjectWriterOperation(repository, async () => {
    detached = (async () => {
      await gate;
      repository.createProject({ name: 'Detached', publicationTitle: 'Detached' });
    })();
  });
  continueDetached();
  await assert.rejects(detached, /PROJECT_WRITER_OPERATION_ENDED/);
  lease.releaseSync();
});

test('generic local-data leases cannot bind project writer authority', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-generic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { acquireLocalDataLease } = await import('../src/server/local-backup.ts');
  const generic = await acquireLocalDataLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  assert.throws(() => bindProjectRepository(generic as never, repository), /PROJECT_WRITER_LEASE_REQUIRED/);
  generic.releaseSync();
});

test('read-only repository construction reads existing data without repair or persistence', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-readonly-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writable = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writable);
  await writable.ensureInitialized();
  const manifest = path.join(root, 'projects-v1', 'workspace-v1.json');
  const { readFile, stat } = await import('node:fs/promises');
  const before = await readFile(manifest);
  const beforeMtime = (await stat(manifest)).mtimeMs;
  lease.releaseSync();

  const readOnly = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await readOnly.ensureInitialized();
  assert.ok(readOnly.listProjects().length > 0);
  assert.throws(() => readOnly.createProject({ name: 'No write', publicationTitle: 'No write' }), /REPOSITORY_READ_ONLY/);
  assert.deepEqual(await readFile(manifest), before);
  assert.equal((await stat(manifest)).mtimeMs, beforeMtime);
  t.after(() => rm(root, { recursive: true, force: true }));
});

test('read-only app allows listed reads and blocks mutation before auxiliary stores write', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-read-app-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();
  lease.releaseSync();
  const repository = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const app = await createAppServer({ dataRoot: root, projectRepository: repository, readOnly: true });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = { 'X-FolioWeave-Local-Token': app.locals.localApiToken as string, Origin: origin };
  assert.equal((await fetch(`${origin}/api/projects`, { headers })).status, 200);
  const { readdir } = await import('node:fs/promises');
  const before = await readdir(root, { recursive: true });
  const denied = await fetch(`${origin}/api/projects`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"name":"Blocked","publicationTitle":"Blocked"}' });
  assert.equal(denied.status, 403);
  assert.deepEqual(await readdir(root, { recursive: true }), before);
});

test('read-only app rejects every mounted mutating route before persistence', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-read-routes-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();
  lease.releaseSync();
  const app = await createAppServer({ dataRoot: root, projectRepository: new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' }), readOnly: true });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = { 'X-FolioWeave-Local-Token': app.locals.localApiToken as string, Origin: origin, 'Content-Type': 'application/json' };
  const routes: Array<[string, string]> = [
    ['POST', '/api/native-channel/report'], ['POST', '/api/native-discovery/report'],
    ['POST', '/api/native-discovery/activation'], ['POST', '/api/native-discovery/sessions/session/revoke'],
    ['POST', '/api/native-channel/pilot-activation'], ['POST', '/api/native-channel/sessions/session/revoke'],
    ['POST', '/api/native-readiness'], ['POST', '/api/projects'], ['POST', '/api/projects/project/story-flow/analysis'],
    ['POST', '/api/projects/project/story-flow/continuation'], ['POST', '/api/projects/project/files'],
    ['POST', '/api/projects/project/fixtures'], ['POST', '/api/issue-plans/plan/compose-idml'],
    ['POST', '/api/issue-plans'], ['PATCH', '/api/issue-plans/plan'],
    ['POST', '/api/issue-plans/plan/production-output'], ['POST', '/api/local-identity/pair'],
    ['POST', '/api/local-identity/unpair'], ['POST', '/api/operations/approvals'],
    ['POST', '/api/operations/approvals/approval/revoke'], ['POST', '/api/operations/validate'],
    ['POST', '/api/operations/admit'], ['POST', '/api/render-jobs'], ['POST', '/api/ai/consent'],
    ['POST', '/api/ai/consent/revoke'], ['POST', '/api/ai/suggest-article'],
  ];
  const { readdir } = await import('node:fs/promises');
  const before = await readdir(root, { recursive: true });
  for (const [method, route] of routes) {
    const response = await fetch(`${origin}${route}`, { method, headers, body: '{}' });
    assert.equal(response.status, 403, `${method} ${route} must be refused by read-only route gate`);
    assert.equal(typeof (await response.json() as { error: string }).error, 'string', `${method} ${route}`);
  }
  assert.deepEqual(await readdir(root, { recursive: true }), before);
});

test('read-only app mounts zero mutating handlers in its Express router stack', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-read-stack-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();
  lease.releaseSync();
  t.after(() => rm(root, { recursive: true, force: true }));

  const app = await createAppServer({
    dataRoot: root,
    projectRepository: new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' }),
    readOnly: true,
  });

  assert.equal(app.get('case sensitive routing'), true);

  type RouterLayer = {
    route?: { path?: string; methods?: Record<string, boolean> };
    handle?: { stack?: RouterLayer[] };
  };
  const collected: Array<{ path: string; methods: string[] }> = [];
  const walkStack = (stack: RouterLayer[] | undefined) => {
    if (!Array.isArray(stack)) return;
    for (const layer of stack) {
      if (layer.route?.path && layer.route.methods) {
        collected.push({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods).filter((m) => layer.route!.methods![m]),
        });
      } else if (layer.handle?.stack) {
        walkStack(layer.handle.stack);
      }
    }
  };
  walkStack((app as unknown as { _router?: { stack?: RouterLayer[] } })._router?.stack);

  assert.equal(collected.length, 25, 'read-only app must register exactly the 25 read-only GET routes');
  for (const entry of collected) {
    assert.deepEqual(entry.methods, ['get'], `read-only route ${entry.path} must only allow GET`);
  }
  const paths = new Set(collected.map((entry) => entry.path));
  assert.ok(paths.has('/api/projects/:projectId/design-dna'));
  assert.ok(paths.has('/api/projects/:projectId/design-dna/bundle'));
  assert.ok(paths.has('/api/projects/:projectId/articles/:articleId/compiled-manuscript'));
  assert.ok(paths.has('/api/issue-plans/:id/transitions'));
  assert.ok(paths.has('/api/projects/:projectId/manuscript-comparison'));
  assert.ok(paths.has('/api/projects/:projectId/files/:fileId/word-review'));
  assert.ok(paths.has('/api/projects/:projectId/files/:fileId/manuscript-readiness'));
  assert.ok(paths.has('/api/operations/native-bridge/status'));
});

test('read-only app blocks mixed-case /API/* requests with 403 and zero filesystem writes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-read-mixedcase-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();
  lease.releaseSync();
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' }),
    readOnly: true,
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = {
    'X-FolioWeave-Local-Token': app.locals.localApiToken as string,
    Origin: origin,
    'Content-Type': 'application/json',
  };

  const mixedCaseRequests: Array<[string, string, string]> = [
    ['POST', '/API/render-jobs', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['POST', '/API/operations/approvals', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['POST', '/API/operations/admit', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['POST', '/API/operations/execution-authority/create-run', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['POST', '/API/projects/project/files/file/artifact-sync', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['POST', '/Api/projects', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['POST', '/API/native-channel/report', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['POST', '/API/native-discovery/report', 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED'],
    ['POST', '/api/projects/project/issue-plans/optimize-preview', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['GET', '/API/projects', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['GET', '/API/nonexistent', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
    ['GET', '/API', 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED'],
  ];

  const { readdir } = await import('node:fs/promises');
  const before = await readdir(root, { recursive: true });
  for (const [method, route, expectedError] of mixedCaseRequests) {
    const response = await fetch(`${origin}${route}`, {
      method,
      headers,
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
    assert.equal(response.status, 403, `${method} ${route} must return 403 in read-only mode`);
    const body = await response.json() as { error: string };
    assert.equal(body.error, expectedError, `${method} ${route}`);
  }
  assert.deepEqual(await readdir(root, { recursive: true }), before);
});

test('read-only app serves the four restored read-only GET routes without filesystem writes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-read-restored-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();
  const project = writer.listProjects()[0];
  assert.ok(project, 'demo project must be seeded');
  const snapshot = writer.getWorkspaceSnapshot(project.projectId);
  assert.ok(snapshot, 'demo workspace snapshot must exist');
  const article = snapshot.articles[0];
  assert.ok(article, 'demo workspace must include a DOCX article');
  const plan = snapshot.issuePlans[0];
  assert.ok(plan, 'demo workspace must include an issue plan');
  lease.releaseSync();

  const app = await createAppServer({
    dataRoot: root,
    projectRepository: new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' }),
    readOnly: true,
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = { 'X-FolioWeave-Local-Token': app.locals.localApiToken as string, Origin: origin };

  const { readdir } = await import('node:fs/promises');
  const before = await readdir(root, { recursive: true });

  const designDnaRes = await fetch(`${origin}/api/projects/${encodeURIComponent(project.projectId)}/design-dna`, { headers });
  assert.equal(designDnaRes.status, 200);
  const designDnaBody = await designDnaRes.json() as { designDna?: unknown };
  assert.ok('designDna' in designDnaBody);

  const bundleRes = await fetch(`${origin}/api/projects/${encodeURIComponent(project.projectId)}/design-dna/bundle`, { headers });
  assert.notEqual(bundleRes.status, 403, 'design-dna/bundle must not be blocked by read-only router');
  assert.ok(bundleRes.status === 200 || bundleRes.status === 404);

  const compiledRes = await fetch(
    `${origin}/api/projects/${encodeURIComponent(project.projectId)}/articles/${encodeURIComponent(article.articleId)}/compiled-manuscript`,
    { headers },
  );
  assert.equal(compiledRes.status, 200);
  const compiledBody = await compiledRes.json() as { contract?: unknown; lossReport?: unknown };
  assert.ok(compiledBody.contract && compiledBody.lossReport);

  const transitionsRes = await fetch(`${origin}/api/issue-plans/${encodeURIComponent(plan.planId)}/transitions`, { headers });
  assert.equal(transitionsRes.status, 200);
  const transitionsBody = await transitionsRes.json() as { transitions?: unknown };
  assert.ok(Array.isArray(transitionsBody.transitions));

  assert.deepEqual(await readdir(root, { recursive: true }), before);
});

test('NativeDiscoverySessionStore.status() in readOnly mode reports expired session without modifying journal.json', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-read-discovery-'));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const journalPath = path.join(root, 'native-discovery-v1', 'journal.json');
  let now = 1_700_000_000_000;
  const writerStore = new NativeDiscoverySessionStore(journalPath, { enabled: true, now: () => now });
  await writerStore.load();
  const ticket = await writerStore.activate('21.6.0', 'uxp-9.3.0-local');

  const beforeBytes = await readFile(journalPath);
  const beforeMtime = (await stat(journalPath)).mtimeMs;

  // Advance clock past ticket expiry and read via readOnly store.
  now = Date.parse(ticket.expiresAt) + 10_000;
  const readOnlyStore = new NativeDiscoverySessionStore(journalPath, { enabled: true, readOnly: true, now: () => now });
  assert.equal(readOnlyStore.enabled, false);
  const status = await readOnlyStore.status(ticket.sessionId);
  assert.deepEqual(status, {
    sessionId: ticket.sessionId,
    state: 'expired',
    expiresAt: ticket.expiresAt,
  });

  assert.deepEqual(await readFile(journalPath), beforeBytes, 'journal.json bytes must remain unmodified in readOnly mode');
  assert.equal((await stat(journalPath)).mtimeMs, beforeMtime, 'journal.json mtime must remain unmodified in readOnly mode');
});

test('mixed-case /API/* requests sanitize JSON errors, exclude SPA HTML/cookies, and resolve discovery origin', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-api-case-guards-'));
  await chmod(root, 0o700);
  const distPath = path.join(root, 'dist');
  await mkdir(distPath, { recursive: true });
  await writeFile(path.join(distPath, 'index.html'), '<!doctype html><html><head></head><body>SPA_OK</body></html>', 'utf8');

  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writerRepo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writerRepo);
  const rwApp = await createAppServer({ dataRoot: root, projectRepository: writerRepo });
  await attachSpaFrontend(rwApp, { mode: 'static', distPath });
  const rwListener = rwApp.listen(0, '127.0.0.1');

  t.after(async () => {
    await new Promise<void>((resolve) => rwListener.close(() => resolve()));
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  await new Promise<void>((resolve) => rwListener.once('listening', resolve));
  const rwAddress = rwListener.address();
  assert.ok(rwAddress && typeof rwAddress !== 'string');
  const rwOrigin = `http://127.0.0.1:${rwAddress.port}`;
  const rwToken = rwApp.locals.localApiToken as string;

  // 1. resolveExpectedOrigin treats mixed-case /API/native-discovery/* and /API/local-identity/status identically.
  const resolveExpectedOrigin = rwApp.locals.resolveExpectedOrigin as (req: { path: string; socket?: { localPort?: number } }) => string | undefined;
  assert.equal(
    resolveExpectedOrigin({ path: '/API/native-discovery/operator-status', socket: { localPort: rwAddress.port } }),
    resolveExpectedOrigin({ path: '/api/native-discovery/operator-status', socket: { localPort: rwAddress.port } }),
  );
  assert.equal(
    resolveExpectedOrigin({ path: '/API/local-identity/status', socket: { localPort: rwAddress.port } }),
    resolveExpectedOrigin({ path: '/api/local-identity/status', socket: { localPort: rwAddress.port } }),
  );

  // 2. Malformed JSON on mixed-case /API/* returns sanitized JSON API_REQUEST_INVALID (never HTML).
  const malformedRes = await fetch(`${rwOrigin}/API/projects`, {
    method: 'POST',
    headers: {
      Origin: rwOrigin,
      'X-FolioWeave-Local-Token': rwToken,
      'Content-Type': 'application/json',
    },
    body: '{"broken":',
  });
  assert.equal(malformedRes.status, 400);
  assert.match(malformedRes.headers.get('content-type') ?? '', /application\/json/i);
  assert.deepEqual(await malformedRes.json(), { error: 'API_REQUEST_INVALID' });

  // 3. GET /API/nonexistent never returns SPA HTML or the SPA local-api-token Set-Cookie header.
  const missingApiRes = await fetch(`${rwOrigin}/API/nonexistent`, {
    headers: {
      Origin: rwOrigin,
      'X-FolioWeave-Local-Token': rwToken,
    },
  });
  assert.equal(missingApiRes.status, 404);
  const missingApiSetCookie = missingApiRes.headers.get('set-cookie') ?? '';
  assert.ok(!missingApiSetCookie.includes(rwToken));
  assert.ok(!missingApiSetCookie.includes('folioweave_local_api_token'));
  const missingApiText = await missingApiRes.text();
  assert.ok(!missingApiText.includes('SPA_OK'));
  assert.ok(!missingApiText.includes(rwToken));

  // 4. Non-API SPA route still serves injected HTML and Set-Cookie normally.
  const spaRes = await fetch(`${rwOrigin}/`, { headers: { Origin: rwOrigin } });
  assert.equal(spaRes.status, 200);
  assert.ok(spaRes.headers.get('set-cookie'));
  assert.match(await spaRes.text(), /SPA_OK/);

  // 5. Read-only app with SPA attached also blocks GET /API/nonexistent with 403 and zero Set-Cookie / SPA HTML.
  const roApp = await createAppServer({
    dataRoot: root,
    projectRepository: new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' }),
    readOnly: true,
  });
  await attachSpaFrontend(roApp, { mode: 'static', distPath });
  const roListener = roApp.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => roListener.close(() => resolve()));
  });
  await new Promise<void>((resolve) => roListener.once('listening', resolve));
  const roAddress = roListener.address();
  assert.ok(roAddress && typeof roAddress !== 'string');
  const roOrigin = `http://127.0.0.1:${roAddress.port}`;
  const roRes = await fetch(`${roOrigin}/API/nonexistent`, {
    headers: {
      Origin: roOrigin,
      'X-FolioWeave-Local-Token': roApp.locals.localApiToken as string,
    },
  });
  assert.equal(roRes.status, 403);
  assert.equal(roRes.headers.get('set-cookie'), null);
  assert.deepEqual(await roRes.json(), { error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
});

test('disconnecting a client during an async route handler keeps .folioweave-active.lock until the handler promise resolves', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-async-disconnect-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  const { access } = await import('node:fs/promises');
  let handlerEntered!: () => void;
  let finishHandler!: () => void;
  let responseClosed!: () => void;
  const entered = new Promise<void>((resolve) => { handlerEntered = resolve; });
  const handlerGate = new Promise<void>((resolve) => { finishHandler = resolve; });
  const closed = new Promise<void>((resolve) => { responseClosed = resolve; });

  const app = await createAppServer({ dataRoot: root, projectRepository: repository });
  // Route with no nested repository.ingestBuffer() scope: drain must rely solely on handler promise settlement.
  app.post('/__writer-async-disconnect', async (_req, res) => {
    res.once('close', responseClosed);
    handlerEntered();
    await handlerGate;
    if (!res.destroyed) res.status(204).end();
  });

  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => { if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');

  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${address.port}/__writer-async-disconnect`, {
    method: 'POST',
    signal: controller.signal,
  }).catch(() => undefined);
  await entered;
  controller.abort();
  await closed;

  let releaseSettled = false;
  const releasePromise = lease.release().then(() => { releaseSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(releaseSettled, false, 'lease.release() must wait for the disconnected async handler promise to settle');
  await access(lockPath);
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));

  finishHandler();
  await request;
  await releasePromise;
  assert.equal(releaseSettled, true);
  await assert.rejects(access(lockPath), { code: 'ENOENT' });

  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('execution authority rejects a symlink alias instead of accepting a noncanonical root', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-authority-root-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'authority-real');
  const alias = path.join(root, 'authority-alias');
  const { mkdir, symlink } = await import('node:fs/promises');
  const { openExecutionAuthority } = await import('../src/server/execution-authority-store.ts');
  const { access } = await import('node:fs/promises');
  await mkdir(target, { mode: 0o700 });
  await symlink(target, alias);

  assert.throws(
    () => openExecutionAuthority({ dataRoot: alias, initialize: true }),
    /EXECUTION_AUTHORITY_UNSAFE_ROOT/,
  );
  await assert.rejects(access(path.join(target, 'execution-authority-v1.sqlite')), { code: 'ENOENT' });
});

test('invalidating the lock file causes auxiliary-store mutation routes to return HTTP 503 without writing to disk', async (t) => {
  const { realpath } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-http-fence-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const { buildSyntheticIdmlBuffer } = await import('../packages/fixtures/src/index.ts');
  const { openExecutionAuthority } = await import('../src/server/execution-authority-store.ts');
  const { readdir, unlink } = await import('node:fs/promises');
  const { chmodSync } = await import('node:fs');

  const execAuthorityRoot = path.join(root, 'execution-authority-v1');
  await mkdir(execAuthorityRoot, { recursive: true, mode: 0o700 });
  chmodSync(execAuthorityRoot, 0o700);
  const provisioned = openExecutionAuthority({ dataRoot: execAuthorityRoot, initialize: true });
  provisioned.close();

  const project = repository.listProjects()[0]!;
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const ingested = await repository.ingestBuffer(project.projectId, 'fence-test.idml', idmlBytes, false);
  const pairingSecret = 'test-local-pairing-secret-0123456789abcdef';

  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const probeAddress = probe.address();
  assert.ok(probeAddress && typeof probeAddress !== 'string');
  const testPort = probeAddress.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    pairingSecret,
    nativeDiscoveryEnabled: true,
    executionAuthorityRoot: execAuthorityRoot,
    port: testPort,
  });
  const listener = app.listen(testPort, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const baseHeaders = {
    'X-FolioWeave-Local-Token': app.locals.localApiToken as string,
    Origin: origin,
    'Content-Type': 'application/json',
  };

  // Pair local session before invalidating the lock so authenticated routes reach the write boundary.
  const pairRes = await fetch(`${origin}/api/local-identity/pair`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({ pairingSecret }),
  });
  assert.equal(pairRes.status, 200);
  const sessionCookie = pairRes.headers.get('set-cookie')?.split(';')[0];
  assert.ok(sessionCookie);
  const authedHeaders = { ...baseHeaders, Cookie: sessionCookie };

  // Snapshot on-disk files across all auxiliary stores before invalidating the lock.
  const snapshotTree = async () => {
    const entries = (await readdir(root, { recursive: true })).sort();
    const files: Record<string, string> = {};
    for (const entry of entries) {
      const fullPath = path.join(root, entry);
      try {
        files[entry] = (await readFile(fullPath)).toString('base64');
      } catch {
        // directory
      }
    }
    return files;
  };
  const beforeDisk = await snapshotTree();

  // Invalidate the writer lock by replacing its inode.
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  await unlink(lockPath);
  await writeFile(lockPath, 'replacement-lock-inode');

  const mutationRequests: Array<{ name: string; path: string; body: unknown }> = [
    {
      name: 'compose-idml',
      path: '/api/issue-plans/plan-fence/compose-idml',
      body: { planId: 'plan-fence' },
    },
    {
      name: 'approvals-create',
      path: '/api/operations/approvals',
      body: { fileId: ingested.file.fileId, planId: 'plan-fence', expectedVersion: 1, operation: {} },
    },
    {
      name: 'approvals-revoke',
      path: '/api/operations/approvals/approval-missing/revoke',
      body: {},
    },
    {
      name: 'operations-admit',
      path: '/api/operations/admit',
      body: { projectId: project.projectId, fileId: ingested.file.fileId },
    },
    {
      name: 'render-jobs',
      path: '/api/render-jobs',
      body: {
        projectId: project.projectId,
        issuePlanId: 'plan-fence',
        sourceFileId: ingested.file.fileId,
        idempotencyKey: 'fence-render-1',
      },
    },
    {
      name: 'artifact-sync',
      path: `/api/projects/${project.projectId}/files/${ingested.file.fileId}/artifact-sync`,
      body: {},
    },
    {
      name: 'native-discovery-activation',
      path: '/api/native-discovery/activation',
      body: {
        expectedHostVersion: '21.6.0',
        expectedUxpVersion: 'uxp-9.3.0-local',
        confirmZeroDocumentDiscovery: true,
      },
    },
    {
      name: 'execution-authority-create-run',
      path: '/api/operations/execution-authority/create-run',
      body: { scopeRequest: {} },
    },
  ];

  for (const req of mutationRequests) {
    const res = await fetch(`${origin}${req.path}`, {
      method: 'POST',
      headers: authedHeaders,
      body: JSON.stringify(req.body),
    });
    assert.equal(res.status, 503, `${req.name} (${req.path}) must fail closed with HTTP 503 after lock invalidation`);
    const payload = await res.json() as { error: string };
    assert.equal(payload.error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED', `${req.name} must report PROJECT_WRITER_AUTHORITY_INVALIDATED`);
  }

  assert.deepEqual(await snapshotTree(), beforeDisk, 'invalidated lock must block every auxiliary store write to disk');
});

test('mid-request lock invalidation before auxiliary store write returns HTTP 503 without persisting to disk', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-midreq-fence-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const { buildSyntheticIdmlBuffer } = await import('../packages/fixtures/src/index.ts');
  const { unlink } = await import('node:fs/promises');

  const project = repository.listProjects()[0]!;
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const ingested = await repository.ingestBuffer(project.projectId, 'midreq-fence.idml', idmlBytes, false);

  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'));
  const originalList = artifactStore.list.bind(artifactStore);
  let putSourceCalls = 0;
  const originalPutSource = artifactStore.putSource.bind(artifactStore);
  artifactStore.putSource = async (input) => {
    putSourceCalls += 1;
    return originalPutSource(input);
  };
  let invalidateOnNextList = false;
  artifactStore.list = async () => {
    const items = await originalList();
    if (invalidateOnNextList) {
      invalidateOnNextList = false;
      await unlink(lockPath);
      await writeFile(lockPath, 'mid-request-replacement');
    }
    return items;
  };

  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    artifactStore,
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;

  // Lock is valid when the request enters the route, then invalidated before artifactStore.putSource().
  invalidateOnNextList = true;
  const res = await fetch(`${origin}/api/projects/${project.projectId}/files/${ingested.file.fileId}/artifact-sync`, {
    method: 'POST',
    headers: {
      'X-FolioWeave-Local-Token': app.locals.localApiToken as string,
      Origin: origin,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { error: string }).error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
  assert.equal(putSourceCalls, 0, 'artifactStore.putSource must not be invoked after mid-request lock invalidation');
});

test('PROJECT_WRITER_OPERATION_ENDED maps to HTTP 503 when headers have not been sent', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-ended-503-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const app = await createAppServer({ dataRoot: root, projectRepository: repository });
  app.post('/__writer-ended-503', async () => {
    throw new Error('PROJECT_WRITER_OPERATION_ENDED');
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');

  const res = await fetch(`http://127.0.0.1:${address.port}/__writer-ended-503`, { method: 'POST' });
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { error: string }).error, 'PROJECT_WRITER_OPERATION_ENDED');
});


test('server binds injected store instances in place and rejects mismatched or released authority', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-injected-store-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const injected = new NativeJobStore(path.join(root, 'injected-jobs-v1'));
  const app = await createAppServer({ dataRoot: root, projectRepository: repository, jobStore: injected });
  assert.ok(app);
  const token = getLeaseWriterFenceToken(lease);
  lease.releaseSync();
  await assert.rejects(injected.create({
    projectId: 'project-1', idempotencyKey: 'request-1', requestDigest: 'a'.repeat(64), mode: 'inspect',
    documentId: 'document-1', sourceArtifactId: 'source-1', sourceSha256: 'b'.repeat(64), issuePlanId: 'plan-1', issuePlanVersion: 1,
  }), /PROJECT_WRITER_AUTHORITY_RELEASED/);

  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const otherRepository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(nextLease, otherRepository);
  assert.throws(() => bindNativeJobStoreWriterFence(injected, getLeaseWriterFenceToken(nextLease)), /PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH/);
  nextLease.releaseSync();
  assert.equal(token.leaseEpoch > 0, true);
});

test('all four injected persistence stores bind in place, accept the same authority, and reject stale raw-alias writes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-injected-matrix-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const jobs = new NativeJobStore(path.join(root, 'injected-jobs-v1'));
  const artifacts = new LocalArtifactStore(path.join(root, 'injected-artifacts-v1'));
  const approvals = new LocalApprovalStore(path.join(root, 'injected-approvals-v1.json'));
  const claims = new ApprovalClaimJournal(path.join(root, 'injected-claims-v1'));
  const options = { dataRoot: root, projectRepository: repository, jobStore: jobs, artifactStore: artifacts, approvalStore: approvals, claimJournal: claims };
  const first = await createAppServer(options);
  const second = await createAppServer(options);
  assert.notEqual(first, second, 'reusing instances under the same active authority is compatible');

  lease.releaseSync();
  await assert.rejects(jobs.create({
    projectId: 'project-1', idempotencyKey: 'request-1', requestDigest: 'a'.repeat(64), mode: 'inspect',
    documentId: 'document-1', sourceArtifactId: 'source-1', sourceSha256: 'b'.repeat(64), issuePlanId: 'plan-1', issuePlanVersion: 1,
  }), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(artifacts.putSource({ projectId: 'project-1', bytes: Buffer.from('synthetic') }), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(approvals.create({
    projectId: 'project-1', documentId: 'document-1', sourceSha256: 'b'.repeat(64), documentFingerprint: 'c'.repeat(64),
    operationDigest: 'd'.repeat(64), planId: 'plan-1', planVersion: 1, capabilities: ['inspect'],
  }, 'test-actor', new Date(Date.now() + 60_000).toISOString()), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(claims.reconcileApprovalClaims({ approvalStore: approvals, jobStore: jobs }), /PROJECT_WRITER_AUTHORITY_RELEASED/);
});

test('each injected store rejects an active foreign lease before initialization', async (t) => {
  const serverRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-server-root-'));
  const storeRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-store-root-'));
  const serverLease = await acquireProjectWriterLease(serverRoot, { adjustRootPermissions: false });
  const storeLease = await acquireProjectWriterLease(storeRoot, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(serverRoot, 'projects-v1'));
  bindProjectRepository(serverLease, repository);
  t.after(async () => {
    serverLease.releaseSync();
    storeLease.releaseSync();
    await rm(serverRoot, { recursive: true, force: true });
    await rm(storeRoot, { recursive: true, force: true });
  });
  const token = getLeaseWriterFenceToken(storeLease);
  const cases = [
    ['jobStore', new NativeJobStore(path.join(storeRoot, 'jobs')), bindNativeJobStoreWriterFence],
    ['artifactStore', new LocalArtifactStore(path.join(storeRoot, 'artifacts')), bindArtifactStoreWriterFence],
    ['approvalStore', new LocalApprovalStore(path.join(storeRoot, 'approvals.json')), bindApprovalStoreWriterFence],
    ['claimJournal', new ApprovalClaimJournal(path.join(storeRoot, 'claims')), bindApprovalClaimJournalWriterFence],
  ] as const;
  for (const [key, store, bind] of cases) {
    bind(store as never, token);
    await assert.rejects(createAppServer({ dataRoot: serverRoot, projectRepository: repository, [key]: store } as never), /PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH/);
    assert.deepEqual(await readdir(storeRoot), [], `${key} mismatch must be rejected before auxiliary-store initialization`);
  }
});

test('failed server construction does not partially bind an earlier injected store', async (t) => {
  const serverRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-preflight-server-'));
  const foreignRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-preflight-foreign-'));
  const serverLease = await acquireProjectWriterLease(serverRoot, { adjustRootPermissions: false });
  const foreignLease = await acquireProjectWriterLease(foreignRoot, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(serverRoot, 'projects-v1'));
  bindProjectRepository(serverLease, repository);
  t.after(async () => {
    serverLease.releaseSync();
    foreignLease.releaseSync();
    await rm(serverRoot, { recursive: true, force: true });
    await rm(foreignRoot, { recursive: true, force: true });
  });
  const unboundFirst = new NativeJobStore(path.join(serverRoot, 'jobs'));
  const foreignArtifactStore = new LocalArtifactStore(path.join(foreignRoot, 'artifacts'));
  bindArtifactStoreWriterFence(foreignArtifactStore, getLeaseWriterFenceToken(foreignLease));
  await assert.rejects(createAppServer({
    dataRoot: serverRoot, projectRepository: repository, jobStore: unboundFirst, artifactStore: foreignArtifactStore,
  }), /PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH/);
  // If preflight had already bound this earlier dependency to serverLease, the
  // supported subsequent binding to the still-active foreign authority would reject.
  assert.doesNotThrow(() => bindNativeJobStoreWriterFence(unboundFirst, getLeaseWriterFenceToken(foreignLease)));
});
