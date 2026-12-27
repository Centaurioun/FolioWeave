import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const contentBlobPath = (root: string, sha256: string) => join(root, 'objects', 'sha256', sha256.slice(0, 2), `${sha256}.blob`);
async function temporaryRoot() { return await mkdtemp(join(tmpdir(), 'folioweave-artifacts-')); }

 test('stores source bytes immutably and verifies reads by digest', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root, { now: () => 1_800_000_000_000 });
    await store.load();
    const bytes = Buffer.from('synthetic-source');
    const metadata = await store.putSource({ projectId: 'project-1', bytes });
    bytes.fill(0);
    assert.equal(metadata.kind, 'source');
    assert.equal(metadata.sha256, hash(Buffer.from('synthetic-source')));
    assert.deepEqual(await store.read(metadata.artifactId), Buffer.from('synthetic-source'));
    const replacement = await store.putSource({ projectId: 'project-1', bytes: Buffer.from('replacement') });
    assert.notEqual(replacement.artifactId, metadata.artifactId);
    assert.deepEqual(await store.read(metadata.artifactId), Buffer.from('synthetic-source'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('records immutable native materialization provenance in the existing manifest', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('source') });
    const derivative = await store.putDerivative({ projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'j', bytes: Buffer.from('derivative') });
    const record = {
      materializationId: 'mat_00000000-0000-4000-8000-000000000000', projectId: 'p', sourceArtifactId: source.artifactId,
      derivativeArtifactId: derivative.artifactId, jobId: 'j', fileName: '00000000-0000-4000-8000-000000000000.idml',
      format: 'idml' as const, sourceSha256: source.sha256, sha256: derivative.sha256, sizeBytes: 10, device: 1, inode: 2,
      linkCount: 1 as const, createdAt: '2026-10-24T00:00:00.000Z', state: 'ready' as const, cleanupEligible: false as const,
    };
    await store.recordMaterialization(record);
    assert.deepEqual((await store.get(derivative.artifactId))?.materializations, [record]);
    const reopened = new LocalArtifactStore(root);
    await reopened.load();
    assert.deepEqual((await reopened.get(derivative.artifactId))?.materializations, [record]);
    await assert.rejects(store.recordMaterialization({ ...record, sourceSha256: '0'.repeat(64) }), /lineage|mismatch/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('uses disjoint generated source and derivative objects and only cleans eligible derivatives', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root, { jobStateLookup: async jobId => jobId === 'j2' ? 'succeeded' : 'running' });
    await store.load();
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('source') });
    const kept = await store.putDerivative({ projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'j1', bytes: Buffer.from('draft') });
    const cleanup = await store.putDerivative({ projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'j2', bytes: Buffer.from('throwaway'), cleanupEligible: true });
    assert.notEqual(source.artifactId, kept.artifactId);
    assert.equal(kept.kind, 'derivative');
    assert.deepEqual(await store.cleanupEligibleDerivatives(), [cleanup.artifactId]);
    assert.deepEqual(await store.read(source.artifactId), Buffer.from('source'));
    assert.deepEqual(await store.read(kept.artifactId), Buffer.from('draft'));
    await assert.rejects(store.read(cleanup.artifactId));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('audit reports missing, corrupt, and orphan objects without deleting them', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('good') });
    const sourcePath = contentBlobPath(root, source.sha256);
    await writeFile(sourcePath, Buffer.from('bad'));
    const report = await store.audit();
    assert.deepEqual(report.corruptArtifactIds, [source.artifactId]);
    assert.deepEqual(await readFile(sourcePath), Buffer.from('bad'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('audit preserves a valid referenced report and verifies its persisted bytes', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('source') });
    const report = await store.putReport({ projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'j', bytes: Buffer.from('report') });
    assert.deepEqual(await store.audit(), { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });
    assert.deepEqual(await store.read(report.artifactId), Buffer.from('report'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('audit reports managed report orphans in sorted order without mutating objects or manifest', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const manifestPath = join(root, 'artifact-manifest-v1.json');
    const manifestBefore = await readFile(manifestPath);
    const ids = [
      'art_00000000-0000-4000-8000-000000000002',
      'art_00000000-0000-4000-8000-000000000001',
    ];
    const bytes = new Map<string, Buffer>();
    for (const artifactId of ids) {
      const value = Buffer.from(`report-${artifactId}`);
      bytes.set(artifactId, value);
      await writeFile(join(root, 'objects', 'report', `${artifactId}.blob`), value);
    }
    const result = await store.audit();
    assert.deepEqual(result.orphanFileIds, [...ids].sort());
    assert.deepEqual(result.missingArtifactIds, []);
    assert.deepEqual(result.corruptArtifactIds, []);
    assert.deepEqual(await store.audit(), result, 'repeated audit returns equivalent sorted observations');
    for (const [artifactId, value] of bytes) {
      assert.deepEqual(await readFile(join(root, 'objects', 'report', `${artifactId}.blob`)), value);
    }
    assert.deepEqual(await readFile(manifestPath), manifestBefore);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('audit classifies corrupt and missing referenced report bytes without changing the manifest', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('source') });
    const corrupt = await store.putReport({ projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'j', bytes: Buffer.from('expected') });
    const missing = await store.putReport({ projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'j', bytes: Buffer.from('missing') });
    const manifestPath = join(root, 'artifact-manifest-v1.json');
    const manifestBefore = await readFile(manifestPath);
    await writeFile(contentBlobPath(root, corrupt.sha256), Buffer.from('changed'));
    await rm(contentBlobPath(root, missing.sha256));
    const result = await store.audit();
    assert.deepEqual(result.corruptArtifactIds, [corrupt.artifactId]);
    assert.deepEqual(result.missingArtifactIds, [missing.artifactId]);
    assert.deepEqual(await readFile(contentBlobPath(root, corrupt.sha256)), Buffer.from('changed'));
    assert.deepEqual(await readFile(manifestPath), manifestBefore);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fails closed on symlinked artifact leaves and rejects unrelated hard links', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const victim = join(root, 'outside');
    await writeFile(victim, Buffer.from('untouched'));
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('ok') });
    const objectPath = contentBlobPath(root, source.sha256);
    await rm(objectPath);
    await symlink(victim, objectPath);
    await assert.rejects(store.read(source.artifactId));
    await assert.rejects(store.verifyIntegrity(source.artifactId));
    assert.deepEqual(await readFile(victim), Buffer.from('untouched'));
    await rm(objectPath);
    await link(victim, objectPath);
    await assert.rejects(store.read(source.artifactId));
    await assert.rejects(store.verifyIntegrity(source.artifactId));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects symlinked root and derivative references to non-source artifacts', async () => {
  const parent = await temporaryRoot();
  const target = join(parent, 'target');
  const alias = join(parent, 'alias');
  try {
    await mkdir(target);
    await chmod(target, 0o700);
    await symlink(target, alias);
    const bad = new LocalArtifactStore(alias);
    await assert.rejects(bad.load());
    const store = new LocalArtifactStore(target);
    await store.load();
    await assert.rejects(store.putDerivative({ projectId: 'p', sourceArtifactId: 'not-real', jobId: 'j', bytes: Buffer.from('x') }));
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('does not publish metadata when an injected artifact sync fault occurs', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root, { fault(point) { if (point === 'artifact-sync') throw new Error('injected'); } });
    await store.load();
    await assert.rejects(store.putSource({ projectId: 'p', bytes: Buffer.from('fault') }), /injected/);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual((await store.audit()).orphanFileIds, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reports missing and orphan objects, rejects traversal IDs, and leaves unknown files untouched', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('known') });
    const sourcePath = contentBlobPath(root, source.sha256);
    await rm(sourcePath);
    const orphanId = 'art_00000000-0000-4000-8000-000000000000';
    const orphanPath = join(root, 'objects', 'source', `${orphanId}.blob`);
    await writeFile(orphanPath, Buffer.from('unowned synthetic bytes'));
    const unknownPath = join(root, 'objects', 'source', 'notes.txt');
    await writeFile(unknownPath, Buffer.from('unrelated'));
    assert.equal(await store.get('../../outside'), null);
    await assert.rejects(store.read('../../outside'));
    const report = await store.audit();
    assert.deepEqual(report.missingArtifactIds, [source.artifactId]);
    assert.deepEqual(report.orphanFileIds, [orphanId]);
    assert.deepEqual(await readFile(orphanPath), Buffer.from('unowned synthetic bytes'));
    assert.deepEqual(await readFile(unknownPath), Buffer.from('unrelated'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('retains a published but unmanifested file as a reported orphan after a publication fault', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root, { fault(point) { if (point === 'artifact-rename') throw new Error('post-publication fault'); } });
    await store.load();
    const orphanBytes = Buffer.from('synthetic orphan');
    await assert.rejects(store.putSource({ projectId: 'p', bytes: orphanBytes }), /post-publication fault/);
    const report = await store.audit();
    assert.deepEqual(report.orphanFileIds, [`sha256:${hash(orphanBytes)}`]);
    assert.deepEqual(await readFile(contentBlobPath(root, hash(orphanBytes))), orphanBytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('streaming verifyIntegrity detects single-byte corruption across multi-chunk blobs and rejects inode swaps', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    // Multi-chunk (> 64 KiB) payload to exercise chunked streaming SHA-256 verification.
    const multiChunk = Buffer.alloc(64 * 1024 * 2 + 317);
    for (let i = 0; i < multiChunk.length; i += 1) multiChunk[i] = (i * 19 + 3) & 0xff;
    const source = await store.putSource({ projectId: 'p', bytes: multiChunk });
    const verified = await store.verifyIntegrity(source.artifactId);
    assert.equal(verified.sha256, hash(multiChunk));
    assert.equal(verified.storageLayout, 'content-addressed-sha256');

    // Flip a single byte in the second chunk (same file size).
    const blobPath = contentBlobPath(root, source.sha256);
    const corrupted = Buffer.from(multiChunk);
    corrupted[64 * 1024 + 42] ^= 0x01;
    await writeFile(blobPath, corrupted);
    await assert.rejects(store.verifyIntegrity(source.artifactId), /integrity check failed/i);
    assert.deepEqual((await store.audit()).corruptArtifactIds, [source.artifactId]);

    // Replace with a hardlinked inode (nlink === 2) containing valid bytes -> must still fail closed.
    const external = join(root, 'external-copy');
    await writeFile(external, multiChunk);
    await rm(blobPath);
    await link(external, blobPath);
    await assert.rejects(store.verifyIntegrity(source.artifactId), /Unsafe artifact object/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('deduplicates identical content-addressed blobs, supports O(1) lookups, and preserves legacy UUID dual-read compatibility', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const sharedBytes = Buffer.from('identical-idml-binary-payload');
    const source1 = await store.putSource({ projectId: 'proj-1', bytes: sharedBytes });
    const source2 = await store.putSource({ projectId: 'proj-2', bytes: sharedBytes });
    assert.notEqual(source1.artifactId, source2.artifactId);
    assert.equal(source1.sha256, source2.sha256);
    assert.deepEqual(await readFile(contentBlobPath(root, source1.sha256)), sharedBytes);

    // O(1) findSourceBySha256 and listByJobId
    const found = await store.findSourceBySha256('proj-1', source1.sha256);
    assert.equal(found?.artifactId, source1.artifactId);
    assert.equal(await store.findSourceBySha256('proj-missing', source1.sha256), null);

    const derivative = await store.putDerivative({
      projectId: 'proj-1',
      sourceArtifactId: source1.artifactId,
      jobId: 'job-indexed-1',
      bytes: Buffer.from('composed-derivative'),
    });
    const byJob = await store.listByJobId('job-indexed-1');
    assert.deepEqual(byJob.map((item) => item.artifactId), [derivative.artifactId]);
    assert.deepEqual(await store.listByJobId('job-missing'), []);

    // Inject a legacy UUID-addressed artifact (no storageLayout field) directly into the manifest + objects/source/.
    const legacyId = 'art_11111111-1111-4111-8111-111111111111';
    const legacyBytes = Buffer.from('legacy-uuid-source-bytes');
    await writeFile(join(root, 'objects', 'source', `${legacyId}.blob`), legacyBytes, { mode: 0o600 });
    const manifestPath = join(root, 'artifact-manifest-v1.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { schemaVersion: number; artifacts: Array<Record<string, unknown>> };
    manifest.artifacts.push({
      schemaVersion: 1,
      artifactId: legacyId,
      kind: 'source',
      sha256: hash(legacyBytes),
      sizeBytes: legacyBytes.length,
      createdAt: '2026-01-01T00:00:00.000Z',
      projectId: 'proj-legacy',
      validationStatus: 'unverified',
      cleanupEligible: false,
    });
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

    const reopened = new LocalArtifactStore(root);
    await reopened.load();
    assert.deepEqual(await reopened.read(legacyId), legacyBytes);
    assert.equal((await reopened.verifyIntegrity(legacyId)).artifactId, legacyId);
    assert.equal((await reopened.findSourceBySha256('proj-legacy', hash(legacyBytes)))?.artifactId, legacyId);
    assert.deepEqual(await reopened.read(source1.artifactId), sharedBytes);
    assert.deepEqual(await reopened.audit(), { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });
  } finally { await rm(root, { recursive: true, force: true }); }
});
