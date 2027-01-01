import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import { restoreDownloadedDelivery } from '../src/server/native-issue-delivery.ts';
import { writeNativeDraftDelivery, type NativeDraftLink } from '../src/server/production/native-draft-delivery.ts';
import type { NativeStageRecord } from '../src/server/production/neon106/native-run-stages.ts';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function syntheticDraft(t: TestContext, revised = false, withLinks = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-draft-package-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runRef = sha('synthetic-run');
  const dir = join(root, '.local', 'artifacts', 'publishing', 'run-' + runRef.slice(0, 16));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const attempt = runRef.slice(0, 12) + '-' + randomUUID();
  const indd = join(dir, (revised ? 'revised-' : 'derivative-') + attempt + '.indd');
  const pdf = join(dir, 'proof-' + attempt + '.pdf');
  const inddBytes = Buffer.from('synthetic indd fixture');
  const pdfBytes = Buffer.from('synthetic pdf fixture');
  await writeFile(indd, inddBytes, { mode: 0o600 });
  await writeFile(pdf, pdfBytes, { mode: 0o600 });
  const links: NativeDraftLink[] = [];
  if (withLinks) {
    await mkdir(join(dir, 'Links'), { mode: 0o700 });
    for (const kind of ['image', 'fixed']) {
      const bytes = Buffer.from('synthetic ' + kind);
      const sha256 = sha(bytes);
      const name = kind === 'image' ? `Links/fw-${sha256}.jpg` : `Links/fw-fixed-${sha256}.pdf`;
      const mtimeMs = kind === 'image' ? 1_700_000_000_000 : 1_700_000_000_973;
      await writeFile(join(dir, name), bytes, { mode: 0o400 });
      await utimes(join(dir, name), new Date(mtimeMs), new Date(mtimeMs));
      links.push({ name, sha256, sizeBytes: bytes.length, mtimeMs });
    }
  }
  const proof: NativeStageRecord = {
    stage: revised ? 'three_way_revision' : 'native_proof_render',
    status: 'completed', updatedAt: new Date().toISOString(), digest: sha('synthetic-stage'),
    derivativeInddPath: indd, derivativeInddSha256: sha(inddBytes), reopenVerified: true,
    pdfProofPath: pdf, pdfProofSha256: sha(pdfBytes), pageCount: 1, draftLinksSha256: sha(JSON.stringify(links)),
    proofPages: [{ pageNumber: 1, pageLabel: null, pngSha256: sha('synthetic-page'), widthPx: 1, heightPx: 1, dpi: 150 }],
    ...(revised ? {
      tocConvergence: { converged: true, iterations: 1, maxIterations: 1, tocEntriesCount: 0, mismatchedFolios: [], blankUnexpectedPages: [] },
      oversetAfter: false,
      threeWayRevision: {
        applicable: true, editedBlocks: 1, preservedRetouches: 0, conflicts: 0, revisedInddSha256: sha(inddBytes),
        remeasuredOverset: true, notes: [],
      },
    } : {}),
  };
  return { root, runRef, proof, links, dir, indd, pdf };
}

test('draft ZIP restores exact proof bytes and dated planned and fixed links without granting print or relocation approval', async t => {
  const input = await syntheticDraft(t);
  const result = await writeNativeDraftDelivery({ ...input, links: [...input.links, input.links[0]] });
  const original = await lstat(result.path);
  assert.equal(original.mode & 0o777, 0o600);
  assert.equal(original.size, result.sizeBytes);
  assert.equal(result.path, join(input.dir, 'draft-' + result.sha256 + '.zip'));
  assert.equal(sha(await readFile(result.path)), result.sha256);
  const repeated = await writeNativeDraftDelivery({ ...input, links: [...input.links].reverse() });
  assert.deepEqual(repeated, result);
  assert.equal((await lstat(result.path)).ino, original.ino);
  const restored = await restoreDownloadedDelivery(result.path, result.sha256, { destinationParent: input.root });
  assert.equal(restored.verifiedEntries, 5);
  assert.equal(restored.datedLinks, 2);
  assert.equal(restored.coverage, 'planned-links-only');
  assert.equal(restored.restoreKind, 'archive-extraction-only');
  assert.equal(restored.requiresNativeReopen, true);
  assert.equal(restored.relocationVerified, false);
  assert.equal(restored.printReady, false);
  assert.equal(restored.projectRestoreCompleted, false);
  assert.equal(restored.fontsIncluded, false);
  for (const source of [input.indd, input.pdf]) {
    assert.deepEqual(await readFile(join(restored.root, basename(source))), await readFile(source));
  }
  for (const row of input.links) {
    const target = join(restored.root, row.name);
    assert.equal(sha(await readFile(target)), row.sha256);
    assert.equal(Math.round((await lstat(target)).mtimeMs), row.mtimeMs);
  }
  const raw = await readFile(join(restored.root, 'manifest.json'), 'utf8');
  assert.equal(raw.includes(input.root), false);
  const manifest = JSON.parse(raw);
  assert.equal(manifest.packageScope, 'native-stage-draft');
  assert.equal(manifest.validationStatus, 'inventory-verified');
  assert.equal(manifest.publicationApproved, false);
  assert.equal(manifest.requiresEditorialApproval, true);
  assert.equal(manifest.articles, undefined);
  assert.equal(manifest.runId, undefined);
  assert.equal(manifest.proofDigest, input.proof.digest);
  assert.equal(manifest.draftLinksSha256, input.proof.draftLinksSha256);
  assert.deepEqual(manifest.linkInventory, [...input.links].sort((a, b) => a.name < b.name ? -1 : 1));
});

test('a revised draft without links uses only its own attempt and requires revision evidence', async t => {
  const input = await syntheticDraft(t, true, false);
  const result = await writeNativeDraftDelivery(input);
  const restored = await restoreDownloadedDelivery(result.path, result.sha256, { destinationParent: input.root });
  assert.equal(restored.verifiedEntries, 3);
  assert.equal(restored.datedLinks, 0);
  assert.equal(sha(await readFile(join(restored.root, basename(input.indd)))), input.proof.derivativeInddSha256);
  input.proof.threeWayRevision!.revisedInddSha256 = sha('other');
  await assert.rejects(writeNativeDraftDelivery(input), /NATIVE_DRAFT_PROOF_INCOMPLETE/);
});

test('draft packaging rejects incomplete, stale or cross-attempt evidence and all unknown or undated dependencies', async t => {
  const input = await syntheticDraft(t);
  const { proof, links } = input;
  for (const patch of [
    { status: 'failed' }, { reopenVerified: false }, { proofPages: [] }, { draftLinksSha256: undefined },
    { derivativeInddSha256: sha('other') }, { pdfProofSha256: sha('other') },
    { derivativeInddPath: join(input.root, basename(input.indd)) },
    { pdfProofPath: input.pdf.replace(/.{36}\.pdf$/, randomUUID() + '.pdf') },
  ] as Partial<NativeStageRecord>[]) {
    await assert.rejects(writeNativeDraftDelivery({ ...input, proof: { ...proof, ...patch } }));
  }
  for (const patch of [
    { name: '../outside.jpg' }, { name: 'Links/fw-' + links[0].sha256 + '.otf' },
    { name: 'Links/fw-' + links[0].sha256 + '.pdf' }, { sha256: sha('other') },
    { sizeBytes: 1 }, { mtimeMs: undefined }, { mtimeMs: links[0].mtimeMs + 1 },
  ]) {
    await assert.rejects(writeNativeDraftDelivery({ ...input, links: [{ ...links[0], ...patch } as NativeDraftLink, links[1]] }));
  }
  await writeFile(join(input.dir, 'Links', 'unknown.png'), 'outside-plan');
  await assert.rejects(writeNativeDraftDelivery(input), /NATIVE_DRAFT_LINK_SCOPE_CHANGED/);
  assert.equal((await readdir(input.dir)).some(file => file.endsWith('.zip')), false);
});

test('unsafe directories, linked artifacts and existing archive changes fail closed without replacement', async t => {
  const input = await syntheticDraft(t);
  const result = await writeNativeDraftDelivery(input);
  await writeFile(result.path, 'changed');
  await assert.rejects(writeNativeDraftDelivery(input), /NATIVE_ARTIFACT_CHANGED/);
  assert.equal(await readFile(result.path, 'utf8'), 'changed');
  await chmod(input.dir, 0o755);
  await assert.rejects(writeNativeDraftDelivery(input), /NATIVE_DRAFT_DIRECTORY_UNSAFE/);
  await chmod(input.dir, 0o700);
  const folder = join(input.dir, 'Links');
  const other = join(input.root, 'outside');
  await rename(folder, other);
  await symlink(other, folder);
  await assert.rejects(writeNativeDraftDelivery(input), /NATIVE_DRAFT_DIRECTORY_UNSAFE/);
  await rm(folder);
  await rename(other, folder);
  await link(input.pdf, join(input.root, 'alias.pdf'));
  await assert.rejects(writeNativeDraftDelivery(input), /INVALID_NATIVE_ARTIFACT/);
});

test('draft restore independently rejects digest, inventory, identity and claim tampering', async t => {
  const input = await syntheticDraft(t);
  const result = await writeNativeDraftDelivery(input);
  await assert.rejects(restoreDownloadedDelivery(result.path, sha('changed')), /DELIVERY_BYTES_CHANGED/);
  const bytes = await readFile(result.path);
  for (const mutation of ['font', 'legacy', 'date', 'name', 'extra', 'approval', 'changed']) {
    const zip = await JSZip.loadAsync(bytes);
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
    if (mutation === 'font') manifest.fontsIncluded = true;
    if (mutation === 'legacy') manifest.articles = [];
    if (mutation === 'date') delete manifest.linkInventory[0].mtimeMs;
    if (mutation === 'name') manifest.indd.name = '../other.indd';
    if (mutation === 'extra') zip.file('extra.txt', 'unknown');
    if (mutation === 'approval') manifest.printReady = true;
    if (mutation === 'changed') zip.file(manifest.pdf.name, 'changed');
    zip.file('manifest.json', JSON.stringify(manifest));
    const tampered = await zip.generateAsync({ type: 'nodebuffer' });
    const archive = join(input.root, mutation + '.zip');
    await writeFile(archive, tampered, { mode: 0o600 });
    await assert.rejects(restoreDownloadedDelivery(archive, sha(tampered), { destinationParent: input.root }), mutation);
  }
});
