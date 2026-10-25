import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import test from 'node:test';
import { createApplicationBackup } from '../src/server/local-backup.ts';

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to reserve a local test port');
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

test('the server entrypoint holds the same cold-snapshot lease used by application backup', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'folioweave-server-lease-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataRoot = path.join(temp, 'data');
  const backup = path.join(temp, 'backup');
  const port = await unusedPort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      FOLIOWEAVE_DATA_DIR: dataRoot,
      FOLIOWEAVE_APPROVAL_STORE_PATH: path.join(temp, 'approval-records.json'),
      FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY: '0',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => child.once('exit', () => resolve()));
  });
  const lockPath = path.join(temp, '.data.folioweave-active.lock');
  let running = false;
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      await lstat(lockPath);
      const response = await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null);
      if (response) { running = true; break; }
    } catch { /* server has not acquired its startup lease yet */ }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(running, `server did not become live: ${stderr}`);
  await assert.rejects(createApplicationBackup(dataRoot, backup), /active|stale lease/i);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  let shutdownTimer: NodeJS.Timeout | undefined;
  const result = await Promise.race([exited, new Promise<never>((_, reject) => { shutdownTimer = setTimeout(() => reject(new Error(`server failed to stop cleanly: ${stderr}`)), 5_000); })]).finally(() => clearTimeout(shutdownTimer));
  assert.equal(result.signal, 'SIGTERM');
  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });
  await createApplicationBackup(dataRoot, backup);
});
