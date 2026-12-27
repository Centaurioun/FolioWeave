import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function temporaryRoot() {
  return mkdtemp(join(tmpdir(), 'folioweave-cleanup-safety-'));
}

type JobStateLookup = (jobId: string) => Promise<string | null>;
function makeStore(root: string, jobStateLookup?: JobStateLookup) {
  // This is the proposed narrow cleanup contract; production support is intentionally RED here.
  return new LocalArtifactStore(root, { jobStateLookup } as any);
}

for (const state of ['queued', 'running', 'unknown-outcome', 'reconciliation-required']) {
  test(`retains cleanup-eligible derivatives while job state is ${state}`, async () => {
    const root = await temporaryRoot();
    try {
      const jobId = `job-${state}`;
      const store = makeStore(root, async requestedJobId => {
        assert.equal(requestedJobId, jobId);
        return state;
      });
      await store.load();
      const sourceBytes = Buffer.from(`immutable-source-${state}`);
      const derivativeBytes = Buffer.from(`uncertain-derivative-${state}`);
      const source = await store.putSource({ projectId: 'p', bytes: sourceBytes });
      const derivative = await store.putDerivative({
        projectId: 'p', sourceArtifactId: source.artifactId, jobId,
        bytes: derivativeBytes, cleanupEligible: true,
      });

      assert.deepEqual(await store.cleanupEligibleDerivatives(), []);
      assert.deepEqual(await store.read(source.artifactId), sourceBytes);
      assert.deepEqual(await store.read(derivative.artifactId), derivativeBytes);
      assert.equal((await store.get(source.artifactId))?.sha256, digest(sourceBytes));
      assert.equal((await store.get(derivative.artifactId))?.sha256, digest(derivativeBytes));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('deletes cleanup-eligible derivatives only for succeeded or failed jobs and always keeps source evidence', async () => {
  for (const state of ['succeeded', 'failed']) {
    const root = await temporaryRoot();
    try {
      const jobId = `terminal-${state}`;
      const store = makeStore(root, async () => state);
      await store.load();
      const sourceBytes = Buffer.from(`source-${state}`);
      const eligibleBytes = Buffer.from(`eligible-${state}`);
      const ineligibleBytes = Buffer.from(`retained-${state}`);
      const source = await store.putSource({ projectId: 'p', bytes: sourceBytes });
      const eligible = await store.putDerivative({
        projectId: 'p', sourceArtifactId: source.artifactId, jobId,
        bytes: eligibleBytes, cleanupEligible: true,
      });
      const ineligible = await store.putDerivative({
        projectId: 'p', sourceArtifactId: source.artifactId, jobId,
        bytes: ineligibleBytes, cleanupEligible: false,
      });

      assert.deepEqual(await store.cleanupEligibleDerivatives(), [eligible.artifactId]);
      assert.deepEqual(await store.read(source.artifactId), sourceBytes);
      assert.equal((await store.get(source.artifactId))?.sha256, digest(sourceBytes));
      await assert.rejects(store.read(eligible.artifactId));
      assert.deepEqual(await store.read(ineligible.artifactId), ineligibleBytes);
      assert.equal((await store.get(ineligible.artifactId))?.sha256, digest(ineligibleBytes));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

const unavailableLookup: JobStateLookup = async () => { throw new Error('job service unavailable'); };
const missingStateLookup: JobStateLookup = async () => null;
const missingStateCases: Array<{ label: string; lookup?: JobStateLookup }> = [
  { label: 'missing state', lookup: missingStateLookup },
  { label: 'null state', lookup: async () => null },
  { label: 'throwing lookup', lookup: unavailableLookup },
  { label: 'unavailable lookup' },
];

for (const { label, lookup } of missingStateCases) {
  test(`retains eligible derivatives when authoritative job state is ${label}`, async () => {
    const root = await temporaryRoot();
    try {
      const store = makeStore(root, lookup);
      await store.load();
      const sourceBytes = Buffer.from(`source-${label}`);
      const derivativeBytes = Buffer.from(`unknown-job-${label}`);
      const source = await store.putSource({ projectId: 'p', bytes: sourceBytes });
      const derivative = await store.putDerivative({
        projectId: 'p', sourceArtifactId: source.artifactId, jobId: `job-${label}`,
        bytes: derivativeBytes, cleanupEligible: true,
      });

      assert.deepEqual(await store.cleanupEligibleDerivatives(), []);
      assert.deepEqual(await store.read(source.artifactId), sourceBytes);
      assert.equal((await store.get(source.artifactId))?.sha256, digest(sourceBytes));
      assert.deepEqual(await store.read(derivative.artifactId), derivativeBytes);
      assert.equal((await store.get(derivative.artifactId))?.sha256, digest(derivativeBytes));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('failed unlink keeps a durable pending metadata record and can be safely retried after restart', async () => {
  const root = await temporaryRoot();
  let failUnlink = true;
  try {
    const store = new LocalArtifactStore(root, {
      jobStateLookup: async () => 'succeeded',
      fault(point) {
        if (point === 'artifact-cleanup-unlink' && failUnlink) {
          failUnlink = false;
          throw new Error('injected cleanup unlink failure');
        }
      },
    });
    await store.load();
    const sourceBytes = Buffer.from('source survives cleanup');
    const derivativeBytes = Buffer.from('derivative retained for retry');
    const source = await store.putSource({ projectId: 'p', bytes: sourceBytes });
    const derivative = await store.putDerivative({
      projectId: 'p', sourceArtifactId: source.artifactId, jobId: 'terminal-cleanup',
      bytes: derivativeBytes, cleanupEligible: true,
    });

    await assert.rejects(store.cleanupEligibleDerivatives(), /injected cleanup unlink failure/);
    const manifest = JSON.parse(await readFile(join(root, 'artifact-manifest-v1.json'), 'utf8')) as {
      artifacts: Array<{ artifactId: string; cleanupState?: string }>;
    };
    assert.equal(manifest.artifacts.find(item => item.artifactId === derivative.artifactId)?.cleanupState, 'pending');
    assert.deepEqual(await readFile(join(root, 'objects', 'sha256', derivative.sha256.slice(0, 2), `${derivative.sha256}.blob`)), derivativeBytes);
    assert.deepEqual(await store.read(source.artifactId), sourceBytes);

    const restarted = new LocalArtifactStore(root, { jobStateLookup: async () => 'succeeded' });
    await restarted.load();
    assert.deepEqual(await restarted.cleanupEligibleDerivatives(), [derivative.artifactId]);
    assert.deepEqual(await restarted.read(source.artifactId), sourceBytes);
    await assert.rejects(restarted.read(derivative.artifactId));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('deleting an eligible derivative never unlinks a shared content-addressed blob still referenced by another active artifact', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root, {
      jobStateLookup: async (jobId) => (jobId === 'job-cleanup' ? 'succeeded' : 'running'),
    });
    await store.load();
    const sharedBytes = Buffer.from('shared-content-addressed-payload');
    const source = await store.putSource({ projectId: 'p', bytes: Buffer.from('source-bytes') });
    const retained = await store.putDerivative({
      projectId: 'p',
      sourceArtifactId: source.artifactId,
      jobId: 'job-active',
      bytes: sharedBytes,
      cleanupEligible: false,
    });
    const eligible = await store.putDerivative({
      projectId: 'p',
      sourceArtifactId: source.artifactId,
      jobId: 'job-cleanup',
      bytes: sharedBytes,
      cleanupEligible: true,
    });
    assert.equal(retained.sha256, eligible.sha256);

    assert.deepEqual(await store.cleanupEligibleDerivatives(), [eligible.artifactId]);
    await assert.rejects(store.read(eligible.artifactId));
    assert.deepEqual(await store.read(retained.artifactId), sharedBytes);
    assert.equal((await store.verifyIntegrity(retained.artifactId)).artifactId, retained.artifactId);
    assert.deepEqual(await store.audit(), { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
