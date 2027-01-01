import test from 'node:test';
import assert from 'node:assert/strict';
import {
  READ_SCHEMA_VERSION, ReadResultSchema,
  type ReadBinding, type ReadIdentity, type ReadSnapshot,
} from '../src/server/mcp/read-contract.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { createReadQueryService } from '../src/server/mcp/read-service.ts';

const binding: ReadBinding = {
  workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
  schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1',
};
const identity: ReadIdentity = {
  binding, actorId: 'actor-1', capabilities: ['get_project_overview', 'system_status'],
  projectIds: ['project-1'], jobIds: [],
};
const snapshot: ReadSnapshot = {
  binding, actorId: 'actor-1', revision: 'revision-1', jobs: [],
  projects: [{
    projectId: 'project-1', name: 'Synthetic private title', publicationTitle: 'Synthetic issue',
    createdAt: '2026-12-24T00:00:00.000Z', isSampleData: true, fileCount: 0, issuePlanCount: 0,
  }],
};

test('host credentials are opaque, isolated, bound and revocable', async () => {
  let time = 1000;
  const authority = createReadSessionAuthority({ binding, now: () => time, maxTtlMs: 100 });
  const input = structuredClone(identity);
  const credential = authority.issue(input, 50);
  assert.equal(typeof credential, 'string');
  assert.ok(credential.length >= 24);
  assert.equal(credential.includes(identity.actorId), false);
  assert.notEqual(credential, authority.issue(identity, 50));
  const channel = authority.channel(credential);
  input.projectIds.push('project-2');
  const first = await channel.resolveIdentity();
  assert.ok(first);
  assert.deepEqual(first.projectIds, ['project-1']);
  first.projectIds.push('project-3');
  assert.deepEqual((await channel.resolveIdentity())?.projectIds, ['project-1']);
  assert.equal(await authority.channel('forged-credential').resolveIdentity(), null);
  assert.throws(() => authority.issue({ ...identity, binding: { ...binding, workspaceId: 'other' } }, 50));
  assert.throws(() => authority.issue(identity, 101));
  assert.throws(() => authority.issue(identity, 0));
  time = 1050;
  assert.equal(await channel.resolveIdentity(), null);
  const revoked = authority.issue(identity, 50);
  const revokedChannel = authority.channel(revoked);
  authority.revoke(revoked);
  assert.equal(await revokedChannel.resolveIdentity(), null);
  const active = authority.channel(authority.issue(identity, 50));
  authority.close();
  assert.equal(await active.resolveIdentity(), null);
  assert.throws(() => authority.issue(identity, 50));
});

test('revocation during a pending source read prevents disclosure', async () => {
  const authority = createReadSessionAuthority({ binding, now: () => 1000 });
  const credential = authority.issue(identity, 1000);
  let start!: () => void;
  let release!: (value: ReadSnapshot) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<ReadSnapshot>(resolve => { release = resolve; });
  const client = createReadQueryService({
    binding, channel: authority.channel(credential),
    source: { read: async () => { start(); return pending; } },
    now: () => new Date('2026-12-24T00:00:00.000Z'),
  });
  const resultPromise = client.query({ kind: 'get_project_overview', projectId: 'project-1' });
  await started;
  authority.revoke(credential);
  release(snapshot);
  const result = ReadResultSchema.parse(await resultPromise);
  assert.equal(result.status, 'ERROR');
  if (result.status === 'ERROR') assert.ok(['UNAUTHENTICATED', 'IDENTITY_MISMATCH'].includes(result.error.code));
  assert.equal(JSON.stringify(result).includes('Synthetic private title'), false);
  assert.equal('data' in result, false);
  authority.close();
});

test('session authority enforces maxSessions capacity and sweeps expired sessions on issue', async () => {
  assert.throws(() => createReadSessionAuthority({ binding, maxSessions: 0 }), /Invalid session capacity limit/);
  assert.throws(() => createReadSessionAuthority({ binding, maxSessions: -1 }), /Invalid session capacity limit/);
  assert.throws(() => createReadSessionAuthority({ binding, maxSessions: 1.5 }), /Invalid session capacity limit/);

  let time = 1_000;
  const authority = createReadSessionAuthority({ binding, now: () => time, maxTtlMs: 1_000, maxSessions: 2 });
  const first = authority.issue(identity, 50);
  const second = authority.issue(identity, 100);

  // At capacity while both sessions are active.
  assert.throws(() => authority.issue(identity, 50), /Session capacity reached/);

  // Advancing past the first session's expiry lets issue() sweep it even though resolveIdentity() was never called.
  time = 1_050;
  const third = authority.issue(identity, 100);
  assert.ok(await authority.channel(second).resolveIdentity());
  assert.ok(await authority.channel(third).resolveIdentity());
  // Monotonic clock prevents expired first token from reviving even if underlying clock moves backward.
  time = 1_010;
  assert.equal(await authority.channel(first).resolveIdentity(), null);

  // Still at capacity (second + third active).
  assert.throws(() => authority.issue(identity, 50), /Session capacity reached/);

  // Explicit revocation frees a slot immediately.
  authority.revoke(second);
  const fourth = authority.issue(identity, 50);
  assert.ok(await authority.channel(fourth).resolveIdentity());
  assert.equal(await authority.channel(second).resolveIdentity(), null);
  authority.close();
});
