import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import { fingerprint } from '../src/server/agent-proposal-store.ts';
import {
  createProofChannelRegistry,
  ProofChannelRegistry,
  requestProof,
} from '../src/server/production/proof-channel.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  getProjectWriterLockIdentity,
  isProjectRepositoryBound,
  onProjectWriterLeaseRelease,
} from '../src/server/writer-authority.ts';

const SELECTION = {
  planId: 'plan-1',
  compositionId: 'comp-1',
  expectedVersion: 1,
  derivativeSha256: 'a'.repeat(64),
  offset: 0,
  action: 'summary' as const,
};

function proofFolderForGrant(grant: string): string {
  return '/tmp/fw-proof-' + fingerprint(grant).slice(0, 48);
}

test('ProofChannelRegistry isolates active grants and 8-channel cap per instance and cleans up on closeAll()', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-proof-reg-iso-'));
  const regA = createProofChannelRegistry();
  const regB = new ProofChannelRegistry();
  t.after(async () => {
    await regA.closeAll();
    await regB.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  const grantsA: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const { grant } = await regA.shareProof(root, 'editor-a', false, () => true, async () => ({ reg: 'A', i }));
    grantsA.push(grant);
  }
  assert.equal(regA.size, 8);
  await assert.rejects(
    regA.shareProof(root, 'editor-a', false, () => true, async () => ({ reg: 'A', i: 8 })),
    /PROOF_SHARE_UNAVAILABLE/,
  );

  // Separate registry instance is completely unaffected by regA hitting its 8-channel cap.
  const { grant: grantB } = await regB.shareProof(root, 'editor-b', false, () => true, async () => ({ reg: 'B' }));
  assert.equal(regB.size, 1);

  const folderA0 = proofFolderForGrant(grantsA[0]);
  const folderB = proofFolderForGrant(grantB);
  const dirStat = await lstat(folderB);
  const sockStat = await lstat(folderB + '/p');
  assert.equal(dirStat.mode & 0o777, 0o700);
  assert.equal(sockStat.mode & 0o777, 0o600);

  assert.deepEqual((await requestProof(root, grantsA[0], SELECTION)).data, { reg: 'A', i: 0 });
  assert.deepEqual((await requestProof(root, grantB, SELECTION)).data, { reg: 'B' });

  // Closing regA removes all regA folders and blocks regA queries while keeping regB alive.
  await regA.closeAll();
  assert.equal(regA.size, 0);
  for (const grant of grantsA) {
    assert.equal(existsSync(proofFolderForGrant(grant)), false);
  }
  await assert.rejects(requestProof(root, grantsA[0], SELECTION));
  assert.equal(existsSync(folderA0), false);
  assert.equal(existsSync(folderB), true);
  assert.deepEqual((await requestProof(root, grantB, SELECTION)).data, { reg: 'B' });

  await regB.closeAll();
  assert.equal(regB.size, 0);
  assert.equal(existsSync(folderB), false);
});

test('ProofChannelRegistry.closeAllSync() synchronously revokes channels and removes /tmp/fw-proof-* directories', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-proof-reg-sync-'));
  const registry = createProofChannelRegistry();
  t.after(async () => {
    registry.closeAllSync();
    await rm(root, { recursive: true, force: true });
  });

  const first = await registry.shareProof(root, 'editor', false, () => true, async () => ({ ok: 1 }));
  const second = await registry.shareProof(root, 'editor', false, () => true, async () => ({ ok: 2 }));
  const folder1 = proofFolderForGrant(first.grant);
  const folder2 = proofFolderForGrant(second.grant);
  assert.equal(existsSync(folder1), true);
  assert.equal(existsSync(folder2), true);

  registry.closeAllSync();

  assert.equal(registry.size, 0);
  assert.equal(existsSync(folder1), false);
  assert.equal(existsSync(folder2), false);
  await assert.rejects(requestProof(root, first.grant, SELECTION));
  await assert.rejects(requestProof(root, second.grant, SELECTION));
});

test('createAppServer isolates per-server ProofChannelRegistry and revokes channels automatically on writer lease release', async (t) => {
  const rootA = await mkdtemp(path.join(os.tmpdir(), 'fw-proof-srv-a-'));
  const rootB = await mkdtemp(path.join(os.tmpdir(), 'fw-proof-srv-b-'));
  const leaseA = await acquireProjectWriterLease(rootA, { adjustRootPermissions: false });
  const leaseB = await acquireProjectWriterLease(rootB, { adjustRootPermissions: false });
  const repoA = new ProjectRepository(path.join(rootA, 'projects-v1'));
  const repoB = new ProjectRepository(path.join(rootB, 'projects-v1'));
  bindProjectRepository(leaseA, repoA);
  bindProjectRepository(leaseB, repoB);
  t.after(async () => {
    leaseA.releaseSync();
    leaseB.releaseSync();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  });

  const appA = await createAppServer({ dataRoot: rootA, projectRepository: repoA });
  const appB = await createAppServer({ dataRoot: rootB, projectRepository: repoB });
  const regA = appA.locals.proofChannels as ProofChannelRegistry;
  const regB = appB.locals.proofChannels as ProofChannelRegistry;
  assert.ok(regA instanceof ProofChannelRegistry);
  assert.ok(regB instanceof ProofChannelRegistry);
  assert.notEqual(regA, regB);

  const { grant: grantA } = await regA.shareProof(
    rootA,
    'editor-a',
    false,
    () => isProjectRepositoryBound(repoA),
    async () => ({ server: 'A' }),
  );
  const { grant: grantB } = await regB.shareProof(
    rootB,
    'editor-b',
    false,
    () => isProjectRepositoryBound(repoB),
    async () => ({ server: 'B' }),
  );

  const folderA = proofFolderForGrant(grantA);
  const folderB = proofFolderForGrant(grantB);
  assert.deepEqual((await requestProof(rootA, grantA, SELECTION)).data, { server: 'A' });
  assert.deepEqual((await requestProof(rootB, grantB, SELECTION)).data, { server: 'B' });

  // A throwing release hook must not break synchronous lease.releaseSync() or proof teardown.
  onProjectWriterLeaseRelease(leaseA, () => {
    throw new Error('SIMULATED_HOOK_ERROR');
  });

  // Releasing leaseA immediately revokes server A's proof channels without affecting server B.
  await leaseA.release();
  assert.equal(regA.size, 0);
  assert.equal(existsSync(folderA), false);
  await assert.rejects(requestProof(rootA, grantA, SELECTION));

  assert.equal(regB.size, 1);
  assert.equal(existsSync(folderB), true);
  assert.deepEqual((await requestProof(rootB, grantB, SELECTION)).data, { server: 'B' });

  // Synchronous lease.releaseSync() on leaseB immediately tears down server B's proof channels too.
  leaseB.releaseSync();
  assert.equal(regB.size, 0);
  assert.equal(existsSync(folderB), false);
  await assert.rejects(requestProof(rootB, grantB, SELECTION));
});

test('lease lock invalidation blocks further proof queries and revokes active channels automatically', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-proof-lease-inv-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repo);
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const app = await createAppServer({ dataRoot: root, projectRepository: repo });
  const registry = app.locals.proofChannels as ProofChannelRegistry;
  const { grant } = await registry.shareProof(
    root,
    'editor',
    false,
    () => isProjectRepositoryBound(repo),
    async () => ({ ok: true }),
  );
  const folder = proofFolderForGrant(grant);
  assert.deepEqual((await requestProof(root, grant, SELECTION)).data, { ok: true });

  // Simulate external lock loss by unlinking the lease lock file.
  const { lockPath } = getProjectWriterLockIdentity(lease);
  await unlink(lockPath);

  await assert.rejects(requestProof(root, grant, SELECTION));
  assert.equal(isProjectRepositoryBound(repo), false);
  assert.equal(registry.size, 0);
  assert.equal(existsSync(folder), false);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`registerServerShutdown drains and removes /tmp/fw-proof-* directories on ${signal}`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), `fw-proof-shutdown-${signal.toLowerCase()}-`));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const childScript = `
      import path from 'node:path';
      import { createAppServer, listenLocalOnly, registerServerShutdown } from './server.ts';
      import { fingerprint } from './src/server/agent-proposal-store.ts';
      import { ProjectRepository } from './src/server/repository.ts';
      import { acquireProjectWriterLease, bindProjectRepository, isProjectRepositoryBound } from './src/server/writer-authority.ts';

      const root = process.env.TEST_DATA_ROOT;
      const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
      const repo = new ProjectRepository(path.join(root, 'projects-v1'));
      bindProjectRepository(lease, repo);
      const app = await createAppServer({ dataRoot: root, projectRepository: repo });
      const { grant } = await app.locals.proofChannels.shareProof(
        root,
        'shutdown-editor',
        false,
        () => isProjectRepositoryBound(repo),
        async () => ({ ok: true }),
      );
      const folder = '/tmp/fw-proof-' + fingerprint(grant).slice(0, 48);
      const listener = listenLocalOnly(app, 0, () => {
        process.stdout.write(JSON.stringify({ folder, grant }) + '\\n');
      });
      registerServerShutdown({
        app,
        listener,
        spa: { close: async () => undefined },
        lease,
        cleanupTokenFile: () => undefined,
      });
    `;

    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], {
      cwd: process.cwd(),
      env: { ...process.env, TEST_DATA_ROOT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const ready = await new Promise<{ folder: string; grant: string }>((resolve, reject) => {
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        const newline = stdout.indexOf('\n');
        if (newline >= 0) {
          try {
            resolve(JSON.parse(stdout.slice(0, newline)) as { folder: string; grant: string });
          } catch (error) {
            reject(error);
          }
        }
      });
      child.once('exit', (code, sig) => {
        reject(new Error(`Child exited before readiness (code=${code}, signal=${sig}): ${stderr}`));
      });
    });

    assert.equal(existsSync(ready.folder), true, 'proof socket directory should exist before shutdown');
    assert.equal(existsSync(ready.folder + '/p'), true, 'proof socket file should exist before shutdown');

    const exitResult = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, sig) => resolve({ code, signal: sig }));
    });
    child.kill(signal);
    const outcome = await exitResult;

    assert.equal(outcome.signal, signal, `Expected child to terminate with ${signal}, stderr=${stderr}`);
    assert.equal(existsSync(ready.folder), false, `Proof directory ${ready.folder} must be removed on ${signal}`);
  });
}
