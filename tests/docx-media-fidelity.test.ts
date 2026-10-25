import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { assertDocxMediaPreparationReady, buildDocxMediaLibrary } from '../packages/docx-core/src/media-preparation.ts';

test('media library preserves image provenance, caption evidence, rights uncertainty and source bytes', async () => {
  const source = await buildSyntheticDocxBuffer('fidelity-ledger');
  const originalSha256 = crypto.createHash('sha256').update(source).digest('hex');
  const ledger = await buildDocxContentLedger(source);

  const library = buildDocxMediaLibrary(ledger);
  assert.equal(library.sourceSha256, originalSha256);
  assert.equal(library.assets.length, 1);
  const asset = library.assets[0];
  assert.equal(asset.sha256, ledger.blocks[3].media[0].sha256);
  assert.equal(asset.byteLength, ledger.blocks[3].media[0].byteLength);
  assert.deepEqual(asset.sourceTargets, ['word/media/kapak.png']);
  assert.ok(asset.occurrences.some((occurrence) => occurrence.relationshipId === 'rIdPic'));
  assert.ok(asset.occurrences.length > 1, 'repeated use of the same embedded bytes remains represented');
  assert.deepEqual(asset.captions.map((caption) => [caption.text, caption.status, caption.evidencePath]), [
    ['Şekil 1: Görsel altı.', 'candidate', 'word/document.xml/body/p[3]'],
  ]);
  assert.deepEqual(asset.rights, { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' });
  assert.ok(asset.blockedReasons.includes('rights-unverified'));
  assert.throws(() => assertDocxMediaPreparationReady(library), /rights-unverified/);
  assert.equal(crypto.createHash('sha256').update(source).digest('hex'), originalSha256);

  const withRights = buildDocxMediaLibrary(ledger, {
    rightsBySha256: { [asset.sha256!]: { status: 'cleared', rightsHolder: 'Synthetic rights holder', evidence: 'Synthetic authorization record' } },
  });
  assert.equal(withRights.assets[0].rights.status, 'cleared');
  assert.doesNotThrow(() => assertDocxMediaPreparationReady(withRights));
});

test('media preparation is deterministic and refuses missing relationships without losing the occurrence', async () => {
  const source = await buildSyntheticDocxBuffer('fidelity-ledger');
  const zip = await JSZip.loadAsync(source);
  const relsPath = 'word/_rels/document.xml.rels';
  const rels = await zip.file(relsPath)!.async('string');
  zip.file(relsPath, rels.replace('Id="rIdPic" ', 'Id="rIdGone" '));
  const damaged = await zip.generateAsync({ type: 'nodebuffer' });
  const ledger = await buildDocxContentLedger(damaged);

  const first = buildDocxMediaLibrary(ledger);
  const second = buildDocxMediaLibrary(ledger);
  assert.deepEqual(second, first);
  assert.equal(first.accounting.blockedAssets, 1);
  assert.equal(first.assets.length, 1);
  assert.equal(first.assets[0].sha256, null);
  assert.ok(first.assets[0].occurrences.some((occurrence) => occurrence.relationshipId === 'rIdPic'));
  assert.ok(first.assets[0].blockedReasons.includes('relationship-unresolved'));
  assert.throws(() => assertDocxMediaPreparationReady(first), /relationship-unresolved/);
});

test('unsafe media package targets are refused by preparation', async () => {
  const ledger = await buildDocxContentLedger(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const altered = structuredClone(ledger);
  altered.blocks[3].media[0].target = '../outside.png';
  const library = buildDocxMediaLibrary(altered);
  assert.ok(library.assets[0].blockedReasons.includes('relationship-unresolved'));
  assert.throws(() => assertDocxMediaPreparationReady(library), /relationship-unresolved/);
});

test('media rights evidence must be explicit and cannot be inferred from a caption', async () => {
  const ledger = await buildDocxContentLedger(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const sha256 = ledger.blocks[3].media[0].sha256!;
  assert.throws(() => buildDocxMediaLibrary(ledger, {
    rightsBySha256: { [sha256]: { status: 'cleared', rightsHolder: ' ', evidence: '' } },
  }), /rights holder and evidence/);
});

test('media occurrences with one hash but conflicting byte metadata are blocked', async () => {
  const ledger = structuredClone(await buildDocxContentLedger(await buildSyntheticDocxBuffer('fidelity-ledger')));
  const tableMedia = ledger.blocks[4].media[0];
  tableMedia.byteLength = (tableMedia.byteLength ?? 0) + 1;
  tableMedia.contentType = 'image/jpeg';

  const library = buildDocxMediaLibrary(ledger);

  assert.equal(library.assets.length, 1);
  assert.ok(library.assets[0].blockedReasons.includes('asset-metadata-conflict'));
  assert.throws(() => assertDocxMediaPreparationReady(library), /asset-metadata-conflict/);
});
