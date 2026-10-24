import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';

const MANIFEST = 'artifact-manifest-v1.json';
async function temporaryRoot() { return await mkdtemp(join(tmpdir(), 'folioweave-manifest-recovery-')); }
async function readManifest(root: string) {
  return JSON.parse(await readFile(join(root, MANIFEST), 'utf8')) as {
    schemaVersion: number;
    artifacts: Array<{ artifactId: string; projectId: string; kind: string }>;
  };
}

test('a later write preserves metadata whose manifest rename already committed before a post-rename failure', async () => {
  const root = await temporaryRoot();
  let failNextRename = false;
  try {
    const store = new LocalArtifactStore(root, { fault(point) {
      if (point === 'manifest-rename' && failNextRename) {
        failNextRename = false;
        throw new Error('injected post-rename failure');
      }
    } });
    await store.load();

    failNextRename = true;
    await assert.rejects(store.putSource({ projectId: 'first', bytes: Buffer.from('first bytes') }), /injected post-rename failure/);
    const committed = (await readManifest(root)).artifacts;
    assert.equal(committed.length, 1, 'rename has published the first entry on disk');
    const committedId = committed[0].artifactId;

    await store.putSource({ projectId: 'second', bytes: Buffer.from('second bytes') });

    const finalEntries = (await readManifest(root)).artifacts;
    assert.deepEqual(finalEntries.map(entry => entry.artifactId).sort(), [committedId, (await store.list()).find(item => item.projectId === 'second')!.artifactId].sort());
    assert.equal(finalEntries.find(entry => entry.artifactId === committedId)?.projectId, 'first');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a restarted store reads the manifest published before the original write reported a post-rename failure', async () => {
  const root = await temporaryRoot();
  let failNextRename = false;
  try {
    const original = new LocalArtifactStore(root, { fault(point) {
      if (point === 'manifest-rename' && failNextRename) {
        failNextRename = false;
        throw new Error('injected post-rename failure');
      }
    } });
    await original.load();
    failNextRename = true;
    await assert.rejects(original.putSource({ projectId: 'restart', bytes: Buffer.from('restart bytes') }), /injected post-rename failure/);

    const restarted = new LocalArtifactStore(root);
    await restarted.load();
    assert.equal((await restarted.list()).length, 1);
    assert.equal((await restarted.list())[0].projectId, 'restart');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a pre-rename manifest failure leaves prior disk and in-memory entries intact', async () => {
  const root = await temporaryRoot();
  let failNextSync = false;
  try {
    const store = new LocalArtifactStore(root, { fault(point) {
      if (point === 'manifest-sync' && failNextSync) {
        failNextSync = false;
        throw new Error('injected pre-rename failure');
      }
    } });
    await store.load();
    const prior = await store.putSource({ projectId: 'prior', bytes: Buffer.from('prior bytes') });

    failNextSync = true;
    await assert.rejects(store.putSource({ projectId: 'rejected', bytes: Buffer.from('rejected bytes') }), /injected pre-rename failure/);
    assert.deepEqual((await readManifest(root)).artifacts.map(entry => entry.artifactId), [prior.artifactId]);

    const later = await store.putSource({ projectId: 'later', bytes: Buffer.from('later bytes') });
    assert.deepEqual((await readManifest(root)).artifacts.map(entry => entry.artifactId).sort(), [prior.artifactId, later.artifactId].sort());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a directory-sync failure after rename poisons this writer; a restart preserves the visible manifest', async () => {
  const root = await temporaryRoot();
  let failNextDirectorySync = false;
  try {
    const store = new LocalArtifactStore(root, { fault(point) {
      if (point === 'manifest-directory-sync' && failNextDirectorySync) {
        failNextDirectorySync = false;
        throw new Error('injected directory-sync failure');
      }
    } });
    await store.load();

    failNextDirectorySync = true;
    await assert.rejects(store.putSource({ projectId: 'sync-failed', bytes: Buffer.from('sync-failed bytes') }), /injected directory-sync failure/);
    const committedId = (await readManifest(root)).artifacts[0].artifactId;

    await assert.rejects(store.putSource({ projectId: 'same-process-write', bytes: Buffer.from('must refuse') }), /poisoned after an uncertain manifest commit/);
    const restarted = new LocalArtifactStore(root);
    await restarted.load();
    const later = await restarted.putSource({ projectId: 'after-restart', bytes: Buffer.from('later bytes') });
    const entries = (await readManifest(root)).artifacts;
    assert.deepEqual(entries.map(entry => entry.artifactId).sort(), [committedId, later.artifactId].sort());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a cleanup manifest committed before a post-rename error is not resurrected by a later write', async () => {
  const root = await temporaryRoot();
  let failNextRename = false;
  try {
    const store = new LocalArtifactStore(root, { jobStateLookup: async () => 'succeeded', fault(point) {
      if (point === 'manifest-rename' && failNextRename) {
        failNextRename = false;
        throw new Error('injected cleanup post-rename failure');
      }
    } });
    await store.load();
    const source = await store.putSource({ projectId: 'cleanup', bytes: Buffer.from('source') });
    const derivative = await store.putDerivative({ projectId: 'cleanup', sourceArtifactId: source.artifactId, jobId: 'cleanup-job', bytes: Buffer.from('draft'), cleanupEligible: true });

    failNextRename = true;
    await assert.rejects(store.cleanupEligibleDerivatives(), /injected cleanup post-rename failure/);
    const pendingEntry = (await readManifest(root)).artifacts.find(entry => entry.artifactId === derivative.artifactId) as { cleanupState?: string } | undefined;
    assert.equal(pendingEntry?.cleanupState, 'pending', 'the durable tombstone preserves metadata while cleanup is unresolved');

    await store.putSource({ projectId: 'cleanup', bytes: Buffer.from('later') });
    const afterWrite = (await readManifest(root)).artifacts.find(entry => entry.artifactId === derivative.artifactId) as { cleanupState?: string } | undefined;
    assert.equal(afterWrite?.cleanupState, 'pending', 'later writes must not resurrect the derivative as active');
    assert.deepEqual(await store.cleanupEligibleDerivatives(), [derivative.artifactId]);
    assert.equal((await readManifest(root)).artifacts.some(entry => entry.artifactId === derivative.artifactId), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
