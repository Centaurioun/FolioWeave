import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadIdentitySchema, READ_MAX_PROJECTS, type ReadIdentity } from '../src/server/mcp/read-contract.ts';
import { createRepositoryReadSnapshotSource } from '../src/server/mcp/read-repository-projection.ts';
import type { ProjectRepository } from '../src/server/repository.ts';

const EXPECTED_MAX_GRANTS = 1024;
const binding = { workspaceId: 'w', serviceId: 's', runtimeVersion: '1', schemaVersion: '1.0.0' as const, authorityGeneration: null };
function identity(count: number): ReadIdentity {
  return { binding, actorId: 'actor', capabilities: ['list_projects'],
    projectIds: Array.from({ length: count }, (_, i) => 'p' + String(i).padStart(4, '0')), jobIds: [] };
}
test('rejects excessive grants before walking their entries', () => {
  let reads = 0;
  const oversized = new Proxy(identity(1).projectIds.concat(Array(EXPECTED_MAX_GRANTS + 1).fill('p')), {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(ReadIdentitySchema.safeParse({ ...identity(1), projectIds: oversized }).success, false);
  assert.equal(reads, 0);
  assert.equal(ReadIdentitySchema.safeParse({ ...identity(1), jobIds: oversized }).success, false);
  assert.equal(reads, 0);
});

test('list projection stops once the result limit is exceeded', async () => {
  let reads = 0;
  const repository = { isInitialized: true, getProjectMetadataSummary(projectId: string) {
    reads++;
    return { projectId, name: 'Synthetic', publicationTitle: 'Issue', createdAt: '2026-01-01',
      isSampleData: true, fileCount: 0, issuePlanCount: 0 };
  } } as unknown as ProjectRepository;
  const source = createRepositoryReadSnapshotSource({ repository, binding });
  const snapshot = await source.read(identity(READ_MAX_PROJECTS + 10), { kind: 'list_projects' });
  assert.equal(reads, READ_MAX_PROJECTS + 1);
  assert.equal(snapshot?.projects.length, READ_MAX_PROJECTS + 1);
});

test('accepts the grant boundary and rejects excess capabilities without parsing entries', () => {
  assert.equal(ReadIdentitySchema.safeParse(identity(EXPECTED_MAX_GRANTS)).success, true);
  let reads = 0;
  const capabilities = new Proxy(Array(5).fill('system_status'), {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(ReadIdentitySchema.safeParse({ ...identity(0), capabilities }).success, false);
  assert.equal(reads, 0);
});
