import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withHostLockMutationGuard } from '../packages/native-bridge/src/durable-host-lock.ts';

test('separate processes serialize lock identity checks and removal against acquisition', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-guard-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'synthetic.lock');
  const acquired = path.join(dir, 'acquired');
  await writeFile(lock, 'old');
  let child: ReturnType<typeof spawn> | undefined;
  let completion: Promise<void> | undefined;
  await withHostLockMutationGuard(lock, async () => {
    assert.equal(await readFile(lock, 'utf8'), 'old');
    const moduleUrl = new URL('../packages/native-bridge/src/durable-host-lock.ts', import.meta.url).href;
    const script = `
      import { withHostLockMutationGuard } from ${JSON.stringify(moduleUrl)};
      import { writeFile } from 'node:fs/promises';
      const [lock, marker] = process.argv.slice(1);
      process.stdout.write('started\\n');
      await withHostLockMutationGuard(lock, async () => {
        await writeFile(lock, 'new', { flag: 'wx' });
        await writeFile(marker, 'yes');
      });
    `;
    child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, lock, acquired], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    completion = new Promise((resolve, reject) => {
      child!.once('error', reject);
      child!.once('exit', code => code === 0 ? resolve() : reject(new Error(stderr || String(code))));
    });
    await new Promise<void>((resolve, reject) => {
      child!.stdout!.once('data', () => resolve());
      child!.once('error', reject);
      child!.once('exit', () => reject(new Error(stderr || 'child exited before starting')));
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    await assert.rejects(access(acquired), { code: 'ENOENT' });
    await rm(lock);
  });
  await completion;
  assert.equal(await readFile(lock, 'utf8'), 'new');
});

test('an orphaned mutation guard fails closed and is never stolen', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-guard-orphan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'synthetic.lock');
  await writeFile(lock + '.mutation-guard', '99999999\n');
  let ran = false;
  await assert.rejects(withHostLockMutationGuard(lock, async () => { ran = true; }), /GUARD_BUSY_OR_ORPHANED/);
  assert.equal(ran, false);
  assert.equal(await readFile(lock + '.mutation-guard', 'utf8'), '99999999\n');
});

test('a failed mutation releases its own guard', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-guard-failure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'synthetic.lock');
  await assert.rejects(withHostLockMutationGuard(lock, async () => { throw new Error('synthetic'); }), /synthetic/);
  await assert.rejects(access(lock + '.mutation-guard'), { code: 'ENOENT' });
  await withHostLockMutationGuard(lock, async () => undefined);
});
