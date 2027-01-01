import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { renderAllProofPagesToPng } from '../packages/native-bridge/src/r05/pdf-inspector.ts';
import { sha256Hex } from '../src/server/production/delivery-files.ts';
import { inspectNativeDraft, verifyNativeDraft } from '../src/server/production/native-draft.ts';
import {
  createEmptyNativeStageLedger, writeNativeStageLedger, type NativeStageRecord,
} from '../src/server/production/neon106/native-run-stages.ts';
import { NATIVE_RUN_STEPS } from '../src/server/production/neon106/run-storage.ts';
import { buildValidTwoPagePdfBuffer } from './helpers/m7-native-mock.ts';
import { createPopplerFixture } from './helpers/m7-poppler-fixture.ts';

const selection = { projectId: 'synthetic-project', runRef: 'a'.repeat(64) };
type Resolved = Parameters<typeof verifyNativeDraft>[2];

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-native-draft-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t: TestContext, revision = false) {
  const root = await workspace(t);
  const runDir = join(root, '.local', 'artifacts', 'publishing', 'run-' + selection.runRef.slice(0, 16));
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const attempt = selection.runRef.slice(0, 12) + '-' + randomUUID();
  const inddPath = join(runDir, (revision ? 'revised-' : 'derivative-') + attempt + '.indd');
  const pdfPath = join(runDir, 'proof-' + attempt + '.pdf');
  const pagesDir = join(runDir, 'proof-pages-' + attempt);
  const indd = Buffer.from('SYNTHETIC-INDD');
  const pdf = buildValidTwoPagePdfBuffer();
  await writeFile(inddPath, indd);
  await writeFile(pdfPath, pdf);
  const rendered = await renderAllProofPagesToPng(pdfPath, {
    outputDir: pagesDir, searchDirs: await createPopplerFixture(root),
  });
  const ledger = createEmptyNativeStageLedger({
    ...selection, planId: 'plan-1', planVersion: 2, compositionId: 'composition-1', derivativeSha256: 'b'.repeat(64),
  });
  for (const stage of NATIVE_RUN_STEPS.slice(0, 5)) {
    ledger.stages[stage] = {
      stage, status: 'completed', updatedAt: ledger.updatedAt, digest: 'c'.repeat(64), jobId: 'job-1',
    };
  }
  const proof: NativeStageRecord = {
    ...ledger.stages.native_proof_render!, executionRunId: randomUUID(),
    reopenVerified: true, workingDocumentPath: inddPath, derivativeInddPath: inddPath,
    derivativeInddSha256: sha256Hex(indd), pdfProofPath: pdfPath, pdfProofSha256: sha256Hex(pdf),
    pageCount: 2, proofPages: rendered.map(item => item.metadata),
    // Details from a record must not be echoed to the reader.
    reason: 'sensitive diagnostic',
  };
  if (revision) {
    ledger.stages.native_proof_render!.pdfProofSha256 = 'd'.repeat(64);
    ledger.stages.three_way_revision = {
      ...proof, stage: 'three_way_revision', oversetAfter: false,
      tocConvergence: { converged: true, iterations: 1, maxIterations: 3, tocEntriesCount: 1,
        mismatchedFolios: [], blankUnexpectedPages: [] },
      threeWayRevision: { applicable: true, editedBlocks: 1, preservedRetouches: 0, conflicts: 0,
        retouchedLayoutFileId: 'retouched-idml', retouchedLayoutSha256: 'e'.repeat(64),
        revisedInddSha256: sha256Hex(indd), remeasuredOverset: true, notes: [] },
    };
  } else {
    ledger.stages.native_proof_render = proof;
  }
  const resolved = {
    ledger: await writeNativeStageLedger(root, ledger, { mode: 'explicit-unfenced', reason: 'unit-test' }),
    plan: { projectId: selection.projectId, planId: ledger.planId, version: ledger.planVersion,
      ...(revision && { derivedFrom: { purpose: 'manuscript-revision' } }) },
    composition: { compositionId: ledger.compositionId, derivativeSha256: ledger.derivativeSha256, jobId: 'job-1' },
  } as Resolved;
  const expectedPdfSha256 = sha256Hex(pdf);
  const verify = (page?: number) => verifyNativeDraft(root, selection, resolved, { expectedPdfSha256, page });
  return { root, runDir, pagesDir, inddPath, pdfPath, expectedPdfSha256, rendered, verify, resolved };
}

test('draft inspection does not initialize storage on an unknown run', async t => {
  const root = await workspace(t);
  await assert.rejects(inspectNativeDraft(root, {} as Parameters<typeof inspectNativeDraft>[1], selection,
    { expectedPdfSha256: 'f'.repeat(64) }));
  assert.deepEqual(await readdir(root), []);
});

test('draft metadata points to exactly one persisted PNG and the reopened INDD and PDF', async t => {
  const f = await fixture(t);
  const reply = await f.verify(2);
  assert.equal(reply.stage, 'native_proof_render');
  assert.equal(reply.pageCount, 2);
  assert.equal(reply.indd.path, f.inddPath);
  assert.equal(reply.pdf.path, f.pdfPath);
  assert.equal(reply.pdf.sha256, f.expectedPdfSha256);
  assert.deepEqual(reply.page, {
    path: join(f.pagesDir, 'page-002.png'), pageNumber: 2, sha256: f.rendered[1].metadata.pngSha256,
    bytes: f.rendered[1].bytes.length, widthPx: 1, heightPx: 1,
  });
  assert.equal(reply.publicationApproved, false);
  assert.equal(reply.validationStatus, 'inventory-verified');
  assert.equal(reply.printReady, false);
  assert.doesNotMatch(JSON.stringify(reply), /sensitive diagnostic|base64|page-001|SYNTHETIC-INDD|%PDF/);
  assert.equal((await f.verify()).page.pageNumber, 1);
  for (const page of [0, -1, 1.5, 3]) await assert.rejects(f.verify(page), /PAGE_OUT_OF_RANGE/);
});

test('draft rejects stale proof hashes, revisions missing their own proof and replaced ledgers', async t => {
  const f = await fixture(t, true);
  assert.equal((await f.verify()).stage, 'three_way_revision');
  await assert.rejects(verifyNativeDraft(f.root, selection, f.resolved, { expectedPdfSha256: 'd'.repeat(64) }),
    /NATIVE_DRAFT_CHANGED/);
  const updated = structuredClone(f.resolved.ledger!);
  delete updated.stages.three_way_revision!.proofPages;
  await writeNativeStageLedger(f.root, updated, { mode: 'explicit-unfenced', reason: 'unit-test' });
  await assert.rejects(f.verify(), /NATIVE_DRAFT_CHANGED/);
  f.resolved.ledger = updated;
  await assert.rejects(f.verify(), /NATIVE_DRAFT_UNAVAILABLE/);
});

test('draft rejects noncanonical attempts, mismatched pages and unverified reopen', async t => {
  const f = await fixture(t);
  const original = f.resolved.ledger!.stages.native_proof_render!;
  for (const patch of [
    { pdfProofPath: join(f.root, 'other.pdf') },
    { derivativeInddPath: f.inddPath.replace('derivative-', 'revised-') },
    { reopenVerified: false },
    { proofPages: [original.proofPages![0], original.proofPages![0]] },
    { proofPages: original.proofPages!.map(page => ({ ...page, pngArtifactId: 'other' })) },
    { proofPages: original.proofPages!.map(page => ({ ...page, widthPx: 99 })) },
  ]) {
    f.resolved.ledger!.stages.native_proof_render = { ...original, ...patch };
    await writeNativeStageLedger(f.root, f.resolved.ledger!, { mode: 'explicit-unfenced', reason: 'unit-test' });
    await assert.rejects(f.verify(), /NATIVE_DRAFT_/);
  }
});

test('draft rejects modified bytes and links even when the aliased content is identical', async t => {
  const f = await fixture(t);
  for (const file of [f.pdfPath, f.inddPath, f.rendered[0].pngPath!]) {
    const moved = file + '.moved';
    await rename(file, moved);
    await writeFile(file, 'different content');
    await assert.rejects(f.verify(), /NATIVE_DRAFT_ARTIFACT_CHANGED/);
    await rm(file);
    await symlink(moved, file);
    await assert.rejects(f.verify(), /NATIVE_DRAFT_ARTIFACT_CHANGED/);
    await rm(file);
    await link(moved, file);
    await assert.rejects(f.verify(), /NATIVE_DRAFT_ARTIFACT_CHANGED/);
    await rm(file);
    await rename(moved, file);
  }
  await rename(f.pagesDir, f.pagesDir + '.moved');
  await symlink(f.pagesDir + '.moved', f.pagesDir);
  await assert.rejects(f.verify(), /NATIVE_DRAFT_ARTIFACT_CHANGED/);
  await rm(f.pagesDir);
  await rename(f.pagesDir + '.moved', f.pagesDir);
  await rename(f.runDir, f.runDir + '.moved');
  await symlink(f.runDir + '.moved', f.runDir);
  await assert.rejects(f.verify(), /NATIVE_DRAFT_ARTIFACT_CHANGED/);
});
