import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import { createAppServer } from '../server.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';

async function createWriterFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-r83-handler-lifecycle-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const app = await createAppServer({ dataRoot: root, projectRepository: repository });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  t.after(async () => {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });
  return { app, lease, root, lockPath, origin: `http://127.0.0.1:${address.port}` };
}

test('R83 route wrapper forwards synchronous throws and releases its operation exactly once', async (t) => {
  const { app, lease, root, lockPath, origin } = await createWriterFixture(t);
  app.post('/__r83-sync-throw', () => {
    throw new Error('R83_SYNC_THROW');
  });
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof Error && error.message === 'R83_SYNC_THROW') return res.status(500).json({ error: error.message });
    next(error);
  });

  const response = await fetch(`${origin}/__r83-sync-throw`, { method: 'POST' });
  assert.equal(response.status, 500);
  await response.arrayBuffer();

  await lease.release();
  await assert.rejects(access(lockPath), { code: 'ENOENT' });
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('R83 route wrapper retains a rejected async handler until settlement and resolves concurrent drains', async (t) => {
  const { app, lease, root, lockPath, origin } = await createWriterFixture(t);
  let signalEntered!: () => void;
  let rejectHandler!: (error: Error) => void;
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  const handlerGate = new Promise<void>((_resolve, reject) => { rejectHandler = reject; });
  app.post('/__r83-rejected-handler', async () => {
    signalEntered();
    await handlerGate;
  });
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof Error && error.message === 'R83_ASYNC_REJECTION') return res.status(500).json({ error: error.message });
    next(error);
  });

  const request = fetch(`${origin}/__r83-rejected-handler`, { method: 'POST' });
  await entered;
  let firstDrainSettled = false;
  let secondDrainSettled = false;
  const firstDrain = lease.release().then(() => { firstDrainSettled = true; });
  const secondDrain = lease.release().then(() => { secondDrainSettled = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(firstDrainSettled, false);
  assert.equal(secondDrainSettled, false);
  await access(lockPath);

  rejectHandler(new Error('R83_ASYNC_REJECTION'));
  const response = await request;
  assert.equal(response.status, 500);
  await response.arrayBuffer();
  await Promise.all([firstDrain, secondDrain]);
  assert.equal(firstDrainSettled, true);
  assert.equal(secondDrainSettled, true);
  await assert.rejects(access(lockPath), { code: 'ENOENT' });
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});
