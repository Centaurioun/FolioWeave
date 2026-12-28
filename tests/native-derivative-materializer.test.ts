import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { NativeDerivativeMaterializer, type ArtifactAccess, type JobAccess, type MaterializationRecord, type NativeDerivativeMaterializerOptions } from '../src/server/native-derivative-materializer.ts';
import { acquireProjectWriterLease, getLeaseWriterFenceToken } from '../src/server/writer-authority.ts';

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
    const entries = await readdir(root);
    assert.equal(entries.filter(name => name.endsWith('.idml')).length, 1);
    assert.equal(entries.filter(name => name.endsWith('.tmp')).length, 0);
    assert.equal(f.records.length, 0, 'failed manifest persistence must not project a materialization record');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('removes only its own temporary file after pre-publication write, chmod, or sync failure', async () => {
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  for (const faultPoint of ['before-temp-write', 'before-temp-chmod', 'before-temp-sync']) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fw-mat-temp-fault-'));
    try {
      const f = fixture(bytes);
      const materializer = new NativeDerivativeMaterializer(root, f.artifacts, f.jobs,
        { recordMaterialization: async record => { f.records.push(record); } },
        { fault: async (point) => { if (point === faultPoint) throw new Error(`INJECT_${faultPoint}`); } });
      await assert.rejects(materializer.materialize('art_22222222-2222-4222-8222-222222222222'), new RegExp(`INJECT_${faultPoint}`));
      assert.deepEqual(await readdir(root), [], `${faultPoint} must not leave an unpublished temp or published file`);
      assert.equal(f.records.length, 0, `${faultPoint} must not publish manifest state`);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('does not remove a replacement occupying the temporary path after an injected failure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-mat-replaced-temp-'));
  try {
    const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
    const f = fixture(bytes);
    const replacement = Buffer.from('replacement owned by another actor');
    const materializer = new NativeDerivativeMaterializer(root, f.artifacts, f.jobs,
      { recordMaterialization: async record => { f.records.push(record); } },
      { fault: async (point, tempPath) => {
        if (point !== 'after-temp-write') return;
        await rename(tempPath, `${tempPath}.moved`);
        await writeFile(tempPath, replacement, { mode: 0o600 });
        throw new Error('INJECT_REPLACED_TEMP');
      } });
    await assert.rejects(materializer.materialize('art_22222222-2222-4222-8222-222222222222'), /INJECT_REPLACED_TEMP/);
    const entries = await readdir(root);
    assert.equal(entries.length, 2, 'cleanup must leave the moved original and replacement intact');
    assert.deepEqual(await readFile(path.join(root, entries.find(name => name.endsWith('.tmp'))!)), replacement);
    assert.equal(f.records.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('aborts before link publication when writer lease is invalidated after temp sync', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-mat-fence-link-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  const fenceToken = getLeaseWriterFenceToken(lease);
  const workspace = path.join(root, 'native-materializations');
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const f = fixture(bytes);
  const materializer = new NativeDerivativeMaterializer(
    workspace,
    f.artifacts,
    f.jobs,
    { recordMaterialization: async (record) => { f.records.push(record); } },
    {
      fenceToken,
      fault: async (point) => {
        if (point === 'after-temp-sync') {
          await unlink(lockPath);
          await writeFile(lockPath, JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }), { mode: 0o600 });
        }
      },
    },
  );
  await assert.rejects(materializer.materialize('art_22222222-2222-4222-8222-222222222222'), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  assert.deepEqual(await readdir(workspace), [], 'no .idml or .tmp file may remain after fenced pre-link abort');
  assert.equal(f.records.length, 0);
});

test('aborts before mkdir when writer lease is already released', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-mat-fence-mkdir-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => rm(root, { recursive: true, force: true }));
  const fenceToken = getLeaseWriterFenceToken(lease);
  await lease.release();

  const workspace = path.join(root, 'native-materializations');
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const f = fixture(bytes);
  const materializer = new NativeDerivativeMaterializer(
    workspace,
    f.artifacts,
    f.jobs,
    { recordMaterialization: async (record) => { f.records.push(record); } },
    { fenceToken },
  );
  await assert.rejects(materializer.materialize('art_22222222-2222-4222-8222-222222222222'), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  assert.deepEqual(await readdir(workspace).catch(() => []), []);
});
