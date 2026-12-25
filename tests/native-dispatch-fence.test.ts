import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOsascriptAppleEventRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { acquireDurableHostLock } from '../packages/native-bridge/src/durable-host-lock.ts';
import { createFirstDocumentSpawnFence } from '../packages/native-bridge/src/native-dispatch-fence.ts';

test('a change during host preflight prevents the first document command', async () => {
  let revision = 1;
  const guarded = createFirstDocumentSpawnFence(() => {
    if (revision !== 1) throw new Error('STALE');
  });
  guarded({ runDir: '/synthetic', stepName: 'preflight', params: { operation: 'preflight-host' } });
  revision++;
  assert.throws(() => guarded({ runDir: '/synthetic', stepName: 'open', params: { operation: 'open-target-document' } }), /STALE/);
});

test('real runner checks the fence before invoking a synthetic spawn', async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-spawn-fence-')));
  const runDir = path.join(base, 'run');
  const script = path.join(base, 'runtime.jsx');
  const binary = path.join(base, 'stub');
  const lockPath = path.join(base, 'host.lock');
  let checked = 0;
  let spawned = 0;
  try {
    await mkdir(runDir, { mode: 0o700 });
    await writeFile(script, '// synthetic\n', { mode: 0o600 });
    await writeFile(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const lock = await acquireDurableHostLock('job-spawn-fence', { lockFilePath: lockPath, heartbeatIntervalMs: 0 });
    const runner = createOsascriptAppleEventRunner({ durableLock: lock, expectedLockFilePath: lockPath,
      executablePath: binary, allowedBinaries: [binary],
      hostRuntimeJsxPath: script, beforeSpawn: createFirstDocumentSpawnFence(() => { checked++; throw new Error('STALE'); }),
      spawn: (() => { spawned++; throw new Error('unexpected spawn'); }) as typeof import('node:child_process').spawn });
    await assert.rejects(runner({ runDir, stepName: 'open', params: { operation: 'open-target-document' } }));
    assert.equal(checked, 1);
    assert.equal(spawned, 0);
  } finally { await rm(base, { recursive: true, force: true }); }
});
