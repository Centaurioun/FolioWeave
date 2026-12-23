import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile as readText } from 'node:fs/promises';
import { LocalArtifactStore } from '../../../../../src/server/artifact-store.ts';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'fw-artifact-contract-'));
  const store = new LocalArtifactStore(root);
  await store.load();
  return { root, store, close: () => rm(root, { recursive: true, force: true }) };
}
const id = () => `art_${crypto.randomUUID()}`;
const object = (root: string, kind: string, artifactId: string) => join(root, 'objects', kind, `${artifactId}.blob`);

// AC01: schema-v1 manifest and metadata identity remain readable.
test('AC01 valid source and report records retain schema-v1 identity', async () => {
  const f = await fixture(); try {
    const source = await f.store.putSource({ projectId: 'p', bytes: Buffer.from('source') });
    const report = await f.store.putReport({ projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'j', bytes: Buffer.from('report') });
    const manifest = JSON.parse(await readFile(join(f.root, 'artifact-manifest-v1.json'), 'utf8'));
    const reopened = new LocalArtifactStore(f.root); await reopened.load();
    const parsedReport = await reopened.get(report.artifactId);
    assert.equal(manifest.schemaVersion, 1); assert.equal(parsedReport?.schemaVersion, 1); assert.equal(parsedReport?.kind, 'report');
    assert.equal(parsedReport?.sourceArtifactId, source.artifactId); assert.equal(parsedReport?.projectId, source.projectId);
  } finally { await f.close(); }
});
// AC02: referenced unchanged report is clean.
test('AC02 valid referenced report audits cleanly', async () => {
  const f = await fixture(); try {
    const s = await f.store.putSource({ projectId: 'p', bytes: Buffer.from('s') });
    await f.store.putReport({ projectId: 'p', sourceArtifactId: s.artifactId, jobId: 'j', bytes: Buffer.from('r') });
    assert.deepEqual(await f.store.audit(), { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });
  } finally { await f.close(); }
});
// AC03: a missing report is classified as missing.
test('AC03 missing referenced report is classified missing', async () => {
  const f = await fixture(); try {
    const s = await f.store.putSource({ projectId: 'p', bytes: Buffer.from('s') });
    const r = await f.store.putReport({ projectId: 'p', sourceArtifactId: s.artifactId, jobId: 'j', bytes: Buffer.from('r') });
    await unlink(object(f.root, 'report', r.artifactId));
    const a = await f.store.audit(); assert.deepEqual(a.missingArtifactIds, [r.artifactId]); assert.deepEqual(a.corruptArtifactIds, []);
  } finally { await f.close(); }
});
// AC04: tampered report is classified corrupt and bytes are retained.
test('AC04 tampered referenced report is classified corrupt', async () => {
  const f = await fixture(); try {
    const s = await f.store.putSource({ projectId: 'p', bytes: Buffer.from('s') });
    const r = await f.store.putReport({ projectId: 'p', sourceArtifactId: s.artifactId, jobId: 'j', bytes: Buffer.from('r') });
    const p = object(f.root, 'report', r.artifactId); await writeFile(p, Buffer.from('bad'));
    const a = await f.store.audit(); assert.deepEqual(a.corruptArtifactIds, [r.artifactId]); assert.deepEqual(await readFile(p), Buffer.from('bad'));
  } finally { await f.close(); }
});
// AC05/06: source and derivative orphan classification.
for (const kind of ['source', 'derivative']) test(`AC0${kind === 'source' ? '5' : '6'} unreferenced ${kind} object is reported`, async () => {
  const f = await fixture(); try {
    const artifactId = id(); const p = object(f.root, kind, artifactId); await writeFile(p, Buffer.from('orphan'));
    const a = await f.store.audit(); assert.deepEqual(a.orphanFileIds, [artifactId]); assert.deepEqual(await readFile(p), Buffer.from('orphan'));
  } finally { await f.close(); }
});
// AC07: existing source and derivative enumeration both preserve object bytes.
test('AC07 preserves existing source and derivative orphan enumeration', async () => {
  const f = await fixture(); try {
    const sourceId = id(); const derivativeId = id();
    const sourcePath = object(f.root, 'source', sourceId); const derivativePath = object(f.root, 'derivative', derivativeId);
    await writeFile(sourcePath, Buffer.from('source-orphan')); await writeFile(derivativePath, Buffer.from('derivative-orphan'));
    const a = await f.store.audit();
    assert.deepEqual(a.orphanFileIds, [sourceId, derivativeId].sort());
    assert.deepEqual(await readFile(sourcePath), Buffer.from('source-orphan'));
    assert.deepEqual(await readFile(derivativePath), Buffer.from('derivative-orphan'));
  } finally { await f.close(); }
});
// AC08: characterization of currently unsupported report-orphan enumeration.
test('AC08 unreferenced report object is currently omitted and preserved', async () => {
  const f = await fixture(); try {
    const artifactId = id(); const p = object(f.root, 'report', artifactId); await writeFile(p, Buffer.from('orphan-report'));
    const a = await f.store.audit(); assert.deepEqual(a.orphanFileIds, []); assert.equal(a.orphanFileIds.includes(artifactId), false); assert.deepEqual(await readFile(p), Buffer.from('orphan-report'));
  } finally { await f.close(); }
});
// AC09: verify the exact existing result shape and restore consumer predicate text; semantic restore fixture remains a separate gap.
test('AC09 current audit shape and restore consumer array predicate are compatible', async () => {
  const f = await fixture(); try {
    const a = await f.store.audit(); assert.deepEqual(Object.keys(a).sort(), ['corruptArtifactIds', 'missingArtifactIds', 'orphanFileIds']);
    const consumer = await readText(new URL('../../../../../src/server/local-backup.ts', import.meta.url), 'utf8');
    assert.match(consumer, /audit\.missingArtifactIds\.length \|\| audit\.corruptArtifactIds\.length \|\| audit\.orphanFileIds\.length/);
  } finally { await f.close(); }
});
// AC10: audit has no destructive effect on report bytes.
test('AC10 audit leaves valid, corrupt and orphan report bytes unchanged', async () => {
  const f = await fixture(); try {
    const s = await f.store.putSource({ projectId: 'p', bytes: Buffer.from('s') });
    const valid = await f.store.putReport({ projectId: 'p', sourceArtifactId: s.artifactId, jobId: 'j', bytes: Buffer.from('valid') });
    const corrupt = await f.store.putReport({ projectId: 'p', sourceArtifactId: s.artifactId, jobId: 'j', bytes: Buffer.from('before') });
    const orphanId = id(); const orphanPath = object(f.root, 'report', orphanId); await writeFile(orphanPath, Buffer.from('orphan'));
    await writeFile(object(f.root, 'report', corrupt.artifactId), Buffer.from('changed'));
    const paths = [object(f.root, 'report', valid.artifactId), object(f.root, 'report', corrupt.artifactId), orphanPath];
    const before = await Promise.all(paths.map(p => readFile(p))); await f.store.audit();
    const after = await Promise.all(paths.map(p => readFile(p)));
    assert.deepEqual(after.map(x => [...x]), before.map(x => [...x]));
  } finally { await f.close(); }
});

// AC11: invalid persisted metadata fails manifest loading.
test('AC11 invalid metadata is rejected during manifest load', async () => {
  const f = await fixture(); try {
    const p = join(f.root, 'artifact-manifest-v1.json');
    await writeFile(p, JSON.stringify({ schemaVersion: 1, artifacts: [{ schemaVersion: 1, artifactId: 'bad', kind: 'report', sha256: 'not-a-digest' }] }));
    await assert.rejects(new LocalArtifactStore(f.root).load());
  } finally { await f.close(); }
});
// AC12: unsupported manifest versions fail closed.
test('AC12 unsupported manifest version is rejected', async () => {
  const f = await fixture(); try {
    await writeFile(join(f.root, 'artifact-manifest-v1.json'), JSON.stringify({ schemaVersion: 2, artifacts: [] }));
    await assert.rejects(new LocalArtifactStore(f.root).load());
  } finally { await f.close(); }
});
// AC13: object bytes that do not match the manifest entry digest are corrupt.
test('AC13 manifest entry digest mismatch is classified corrupt', async () => {
  const f = await fixture(); try {
    const s = await f.store.putSource({ projectId: 'p', bytes: Buffer.from('expected') });
    await writeFile(object(f.root, 'source', s.artifactId), Buffer.from('different'));
    const a = await f.store.audit(); assert.deepEqual(a.corruptArtifactIds, [s.artifactId]);
  } finally { await f.close(); }
});
// AC14: enumeration order is deterministic and sorted across repeated audits.
test('AC14 orphan enumeration is deterministic and sorted', async () => {
  const f = await fixture(); try {
    const ids = [id(), id(), id()].sort();
    await writeFile(object(f.root, 'source', ids[2]), Buffer.from('a'));
    await writeFile(object(f.root, 'derivative', ids[0]), Buffer.from('b'));
    await writeFile(object(f.root, 'source', ids[1]), Buffer.from('c'));
    const first = await f.store.audit(); const second = await f.store.audit();
    assert.deepEqual(first.orphanFileIds, ids); assert.deepEqual(second.orphanFileIds, first.orphanFileIds);
  } finally { await f.close(); }
});
// AC15: audit leaves the serialized manifest bytes unchanged.
test('AC15 audit does not mutate the manifest', async () => {
  const f = await fixture(); try {
    const s = await f.store.putSource({ projectId: 'p', bytes: Buffer.from('s') });
    await f.store.putReport({ projectId: 'p', sourceArtifactId: s.artifactId, jobId: 'j', bytes: Buffer.from('report') });
    const manifestPath = join(f.root, 'artifact-manifest-v1.json'); const before = await readFile(manifestPath);
    await f.store.audit(); const after = await readFile(manifestPath);
    assert.deepEqual(after, before);
  } finally { await f.close(); }
});
