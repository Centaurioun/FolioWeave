import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadQueryService, createReadSourceWorkGroup, READ_MAX_SOURCE_WORK } from '../src/server/mcp/read-service.ts';
import { READ_SCHEMA_VERSION, type ReadIdentity, type ReadSnapshot } from '../src/server/mcp/read-contract.ts';

const binding = { workspaceId:'workspace', serviceId:'service', runtimeVersion:'1',
  schemaVersion:READ_SCHEMA_VERSION, authorityGeneration:null };
const identity: ReadIdentity = { binding, actorId:'actor', capabilities:['system_status'], projectIds:[], jobIds:[] };
const snapshot: ReadSnapshot = { binding, actorId:'actor', revision:'1', projects:[], jobs:[] };
const channel = { async resolveIdentity() { return identity; } };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function heldSource() {
  let release!: (v: ReadSnapshot) => void;
  let calls = 0;
  const held = new Promise<ReadSnapshot>(resolve => { release = resolve; });
  return { source:{ async read() { calls++; return held; } }, release:() => release(snapshot), calls:() => calls };
}

test('noncooperative reads retain global capacity across abort and new sessions', async () => {
  const held = heldSource();
  const first = createReadQueryService({ binding, channel, source:held.source });
  const second = createReadQueryService({ binding, channel, source:held.source });
  const controller = new AbortController();
  const requests = Array.from({length:READ_MAX_SOURCE_WORK}, () =>
    first.query({kind:'system_status'}, controller.signal));
  try {
    await tick();
    assert.equal(held.calls(), READ_MAX_SOURCE_WORK);
    controller.abort();
    const results = await Promise.race([
      Promise.all(requests),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('abort did not settle')), 300)),
    ]);
    assert.ok(results.every(r => r.status === 'ERROR' && r.error.code === 'UNAVAILABLE'));
    const blocked = await second.query({kind:'system_status'});
    assert.equal(blocked.status, 'ERROR');
    assert.equal(held.calls(), READ_MAX_SOURCE_WORK);
    held.release();
    await tick();
    assert.equal((await second.query({kind:'system_status'})).status, 'OK');
  } finally { held.release(); }
});

test('closing a work group reports unresolved work and remains closed to admission', async () => {
  const held = heldSource();
  const work = createReadSourceWorkGroup();
  const service = createReadQueryService({ binding, channel, source:held.source, work });
  const request = service.query({kind:'system_status'});
  await tick();
  try {
    await assert.rejects(work.close(), /unresolved source work/);
    assert.equal(work.status().pending, 1);
    assert.equal((await service.query({kind:'system_status'})).status, 'ERROR');
  } finally { held.release(); await request; }
  await tick();
  assert.equal(work.status().pending, 0);
  await work.close();
});

test('oversized grants and projections are rejected before unbounded validation', async () => {
  const hugeIdentity = { ...identity, projectIds:Array.from({length:100_000}, (_, i) => 'p' + i) };
  let reads = 0;
  const source = { async read() { reads++; return { ...snapshot, projects:Array(100_000).fill({}) }; } };
  const first = createReadQueryService({ binding, channel:{async resolveIdentity() { return hugeIdentity; }}, source });
  assert.equal((await first.query({kind:'system_status'})).status, 'ERROR');
  assert.equal(reads, 0);
  const second = createReadQueryService({ binding, channel, source });
  const result = await second.query({kind:'system_status'});
  assert.equal(result.status === 'ERROR' && result.error.code, 'INVALID_PROJECTION');
});
