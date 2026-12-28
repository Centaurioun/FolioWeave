import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  AuxiliaryFileLockError,
  assertAuxiliaryFsFenceBinding,
  createFencedAuxiliaryFs,
  createOwnedTokenFileController,
  createReadOnlyAuxiliaryFs,
} from '../src/server/fenced-auxiliary-fs.ts';
import { materializeExecutionInput } from '../src/server/execution-input-materializer.ts';
import { closeServerAndDrainWriter } from '../src/server/graceful-shutdown.ts';
import { NativeDerivativeMaterializer, type ArtifactAccess, type JobAccess, type MaterializationRecord } from '../src/server/native-derivative-materializer.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import {
  acquireProjectWriterLease,
  getLeaseWriterFenceToken,
  isProjectWriterAuthorityError,
} from '../src/server/writer-authority.ts';

function lockPathFor(dataRoot: string): string {
  return path.join(path.dirname(dataRoot), `.${path.basename(dataRoot)}.folioweave-active.lock`);
}

async function replaceLeaseLockInode(dataRoot: string): Promise<void> {
  const lp = lockPathFor(dataRoot);
  const replacement = `${lp}.replacement`;
  await writeFile(replacement, JSON.stringify({ pid: process.pid + 1, replaced: true }), { mode: 0o600 });
  await rename(replacement, lp);
}

test('FencedAuxiliaryFs enforces lease fencing before open, rename, link, and unlink with zero orphans', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'fw-aux-fs-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataRoot = path.join(temp, 'data');
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  t.after(() => lease.release().catch(() => undefined));
  const token = getLeaseWriterFenceToken(lease);
  const auxFs = createFencedAuxiliaryFs(token);

  // 1. Happy paths: atomicReplace, publishImmutable, withFencedFileLock, writeOwnedFile + unlinkOwnedFile
  const journalPath = path.join(dataRoot, 'aux', 'journal.json');
  const replaced = await auxFs.atomicReplace(journalPath, '{"v":1}', { mode: 0o600 });
  assert.equal(await readFile(journalPath, 'utf8'), '{"v":1}');
  assert.equal((await stat(journalPath)).mode & 0o777, 0o600);
  assert.equal((await stat(journalPath)).ino, replaced.ino);

  const immPath = path.join(dataRoot, 'immutable', 'blob.idml');
  const payload = Buffer.from('immutable-payload');
  const pub = await auxFs.publishImmutable(immPath, payload);
  assert.equal(pub.existed, false);
  assert.equal((await stat(pub.path)).mode & 0o777, 0o400);
  const pubAgain = await auxFs.publishImmutable(immPath, payload, { allowExisting: true });
  assert.equal(pubAgain.existed, true);

  let lockObservedDuringFn = false;
  const lockFile = path.join(dataRoot, 'aux', 'op.lock');
  await auxFs.withFencedFileLock(lockFile, async () => {
    lockObservedDuringFn = (await lstat(lockFile)).isFile();
  });
  assert.equal(lockObservedDuringFn, true);
  await assert.rejects(lstat(lockFile), { code: 'ENOENT' });

  // 2. Lease invalidation right before rename leaves zero orphaned temp files
  const beforeRenameTarget = path.join(dataRoot, 'before-rename', 'state.json');
  await assert.rejects(
    auxFs.atomicReplace(beforeRenameTarget, '{"stale":true}', {
      onBeforeRename: async () => {
        await replaceLeaseLockInode(dataRoot);
      },
    }),
    (err: unknown) => isProjectWriterAuthorityError(err) && (err as Error).message === 'PROJECT_WRITER_AUTHORITY_INVALIDATED',
  );
  assert.deepEqual(await readdir(path.dirname(beforeRenameTarget)), []);

  // 3. After invalidation, every method fails closed before open/link/unlink
  await assert.rejects(
    auxFs.atomicReplace(path.join(dataRoot, 'after-invalid', 'a.json'), '{}'),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    auxFs.publishImmutable(path.join(dataRoot, 'after-invalid', 'b.idml'), Buffer.from('x')),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    auxFs.withFencedFileLock(path.join(dataRoot, 'after-invalid', 'c.lock'), async () => undefined),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    auxFs.writeOwnedFile(path.join(dataRoot, 'after-invalid', 'local-api-token'), 'tok\n'),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    auxFs.unlinkOwnedFile(replaced),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.throws(
    () => auxFs.unlinkOwnedFileSync(replaced),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(lstat(path.join(dataRoot, 'after-invalid')), { code: 'ENOENT' });
});

test('FencedAuxiliaryFs lease invalidation before link and before lock unlink fails closed cleanly', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'fw-aux-fs-mid-'));
  t.after(() => rm(temp, { recursive: true, force: true }));

  // Case A: invalidation right before link() in publishImmutable leaves zero orphaned files
  const rootA = path.join(temp, 'data-a');
  const leaseA = await acquireProjectWriterLease(rootA, { createRoot: true });
  t.after(() => leaseA.release().catch(() => undefined));
  const auxA = createFencedAuxiliaryFs(getLeaseWriterFenceToken(leaseA));
  const targetA = path.join(rootA, 'mat', 'out.idml');
  await assert.rejects(
    auxA.publishImmutable(targetA, Buffer.from('data'), {
      onFault: async (point) => {
        if (point === 'before-link') await replaceLeaseLockInode(rootA);
      },
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(path.dirname(targetA)), []);

  // Case B: invalidation right before unlink() in withFencedFileLock fails closed without unlinking
  const rootB = path.join(temp, 'data-b');
  const leaseB = await acquireProjectWriterLease(rootB, { createRoot: true });
  t.after(() => leaseB.release().catch(() => undefined));
  const auxB = createFencedAuxiliaryFs(getLeaseWriterFenceToken(leaseB));
  const lockB = path.join(rootB, 'lock', 'act.lock');
  await assert.rejects(
    auxB.withFencedFileLock(lockB, async () => 'ok', {
      onBeforeRelease: async () => {
        await replaceLeaseLockInode(rootB);
      },
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.equal((await lstat(lockB)).isFile(), true);
});

test('FencedAuxiliaryFs verifies (dev, ino) ownership, rejects unsafe dirs, and validates bindings', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'fw-aux-fs-own-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataRoot = path.join(temp, 'data');
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  t.after(() => lease.release().catch(() => undefined));
  const token = getLeaseWriterFenceToken(lease);
  const auxFs = createFencedAuxiliaryFs(token);

  assertAuxiliaryFsFenceBinding(auxFs, token);
  const readOnlyFs = createReadOnlyAuxiliaryFs();
  assert.throws(() => assertAuxiliaryFsFenceBinding(readOnlyFs, token), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(readOnlyFs.writeOwnedFile(path.join(dataRoot, 'ro-token'), 'x'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  // Replaced (dev, ino) file is never unlinked by unlinkOwnedFile or unlinkOwnedFileSync
  const tokenPath = path.join(dataRoot, 'local-api-token');
  const owned = await auxFs.writeOwnedFile(tokenPath, 'old-token\n', { mode: 0o600 });
  const successorTmp = path.join(dataRoot, '.successor-token.tmp');
  await writeFile(successorTmp, 'successor-token\n', { mode: 0o600 });
  await rename(successorTmp, tokenPath);
  assert.notEqual((await stat(tokenPath)).ino, owned.ino);
  assert.equal(await auxFs.unlinkOwnedFile(owned), false);
  assert.equal(auxFs.unlinkOwnedFileSync(owned), false);
  assert.equal(await readFile(tokenPath, 'utf8'), 'successor-token\n');

  // Symlinked parent directory fails closed
  const realDir = path.join(dataRoot, 'real-dir');
  await mkdir(realDir, { mode: 0o700 });
  const linkDir = path.join(dataRoot, 'link-dir');
  await symlink(realDir, linkDir);
  await assert.rejects(auxFs.atomicReplace(path.join(linkDir, 'file.json'), '{}'), /AUXILIARY_FS_DIRECTORY_UNSAFE/);

  // Group/world-accessible parent directory fails closed
  const looseDir = path.join(dataRoot, 'loose-dir');
  await mkdir(looseDir, { mode: 0o755 });
  await chmod(looseDir, 0o755);
  await assert.rejects(auxFs.atomicReplace(path.join(looseDir, 'file.json'), '{}'), /AUXILIARY_FS_DIRECTORY_UNSAFE/);

  // Replaced lockfile is never unlinked on release
  const lockPath = path.join(dataRoot, 'aux', 'replaced.lock');
  await assert.rejects(
    auxFs.withFencedFileLock(lockPath, async () => {
      const replacementLock = `${lockPath}.other`;
      await writeFile(replacementLock, JSON.stringify({ pid: 999999, nonce: 'other' }), { mode: 0o600 });
      await rename(replacementLock, lockPath);
    }),
    (err: unknown) => err instanceof AuxiliaryFileLockError && err.phase === 'release',
  );
  assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).nonce, 'other');
});

test('NativeDiscoverySessionStore fails closed after lease invalidation and projects GET expiry read-only', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'fw-aux-discovery-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataRoot = path.join(temp, 'data');
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  t.after(() => lease.release().catch(() => undefined));
  const auxFs = createFencedAuxiliaryFs(getLeaseWriterFenceToken(lease));

  let now = Date.now();
  const journalPath = path.join(dataRoot, 'native-discovery-v1', 'journal.json');
  const store = new NativeDiscoverySessionStore(journalPath, {
    enabled: true,
    now: () => now,
    auxiliaryFs: auxFs,
  });
  await store.load();
  const ticket = await store.activate('21.6.0', 'uxp-9.3.0-local');
  const journalBeforeExpiry = await readFile(journalPath, 'utf8');
  const statBeforeExpiry = await stat(journalPath);

  // Advance past expiry and verify status() and list() project expired state read-only without disk writes
  now += 61_000;
  const projectedStatus = await store.status(ticket.sessionId);
  assert.equal(projectedStatus?.state, 'expired');
  const projectedList = await store.list();
  assert.equal(projectedList[0]?.state, 'expired');
  assert.equal(await readFile(journalPath, 'utf8'), journalBeforeExpiry, 'status/list must not mutate journal on disk');
  assert.equal((await stat(journalPath)).ino, statBeforeExpiry.ino, 'status/list must not replace journal inode');

  // A read-only facade refuses load()-time reconciliation writes, confirming no hidden persistence
  const roStore = new NativeDiscoverySessionStore(journalPath, {
    enabled: true,
    now: () => now,
    auxiliaryFs: createReadOnlyAuxiliaryFs(),
  });
  await assert.rejects(roStore.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);

  // Invalidate lease: activate() fails closed with PROJECT_WRITER_AUTHORITY_INVALIDATED and leaves zero lock/temp files
  await replaceLeaseLockInode(dataRoot);
  // Even after lease invalidation, status() and list() still project expired state read-only without writing
  assert.equal((await store.status(ticket.sessionId))?.state, 'expired');
  assert.equal((await store.list())[0]?.state, 'expired');
  await assert.rejects(
    store.activate('21.6.0', 'uxp-9.3.0-local'),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  const entries = await readdir(path.dirname(journalPath));
  assert.deepEqual(entries, ['journal.json']);
});

test('NativeDerivativeMaterializer and materializeExecutionInput fail closed on lease invalidation with zero orphans', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'fw-aux-mat-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataRoot = path.join(temp, 'data');
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  t.after(() => lease.release().catch(() => undefined));
  const auxFs = createFencedAuxiliaryFs(getLeaseWriterFenceToken(lease));

  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const records: MaterializationRecord[] = [];
  const source = { artifactId: 'art_11111111-1111-4111-8111-111111111111', kind: 'source', projectId: 'p1', sha256: digest, sizeBytes: bytes.length };
  const derivative = { artifactId: 'art_22222222-2222-4222-8222-222222222222', kind: 'derivative', projectId: 'p1', sourceArtifactId: source.artifactId, jobId: 'job-1', sha256: digest, sizeBytes: bytes.length, cleanupState: 'active' };
  const artifacts: ArtifactAccess = {
    get: async (id) => (id === source.artifactId ? source as any : id === derivative.artifactId ? derivative as any : null),
    read: async () => Buffer.from(bytes),
  };
  const jobs: JobAccess = {
    get: async (id) => (id === 'job-1' ? ({ jobId: id, projectId: 'p1', state: 'succeeded', resultArtifactIds: [derivative.artifactId], sourceArtifactId: source.artifactId, sourceSha256: digest } as any) : null),
  };

  // Mid-flight invalidation at after-temp-sync prevents link() and leaves zero orphaned files
  const workspace = path.join(dataRoot, 'native-materializations');
  const materializer = new NativeDerivativeMaterializer(
    workspace,
    artifacts,
    jobs,
    { recordMaterialization: async (r) => { records.push(r); } },
    {
      auxiliaryFs: auxFs,
      fault: async (point) => {
        if (point === 'after-temp-sync') await replaceLeaseLockInode(dataRoot);
      },
    },
  );
  await assert.rejects(
    materializer.materialize(derivative.artifactId),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(workspace), []);
  assert.equal(records.length, 0);

  // materializeExecutionInput also fails closed after invalidation with zero orphaned files
  await assert.rejects(
    materializeExecutionInput(dataRoot, bytes, digest, 'idml', { auxiliaryFs: auxFs }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(lstat(path.join(dataRoot, 'execution-inputs-v1')), { code: 'ENOENT' });
});

test('closeServerAndDrainWriter unlinks local-api-token before lease.release and leaves successor token untouched', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'fw-aux-shutdown-'));
  t.after(() => rm(temp, { recursive: true, force: true }));

  // Scenario 1: Normal shutdown runs token cleanup strictly BEFORE lease.release
  const root1 = path.join(temp, 'data-1');
  const lease1 = await acquireProjectWriterLease(root1, { createRoot: true });
  const aux1 = createFencedAuxiliaryFs(getLeaseWriterFenceToken(lease1));
  const tokenPath1 = path.join(root1, 'local-api-token');
  const tokenCtrl1 = createOwnedTokenFileController(aux1, tokenPath1);
  await tokenCtrl1.write('instance-1-token');

  const events: string[] = [];
  const listener1 = { listening: false, close: (cb: (err?: Error) => void) => { events.push('listener-close'); cb(); } };
  const spa1 = { close: async () => { events.push('spa-close'); } };
  await closeServerAndDrainWriter(listener1, spa1, lease1, {
    beforeLeaseRelease: async () => {
      // Physical writer lock must still exist before lease.release()
      assert.equal((await lstat(lockPathFor(root1))).isFile(), true);
      events.push('token-cleanup');
      await tokenCtrl1.cleanup();
    },
  });
  assert.deepEqual(events, ['listener-close', 'spa-close', 'token-cleanup']);
  await assert.rejects(lstat(tokenPath1), { code: 'ENOENT' });
  await assert.rejects(lstat(lockPathFor(root1)), { code: 'ENOENT' });

  // Scenario 2: Successor replaces lock and local-api-token; draining process leaves successor token intact
  const root2 = path.join(temp, 'data-2');
  const lease2 = await acquireProjectWriterLease(root2, { createRoot: true });
  const aux2 = createFencedAuxiliaryFs(getLeaseWriterFenceToken(lease2));
  const tokenPath2 = path.join(root2, 'local-api-token');
  const tokenCtrl2 = createOwnedTokenFileController(aux2, tokenPath2);
  await tokenCtrl2.write('stale-instance-token');

  // Simulate successor taking over lockfile and writing its own local-api-token
  await replaceLeaseLockInode(root2);
  await unlink(tokenPath2);
  await writeFile(tokenPath2, 'successor-instance-token\n', { mode: 0o600 });

  const listener2 = { listening: false, close: (cb: (err?: Error) => void) => cb() };
  await closeServerAndDrainWriter(listener2, { close: async () => undefined }, lease2, {
    beforeLeaseRelease: () => tokenCtrl2.cleanup(),
  });
  assert.equal(await readFile(tokenPath2, 'utf8'), 'successor-instance-token\n');
  assert.equal((await lstat(lockPathFor(root2))).isFile(), true, 'successor lockfile must remain intact');
});
