import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from '../src/server/graceful-shutdown.ts';
import { LocalApprovalStore, bindApprovalStoreWriterFence } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal, bindApprovalClaimJournalWriterFence } from '../src/server/approval-claim-journal.ts';
import { LocalArtifactStore, bindArtifactStoreWriterFence } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { NativeJobStore, bindNativeJobStoreWriterFence } from '../src/server/native-job-store.ts';
import { getLeaseWriterFenceToken } from '../src/server/writer-authority.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  assertProjectRepositoryWritable,
  bindProjectRepository,
  withProjectWriterOperation,
} from '../src/server/writer-authority.ts';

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

test('client disconnect during async approval write keeps writer lock held until handler settles', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-disconnect-approval-'));
  await chmod(root, 0o700);
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  let persistEntered!: () => void;
  let continuePersist!: () => void;
  let handlerSettled!: () => void;
  let responseClosed!: () => void;
  const entered = new Promise<void>((resolve) => { persistEntered = resolve; });
  const persistGate = new Promise<void>((resolve) => { continuePersist = resolve; });
  const settled = new Promise<void>((resolve) => { handlerSettled = resolve; });
  const closed = new Promise<void>((resolve) => { responseClosed = resolve; });

  const approvalStore = new LocalApprovalStore(path.join(root, 'approval-records-v1.json'), {
    assertWritable: () => assertProjectRepositoryWritable(repository),
    persistenceHook: async (commitSnapshot) => {
      persistEntered();
      await persistGate;
      await commitSnapshot();
    },
  });
  await withProjectWriterOperation(repository, () => approvalStore.load());

  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    approvalStore,
  });
  app.post('/__writer-disconnect-approval', async (_req, res) => {
    res.once('close', responseClosed);
    try {
      await approvalStore.create(
        {
          projectId: 'proj-1',
          documentId: 'doc-1',
          sourceSha256: 'a'.repeat(64),
          documentFingerprint: 'fp-1',
          operationDigest: 'b'.repeat(64),
          planId: 'plan-1',
          planVersion: 1,
          capabilities: ['replace-story-content'],
        },
        'operator-1',
        new Date(Date.now() + 60_000).toISOString(),
      );
      if (!res.destroyed) res.status(201).json({ ok: true });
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
  const request = fetch(`http://127.0.0.1:${address.port}/__writer-disconnect-approval`, {
    method: 'POST',
    signal: controller.signal,
  }).catch(() => undefined);

  await entered;
  controller.abort();
  await closed;

  let shutdownSettled = false;
  const shutdown = closeServerAndDrainWriter(listener, { close: async () => undefined }, lease).then(() => {
    shutdownSettled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(shutdownSettled, false, 'shutdown must not complete while async approval handler is still unsettled');
  await access(lockPath);
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));

  continuePersist();
  await settled;
  await request;
  await shutdown;
  assert.equal(shutdownSettled, true);
  await assert.rejects(access(lockPath));

  const reloaded = new LocalApprovalStore(path.join(root, 'approval-records-v1.json'));
  const records = await reloaded.load();
  assert.equal(records.length, 1, 'admitted approval write completed cleanly before lock release');

  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('client disconnect during async execution-authority route keeps writer lock held until handler settles', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-disconnect-ea-'));
  await chmod(root, 0o700);
  const authorityRoot = path.join(root, 'execution-authority-v1');
  await mkdir(authorityRoot, { recursive: true, mode: 0o700 });
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true }).close();

  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  const { registerExecutionAuthorityRoutes } = await import('../src/server/execution-authority-routes.ts');
  let resolveEntered!: () => void;
  let continueResolve!: () => void;
  let responseClosed!: () => void;
  const entered = new Promise<void>((resolve) => { resolveEntered = resolve; });
  const resolveGate = new Promise<void>((resolve) => { continueResolve = resolve; });
  const closed = new Promise<void>((resolve) => { responseClosed = resolve; });

  const expressModule = await import('express');
  const { captureRawBodyText } = await import('../src/server/strict-json-preflight.ts');
  const eaApp = expressModule.default();
  eaApp.use(expressModule.default.json({ verify: captureRawBodyText }));
  eaApp.use((_req, res, next) => {
    res.once('close', responseClosed);
    next();
  });
  registerExecutionAuthorityRoutes(eaApp, {
    authenticate: () => 'operator-1',
    resolveScope: async () => {
      resolveEntered();
      await resolveGate;
      return { productionRunId: 'prod-run-disconnect-1', kind: 'synthetic-disconnect-test' };
    },
    openAuthority: () => openExecutionAuthority({
      dataRoot: authorityRoot,
      assertWritable: () => assertProjectRepositoryWritable(repository),
    }),
    execute: async () => ({ ok: true }),
    runWithWriterScope: <T>(operation: () => Promise<T>) => withProjectWriterOperation(repository, operation),
  });

  const listener = eaApp.listen(0, '127.0.0.1');
  t.after(async () => { if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve())); });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');

  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${address.port}/api/operations/execution-authority/create-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopeRequest: { id: 'scope-1' } }),
    signal: controller.signal,
  }).catch(() => undefined);

  await entered;
  controller.abort();
  await closed;

  let shutdownSettled = false;
  const shutdown = closeServerAndDrainWriter(listener, { close: async () => undefined }, lease).then(() => {
    shutdownSettled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(shutdownSettled, false, 'shutdown must wait for execution-authority handler promise settlement');
  await access(lockPath);
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));

  continueResolve();
  await request;
  await shutdown;
  assert.equal(shutdownSettled, true);
  await assert.rejects(access(lockPath));

  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('all five auxiliary stores fail closed after lease release or lock inode replacement without partial writes', async (t) => {
  const sampleScope = {
    projectId: 'proj-fence',
    documentId: 'doc-fence',
    sourceSha256: 'a'.repeat(64),
    documentFingerprint: 'fp-fence',
    operationDigest: 'b'.repeat(64),
    planId: 'plan-fence',
    planVersion: 1,
    capabilities: ['replace-story-content'],
  };

  for (const mode of ['released', 'invalidated'] as const) {
    await t.test(`mode=${mode}`, async (subtest) => {
      const root = await mkdtemp(path.join(os.tmpdir(), `folioweave-store-fence-${mode}-`));
      await chmod(root, 0o700);
      const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
      const repository = new ProjectRepository(path.join(root, 'projects-v1'));
      bindProjectRepository(lease, repository);
      await repository.ensureInitialized();
      subtest.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

      const guard = () => assertProjectRepositoryWritable(repository);
      const expectedError = mode === 'released'
        ? /PROJECT_WRITER_AUTHORITY_RELEASED/
        : /PROJECT_WRITER_AUTHORITY_INVALIDATED/;

      const artifactDir = path.join(root, 'artifacts-v1');
      const jobDir = path.join(root, 'native-jobs-v1');
      const approvalPath = path.join(root, 'approval-records-v1.json');
      const claimDir = path.join(root, 'approval-claims-v1');
      const eaDir = path.join(root, 'execution-authority-v1');
      await mkdir(eaDir, { recursive: true, mode: 0o700 });

      const artifactStore = new LocalArtifactStore(artifactDir, { assertWritable: guard });
      const jobStore = new NativeJobStore(jobDir, { assertWritable: guard });
      const approvalStore = new LocalApprovalStore(approvalPath, { assertWritable: guard });
      const claimJournal = new ApprovalClaimJournal(claimDir, { approvalStorePath: approvalPath, assertWritable: guard });
      const authority = openExecutionAuthority({ dataRoot: eaDir, initialize: true, assertWritable: guard });
      subtest.after(() => authority.close());

      await artifactStore.load();
      await jobStore.load();
      await approvalStore.load();
      await claimJournal.load();

      // Seed one valid record per store while lease is active
      const seededSource = await artifactStore.putSource({ projectId: 'proj-fence', bytes: Buffer.from('seed-source') });
      const seededJob = await jobStore.create({
        projectId: 'proj-fence',
        idempotencyKey: 'seed-job',
        requestDigest: 'c'.repeat(64),
        mode: 'inspect',
        documentId: 'doc-fence',
        sourceArtifactId: seededSource.artifactId,
        sourceSha256: seededSource.sha256,
        issuePlanId: 'plan-fence',
        issuePlanVersion: 1,
        operationDigest: 'b'.repeat(64),
      });
      const seededApproval = await approvalStore.create(sampleScope, 'operator-1', new Date(Date.now() + 60_000).toISOString());
      const seededRun = authority.createRun({ actorId: 'operator-1', scope: { productionRunId: 'prod-run-seed-1', seeded: true } });

      // Snapshot on-disk state before revoking/invalidating lease
      const artifactManifestBefore = await readFile(path.join(artifactDir, 'artifact-manifest-v1.json'));
      const sourceBlobsBefore = (await readdir(path.join(artifactDir, 'objects', 'source'))).sort();
      const jobJournalBefore = await readFile(path.join(jobDir, 'jobs.journal'));
      const approvalSnapshotBefore = await readFile(approvalPath);
      const claimFilesBefore = (await readdir(claimDir)).sort();

      // Trigger lease release or lock inode replacement
      const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
      if (mode === 'released') {
        await lease.release();
      } else {
        await unlink(lockPath);
        await writeFile(lockPath, 'replacement-lock-inode');
      }

      // 1. LocalArtifactStore must reject writes without leaving blobs or manifest changes
      await assert.rejects(
        artifactStore.putSource({ projectId: 'proj-fence', bytes: Buffer.from('blocked-artifact') }),
        expectedError,
      );
      await assert.rejects(
        artifactStore.cleanupEligibleDerivatives(),
        expectedError,
      );
      assert.deepEqual(await readFile(path.join(artifactDir, 'artifact-manifest-v1.json')), artifactManifestBefore);
      assert.deepEqual((await readdir(path.join(artifactDir, 'objects', 'source'))).sort(), sourceBlobsBefore);

      // 2. NativeJobStore must reject mutations without appending to jobs.journal
      await assert.rejects(
        jobStore.create({
          projectId: 'proj-fence',
          idempotencyKey: 'blocked-job',
          requestDigest: 'd'.repeat(64),
          mode: 'inspect',
          documentId: 'doc-fence',
          sourceArtifactId: seededSource.artifactId,
          sourceSha256: seededSource.sha256,
          issuePlanId: 'plan-fence',
          issuePlanVersion: 1,
          operationDigest: 'b'.repeat(64),
        }),
        expectedError,
      );
      await assert.rejects(jobStore.transition(seededJob.jobId, 'running'), expectedError);
      assert.deepEqual(await readFile(path.join(jobDir, 'jobs.journal')), jobJournalBefore);

      // 3. LocalApprovalStore must reject create, revoke, and consume without modifying snapshot
      await assert.rejects(
        approvalStore.create(sampleScope, 'operator-1', new Date(Date.now() + 60_000).toISOString()),
        expectedError,
      );
      await assert.rejects(approvalStore.revoke(seededApproval.approvalId, 'operator-1'), expectedError);
      await assert.rejects(approvalStore.consume(seededApproval.approvalId, sampleScope, 'operator-1'), expectedError);
      assert.deepEqual(await readFile(approvalPath), approvalSnapshotBefore);

      // 4. ApprovalClaimJournal must reject reconcileApprovalClaims and admission writes
      await assert.rejects(
        claimJournal.reconcileApprovalClaims({ approvalStore, jobStore }),
        expectedError,
      );
      assert.deepEqual((await readdir(claimDir)).sort(), claimFilesBefore);

      // 5. openExecutionAuthority must reject transactions and commit no SQLite rows
      assert.throws(
        () => authority.createRun({ actorId: 'operator-1', scope: { productionRunId: 'prod-run-blocked-1', blocked: true } }),
        expectedError,
      );
      assert.throws(
        () => authority.issueApproval({ runId: seededRun.runId, actorId: 'operator-1', expiresAt: Date.now() + 60_000 }),
        expectedError,
      );
      // Verify SQLite state still has only the seeded run with no approvals
      const reader = openExecutionAuthority({ dataRoot: eaDir });
      try {
        const status = reader.getRunStatus(seededRun.runId, 'operator-1');
        assert.equal(status.state, 'created');
        assert.equal(status.admissionId, null);
      } finally {
        reader.close();
      }

      if (mode === 'invalidated') {
        await access(lockPath);
      }
    });
  }
});

test('openExecutionAuthority rolls back SQLite transaction when writer authority is invalidated before COMMIT', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-ea-commit-fence-'));
  await chmod(root, 0o700);
  const eaDir = path.join(root, 'execution-authority-v1');
  await mkdir(eaDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));

  let calls = 0;
  let failOnThirdTransactionCheck = false;
  const authority = openExecutionAuthority({
    dataRoot: eaDir,
    initialize: true,
    assertWritable: () => {
      if (!failOnThirdTransactionCheck) return;
      calls += 1;
      // In transaction(): call 1 = before BEGIN IMMEDIATE, call 2 = before fn(), call 3 = before COMMIT
      if (calls === 3) throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
    },
  });
  t.after(() => authority.close());

  const seeded = authority.createRun({ actorId: 'operator-1', scope: { productionRunId: 'prod-run-rollback-1', step: 1 } });
  failOnThirdTransactionCheck = true;
  assert.throws(
    () => authority.issueApproval({ runId: seeded.runId, actorId: 'operator-1', expiresAt: Date.now() + 60_000 }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  // Confirm ROLLBACK left the run in 'created' state with no approval row and DB unpoisoned
  failOnThirdTransactionCheck = false;
  const status = authority.getRunStatus(seeded.runId, 'operator-1');
  assert.equal(status.state, 'created');
  assert.equal(status.admissionId, null);
});

test('disconnecting a client during an async route handler keeps .folioweave-active.lock until the handler promise resolves', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-async-disconnect-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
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

test('invalidating the lock file causes auxiliary-store mutation routes to return HTTP 503 without writing to disk', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-http-fence-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });

  const { buildSyntheticIdmlBuffer } = await import('../packages/fixtures/src/index.ts');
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
