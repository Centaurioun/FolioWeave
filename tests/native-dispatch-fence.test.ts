import assert from 'node:assert/strict';
import test from 'node:test';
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
