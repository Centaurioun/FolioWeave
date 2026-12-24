import test from 'node:test';
import assert from 'node:assert/strict';
import { connectReadIpc, listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';

test('R65 exposes authenticated IPC entry points', () => {
  assert.equal(typeof connectReadIpc, 'function');
  assert.equal(typeof listenReadIpc, 'function');
});
