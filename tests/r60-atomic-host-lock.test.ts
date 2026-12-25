import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireDurableHostLock } from '../packages/native-bridge/src/durable-host-lock.ts';

test('lock updates track the replacement inode and reject foreign replacements', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-r60-lock-'));
  const lock = path.join(dir, 'host.lock');
  try {
    const handle = await acquireDurableHostLock('synthetic', { lockFilePath: lock, heartbeatIntervalMs: 0 });
    const initial = await stat(lock);
    await handle.heartbeat({ n: 1 });
    const updated = await stat(lock);
    assert.notEqual(updated.ino, initial.ino);
    await handle.transitionState('dispatched');
    assert.equal(JSON.parse(await readFile(lock, 'utf8')).state, 'dispatched');
    await handle.transitionState('response-received');
    await handle.release();
    assert.deepEqual(await readdir(dir), []);
    const second = await acquireDurableHostLock('synthetic-2', { lockFilePath: lock, heartbeatIntervalMs: 0 });
    const foreign = path.join(dir, 'foreign');
    await writeFile(foreign, await readFile(lock), { mode: 0o600 });
    await rename(foreign, lock);
    await assert.rejects(second.heartbeat(), /IDENTITY_MISMATCH/);
    await assert.rejects(second.release(), /UPDATE_FAILED_RECONCILIATION_REQUIRED/);
    assert.ok((await stat(lock)).isFile());
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const phase of ['before', 'after'] as const) {
  test('process death ' + phase + ' atomic rename preserves a complete lock and blocks writers', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fw-r60-crash-'));
    const lock = path.join(dir, 'host.lock');
    const moduleUrl = new URL('../packages/native-bridge/src/durable-host-lock.ts', import.meta.url).href;
    const script = `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const { acquireDurableHostLock } = await import(${JSON.stringify(moduleUrl)});
      const handle = await acquireDurableHostLock('synthetic-crash', { lockFilePath: ${JSON.stringify(lock)}, heartbeatIntervalMs: 0 });
      const original = fs.rename;
      fs.rename = async (...args) => {
        if (${JSON.stringify(phase)} === 'after') await original(...args);
        process.kill(process.pid, 'SIGKILL');
      };
      syncBuiltinESMExports();
      await handle.transitionState('dispatched');
      throw Error('fault was not reached');
    `;
    try {
      const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10000 });
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      const payload = JSON.parse(await readFile(lock, 'utf8'));
      assert.equal(payload.state, phase === 'before' ? 'reserved' : 'dispatched');
      assert.equal(payload.jobId, 'synthetic-crash');
      assert.ok((await readdir(dir)).includes('host.lock.mutation-guard'));
      await assert.rejects(acquireDurableHostLock('other', { lockFilePath: lock, heartbeatIntervalMs: 0 }), /GUARD_BUSY_OR_ORPHANED/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

for (const fault of ['write', 'sync', 'substitute', 'stat'] as const) {
  test('guard initialization failure: ' + fault, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fw-r60-guard-'));
    const lock = path.join(dir, 'host.lock');
    const guard = lock + '.mutation-guard';
    const moduleUrl = new URL('../packages/native-bridge/src/durable-host-lock.ts', import.meta.url).href;
    const script = `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import assert from 'node:assert/strict';
      const { withHostLockMutationGuard } = await import(${JSON.stringify(moduleUrl)});
      const originalOpen = fs.open;
      const fault = ${JSON.stringify(fault)};
      const guard = ${JSON.stringify(guard)};
      fs.open = async (...args) => {
        const handle = await originalOpen(...args);
        if (args[0] === guard) {
          const method = fault === 'substitute' || fault === 'write' ? 'writeFile' : fault;
          handle[method] = async () => {
            if (fault === 'substitute') {
              await fs.unlink(guard);
              await fs.writeFile(guard, 'foreign guard', { mode: 0o600 });
            }
            throw Error('injected-' + fault);
          };
        }
        return handle;
      };
      syncBuiltinESMExports();
      let called = false;
      await assert.rejects(withHostLockMutationGuard(${JSON.stringify(lock)}, async () => { called = true; }),
        fault === 'substitute' ? /GUARD_CHANGED/ : new RegExp('injected-' + fault));
      assert.equal(called, false);
    `;
    try {
      const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10000 });
      assert.equal(child.status, 0, child.stderr);
      const files = await readdir(dir);
      if (fault === 'stat' || fault === 'substitute') {
        assert.ok(files.includes('host.lock.mutation-guard'));
        if (fault === 'substitute') assert.equal(await readFile(guard, 'utf8'), 'foreign guard');
      } else {
        assert.deepEqual(files, []);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
