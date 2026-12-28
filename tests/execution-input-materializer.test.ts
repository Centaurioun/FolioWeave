import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { materializeExecutionInput } from '../src/server/execution-input-materializer.js';
import { acquireProjectWriterLease, getLeaseWriterFenceToken } from '../src/server/writer-authority.ts';

test('execution input materialization binds bytes and refuses replacement or links', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r59-input-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from('synthetic source');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await assert.rejects(materializeExecutionInput(root, bytes, '0'.repeat(64), 'docx'));
  const target = await materializeExecutionInput(root, bytes, digest, 'docx');
  assert.equal(statSync(target).mode & 0o777, 0o400);
  assert.equal(await materializeExecutionInput(root, bytes, digest, 'docx'), target);
  rmSync(target);
  const other = join(root, 'other');
  writeFileSync(other, bytes, { mode: 0o400 });
  symlinkSync(other, target);
  await assert.rejects(materializeExecutionInput(root, bytes, digest, 'docx'));
});

test('execution input materialization aborts before mkdir and before link when writer lease is invalidated', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r59-input-fence-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => { lease.releaseSync(); rmSync(root, { recursive: true, force: true }); });
  const fenceToken = getLeaseWriterFenceToken(lease);
  const bytes = Buffer.from('fenced synthetic source');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const lockPath = join(dirname(root), `.${basename(root)}.folioweave-active.lock`);

  await assert.rejects(
    materializeExecutionInput(root, bytes, digest, 'docx', {
      fenceToken,
      onBeforeLink: () => {
        unlinkSync(lockPath);
        writeFileSync(lockPath, JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }), { mode: 0o600 });
      },
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(readdirSync(join(root, 'execution-inputs-v1')), [], 'no published input or temp file may remain after pre-link fence abort');

  await assert.rejects(
    materializeExecutionInput(root, bytes, digest, 'idml', { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
});
