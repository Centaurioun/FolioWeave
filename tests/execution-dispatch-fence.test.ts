import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createExecutionDispatchFence } from '../src/server/execution-dispatch-fence.ts';

test('dispatch fence refuses changes after resolution and before intent', async () => {
  const bytes = Buffer.from('original');
  const records = {
    plan: { version: 1 }, composition: { id: 'c' }, report: { fingerprint: 'r' },
    article: { id: 'a' }, profile: { version: 1 },
  };
  const read = () => ({ ...records, sourceSha256: createHash('sha256').update(bytes).digest('hex') });
  for (const change of [
    () => { records.plan.version++; },
    () => { records.composition.id = 'other'; },
    () => { records.report.fingerprint = 'other'; },
    () => { records.article.id = 'other'; },
    () => { records.profile.version++; },
    () => { bytes[0] = 0; },
  ]) {
    const assertFresh = createExecutionDispatchFence(read);
    await Promise.resolve(); // model asynchronous request resolution
    assertFresh();
    change();
    let committed = false;
    assert.throws(() => { assertFresh(); committed = true; }, /EXECUTION_AUTHORITY_SCOPE_STALE/);
    assert.equal(committed, false);
  }
});

test('dispatch fence rejects asynchronous snapshot readers', () => {
  assert.throws(() => createExecutionDispatchFence(async () => ({})), /MUST_BE_SYNCHRONOUS/);
});
