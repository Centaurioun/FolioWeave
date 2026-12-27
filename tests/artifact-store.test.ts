import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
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
    const sourcePath = join(root, 'objects', 'source', `${source.artifactId}.blob`);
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
    await writeFile(join(root, 'objects', 'report', `${corrupt.artifactId}.blob`), Buffer.from('changed'));
    await rm(join(root, 'objects', 'report', `${missing.artifactId}.blob`));
    const result = await store.audit();
    assert.deepEqual(result.corruptArtifactIds, [corrupt.artifactId]);
    assert.deepEqual(result.missingArtifactIds, [missing.artifactId]);
    assert.deepEqual(await readFile(join(root, 'objects', 'report', `${corrupt.artifactId}.blob`)), Buffer.from('changed'));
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
    const objectPath = join(root, 'objects', 'source', `${source.artifactId}.blob`);
    await rm(objectPath);
    await symlink(victim, objectPath);
    await assert.rejects(store.read(source.artifactId));
    assert.deepEqual(await readFile(victim), Buffer.from('untouched'));
    await rm(objectPath);
    await link(victim, objectPath);
    await assert.rejects(store.read(source.artifactId));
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
    const sourcePath = join(root, 'objects', 'source', `${source.artifactId}.blob`);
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
    await assert.rejects(store.putSource({ projectId: 'p', bytes: Buffer.from('synthetic orphan') }), /post-publication fault/);
    const report = await store.audit();
    assert.equal(report.orphanFileIds.length, 1);
    assert.deepEqual(await readFile(join(root, 'objects', 'source', `${report.orphanFileIds[0]}.blob`)), Buffer.from('synthetic orphan'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('indexed findSourceBySha256 and listByJobId remain accurate across writes, cleanups, and reloads', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root, {
      jobStateLookup: async (jobId) => (jobId === 'job-cleanup' ? 'succeeded' : 'running'),
    });
    await store.load();

    const sourceBytesA = Buffer.from('project-a-source');
    const sourceBytesB = Buffer.from('project-b-source');
    const sourceA1 = await store.putSource({ projectId: 'project-a', bytes: sourceBytesA });
    const sourceA2 = await store.putSource({ projectId: 'project-a', bytes: sourceBytesA });
    const sourceB = await store.putSource({ projectId: 'project-b', bytes: sourceBytesB });

    const foundA = await store.findSourceBySha256('project-a', sourceA1.sha256);
    assert.equal(foundA?.artifactId, sourceA1.artifactId, 'returns first matching source artifact in insertion order');
    assert.notEqual(sourceA2.artifactId, sourceA1.artifactId);
    assert.equal((await store.findSourceBySha256('project-b', sourceB.sha256))?.artifactId, sourceB.artifactId);
    assert.equal(await store.findSourceBySha256('project-b', sourceA1.sha256), null, 'isolates source index by projectId');
    assert.equal(await store.findSourceBySha256('project-a', '0'.repeat(64)), null);

    // Mutating returned metadata must not corrupt internal store state.
    foundA!.projectId = 'mutated';
    assert.equal((await store.findSourceBySha256('project-a', sourceA1.sha256))?.projectId, 'project-a');

    const keptDerivative = await store.putDerivative({
      projectId: 'project-a',
      sourceArtifactId: sourceA1.artifactId,
      jobId: 'job-keep',
      bytes: Buffer.from('kept-derivative'),
      validationStatus: 'structural',
    });
    const keptReport = await store.putReport({
      projectId: 'project-a',
      sourceArtifactId: sourceA1.artifactId,
      jobId: 'job-keep',
      bytes: Buffer.from('kept-report'),
    });
    const eligibleDerivative = await store.putDerivative({
      projectId: 'project-a',
      sourceArtifactId: sourceA1.artifactId,
      jobId: 'job-cleanup',
      bytes: Buffer.from('cleanup-derivative'),
      cleanupEligible: true,
    });

    assert.deepEqual(
      (await store.listByJobId('job-keep')).map((item) => item.artifactId),
      [keptDerivative.artifactId, keptReport.artifactId],
    );
    assert.deepEqual(
      (await store.listByJobId('job-cleanup')).map((item) => item.artifactId),
      [eligibleDerivative.artifactId],
    );
    assert.deepEqual(await store.listByJobId('job-unknown'), []);

    assert.deepEqual(await store.cleanupEligibleDerivatives(), [eligibleDerivative.artifactId]);
    assert.deepEqual(await store.listByJobId('job-cleanup'), [], 'cleanup removes deleted derivative from jobId index');
    assert.deepEqual(
      (await store.listByJobId('job-keep')).map((item) => item.artifactId),
      [keptDerivative.artifactId, keptReport.artifactId],
    );
    assert.equal((await store.findSourceBySha256('project-a', sourceA1.sha256))?.artifactId, sourceA1.artifactId);

    // Reload from disk and verify both secondary indexes are rebuilt accurately.
    const reloaded = new LocalArtifactStore(root);
    await reloaded.load();
    assert.equal((await reloaded.findSourceBySha256('project-a', sourceA1.sha256))?.artifactId, sourceA1.artifactId);
    assert.equal((await reloaded.findSourceBySha256('project-b', sourceB.sha256))?.artifactId, sourceB.artifactId);
    assert.equal(await reloaded.findSourceBySha256('project-b', sourceA1.sha256), null);
    assert.deepEqual(
      (await reloaded.listByJobId('job-keep')).map((item) => item.artifactId),
      [keptDerivative.artifactId, keptReport.artifactId],
    );
    assert.deepEqual(await reloaded.listByJobId('job-cleanup'), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
