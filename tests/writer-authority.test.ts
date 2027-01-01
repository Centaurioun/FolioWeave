import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { attachSpaFrontend, createAppServer } from '../server.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from '../src/server/graceful-shutdown.ts';
import { LocalArtifactStore, bindArtifactStoreWriterFence } from '../src/server/artifact-store.ts';
import { ApprovalClaimJournal, bindApprovalClaimJournalWriterFence } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, bindApprovalStoreWriterFence } from '../src/server/approval-store.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { NativeJobStore, bindNativeJobStoreWriterFence } from '../src/server/native-job-store.ts';
import { createReadOnlyNativeDiscoverySessionStore } from '../r01/read-only-store-facades.ts';
import { initializeBoundServerStores } from '../r01/server-startup-helpers.ts';
import type { RegisteredApiRoute } from '../r01/server-context.ts';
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

test('non-canonical /API/* paths return HTTP 400 API_PATH_CASE_INVALID before auth, routing, or SPA fallback', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-canonical-api-'));
  const distDir = path.join(root, 'dist');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(distDir, { recursive: true });
  await writeFile(path.join(distDir, 'index.html'), '<!doctype html><html><head></head><body>SPA</body></html>', 'utf8');

  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();
  lease.releaseSync();

  const repository = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const app = await createAppServer({ dataRoot: root, projectRepository: repository, readOnly: true });
  await attachSpaFrontend(app, { mode: 'static', distPath: distDir });

  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const token = app.locals.localApiToken as string;
  const headers = {
    'X-FolioWeave-Local-Token': token,
    Origin: origin,
    'Content-Type': 'application/json',
  };

  const before = await readdir(root, { recursive: true });
  const nonCanonicalCases: Array<[string, string]> = [
    ['POST', '/API/render-jobs'],
    ['POST', '/Api/projects'],
    ['GET', '/API/nonexistent'],
    ['GET', '/aPi/projects'],
    ['GET', '/API'],
  ];
  for (const [method, reqPath] of nonCanonicalCases) {
    const res = await fetch(`${origin}${reqPath}`, {
      method,
      headers,
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    assert.equal(res.status, 400, `${method} ${reqPath} must return HTTP 400`);
    assert.equal(res.headers.get('cache-control'), 'no-store', `${method} ${reqPath} must set Cache-Control: no-store`);
    assert.equal(res.headers.get('set-cookie'), null, `${method} ${reqPath} must never emit Set-Cookie`);
    const text = await res.text();
    assert.equal(text.includes(token), false, `${method} ${reqPath} must never leak local API token`);
    assert.deepEqual(JSON.parse(text), { error: 'API_PATH_CASE_INVALID' });
  }

  // Canonical /api/* with mixed-case dynamic parameter routes normally and never hits SPA fallback.
  const mixedParamRes = await fetch(`${origin}/api/projects/Project-MixedCase`, { headers });
  assert.equal(mixedParamRes.status, 404);
  assert.equal(mixedParamRes.headers.get('set-cookie'), null);

  // Canonical /api/* with malformed JSON still uses createApiErrorHandler.
  const badJsonRes = await fetch(`${origin}/api/projects`, {
    method: 'POST',
    headers,
    body: '{malformed-json',
  });
  assert.equal(badJsonRes.status, 400);
  assert.equal(badJsonRes.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await badJsonRes.json(), { error: 'API_REQUEST_INVALID' });

  // Defense-in-depth: attachSpaFrontend itself skips any mixed-case /API/* path even without edge middleware.
  const expressModule = await import('express');
  const bareApp = expressModule.default();
  bareApp.locals.localApiToken = token;
  await attachSpaFrontend(bareApp, { mode: 'static', distPath: distDir });
  const bareListener = bareApp.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise<void>((resolve) => bareListener.close(() => resolve())); });
  await new Promise<void>((resolve) => bareListener.once('listening', resolve));
  const bareAddr = bareListener.address();
  assert.ok(bareAddr && typeof bareAddr !== 'string');
  const bareRes = await fetch(`http://127.0.0.1:${bareAddr.port}/API/nonexistent`);
  assert.equal(bareRes.status, 404);
  assert.equal(bareRes.headers.get('set-cookie'), null);
  assert.equal((await bareRes.text()).includes(token), false);

  assert.deepEqual(await readdir(root, { recursive: true }), before);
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
  await assert.rejects(approvalStore.reload(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(
    approvalStore.create(sampleScope, 'actor-1', new Date(Date.now() + 60_000).toISOString()),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  await assert.rejects(approvalStore.revoke('approval-1', 'actor-1'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(approvalStore.consume('approval-1', sampleScope, 'actor-1'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  // 4. ApprovalClaimJournal write methods
  await assert.rejects(claimJournal.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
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

test('read-only GET /api/native-discovery/sessions/:sessionId reports expired active records without modifying journal.json', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-readonly-discovery-status-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();
  lease.releaseSync();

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

  const pairingSecret = 'readonly-discovery-pairing-secret-0123456789abcdef';
  const localPairing = new LocalPairing(pairingSecret, { now: () => afterExpiryMs });
  const paired = localPairing.pair(pairingSecret);
  assert.ok(paired);

  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const probeAddress = probe.address();
  assert.ok(probeAddress && typeof probeAddress !== 'string');
  const testPort = probeAddress.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const repository = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    readOnly: true,
    localPairing,
    now: () => afterExpiryMs,
    port: testPort,
  });
  const listener = app.listen(testPort, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const origin = `http://127.0.0.1:${testPort}`;
  const headers = {
    'X-FolioWeave-Local-Token': app.locals.localApiToken as string,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    Cookie: `folio_local_session=${encodeURIComponent(paired.sessionToken)}`,
  };

  const statusRes = await fetch(`${origin}/api/native-discovery/sessions/${sessionId}`, { headers });
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as { session: { sessionId: string; state: string; expiresAt: string } };
  assert.equal(statusBody.session.sessionId, sessionId);
  assert.equal(statusBody.session.state, 'expired');
  assert.equal(statusBody.session.expiresAt, expiresAt);

  const listRes = await fetch(`${origin}/api/native-discovery/sessions`, { headers });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { sessions: Array<{ sessionId: string; state: string }> };
  assert.equal(listBody.sessions.length, 1);
  assert.equal(listBody.sessions[0]!.state, 'expired');

  assert.deepEqual(await readFile(journalPath), beforeBytes, 'read-only discovery status must not rewrite journal.json');
  assert.equal((await stat(journalPath)).mtimeMs, beforeMtimeMs, 'read-only discovery status must not touch journal.json mtime');
});

test('all 25 declarative read-only GET routes are tagged readOnly: true and succeed in read-only mode', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-readonly-25-routes-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const writer = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, writer);
  await writer.ensureInitialized();

  const { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } = await import('../packages/fixtures/src/index.ts');
  const project = writer.listProjects()[0]!;
  const idmlIngested = await writer.ingestBuffer(project.projectId, 'sample.idml', await buildSyntheticIdmlBuffer('minimal-valid'), false);
  const docxIngested = await writer.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const docxRevised = await writer.ingestBuffer(project.projectId, 'article-revised.docx', await buildSyntheticDocxBuffer('revisions-and-formatting'), false);
  const article = writer.getArticleByFileId(docxIngested.file.fileId);
  assert.ok(article);
  const planId = writer.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]?.planId ?? 'plan-readonly-check';
  lease.releaseSync();

  const pairingSecret = 'readonly-25-routes-pairing-secret-0123456789abcdef';
  const localPairing = new LocalPairing(pairingSecret);
  const paired = localPairing.pair(pairingSecret);
  assert.ok(paired);

  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const probeAddress = probe.address();
  assert.ok(probeAddress && typeof probeAddress !== 'string');
  const testPort = probeAddress.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const repository = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    readOnly: true,
    localPairing,
    port: testPort,
  });
  const listener = app.listen(testPort, '127.0.0.1');
  t.after(async () => {
    listener.closeAllConnections?.();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));

  const registered = app.locals.registeredApiRoutes as readonly RegisteredApiRoute[];
  const readOnlyRoutes = registered.filter((route) => route.readOnly);
  assert.equal(readOnlyRoutes.length, 25, 'must declaratively tag all 25 read-only GET routes');
  assert.ok(readOnlyRoutes.every((route) => route.method === 'GET'), 'every readOnly: true route must be a GET route');

  const expectedReadOnlyPaths = [
    '/api/ai/disclosure',
    '/api/artifacts/:artifactId/download',
    '/api/compositions/:id',
    '/api/files/:fileId/articles',
    '/api/files/:fileId/download',
    '/api/files/:fileId/inspection',
    '/api/health',
    '/api/issue-plans/:id',
    '/api/issue-plans/:id/export',
    '/api/issue-plans/:id/transitions',
    '/api/local-identity/status',
    '/api/native-channel/sessions/:jobId',
    '/api/native-discovery/operator-status',
    '/api/native-discovery/sessions',
    '/api/native-discovery/sessions/:sessionId',
    '/api/operations/native-bridge/status',
    '/api/projects',
    '/api/projects/:projectId',
    '/api/projects/:projectId/articles/:articleId/compiled-manuscript',
    '/api/projects/:projectId/design-dna',
    '/api/projects/:projectId/design-dna/bundle',
    '/api/projects/:projectId/files/:fileId/manuscript-readiness',
    '/api/projects/:projectId/files/:fileId/word-review',
    '/api/projects/:projectId/manuscript-comparison',
    '/api/render-jobs',
  ].sort();
  assert.deepEqual(readOnlyRoutes.map((route) => route.path).sort(), expectedReadOnlyPaths);

  const origin = `http://127.0.0.1:${testPort}`;
  const headers = {
    'X-FolioWeave-Local-Token': app.locals.localApiToken as string,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    Cookie: `folio_local_session=${encodeURIComponent(paired.sessionToken)}`,
  };

  // Every one of the 25 read-only GET routes must pass the read-only gate (never 403 READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED).
  const concreteGetUrls: Array<[string, number[]]> = [
    ['/api/health', [200]],
    ['/api/projects', [200]],
    [`/api/projects/${project.projectId}`, [200]],
    [`/api/projects/${project.projectId}/design-dna`, [200]],
    [`/api/projects/${project.projectId}/design-dna/bundle`, [200, 404]],
    [`/api/files/${idmlIngested.file.fileId}/inspection`, [200]],
    [`/api/files/${docxIngested.file.fileId}/articles`, [200]],
    [`/api/files/${docxIngested.file.fileId}/download`, [200]],
    ['/api/artifacts/missing-artifact/download', [404, 409]],
    [`/api/projects/${project.projectId}/manuscript-comparison?original=${docxIngested.file.fileId}&originalSha=${docxIngested.file.sha256}&revised=${docxRevised.file.fileId}&revisedSha=${docxRevised.file.sha256}&offset=0`, [200]],
    [`/api/projects/${project.projectId}/files/${docxIngested.file.fileId}/word-review?sourceSha256=${docxIngested.file.sha256}&mode=summary`, [200]],
    [`/api/projects/${project.projectId}/files/${docxIngested.file.fileId}/manuscript-readiness?sourceSha256=${docxIngested.file.sha256}`, [200]],
    [`/api/projects/${project.projectId}/articles/${article.articleId}/compiled-manuscript`, [200]],
    [`/api/compositions/missing-composition?projectId=${project.projectId}`, [404]],
    [`/api/issue-plans/${planId}`, [200, 404]],
    [`/api/issue-plans/${planId}/transitions`, [200, 404]],
    [`/api/issue-plans/${planId}/export`, [200, 404]],
    ['/api/operations/native-bridge/status', [200]],
    ['/api/native-discovery/operator-status', [200]],
    ['/api/native-discovery/sessions', [200]],
    ['/api/native-discovery/sessions/11111111-1111-4111-8111-111111111111', [404]],
    ['/api/native-channel/sessions/missing-job', [404]],
    ['/api/local-identity/status', [200]],
    ['/api/ai/disclosure', [200]],
    [`/api/render-jobs?projectId=${project.projectId}`, [200]],
  ];
  assert.equal(concreteGetUrls.length, 25);

  for (const [urlPath, allowedStatuses] of concreteGetUrls) {
    const res = await fetch(`${origin}${urlPath}`, { headers });
    await res.arrayBuffer();
    assert.ok(
      allowedStatuses.includes(res.status),
      `GET ${urlPath} expected status in [${allowedStatuses.join(', ')}], got ${res.status}`,
    );
  }

  // Spot-check readOnly: false routes (including execution-authority, design-dna mutations, and OPTIONS).
  const blockedRoutes: Array<[string, string]> = [
    ['POST', '/api/operations/execution-authority/create-run'],
    ['POST', '/api/operations/execution-authority/status'],
    ['POST', '/api/tail-pages'],
    ['POST', `/api/projects/${project.projectId}/design-dna/extract`],
    ['POST', '/api/operations/native-bridge/probe'],
    ['OPTIONS', '/api/native-discovery/report'],
  ];
  for (const [method, urlPath] of blockedRoutes) {
    const res = await fetch(`${origin}${urlPath}`, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    assert.equal(res.status, 403, `${method} ${urlPath} must return 403 in read-only mode`);
    assert.deepEqual(await res.json(), { error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
  }
});
