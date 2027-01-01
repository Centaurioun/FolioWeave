import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materializeExecutionInput } from '../src/server/execution-input-materializer.js';

test('execution input materialization binds bytes and refuses replacement or links', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r59-input-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from('synthetic source');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const unitTestFence = { fencePolicy: { mode: 'explicit-unfenced', reason: 'unit-test' } as const };
  await assert.rejects(materializeExecutionInput(root, bytes, '0'.repeat(64), 'docx', unitTestFence));
  const target = await materializeExecutionInput(root, bytes, digest, 'docx', unitTestFence);
  assert.equal(statSync(target).mode & 0o777, 0o400);
  assert.equal(await materializeExecutionInput(root, bytes, digest, 'docx', unitTestFence), target);
  rmSync(target);
  const other = join(root, 'other');
  writeFileSync(other, bytes, { mode: 0o400 });
  symlinkSync(other, target);
  await assert.rejects(materializeExecutionInput(root, bytes, digest, 'docx', unitTestFence));
});
