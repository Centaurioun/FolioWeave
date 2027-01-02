import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { createReadOnlyNativeDiscoverySessionStore } from '../r01/read-only-store-facades.ts';
import { initializeBoundServerStores } from '../r01/server-startup-helpers.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from '../src/server/graceful-shutdown.ts';
import { LocalArtifactStore, bindArtifactStoreWriterFence } from '../src/server/artifact-store.ts';
import { ApprovalClaimJournal, bindApprovalClaimJournalWriterFence } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, bindApprovalStoreWriterFence } from '../src/server/approval-store.ts';
import { NativeJobStore, bindNativeJobStoreWriterFence } from '../src/server/native-job-store.ts';
import { getLeaseWriterFenceToken } from '../src/server/writer-authority.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository, withProjectWriterOperation } from '../src/server/writer-authority.ts';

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
  const { mkdir, readdir, readFile, unlink, writeFile } = await import('node:fs/promises');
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
  const { unlink, writeFile } = await import('node:fs/promises');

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

test('read-only facades reject every mutating method across all five auxiliary stores without touching disk', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-readonly-facades-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repository = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const { jobStore, artifactStore, approvalStore, claimJournal } = await initializeBoundServerStores({
    dataRoot: root,
    readOnly: true,
    repository,
  });
  const discoveryStore = createReadOnlyNativeDiscoverySessionStore(
    new NativeDiscoverySessionStore(path.join(root, 'native-discovery-v1', 'journal.json'), {
      enabled: true,
      readOnly: true,
      fencePolicy: { mode: 'explicit-unfenced', reason: 'unit-test' },
    }),
  );

  // 1. NativeJobStore write methods
  await assert.rejects(jobStore.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(jobStore.loadReadOnly(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  assert.deepEqual(await jobStore.list(), []);
  assert.equal(await jobStore.get('job-1'), null);
  await assert.rejects(
    jobStore.create({
      projectId: 'project-1',
      idempotencyKey: 'idem-1',
      requestDigest: 'a'.repeat(64),
      mode: 'inspect',
      documentId: 'doc-1',
      sourceArtifactId: 'art-1',
      sourceSha256: 'b'.repeat(64),
      issuePlanId: 'plan-1',
      issuePlanVersion: 1,
    }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(jobStore.transition('job-1', 'running'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(jobStore.recordWorkerLifecycle('job-1', {} as never), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(jobStore.recordHostChannelLifecycle('job-1', {} as never), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(
    jobStore.recordIdmlInddLineage('job-1', {} as never, {
      issuePlanId: 'plan-1',
      issuePlanVersion: 1,
      issuePlanDigest: 'e'.repeat(64),
    }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(jobStore.recover(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(jobStore.reload(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(jobStore.reloadAndReconcile(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  // 2. LocalArtifactStore write methods
  await assert.rejects(artifactStore.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(artifactStore.loadReadOnly(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  assert.deepEqual(await artifactStore.list(), []);
  assert.equal(await artifactStore.get('art_11111111-1111-4111-8111-111111111111'), null);
  assert.deepEqual(await artifactStore.audit(), { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });
  await assert.rejects(
    artifactStore.putSource({ projectId: 'project-1', bytes: Buffer.from('synthetic') }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(
    artifactStore.putDerivative({
      projectId: 'project-1',
      sourceArtifactId: 'art-1',
      jobId: 'job-1',
      bytes: Buffer.from('synthetic'),
    }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(
    artifactStore.putReport({
      projectId: 'project-1',
      sourceArtifactId: 'art-1',
      jobId: 'job-1',
      bytes: Buffer.from('synthetic'),
    }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(artifactStore.recordMaterialization({} as never), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(artifactStore.cleanupEligibleDerivatives(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  // 3. LocalApprovalStore write methods
  const sampleScope = {
    projectId: 'project-1',
    documentId: 'doc-1',
    sourceSha256: 'b'.repeat(64),
    documentFingerprint: 'c'.repeat(64),
    operationDigest: 'd'.repeat(64),
    planId: 'plan-1',
    planVersion: 1,
    capabilities: ['inspect'],
  };
  await assert.rejects(approvalStore.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(approvalStore.loadReadOnly(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  assert.equal(await approvalStore.get('approval-1'), null);
  await assert.rejects(approvalStore.reload(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(
    approvalStore.create(sampleScope, 'actor-1', new Date(Date.now() + 60_000).toISOString()),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(approvalStore.revoke('approval-1', 'actor-1'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(approvalStore.consume('approval-1', sampleScope, 'actor-1'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  // 4. ApprovalClaimJournal write methods
  await assert.rejects(claimJournal.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(claimJournal.loadReadOnly(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  assert.deepEqual(await claimJournal.listClaims(), []);
  await assert.rejects(
    claimJournal.reconcileApprovalClaims({ approvalStore, jobStore }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(claimJournal.markDispatched('claim-1', jobStore), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(claimJournal.markUnknownOutcome('claim-1', jobStore, 'reason'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(
    claimJournal.reconcileClaimOutcome('claim-1', { outcome: 'aborted' } as never, jobStore),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(claimJournal.executeFencedAdmission({} as never), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  // 5. NativeDiscoverySessionStore write methods
  assert.equal(discoveryStore.enabled, false);
  assert.equal(await discoveryStore.activationReady(), false);
  await assert.rejects(discoveryStore.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(discoveryStore.activate('21.6.0', 'uxp-9.3.0-local'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(discoveryStore.accept('a'.repeat(43), Buffer.from('{}')), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(discoveryStore.rejectInput('a'.repeat(43)), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(discoveryStore.revoke('11111111-1111-4111-8111-111111111111'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  assert.deepEqual(await readdir(root, { recursive: true }), [], 'read-only facades must never write to disk');
});

test('read-only discovery store reports expired active records without modifying journal.json', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-readonly-discovery-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { chmod, mkdir, readFile, stat, writeFile } = await import('node:fs/promises');
  const discoveryDir = path.join(root, 'native-discovery-v1');
  const journalPath = path.join(discoveryDir, 'journal.json');
  await mkdir(discoveryDir, { recursive: true, mode: 0o700 });
  await chmod(discoveryDir, 0o700);

  const sessionId = '11111111-1111-4111-8111-111111111111';
  const requestId = '22222222-2222-4222-8222-222222222222';
  const issuedAt = '2026-01-01T00:00:00.000Z';
  const expiresAt = '2026-01-01T00:05:00.000Z';
  const afterExpiryMs = Date.parse('2026-01-01T00:10:00.000Z');
  const initialJournal = JSON.stringify({
    version: 1,
    records: [
      {
        protocolVersion: 'folio-native-host-discovery-v1',
        sessionId,
        requestId,
        credentialDigest: 'a'.repeat(64),
        issuedAt,
        expiresAt,
        expectedHostVersion: '21.6.0',
        expectedUxpVersion: 'uxp-9.3.0-local',
        state: 'active',
      },
    ],
  });
  await writeFile(journalPath, initialJournal, { mode: 0o600 });
  await chmod(journalPath, 0o600);
  const beforeBytes = await readFile(journalPath);
  const beforeMtimeMs = (await stat(journalPath)).mtimeMs;

  const store = createReadOnlyNativeDiscoverySessionStore(
    new NativeDiscoverySessionStore(journalPath, { fencePolicy: { mode: 'explicit-unfenced', reason: 'read-only-server' }, readOnly: true, now: () => afterExpiryMs }),
  );
  const expected = { sessionId, state: 'expired', expiresAt };
  assert.deepEqual(await store.status(sessionId), expected);
  assert.deepEqual(await store.list(), [expected]);
  assert.deepEqual(await readFile(journalPath), beforeBytes, 'read-only discovery status must not rewrite journal.json');
  assert.equal((await stat(journalPath)).mtimeMs, beforeMtimeMs, 'read-only discovery status must not touch journal.json mtime');
});

test('read-only startup loads populated auxiliary stores on read-only directories and serves allowed HTTP routes without mutating disk', async (t) => {
  const { chmod, readFile, realpath } = await import('node:fs/promises');
  const express = (await import('express')).default;
  const { LocalPairing } = await import('../src/server/local-pairing.ts');
  const { NativeHostChannelService } = await import('../src/server/native-channel-service.ts');
  const { registerPostJsonNativeTransportRoutes } = await import('../r01/native-transport-routes.ts');
  const { resolveApprovalStorePath } = await import('../r01/server-startup-helpers.ts');

  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-readonly-populated-')));
  const lockedDirs: string[] = [];
  t.after(async () => {
    for (const dir of [...lockedDirs].reverse()) {
      await chmod(dir, 0o700).catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true });
  });

  // Populate repository and all four auxiliary stores using a real writer lease.
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const fenceToken = getLeaseWriterFenceToken(lease);
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;

  const writerJobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'), { fenceToken });
  const writerArtifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'), { fenceToken });
  const writerApprovalStore = new LocalApprovalStore(resolveApprovalStorePath(root), { fenceToken });
  const writerClaimJournal = new ApprovalClaimJournal(path.join(root, 'approval-claims-v1'), {
    fenceToken,
    approvalStorePath: writerApprovalStore.getStoragePath(),
  });
  await Promise.all([
    writerJobStore.load(),
    writerArtifactStore.load(),
    writerApprovalStore.load(),
    writerClaimJournal.load(),
  ]);

  const artifactPayload = Buffer.from('{"synthetic":true,"kind":"report"}', 'utf8');
  const storedArtifact = await writerArtifactStore.putSource({
    projectId: project.projectId,
    bytes: artifactPayload,
    validationStatus: 'structural',
  });
  const createdJob = await writerJobStore.create({
    projectId: project.projectId,
    idempotencyKey: 'readonly-route-job-1',
    requestDigest: 'a'.repeat(64),
    mode: 'inspect',
    documentId: 'doc-readonly-1',
    sourceArtifactId: storedArtifact.artifactId,
    sourceSha256: storedArtifact.sha256,
    issuePlanId: 'plan-readonly-1',
    issuePlanVersion: 1,
  });
  await writerJobStore.transition(createdJob.jobId, 'running');
  await writerJobStore.transition(createdJob.jobId, 'succeeded', { resultArtifactIds: [storedArtifact.artifactId] });
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const channelExpiresIso = new Date(nowMs + 30_000).toISOString();
  const approvalExpiresIso = new Date(nowMs + 300_000).toISOString();
  const channelSessionId = 'a'.repeat(32);
  await writerJobStore.recordHostChannelLifecycle(createdJob.jobId, {
    sessionId: channelSessionId,
    requestId: '22222222-2222-4222-8222-222222222222',
    credentialDigest: 'c'.repeat(64),
    nonceDigest: 'd'.repeat(64),
    targetScopeDigest: 'e'.repeat(64),
    activationScopeDigest: 'f'.repeat(64),
    expectedHostVersion: '21.6.0',
    expectedUxpVersion: '9.3.0',
    pluginSha256: '1'.repeat(64),
    phase: 'pairing-active',
    issuedAt: nowIso,
    expiresAt: channelExpiresIso,
    updatedAt: nowIso,
  });
  const createdApproval = await writerApprovalStore.create(
    {
      projectId: project.projectId,
      documentId: 'doc-readonly-1',
      sourceSha256: storedArtifact.sha256,
      documentFingerprint: '2'.repeat(64),
      operationDigest: '3'.repeat(64),
      planId: 'plan-readonly-1',
      planVersion: 1,
      capabilities: ['inspect'],
    },
    'local-operator-1',
    approvalExpiresIso,
  );
  lease.releaseSync();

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

  // Remove write permission from auxiliary store directories to prove read-only loading never writes.
  for (const dir of [
    path.join(root, 'native-jobs-v1'),
    path.join(root, 'artifacts-v1', 'objects', 'source'),
    path.join(root, 'artifacts-v1', 'objects', 'derivative'),
    path.join(root, 'artifacts-v1', 'objects', 'report'),
    path.join(root, 'artifacts-v1', 'objects'),
    path.join(root, 'artifacts-v1'),
    path.join(root, 'approval-claims-v1'),
  ]) {
    await chmod(dir, 0o500);
    lockedDirs.push(dir);
  }

  // 1. Verify read-only initializeBoundServerStores loads all four stores on 0500 directories.
  const readOnlyRepo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const readOnlyStores = await initializeBoundServerStores({
    dataRoot: root,
    readOnly: true,
    repository: readOnlyRepo,
  });
  assert.equal((await readOnlyStores.jobStore.list()).length, 1);
  assert.equal((await readOnlyStores.artifactStore.get(storedArtifact.artifactId))?.sha256, storedArtifact.sha256);
  assert.equal((await readOnlyStores.approvalStore.get(createdApproval.approvalId))?.actorId, 'local-operator-1');
  assert.deepEqual(await readOnlyStores.claimJournal.listClaims(), []);

  // 2. Verify GET /api/render-jobs and GET /api/artifacts/:artifactId/download on a read-only app server.
  const app = await createAppServer({ dataRoot: root, readOnly: true, projectRepository: readOnlyRepo });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = {
    'X-FolioWeave-Local-Token': app.locals.localApiToken as string,
    Origin: origin,
  };

  const jobsRes = await fetch(`${origin}/api/render-jobs?projectId=${encodeURIComponent(project.projectId)}`, { headers });
  assert.equal(jobsRes.status, 200);
  const jobsBody = (await jobsRes.json()) as { jobs: Array<{ jobId: string; state: string; resultArtifactIds: string[] }> };
  assert.equal(jobsBody.jobs.length, 1);
  assert.equal(jobsBody.jobs[0]!.jobId, createdJob.jobId);
  assert.equal(jobsBody.jobs[0]!.state, 'succeeded');
  assert.deepEqual(jobsBody.jobs[0]!.resultArtifactIds, [storedArtifact.artifactId]);

  const artifactRes = await fetch(`${origin}/api/artifacts/${encodeURIComponent(storedArtifact.artifactId)}/download`, { headers });
  assert.equal(artifactRes.status, 200);
  assert.equal(artifactRes.headers.get('x-artifact-sha256'), storedArtifact.sha256);
  assert.deepEqual(Buffer.from(await artifactRes.arrayBuffer()), artifactPayload);

  // 3. Verify GET /api/native-channel/sessions/:jobId returns HTTP 200 on the read-only job store.
  const pairingSecret = 'readonly-channel-pairing-secret-0123456789abcdef';
  const localPairing = new LocalPairing(pairingSecret);
  const paired = localPairing.pair(pairingSecret);
  assert.ok(paired);
  const channelService = new NativeHostChannelService({
    artifacts: readOnlyStores.artifactStore,
    jobs: readOnlyStores.jobStore,
    lookupCurrent: async () => null,
    materializationWorkspace: path.join(root, 'materializations'),
  });
  const channelApp = express();
  registerPostJsonNativeTransportRoutes({
    app: channelApp,
    localPairing,
    nativeChannel: channelService,
    nativeDiscovery: { enabled: false } as never,
    discoveryEndpointOrigin: undefined,
    isStandardLoopbackApiRequest: () => true,
    isSameOriginLoopbackBrowserRequest: () => true,
    assertWritable: () => { throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED'); },
    wrapWriterRoute: (handler: unknown) => handler,
  } as never);
  const channelListener = channelApp.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => channelListener.close(() => resolve())); });
  await new Promise<void>((resolve) => channelListener.once('listening', resolve));
  const channelAddr = channelListener.address();
  assert.ok(channelAddr && typeof channelAddr !== 'string');
  const sessionRes = await fetch(
    `http://127.0.0.1:${channelAddr.port}/api/native-channel/sessions/${encodeURIComponent(createdJob.jobId)}`,
    { headers: { Cookie: `folio_local_session=${paired.sessionToken}` } },
  );
  assert.equal(sessionRes.status, 200);
  const sessionBody = (await sessionRes.json()) as {
    session: { sessionId: string; durablePhase: string; reconciliationRequired: boolean };
  };
  assert.equal(sessionBody.session.sessionId, channelSessionId);
  assert.equal(sessionBody.session.durablePhase, 'pairing-active');
  assert.equal(sessionBody.session.reconciliationRequired, true);

  assert.deepEqual(await snapshotTree(), beforeDisk, 'read-only startup and route reads must not create or modify any file on disk');
});

test('read-only loaders replay complete lines and record torn-tail diagnostics without truncating journals or writing sidecars', async (t) => {
  const { appendFile, chmod, mkdir, readFile, writeFile } = await import('node:fs/promises');
  const { encodeApprovalClaimEvent } = await import('../src/server/r02/claim-journal-codec.ts');
  const { CLAIM_JOURNAL_FILENAME } = await import('../src/server/r02/claim-journal-io.ts');

  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-readonly-torn-tail-'));
  const jobsRoot = path.join(root, 'native-jobs-v1');
  const claimsRoot = path.join(root, 'approval-claims-v1');
  t.after(async () => {
    await chmod(jobsRoot, 0o700).catch(() => undefined);
    await chmod(claimsRoot, 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  // Seed NativeJobStore with one complete job and an unterminated torn tail.
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const fenceToken = getLeaseWriterFenceToken(lease);
  const writerJobs = new NativeJobStore(jobsRoot, { fenceToken });
  await writerJobs.load();
  const job = await writerJobs.create({
    projectId: 'project-torn-1',
    idempotencyKey: 'idem-torn-1',
    requestDigest: 'a'.repeat(64),
    mode: 'inspect',
    documentId: 'doc-torn-1',
    sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111',
    sourceSha256: 'b'.repeat(64),
    issuePlanId: 'plan-torn-1',
    issuePlanVersion: 1,
  });
  lease.releaseSync();

  const jobsJournalPath = path.join(jobsRoot, 'jobs.journal');
  await appendFile(jobsJournalPath, '{"sequence":2,"partial_torn_tail":');
  const jobsBeforeBytes = await readFile(jobsJournalPath);

  // Seed ApprovalClaimJournal with one complete claim event and an unterminated torn tail.
  await mkdir(claimsRoot, { recursive: true, mode: 0o700 });
  await chmod(claimsRoot, 0o700);
  const claimId = '22222222-2222-4222-8222-222222222222';
  const { line: validClaimLine } = encodeApprovalClaimEvent({
    sequence: 1,
    previousDigest: '0'.repeat(64),
    occurredAtMs: Date.parse('2026-01-01T00:00:00.000Z'),
    input: {
      claimId,
      approvalId: '33333333-3333-4333-8333-333333333333',
      actorId: 'local-operator-1',
      projectId: 'project-torn-1',
      idempotencyKey: 'idem-claim-torn-1',
      requestDigest: '1'.repeat(64),
      mode: 'inspect',
      bindingDigest: '2'.repeat(64),
      operationDigest: 'e'.repeat(64),
      resolvedTargetDigest: 'f'.repeat(64),
      sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111',
      expiresAt: '2026-01-01T00:10:00.000Z',
      state: 'claim_pending',
    },
  });
  const claimsJournalPath = path.join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  await writeFile(claimsJournalPath, `${validClaimLine}{"sequence":2,"torn_claim":`, { mode: 0o600 });
  await chmod(claimsJournalPath, 0o600);
  const claimsBeforeBytes = await readFile(claimsJournalPath);

  // Lock both directories read-only before running loadReadOnly().
  await chmod(jobsRoot, 0o500);
  await chmod(claimsRoot, 0o500);

  const readOnlyJobs = new NativeJobStore(jobsRoot);
  await readOnlyJobs.loadReadOnly();
  assert.equal((await readOnlyJobs.get(job.jobId))?.jobId, job.jobId);
  assert.equal(readOnlyJobs.getRecoveryDiagnostics().length, 1);
  assert.match(readOnlyJobs.getRecoveryDiagnostics()[0]!, /unterminated/i);
  assert.deepEqual(await readFile(jobsJournalPath), jobsBeforeBytes);
  assert.deepEqual((await readdir(jobsRoot)).sort(), ['jobs.journal']);

  const readOnlyClaims = new ApprovalClaimJournal(claimsRoot);
  await readOnlyClaims.loadReadOnly();
  assert.equal((await readOnlyClaims.getClaim(claimId))?.state, 'claim_pending');
  assert.equal(readOnlyClaims.getRecoveryDiagnostics().length, 1);
  assert.match(readOnlyClaims.getRecoveryDiagnostics()[0]!, /unterminated/i);
  assert.deepEqual(await readFile(claimsJournalPath), claimsBeforeBytes);
  assert.deepEqual((await readdir(claimsRoot)).sort(), [CLAIM_JOURNAL_FILENAME]);
});

test('GET /api/artifacts/:artifactId/download maps unloaded store to HTTP 503 and corrupted artifact bytes to HTTP 409', async (t) => {
  const { writeFile } = await import('node:fs/promises');
  const express = (await import('express')).default;
  const { registerWorkspaceRoutes } = await import('../r01/workspace-routes.ts');

  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-artifact-download-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Case 1: Unloaded artifact store must return HTTP 503, not a misleading HTTP 409 integrity failure.
  const unloadedStore = new LocalArtifactStore(path.join(root, 'unloaded-artifacts'));
  const unloadedApp = express();
  registerWorkspaceRoutes({
    app: unloadedApp,
    repository: {} as never,
    artifactStore: unloadedStore,
    storyFlowReviewService: {} as never,
    isSupportedDownloadRequest: () => true,
    wrapWriterRoute: (handler: unknown) => handler,
    persistCommittedSourceArtifact: async () => undefined,
  } as never);
  const unloadedListener = unloadedApp.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => unloadedListener.close(() => resolve())); });
  await new Promise<void>((resolve) => unloadedListener.once('listening', resolve));
  const unloadedAddr = unloadedListener.address();
  assert.ok(unloadedAddr && typeof unloadedAddr !== 'string');
  const unloadedRes = await fetch(
    `http://127.0.0.1:${unloadedAddr.port}/api/artifacts/art_11111111-1111-4111-8111-111111111111/download`,
  );
  assert.equal(unloadedRes.status, 503);

  // Case 2: Genuine artifact integrity corruption must still return HTTP 409.
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const fenceToken = getLeaseWriterFenceToken(lease);
  const artifactsRoot = path.join(root, 'artifacts-v1');
  const store = new LocalArtifactStore(artifactsRoot, { fenceToken });
  await store.load();
  const artifact = await store.putSource({ projectId: 'project-1', bytes: Buffer.from('original-bytes', 'utf8') });
  lease.releaseSync();
  await writeFile(path.join(artifactsRoot, 'objects', 'source', `${artifact.artifactId}.blob`), Buffer.from('corrupted-byte', 'utf8'), { mode: 0o600 });

  const corruptApp = express();
  registerWorkspaceRoutes({
    app: corruptApp,
    repository: {} as never,
    artifactStore: store,
    storyFlowReviewService: {} as never,
    isSupportedDownloadRequest: () => true,
    wrapWriterRoute: (handler: unknown) => handler,
    persistCommittedSourceArtifact: async () => undefined,
  } as never);
  const corruptListener = corruptApp.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => corruptListener.close(() => resolve())); });
  await new Promise<void>((resolve) => corruptListener.once('listening', resolve));
  const corruptAddr = corruptListener.address();
  assert.ok(corruptAddr && typeof corruptAddr !== 'string');
  const corruptRes = await fetch(
    `http://127.0.0.1:${corruptAddr.port}/api/artifacts/${encodeURIComponent(artifact.artifactId)}/download`,
  );
  assert.equal(corruptRes.status, 409);
});
