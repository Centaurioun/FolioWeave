import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { createApplicationBackup, restoreApplicationBackup } from '../src/server/local-backup.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createEmptyNativeStageLedger, writeNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
import { NATIVE_RUN_STEPS } from '../src/server/production/neon106/run-steps.ts';
import { Recipe, saveRecipe } from '../src/server/production/run.ts';
import { PRODUCTION_RECOVERY } from '../src/server/r03/backup-contracts.ts';
import { recoverLatest } from '../src/server/recovery-vault.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const absent = async (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' });
const TEST_FENCE_POLICY = { mode: 'explicit-unfenced', reason: 'unit-test' } as const;

async function production(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-production-recovery-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [data, vault, recovered] = ['data', 'vault', 'recovered'].map(name => join(root, name));
  for (const dir of [data, vault, recovered]) await mkdir(dir, { mode: 0o700 });
  const repo = await createLeasedTestProjectRepository(data);
  await repo.ensureInitialized();
  const { projectId } = repo.createProject({ name: 'Synthetic', publicationTitle: 'Synthetic magazine' });
  const { file } = await repo.ingestBuffer(projectId, 'template.idml', await buildSyntheticIdmlBuffer('minimal-valid'), false);
  await repo.ingestBuffer(projectId, 'text.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const plan = repo.getWorkspaceSnapshot(projectId)!.issuePlans[0];
  const recipe = Recipe.parse({
    requestKey: randomUUID(), nativeWordStructures: true,
    source: { kind: 'existing', projectId, planId: plan.planId, expectedVersion: plan.version },
    layout: { layoutFileId: file.fileId, layoutSha256: file.sha256 },
  });
  const { runRef } = await saveRecipe(data, repo, recipe, TEST_FENCE_POLICY);
  await releaseLeasedTestProjectRepository(repo);
  await new LocalArtifactStore(join(data, 'artifacts-v1')).load();
  await new NativeJobStore(join(data, 'native-jobs-v1')).load();
  const ledger = createEmptyNativeStageLedger({
    projectId, runRef, planId: plan.planId, planVersion: plan.version,
    compositionId: 'native-word-' + sha('synthetic-layout'), derivativeSha256: file.sha256,
  });
  const run = join(data, '.local', 'artifacts', 'publishing', 'run-' + runRef.slice(0, 16));
  const attempt = runRef.slice(0, 12) + '-' + randomUUID();
  const derivative = join(run, 'derivative-' + attempt + '.indd');
  const pdf = join(run, 'proof-' + attempt + '.pdf');
  const png = join(run, 'proof-pages-' + attempt, 'page-001.png');
  await mkdir(dirname(png), { mode: 0o700, recursive: true });
  // Opaque byte markers exercise inventory only. No renderer or native qualification.
  const contents = new Map([[derivative, 'synthetic-derivative'], [pdf, 'synthetic-proof'], [png, 'synthetic-page']]);
  for (const [path, bytes] of contents) await writeFile(path, bytes, { mode: 0o644 });
  const session = randomUUID();
  for (const stage of NATIVE_RUN_STEPS.slice(0, 5)) {
    ledger.stages[stage] = {
      stage, digest: sha(stage), status: 'completed', updatedAt: ledger.updatedAt, executionRunId: session,
      hostIdentity: 'Synthetic Host', documentId: 'synthetic-document', reason: 'private diagnostic',
    };
  }
  Object.assign(ledger.stages.native_proof_render!, {
    derivativeInddPath: derivative, derivativeInddSha256: sha(contents.get(derivative)!),
    pdfProofPath: pdf, pdfProofSha256: sha(contents.get(pdf)!), workingDocumentPath: derivative,
    pageCount: 1, proofPages: [{ pageNumber: 1, pageLabel: null, pngArtifactId: 'page-001',
      pngSha256: sha(contents.get(png)!), widthPx: 1, heightPx: 1, dpi: 150 }],
  });
  await writeNativeStageLedger(data, ledger, TEST_FENCE_POLICY);
  return { data, root, vault, recovered, runRef, recipe, ledger, pdf, png, contents, session };
}

test('production backup is an inert, re-backupable history with verified recipe, ledger and draft bytes', async t => {
  const f = await production(t);
  const point = await createRecoveryPoint(f.data, f.vault);
  assert.equal(point.verified, true);
  const audit = point.productionRecovery;
  assert.equal(audit?.recipes, 1);
  assert.equal(audit?.stageLedgers, 1);
  assert.equal(audit?.draftBlobs, 3);
  assert.equal(audit?.replayAllowed, false);
  const original = await readFile(join(f.data, 'projects-v1', 'workspace-v1.json'));
  assert.equal(audit?.workspaceSha256, sha(original));
  await rename(f.data, join(f.root, 'offline'));
  const result = await recoverLatest(f.vault, f.recovered);
  assert.ok('productionRecovery' in result && result.verified && 'destination' in result);
  assert.equal(result.activated, false);
  assert.equal(result.authorizationResetRequired, true);
  assert.deepEqual(result.productionRecovery, audit);
  const restored = result.destination;
  assert.deepEqual(await readFile(join(restored, 'projects-v1', 'workspace-v1.json')), original);
  for (const store of ['production-recipes-v1', 'agent-proposals-v1', '.local', 'execution-authority-v1']) {
    await absent(join(restored, store));
  }
  const store = join(restored, PRODUCTION_RECOVERY);
  const history = await readFile(join(store, f.runRef + '.history.json'), 'utf8');
  for (const sensitive of [f.data, f.session, 'Synthetic Host', 'synthetic-document', 'private diagnostic']) {
    assert.equal(history.includes(sensitive), false);
  }
  assert.deepEqual(JSON.parse(history).recipe, f.recipe);
  for (const bytes of f.contents.values()) {
    const blob = join(store, sha(bytes) + '.blob');
    assert.equal((await lstat(blob)).mode & 0o777, 0o600);
    assert.equal(await readFile(blob, 'utf8'), bytes);
  }
  const second = await createApplicationBackup(restored, join(f.root, 'copy'));
  assert.deepEqual(second.productionRecovery, audit);
});

test('a damaged latest production blob causes recovery to skip to the verified previous generation', async t => {
  const f = await production(t);
  const good = await createRecoveryPoint(f.data, f.vault);
  const bad = await createRecoveryPoint(f.data, f.vault);
  await writeFile(join(bad.backupRoot, 'payload', PRODUCTION_RECOVERY, sha(f.contents.get(f.pdf)!) + '.blob'), 'corrupt');
  const result = await recoverLatest(f.vault, f.recovered);
  assert.ok('backupId' in result && result.verified);
  assert.equal(result.backupId, good.backupId);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.usedOlderGeneration, true);
  assert.equal((await readdir(f.recovered)).length, 1);
});

test('unsafe draft paths, missing proof bytes and orphaned ledgers never publish a completed backup', async t => {
  const f = await production(t);
  const reject = async (name: string) => {
    const target = join(f.root, name);
    await assert.rejects(createApplicationBackup(f.data, target));
    await absent(join(target, 'application-backup-manifest-v1.json'));
  };
  const proof = f.ledger.stages.native_proof_render!;
  proof.pdfProofPath = join(f.root, 'foreign.pdf');
  await writeFile(proof.pdfProofPath, f.contents.get(f.pdf)!);
  await writeNativeStageLedger(f.data, f.ledger, TEST_FENCE_POLICY);
  await reject('foreign');
  proof.pdfProofPath = f.pdf;
  await writeNativeStageLedger(f.data, f.ledger, TEST_FENCE_POLICY);
  await rm(f.png);
  await reject('missing');
  await symlink(f.pdf, f.png);
  await reject('linked');
  await rm(join(f.data, 'production-recipes-v1', f.runRef + '.json'));
  await reject('orphan');
});

test('interrupted runs are review-only, with no completion marker after a write fault and no replay on restore', async t => {
  const f = await production(t);
  const stage = f.ledger.stages.native_compose!;
  f.ledger.stages = { native_compose: { ...stage, status: 'running' } };
  await writeNativeStageLedger(f.data, f.ledger, TEST_FENCE_POLICY);
  const target = join(f.root, 'interrupted');
  await assert.rejects(createApplicationBackup(f.data, target, { onFileHashed({ path }) {
    if (path.startsWith(PRODUCTION_RECOVERY)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  } }), { code: 'ENOSPC' });
  await absent(join(target, 'application-backup-manifest-v1.json'));
  const backup = join(f.root, 'retry');
  await createApplicationBackup(f.data, backup);
  const restored = await restoreApplicationBackup(backup, join(f.root, 'restore'));
  assert.equal(restored.productionRecovery?.interruptedRuns, 1);
  assert.equal(restored.productionRecovery?.draftBlobs, 0);
  await absent(join(f.root, 'restore', 'production-recipes-v1'));
});

test('cancelling at draft transfer or restore rename never publishes an incomplete generation', async t => {
  const f = await production(t);
  const backup = join(f.root, 'cancelled');
  const transfer = new AbortController();
  await assert.rejects(createApplicationBackup(f.data, backup, {
    signal: transfer.signal, onFileHashed({ path }) {
      if (path.startsWith(PRODUCTION_RECOVERY)) transfer.abort();
    },
  }), { name: 'AbortError' });
  await absent(join(backup, 'application-backup-manifest-v1.json'));
  const retry = join(f.root, 'complete');
  await createApplicationBackup(f.data, retry);
  const restore = new AbortController();
  const destination = join(f.recovered, 'restore');
  await assert.rejects(restoreApplicationBackup(retry, destination, {
    signal: restore.signal, fault(point) {
      if (point === 'before-publish-rename') restore.abort();
    },
  }), { name: 'AbortError' });
  assert.deepEqual(await readdir(f.recovered), []);
  await restoreApplicationBackup(retry, destination);
  await absent(join(destination, 'production-recipes-v1'));
});

test('production history rejects a future plan version and independently checks the workspace digest on restore', async t => {
  const f = await production(t);
  const old = f.ledger.planVersion;
  f.ledger.planVersion += 1;
  await writeNativeStageLedger(f.data, f.ledger, TEST_FENCE_POLICY);
  await assert.rejects(createApplicationBackup(f.data, join(f.root, 'future')), /PRODUCTION_RECOVERY_PLAN_CHANGED/);
  f.ledger.planVersion = old;
  await writeNativeStageLedger(f.data, f.ledger, TEST_FENCE_POLICY);
  const backup = join(f.root, 'snapshot');
  const { manifestPath } = await createApplicationBackup(f.data, backup);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.ok(manifest.stores.some((item: { id: string }) => item.id === PRODUCTION_RECOVERY));
  manifest.productionRecovery.workspaceSha256 = sha('another workspace, plan or profile');
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(restoreApplicationBackup(backup, join(f.recovered, 'restore')), /PRODUCTION_RECOVERY_SUMMARY_CHANGED/);
  assert.deepEqual(await readdir(f.recovered), []);
});
