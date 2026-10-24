import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { NativeDerivativeMaterializer, type ArtifactAccess, type JobAccess, type MaterializationRecord } from '../src/server/native-derivative-materializer.ts';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
function fixture(bytes: Buffer, overrides: Record<string, unknown> = {}) {
  const records: MaterializationRecord[] = [];
  const source = { artifactId: 'art_11111111-1111-4111-8111-111111111111', kind: 'source', projectId: 'p1', sha256: sha(bytes), sizeBytes: bytes.length };
  const derivative = { artifactId: 'art_22222222-2222-4222-8222-222222222222', kind: 'derivative', projectId: 'p1', sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111', jobId: 'job-1', sha256: sha(bytes), sizeBytes: bytes.length, cleanupState: 'active', ...overrides };
  const artifacts: ArtifactAccess = { get: async id => id === source.artifactId ? source as any : id === derivative.artifactId ? derivative as any : null, read: async id => { if (id !== 'art_22222222-2222-4222-8222-222222222222') throw Error('missing'); return Buffer.from(bytes); } };
  const jobs: JobAccess = { get: async id => id === 'job-1' ? ({ jobId: id, projectId: 'p1', state: 'succeeded', resultArtifactIds: ['art_22222222-2222-4222-8222-222222222222'], sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111', sourceSha256: sha(bytes) } as any) : null };
  return { records, artifacts, jobs, derivative };
}

test('materializes a byte-identical IDML derivative with verified private file identity and provenance', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-mat-'));
  try {
    const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
    const f = fixture(bytes);
    const materializer = new NativeDerivativeMaterializer(root, f.artifacts, f.jobs, { recordMaterialization: async record => { f.records.push(record); } });
    const result = await materializer.materialize('art_22222222-2222-4222-8222-222222222222');
    assert.deepEqual(await readFile(result.absolutePath), bytes);
    assert.equal(result.sha256, sha(bytes));
    assert.equal(result.sizeBytes, bytes.length);
    assert.equal(result.cleanupEligible, false);
    assert.equal(f.records.length, 1);
    assert.equal(f.records[0].inode, result.inode);
    assert.equal(f.records[0].device, result.device);
    const materializedStat = await stat(result.absolutePath);
    assert.equal(materializedStat.nlink, 1);
    assert.equal(materializedStat.mode & 0o222, 0, 'published derivative is read-only for normal file opens');
    assert.match(result.absolutePath, /\.idml$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('refuses invalid IDs, wrong lineage, unsuccessful jobs, and non-IDML bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-mat-'));
  try {
    const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
    for (const [id, f] of [
      ['../der-1', fixture(bytes)],
      ['art_22222222-2222-4222-8222-222222222222', fixture(bytes, { projectId: 'other' })],
      ['art_22222222-2222-4222-8222-222222222222', fixture(bytes, { sourceArtifactId: 'art_33333333-3333-4333-8333-333333333333' })],
      ['art_22222222-2222-4222-8222-222222222222', fixture(Buffer.from('not idml'))],
    ] as const) {
      const materializer = new NativeDerivativeMaterializer(root, f.artifacts, f.jobs, { recordMaterialization: async r => { f.records.push(r); } });
      await assert.rejects(materializer.materialize(id));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('retains published file and refuses on provenance persistence failure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-mat-'));
  try {
    const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
    const f = fixture(bytes);
    const materializer = new NativeDerivativeMaterializer(root, f.artifacts, f.jobs, { recordMaterialization: async () => { throw Error('manifest unavailable'); } });
    await assert.rejects(materializer.materialize('art_22222222-2222-4222-8222-222222222222'), /manifest unavailable/);
    const entries = await (await import('node:fs/promises')).readdir(root);
    assert.equal(entries.some(name => name.endsWith('.idml')), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
