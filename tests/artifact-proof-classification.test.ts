import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NativeArtifactMetadataSchema } from '../packages/contracts/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { DryRunStructuralRendererAdapter } from '../packages/renderer-contracts/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';

async function temporaryRoot() {
  return await mkdtemp(join(tmpdir(), 'folioweave-proof-classification-'));
}

test('new source writes reject forged native proof status before publishing bytes', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const runtimeStatus = 'native-app-verified' as string;

    await assert.rejects(
      store.putSource({
        projectId: 'synthetic-project',
        bytes: Buffer.from('synthetic source bytes'),
        validationStatus: runtimeStatus as 'unverified',
      }),
      /native|proof|verification|validation/i,
    );
    assert.deepEqual(await readdir(join(root, 'objects', 'source')), []);
    assert.deepEqual(await readdir(join(root, 'objects', 'sha256')), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('new derivative writes reject forged native proof status before publishing bytes', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const source = await store.putSource({ projectId: 'synthetic-project', bytes: Buffer.from('source') });
    const runtimeStatus = 'native-app-verified' as string;
    await assert.rejects(
      store.putDerivative({
        projectId: 'synthetic-project',
        sourceArtifactId: source.artifactId,
        jobId: 'synthetic-job',
        bytes: Buffer.from('synthetic derivative bytes'),
        validationStatus: runtimeStatus as 'unverified',
      }),
      /native|proof|verification|validation/i,
    );
    assert.deepEqual(await readdir(join(root, 'objects', 'derivative')), []);
    assert.equal((await store.list()).some((item) => item.validationStatus === 'native-app-verified'), false);
    assert.deepEqual(await readdir(join(root, 'objects', 'sha256')), [source.sha256.slice(0, 2)]);
    assert.deepEqual(await readdir(join(root, 'objects', 'sha256', source.sha256.slice(0, 2))), [`${source.sha256}.blob`]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('synthetic input and dry-run structural summaries stay non-native on new writes', async () => {
  const root = await temporaryRoot();
  try {
    const store = new LocalArtifactStore(root);
    await store.load();
    const syntheticSource = await buildSyntheticIdmlBuffer('minimal-valid');
    const storedSource = await store.putSource({ projectId: 'synthetic-project', bytes: syntheticSource });
    const summary = await new DryRunStructuralRendererAdapter().render({
      projectId: 'synthetic-project',
      issuePlanId: 'plan-1',
      designProfileVersion: '1',
      approvedOperations: [],
      outputDirectoryId: 'synthetic-output',
    });
    assert.equal(summary.status, 'structurally-validated');
    assert.equal(summary.artifacts[0]?.validationStatus, 'structural');

    const storedSummary = await store.putDerivative({
      projectId: 'synthetic-project',
      sourceArtifactId: storedSource.artifactId,
      jobId: summary.jobId,
      bytes: Buffer.from(JSON.stringify(summary.artifacts[0])),
      validationStatus: summary.artifacts[0]?.validationStatus,
    });
    assert.equal(storedSource.validationStatus, 'unverified');
    assert.equal(storedSummary.validationStatus, 'structural');
    assert.notEqual(storedSource.validationStatus, 'native-app-verified');
    assert.notEqual(storedSummary.validationStatus, 'native-app-verified');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('metadata schema still parses previously persisted native verification labels', () => {
  const legacyMetadata = {
    schemaVersion: 1,
    artifactId: 'art_00000000-0000-4000-8000-000000000000',
    kind: 'proof',
    sha256: 'a'.repeat(64),
    sizeBytes: 0,
    createdAt: '2026-10-24T00:00:00.000Z',
    projectId: 'legacy-project',
    validationStatus: 'native-app-verified',
  };

  assert.equal(NativeArtifactMetadataSchema.parse(legacyMetadata).validationStatus, 'native-app-verified');
});
