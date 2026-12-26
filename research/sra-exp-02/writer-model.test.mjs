import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  PublicationOutcomeUncertainError,
  RevisionConflictError,
  SyntheticWriterStore,
  WriterBusyError,
} from './writer-model.mjs';

async function fixture(t, resources = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-sra-exp02-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SyntheticWriterStore(root);
  await store.initialize(resources);
  return { root, store };
}

test('independent writers reject stale publication and can retry without losing either update', async (t) => {
  const { root, store } = await fixture(t, { projectA: 'initial-a', projectB: 'initial-b' });
  const writerA = new SyntheticWriterStore(root);
  const writerB = new SyntheticWriterStore(root);
  const [snapshotA, snapshotB] = await Promise.all([writerA.read(), writerB.read()]);

  await writerA.commit({
    expectedGeneration: snapshotA.revision.generation,
    expectedIncarnationId: snapshotA.revision.incarnationId,
    resources: { ...snapshotA.resources, projectA: 'writer-a-committed' },
    operationId: 'writer-a-update',
  });
  await assert.rejects(() => writerB.commit({
    expectedGeneration: snapshotB.revision.generation,
    expectedIncarnationId: snapshotB.revision.incarnationId,
    resources: { ...snapshotB.resources, projectB: 'writer-b-stale' },
    operationId: 'writer-b-stale-update',
  }), RevisionConflictError);

  const current = await writerB.read();
  await writerB.commit({
    expectedGeneration: current.revision.generation,
    expectedIncarnationId: current.revision.incarnationId,
    resources: { ...current.resources, projectB: 'writer-b-retried' },
    operationId: 'writer-b-retry',
  });
  const reopened = await new SyntheticWriterStore(root).read();
  assert.deepEqual(reopened.resources, { projectA: 'writer-a-committed', projectB: 'writer-b-retried' });
  assert.equal(reopened.revision.generation, 2);
  assert.equal(reopened.revision.resourceDigest.length, 64);
  assert.equal(reopened.indexConsistent, true);
  assert.equal(store.cursorIsCurrent(store.cursorFor(snapshotA), reopened), false);
});

test('concurrent first initialization has one explicit winner instead of last-rename-wins', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-sra-exp02-init-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const results = await Promise.allSettled([
    new SyntheticWriterStore(root).initialize({ source: 'writer-a' }),
    new SyntheticWriterStore(root).initialize({ source: 'writer-b' }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const failure = results.find((result) => result.status === 'rejected');
  assert.ok(failure.reason instanceof WriterBusyError);
  const reopened = await new SyntheticWriterStore(root).read();
  assert.ok(['writer-a', 'writer-b'].includes(reopened.resources.source));
  assert.equal(reopened.revision.generation, 0);
});

test('two independent processes serialize publication and make the losing update explicit', async (t) => {
  const { root, store } = await fixture(t, { projectA: 'initial-a', projectB: 'initial-b' });
  const moduleUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'writer-model.mjs')).href;
  const workerSource = `
    import { SyntheticWriterStore } from ${JSON.stringify(moduleUrl)};
    const [root, resourceId, value, operationId] = process.argv.slice(1);
    const store = new SyntheticWriterStore(root);
    const base = await store.read();
    process.stdout.write('READY\\n');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    try {
      await store.commit({
        expectedGeneration: base.revision.generation,
        expectedIncarnationId: base.revision.incarnationId,
        resources: { ...base.resources, [resourceId]: value },
        operationId,
      });
      process.stdout.write(JSON.stringify({ status: 'COMMITTED', resourceId }) + '\\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ status: error.message, resourceId }) + '\\n');
    }
  `;
  const startWorker = (resourceId, value, operationId) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerSource, root, resourceId, value, operationId], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => child.kill());
    let output = '';
    let readyResolve;
    const ready = new Promise((resolve) => { readyResolve = resolve; });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('READY\n')) readyResolve();
    });
    const result = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`writer child exited ${code}: ${output}`));
        const lines = output.trim().split('\n');
        try { resolve(JSON.parse(lines.at(-1))); } catch (error) { reject(error); }
      });
    });
    return { child, ready, result };
  };
  const children = [
    startWorker('projectA', 'writer-a', 'cross-process-a'),
    startWorker('projectB', 'writer-b', 'cross-process-b'),
  ];
  await Promise.all(children.map((entry) => entry.ready));
  for (const entry of children) entry.child.stdin.end('go\n');
  const results = await Promise.all(children.map((entry) => entry.result));
  const committed = results.filter((entry) => entry.status === 'COMMITTED');
  const rejected = results.filter((entry) => entry.status !== 'COMMITTED');
  assert.equal(committed.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(['WRITER_BUSY', 'REVISION_CONFLICT'].includes(rejected[0].status));

  const afterRace = await store.read();
  const loser = rejected[0];
  const retryResources = { ...afterRace.resources, [loser.resourceId]: loser.resourceId === 'projectA' ? 'writer-a' : 'writer-b' };
  await store.commit({
    expectedGeneration: afterRace.revision.generation,
    expectedIncarnationId: afterRace.revision.incarnationId,
    resources: retryResources,
    operationId: 'cross-process-loser-retry',
  });
  const reopened = await new SyntheticWriterStore(root).read();
  assert.deepEqual(reopened.resources, { projectA: 'writer-a', projectB: 'writer-b' });
  assert.equal(reopened.revision.generation, 2);
});

test('an existing writer lock excludes a second writer without changing published state', async (t) => {
  const { root, store } = await fixture(t, { issue: 'initial' });
  const current = await store.read();
  const lockPath = path.join(root, 'state.writer-lock');
  await writeFile(lockPath, 'synthetic-holder\n', { flag: 'wx', mode: 0o600 });
  await assert.rejects(() => store.commit({
    expectedGeneration: current.revision.generation,
    expectedIncarnationId: current.revision.incarnationId,
    resources: { issue: 'must-not-publish' },
    operationId: 'excluded-writer',
  }), WriterBusyError);
  const after = await new SyntheticWriterStore(root).read();
  assert.deepEqual(after.resources, { issue: 'initial' });
  assert.equal(after.revision.generation, 0);
});

test('interruption before rename leaves the prior publication readable and reports no commit', async (t) => {
  const { root, store } = await fixture(t, { article: 'committed-v0' });
  const before = await store.read();
  await assert.rejects(() => store.commit({
    expectedGeneration: before.revision.generation,
    expectedIncarnationId: before.revision.incarnationId,
    resources: { article: 'unpublished-v1' },
    operationId: 'interrupted-before-rename',
    failAt: 'before-rename',
  }), /INJECTED_BEFORE_RENAME/);
  const reopened = await new SyntheticWriterStore(root).read();
  assert.deepEqual(reopened.resources, { article: 'committed-v0' });
  assert.equal(reopened.revision.generation, 0);
  assert.deepEqual(await readdir(root), ['state.json']);
  assert.deepEqual(await store.reconcile('interrupted-before-rename'), {
    status: 'NOT_PUBLISHED', observedGeneration: 0,
  });
});

test('post-rename uncertainty is not returned as success and reconciliation binds the visible publication', async (t) => {
  const { root, store } = await fixture(t, { article: 'committed-v0' });
  const before = await store.read();
  await assert.rejects(() => store.commit({
    expectedGeneration: before.revision.generation,
    expectedIncarnationId: before.revision.incarnationId,
    resources: { article: 'published-v1' },
    operationId: 'uncertain-publication',
    failAt: 'after-rename-before-directory-sync',
  }), (error) => error instanceof PublicationOutcomeUncertainError && error.operationId === 'uncertain-publication');

  const reconciliation = await new SyntheticWriterStore(root).reconcile('uncertain-publication');
  assert.equal(reconciliation.status, 'COMMITTED_AFTER_RECONCILIATION');
  const reopened = await new SyntheticWriterStore(root).read();
  assert.deepEqual(reopened.resources, { article: 'published-v1' });
  assert.equal(reopened.revision.generation, 1);
  assert.equal(reopened.revision.resourceDigest, reconciliation.resourceDigest);
});

test('reconciliation remembers a visible operation after a later writer supersedes its state', async (t) => {
  const { root, store } = await fixture(t, { article: 'committed-v0' });
  const beforeA = await store.read();
  await assert.rejects(() => store.commit({
    expectedGeneration: beforeA.revision.generation,
    expectedIncarnationId: beforeA.revision.incarnationId,
    resources: { article: 'operation-a-published' },
    operationId: 'operation-a',
    failAt: 'after-rename-before-directory-sync',
  }), (error) => error instanceof PublicationOutcomeUncertainError && error.operationId === 'operation-a');

  const writerB = new SyntheticWriterStore(root);
  const afterA = await writerB.read();
  await writerB.commit({
    expectedGeneration: afterA.revision.generation,
    expectedIncarnationId: afterA.revision.incarnationId,
    resources: { ...afterA.resources, note: 'operation-b-published' },
    operationId: 'operation-b',
  });

  const reconciliation = await new SyntheticWriterStore(root).reconcile('operation-a');
  assert.equal(reconciliation.status, 'COMMITTED_THEN_SUPERSEDED');
  assert.equal(reconciliation.operationGeneration, 1);
  assert.equal(reconciliation.observedGeneration, 2);
  const reopened = await new SyntheticWriterStore(root).read();
  assert.deepEqual(reopened.resources, { article: 'operation-a-published', note: 'operation-b-published' });
});

test('operation IDs cannot be reused after a successful publication', async (t) => {
  const { root, store } = await fixture(t, { article: 'v0' });
  const before = await store.read();
  await store.commit({
    expectedGeneration: before.revision.generation,
    expectedIncarnationId: before.revision.incarnationId,
    resources: { article: 'v1' },
    operationId: 'unique-operation',
  });
  const after = await store.read();
  await assert.rejects(() => store.commit({
    expectedGeneration: after.revision.generation,
    expectedIncarnationId: after.revision.incarnationId,
    resources: { article: 'v2' },
    operationId: 'unique-operation',
    failAt: 'before-rename',
  }), /OPERATION_ID_REUSED/);
  assert.equal((await store.read()).resources.article, 'v1');
});

test('invalid operation IDs are rejected before commit, restore, or reconciliation', async (t) => {
  const { root, store } = await fixture(t, { article: 'committed' });
  const before = await store.read();
  for (const operationId of [null, 7, {}, '   ']) {
    await assert.rejects(() => store.commit({
      expectedGeneration: before.revision.generation,
      expectedIncarnationId: before.revision.incarnationId,
      resources: { article: 'must-not-publish' },
      operationId,
    }), /INVALID_OPERATION_ID/);
    await assert.rejects(() => store.restore({
      expectedGeneration: before.revision.generation,
      expectedIncarnationId: before.revision.incarnationId,
      snapshotResources: { article: 'must-not-restore' },
      operationId,
    }), /INVALID_OPERATION_ID/);
    await assert.rejects(() => store.reconcile(operationId), /INVALID_OPERATION_ID/);
  }
  const reopened = await new SyntheticWriterStore(root).read();
  assert.deepEqual(reopened.resources, { article: 'committed' });
  assert.equal(reopened.revision.generation, 0);
  assert.deepEqual((await readdir(root)).sort(), ['state.json']);
});

test('restore creates a new incarnation and invalidates an old cursor even when bytes return to an earlier value', async (t) => {
  const { root, store } = await fixture(t, { article: 'old-content' });
  const initial = await store.read();
  const staleCursor = store.cursorFor(initial);
  const changed = await store.commit({
    expectedGeneration: initial.revision.generation,
    expectedIncarnationId: initial.revision.incarnationId,
    resources: { article: 'new-content' },
    operationId: 'before-restore',
  });
  const restored = await store.restore({
    expectedGeneration: changed.revision.generation,
    expectedIncarnationId: changed.revision.incarnationId,
    snapshotResources: { article: 'old-content' },
    operationId: 'restore-aba',
  });
  const reopened = await new SyntheticWriterStore(root).read();
  assert.deepEqual(reopened.resources, { article: 'old-content' });
  assert.equal(reopened.revision.generation, 2);
  assert.notEqual(reopened.revision.incarnationId, staleCursor.incarnationId);
  assert.equal(store.cursorIsCurrent(staleCursor, reopened), false);
  assert.equal(restored.revision.resourceDigest, initial.revision.resourceDigest);
});

test('derived index mismatch is detected and rebuilt from authoritative resources without changing resource revision', async (t) => {
  const { root, store } = await fixture(t, { articleA: 'A', articleB: 'B' });
  const initial = await store.read();
  const statePath = path.join(root, 'state.json');
  const corrupted = JSON.parse(await readFile(statePath, 'utf8'));
  corrupted.index = ['articleA', 'ghost'];
  await writeFile(statePath, JSON.stringify(corrupted), { mode: 0o600 });

  const diagnosed = await store.read();
  assert.equal(diagnosed.indexConsistent, false);
  assert.deepEqual(diagnosed.resources, { articleA: 'A', articleB: 'B' });
  const repair = await store.repairDerivedIndex(diagnosed.revision.generation, diagnosed.revision.incarnationId);
  const reopened = await new SyntheticWriterStore(root).read();
  assert.equal(repair.status, 'INDEX_REBUILT');
  assert.equal(reopened.indexConsistent, true);
  assert.deepEqual(reopened.index, ['articleA', 'articleB']);
  assert.deepEqual(reopened.revision, initial.revision);
});

test('uncertain derived-index repair is visible to operation reconciliation', async (t) => {
  const { root, store } = await fixture(t, { article: 'A' });
  const statePath = path.join(root, 'state.json');
  const corrupted = JSON.parse(await readFile(statePath, 'utf8'));
  corrupted.index = ['ghost'];
  await writeFile(statePath, JSON.stringify(corrupted), { mode: 0o600 });
  const diagnosed = await store.read();
  let operationId;
  await assert.rejects(() => store.repairDerivedIndex(
    diagnosed.revision.generation,
    diagnosed.revision.incarnationId,
    { failAt: 'after-rename-before-directory-sync' },
  ), (error) => {
    assert.ok(error instanceof PublicationOutcomeUncertainError);
    operationId = error.operationId;
    return true;
  });
  const result = await store.reconcile(operationId);
  assert.equal(result.status, 'COMMITTED_AFTER_RECONCILIATION');
  assert.equal((await store.read()).indexConsistent, true);
});

test('resource bytes and revision digest mismatch fail closed on reopen', async (t) => {
  const { root } = await fixture(t, { article: 'committed' });
  const statePath = path.join(root, 'state.json');
  const corrupted = JSON.parse(await readFile(statePath, 'utf8'));
  corrupted.resources.article = 'uncommitted-corruption';
  await writeFile(statePath, JSON.stringify(corrupted), { mode: 0o600 });
  await assert.rejects(() => new SyntheticWriterStore(root).read(), /RESOURCE_REVISION_INTEGRITY_MISMATCH/);
});

test('manifest admission accepts the exact byte boundary and refuses an over-limit write before publication', async (t) => {
  const boundaryFixture = await fixture(t, { article: 'xx' });
  const boundaryState = await new SyntheticWriterStore(boundaryFixture.root).read();
  await new SyntheticWriterStore(boundaryFixture.root).commit({
    expectedGeneration: boundaryState.revision.generation,
    expectedIncarnationId: boundaryState.revision.incarnationId,
    resources: { article: 'xx' },
    operationId: 'revision-1',
  });
  const limit = (await readFile(path.join(boundaryFixture.root, 'state.json'))).byteLength;

  const { root } = await fixture(t, { article: 'x' });
  const bounded = new SyntheticWriterStore(root, { maxManifestBytes: limit });
  const before = await bounded.read();
  await bounded.commit({
    expectedGeneration: before.revision.generation,
    expectedIncarnationId: before.revision.incarnationId,
    resources: { article: 'xx' },
    operationId: 'revision-1',
  });
  const atBoundaryBytes = (await readFile(path.join(root, 'state.json'))).byteLength;
  assert.equal(atBoundaryBytes, limit);

  const atBoundary = await bounded.read();
  await assert.rejects(() => bounded.commit({
    expectedGeneration: atBoundary.revision.generation,
    expectedIncarnationId: atBoundary.revision.incarnationId,
    resources: { article: 'x'.repeat(256) },
    operationId: 'revision-2',
  }), /MANIFEST_SIZE_LIMIT/);
  const reopened = await new SyntheticWriterStore(root, { maxManifestBytes: limit }).read();
  assert.deepEqual(reopened.resources, { article: 'xx' });
  assert.equal(reopened.revision.generation, 1);
  assert.equal((await readFile(path.join(root, 'state.json'))).byteLength, limit);
  assert.deepEqual((await readdir(root)).sort(), ['state.json']);
});
