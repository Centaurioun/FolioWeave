import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { assertDocxMediaPreparationReady, buildDocxMediaLibrary } from '../packages/docx-core/src/media-preparation.ts';
import type { DocxFidelityIR } from '../packages/docx-core/src/compiler/ir-types.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import {
  associateWordMediaLibrary,
  detectCaptionOrCredit,
  exportWordImages,
  isExternalTarget,
  isSafeInternalMediaTarget,
  parseSafeRelsRelationships,
  validateEmbeddedImageBytes,
  WordImageSelection,
} from '../src/server/word-image-export.ts';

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

// ---------------------------------------------------------------------------
// W03-Media: Word image export association, disambiguation & fail-closed tests
// ---------------------------------------------------------------------------

const SYNTH_SHA_A = 'a'.repeat(64);
const SYNTH_SHA_B = 'b'.repeat(64);
const SYNTH_SOURCE_SHA = 'c'.repeat(64);
const OOXML_IMAGE_REL_TYPE = ['http:', '//schemas.openxmlformats.org/officeDocument/2006/relationships/image'].join('');
const SYNTH_HTTPS_TARGET = ['https:', '//synthetic.invalid/pic.png'].join('');
const SYNTH_HTTP_TARGET = ['http:', '//synthetic.invalid/pic.png'].join('');
const SYNTH_FILE_TARGET = ['file:', '///etc/passwd'].join('');
const SYNTH_DATA_TARGET = ['data:', 'image/png;base64,AAAA'].join('');

function makeSyntheticParagraph(
  order: number,
  text: string,
  options: {
    styleName?: string | null;
    media?: Array<{ sourceBlockId: string; sourceOrder: number; sourcePath: string; relationshipId: string }>;
  } = {},
) {
  const id = `docx:block:${order}:synth${order}`;
  const sourcePath = `word/document.xml/body/p[${order}]`;
  return {
    kind: 'paragraph' as const,
    id,
    sourceOrder: order,
    sourcePart: 'word/document.xml',
    sourcePath,
    styleName: options.styleName ?? null,
    text,
    codePointCount: Array.from(text).length,
    runs: [],
    hyperlinks: [],
    fieldReferences: [],
    noteReferences: [],
    media: options.media ?? [],
    revisions: [],
    classification: 'review-required' as const,
    unsupportedConstructs: [],
  };
}

function makeSyntheticIR(
  blocks: DocxFidelityIR['blocks'],
  assets: DocxFidelityIR['mediaLibrary']['assets'],
): DocxFidelityIR {
  return {
    schemaVersion: '1.0.0',
    format: 'folioweave-docx-fidelity-ir',
    source: {
      articleId: 'article-w03',
      fileId: 'file-w03',
      fileName: 'synthetic.docx',
      sha256: SYNTH_SOURCE_SHA,
      byteLength: 1024,
      importedAt: '2026-01-01T00:00:00.000Z',
    },
    fingerprints: {
      sourceBytesSha256: SYNTH_SOURCE_SHA,
      sourceTextSha256: 'd'.repeat(64),
      representationSha256: 'e'.repeat(64),
    },
    blocks,
    notes: { references: [], definitions: [], unlinkedNotes: [], issues: [] },
    mediaLibrary: {
      format: 'folioweave-docx-media-library',
      version: 1,
      sourceSha256: SYNTH_SOURCE_SHA,
      assets,
      accounting: {
        uniqueAssets: assets.length,
        occurrences: assets.reduce((sum, a) => sum + a.occurrences.length, 0),
        captionCandidates: assets.reduce((sum, a) => sum + a.captions.length, 0),
        blockedAssets: assets.filter((a) => a.preparationStatus === 'blocked').length,
      },
    },
    accounting: {
      totalBlocks: blocks.length,
      paragraphBlocks: blocks.filter((b) => b.kind === 'paragraph').length,
      tableBlocks: blocks.filter((b) => b.kind === 'table').length,
      unsupportedBlocks: blocks.filter((b) => b.kind === 'unsupported').length,
      totalCharacters: blocks.reduce((sum, b) => sum + b.text.length, 0),
      totalCodePoints: blocks.reduce((sum, b) => sum + Array.from(b.text).length, 0),
      totalRuns: 0,
      footnoteCount: 0,
      endnoteCount: 0,
      mediaAssetCount: assets.length,
      fieldReferenceCount: 0,
    },
  };
}

async function makeSyntheticRepo(source: Buffer, projectId = 'project-w03-1', fileId = 'file-w03-1') {
  const sourceSha256 = crypto.createHash('sha256').update(source).digest('hex');
  const article = await parseDocxBuffer(source, {
    fileName: 'synthetic.docx',
    articleId: 'article-w03-1',
    sourceFileId: fileId,
  });
  const repo = {
    getFile: (id: string) =>
      id === fileId
        ? {
            fileId,
            projectId,
            kind: 'docx',
            isSampleData: false,
            status: 'parsed',
            sha256: sourceSha256,
            sizeBytes: source.length,
          }
        : null,
    getArticleByFileId: (id: string) => (id === fileId ? article : null),
    getFileBuffer: (id: string) => (id === fileId ? source : null),
    getProjectOverview: () => ({ files: [] }),
  } as unknown as ProjectRepository;
  return { repo, sourceSha256, projectId, fileId };
}

test('W03: exportWordImages preserves original bytes, repeated-asset occurrences, rights status, determinism and non-evidence review labels', async () => {
  const fixture = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  fixture.file('word/media/kapak.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const source = await fixture.generateAsync({type:'nodebuffer'});
  const ledger = await buildDocxContentLedger(source);
  const imageSha = ledger.blocks[3].media[0].sha256!;
  const sourceZip = await JSZip.loadAsync(source);
  const originalImageBytes = await sourceZip.file('word/media/kapak.png')!.async('nodebuffer');
  const { repo, sourceSha256, projectId, fileId } = await makeSyntheticRepo(source);

  const selection = {
    projectId,
    fileId,
    sourceSha256,
    approved: [imageSha],
    localUseConfirmed: true as const,
  };

  const first = await exportWordImages(repo, selection);
  const second = await exportWordImages(repo, selection);
  assert.equal(first.sha256, second.sha256, 'export archive must be deterministic');
  assert.equal(Buffer.compare(first.bytes, second.bytes), 0);

  const outZip = await JSZip.loadAsync(first.bytes);
  const exportedImage = await outZip.file(`fw-${imageSha}.png`)!.async('nodebuffer');
  assert.equal(Buffer.compare(exportedImage, originalImageBytes), 0, 'original image bytes must remain untouched');

  const manifest = JSON.parse(await outZip.file('manifest.json')!.async('string'));
  assert.equal(manifest.sourceSha256, sourceSha256);
  assert.equal(manifest.validationStatus, 'editor-review-required');
  assert.equal(manifest.placementEvidence, false);
  assert.equal(manifest.captionReview.validationStatus, 'editor-review-required');
  assert.equal(manifest.captionReview.placementEvidence, false);
  assert.equal(manifest.inventory.length, 1);

  const row = manifest.inventory[0];
  assert.equal(row.repeatedAsset, true);
  assert.equal(row.occurrenceCount, 2);
  assert.deepEqual(row.sourcePositions, [4, 5]);
  assert.equal(row.occurrences.length, 2);
  assert.equal(row.occurrences[0].captions.length, 1);
  assert.equal(row.occurrences[0].captions[0].text, 'Şekil 1: Görsel altı.');
  assert.equal(row.occurrences[1].captions.length, 0);
  assert.equal(row.sourceRights, 'unknown');
  assert.equal(row.rights.provenance, 'not-present-in-source-ledger');
  assert.equal(row.placementApproved, false);
  assert.equal(row.publicationApproved, false);
  assert.equal(row.placementEvidence, false);
});

test('W03: exportWordImages enforces WordImageSelection schema and rejects approval bypass', async () => {
  const source = await buildSyntheticDocxBuffer('fidelity-ledger');
  const ledger = await buildDocxContentLedger(source);
  const imageSha = ledger.blocks[3].media[0].sha256!;
  const { repo, sourceSha256, projectId, fileId } = await makeSyntheticRepo(source);

  await assert.rejects(
    () =>
      exportWordImages(repo, {
        projectId,
        fileId,
        sourceSha256,
        approved: [imageSha],
        localUseConfirmed: false as unknown as true,
      }),
  );
  assert.throws(() =>
    WordImageSelection.parse({
      projectId,
      fileId,
      sourceSha256,
      approved: [],
      localUseConfirmed: true,
    }),
  );
});

test('W03: associates adjacent caption and separate credit line without falsely matching body prose or upgrading rights', () => {
  const occ0 = {
    sourceBlockId: 'docx:block:0:synth0',
    sourceOrder: 0,
    sourcePath: 'word/document.xml/body/p[0]',
    relationshipId: 'rId1',
  };
  const blocks = [
    makeSyntheticParagraph(0, '', { media: [occ0] }),
    makeSyntheticParagraph(1, 'Şekil 1: İstanbul silueti.', { styleName: 'Caption' }),
    makeSyntheticParagraph(2, 'Fotoğraf: Synthetic Photographer'),
    makeSyntheticParagraph(3, 'Şekil 1 incelendiğinde yapısal düzen görülür.'),
  ];
  const ir = makeSyntheticIR(blocks, [
    {
      id: `sha256:${SYNTH_SHA_A}`,
      sha256: SYNTH_SHA_A,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/img1.png'],
      occurrences: [occ0],
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
  ]);

  const plan = associateWordMediaLibrary(ir, [SYNTH_SHA_A]);
  assert.equal(plan.assets.length, 1);
  assert.equal(plan.assets[0].repeatedAsset, false);
  assert.equal(plan.assets[0].rights.status, 'unknown', 'credit line must never upgrade rights status');
  const [occ] = plan.assets[0].occurrences;
  assert.equal(occ.captions.length, 1);
  assert.equal(occ.captions[0].text, 'Şekil 1: İstanbul silueti.');
  assert.equal(occ.captions[0].relation, 'following-block');
  assert.equal(occ.credits.length, 1);
  assert.equal(occ.credits[0].text, 'Fotoğraf: Synthetic Photographer');
  assert.equal(occ.credits[0].relation, 'after-caption-block');
  assert.deepEqual(detectCaptionOrCredit({ styleName: null, text: 'Şekil 1 incelendiğinde yapısal düzen görülür.' }), {
    isCaption: false,
    isCredit: false,
  });
});

test('W03: distinguishes repeated assets across distinct placements from duplicate placements', () => {
  const occ0 = {
    sourceBlockId: 'docx:block:0:synth0',
    sourceOrder: 0,
    sourcePath: 'word/document.xml/body/p[0]',
    relationshipId: 'rId1',
  };
  const occ2 = {
    sourceBlockId: 'docx:block:2:synth2',
    sourceOrder: 2,
    sourcePath: 'word/document.xml/body/p[2]',
    relationshipId: 'rId1',
  };
  const blocks = [
    makeSyntheticParagraph(0, '', { media: [occ0] }),
    makeSyntheticParagraph(1, 'Normal gövde paragrafı.'),
    makeSyntheticParagraph(2, '', { media: [occ2] }),
  ];

  const repeatedIr = makeSyntheticIR(blocks, [
    {
      id: `sha256:${SYNTH_SHA_A}`,
      sha256: SYNTH_SHA_A,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/img1.png'],
      occurrences: [occ0, occ2],
      captions: [],
      rights: {
        status: 'cleared',
        rightsHolder: 'Synthetic Holder',
        evidence: 'License #1',
        provenance: 'explicit-preparation-input',
      },
      preparationStatus: 'ready',
      blockedReasons: [],
    },
  ]);
  const repeatedPlan = associateWordMediaLibrary(repeatedIr, [SYNTH_SHA_A]);
  assert.equal(repeatedPlan.assets[0].repeatedAsset, true);
  assert.equal(repeatedPlan.assets[0].occurrenceCount, 2);
  assert.equal(repeatedPlan.assets[0].rights.status, 'cleared');
  assert.equal(repeatedPlan.assets[0].rights.rightsHolder, 'Synthetic Holder');

  const duplicateWithinIr = makeSyntheticIR(blocks, [
    {
      id: `sha256:${SYNTH_SHA_A}`,
      sha256: SYNTH_SHA_A,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/img1.png'],
      occurrences: [occ0, { ...occ0 }],
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
  ]);
  assert.throws(() => associateWordMediaLibrary(duplicateWithinIr, [SYNTH_SHA_A]), /DUPLICATE_MEDIA_PLACEMENT/);

  const duplicateAcrossIr = makeSyntheticIR(blocks, [
    {
      id: `sha256:${SYNTH_SHA_A}`,
      sha256: SYNTH_SHA_A,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/img1.png'],
      occurrences: [occ0],
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
    {
      id: `sha256:${SYNTH_SHA_B}`,
      sha256: SYNTH_SHA_B,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/img2.png'],
      occurrences: [{ ...occ0 }],
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
  ]);
  assert.throws(() => associateWordMediaLibrary(duplicateAcrossIr, [SYNTH_SHA_A]), /DUPLICATE_MEDIA_PLACEMENT/);
});

test('W03: rejects ambiguous caption and credit pairings fail-closed', () => {
  const occA = {
    sourceBlockId: 'docx:block:0:synth0',
    sourceOrder: 0,
    sourcePath: 'word/document.xml/body/p[0]',
    relationshipId: 'rId1',
  };
  const occB = {
    sourceBlockId: 'docx:block:2:synth2',
    sourceOrder: 2,
    sourcePath: 'word/document.xml/body/p[2]',
    relationshipId: 'rId2',
  };

  const sandwichedIr = makeSyntheticIR(
    [
      makeSyntheticParagraph(0, '', { media: [occA] }),
      makeSyntheticParagraph(1, 'Şekil 1: Belirsiz başlık.'),
      makeSyntheticParagraph(2, '', { media: [occB] }),
    ],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/a.png'],
        occurrences: [occA],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
      {
        id: `sha256:${SYNTH_SHA_B}`,
        sha256: SYNTH_SHA_B,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/b.png'],
        occurrences: [occB],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(sandwichedIr, [SYNTH_SHA_A, SYNTH_SHA_B]), /AMBIGUOUS_MEDIA_PAIRING/);
  assert.throws(() => associateWordMediaLibrary(sandwichedIr, [SYNTH_SHA_B]), /AMBIGUOUS_MEDIA_PAIRING/);

  const occSameParaB = { ...occA, relationshipId: 'rId2' };
  const multiImageParaIr = makeSyntheticIR(
    [makeSyntheticParagraph(0, 'Şekil 1: İki görselli paragraf.', { media: [occA, occSameParaB] })],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/a.png'],
        occurrences: [occA],
        captions: [
          {
            text: 'Şekil 1: İki görselli paragraf.',
            evidencePath: occA.sourcePath,
            method: 'content-ledger-caption-heuristic',
            status: 'candidate',
          },
        ],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
      {
        id: `sha256:${SYNTH_SHA_B}`,
        sha256: SYNTH_SHA_B,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/b.png'],
        occurrences: [occSameParaB],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(multiImageParaIr, [SYNTH_SHA_A]), /AMBIGUOUS_MEDIA_PAIRING/);

  const occMid = {
    sourceBlockId: 'docx:block:1:synth1',
    sourceOrder: 1,
    sourcePath: 'word/document.xml/body/p[1]',
    relationshipId: 'rId1',
  };
  const competingCaptionsIr = makeSyntheticIR(
    [
      makeSyntheticParagraph(0, 'Şekil 1: Üst başlık.'),
      makeSyntheticParagraph(1, '', { media: [occMid] }),
      makeSyntheticParagraph(2, 'Şekil 2: Alt başlık.'),
    ],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/a.png'],
        occurrences: [occMid],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(competingCaptionsIr, [SYNTH_SHA_A]), /AMBIGUOUS_MEDIA_PAIRING/);

  const occAfterCredit = {
    sourceBlockId: 'docx:block:3:synth3',
    sourceOrder: 3,
    sourcePath: 'word/document.xml/body/p[3]',
    relationshipId: 'rId2',
  };
  const sandwichedCreditIr = makeSyntheticIR(
    [
      makeSyntheticParagraph(0, '', { media: [occA] }),
      makeSyntheticParagraph(1, 'Şekil 1: İlk görsel.'),
      makeSyntheticParagraph(2, 'Fotoğraf: Belirsiz Künye'),
      makeSyntheticParagraph(3, '', { media: [occAfterCredit] }),
    ],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/a.png'],
        occurrences: [occA],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
      {
        id: `sha256:${SYNTH_SHA_B}`,
        sha256: SYNTH_SHA_B,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/b.png'],
        occurrences: [occAfterCredit],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(sandwichedCreditIr, [SYNTH_SHA_B]), /AMBIGUOUS_MEDIA_PAIRING/);
});

test('W03: rejects external targets, unsafe paths, unsafe rels XML, restricted rights and invalid image bytes', () => {
  assert.equal(isExternalTarget(SYNTH_HTTPS_TARGET), true);
  assert.equal(isExternalTarget(SYNTH_HTTP_TARGET), true);
  assert.equal(isExternalTarget(SYNTH_FILE_TARGET), true);
  assert.equal(isExternalTarget(SYNTH_DATA_TARGET), true);
  assert.equal(isExternalTarget('//server/share/pic.png'), true);
  assert.equal(isSafeInternalMediaTarget('word/media/kapak.png'), true);
  assert.equal(isSafeInternalMediaTarget(SYNTH_HTTPS_TARGET), false);
  assert.equal(isSafeInternalMediaTarget('../outside.png'), false);
  assert.equal(isSafeInternalMediaTarget('/word/media/kapak.png'), false);
  assert.equal(isSafeInternalMediaTarget('word/media/%2e%2e/outside.png'), false);
  assert.equal(isSafeInternalMediaTarget('word/media/kapak.png?v=1'), false);
  assert.equal(isSafeInternalMediaTarget('word/document.xml'), false);

  const relsXml = Buffer.from(
    `<Relationships>
      <Relationship Id="rIdOk" Type="${OOXML_IMAGE_REL_TYPE}" Target="media/kapak.png"/>
      <Relationship Id="rIdExt" Type="${OOXML_IMAGE_REL_TYPE}" Target="${SYNTH_HTTPS_TARGET}" TargetMode="External"/>
      <Relationship Id="rIdDup" Type="${OOXML_IMAGE_REL_TYPE}" Target="media/a.png"/>
      <Relationship Id="rIdDup" Type="${OOXML_IMAGE_REL_TYPE}" Target="media/b.png"/>
    </Relationships>`,
    'utf8',
  );
  const rels = parseSafeRelsRelationships(relsXml, 'word/document.xml');
  assert.equal(rels.get('rIdOk')?.resolvedTarget, 'word/media/kapak.png');
  assert.equal(rels.get('rIdOk')?.external, false);
  assert.equal(rels.get('rIdExt')?.external, true);
  assert.equal(rels.get('rIdExt')?.resolvedTarget, null);
  assert.equal(rels.get('rIdDup')?.ambiguous, true);

  assert.throws(
    () => parseSafeRelsRelationships(Buffer.from('<!DOCTYPE foo><Relationships/>', 'utf8'), 'word/document.xml'),
    /UNSAFE_MEDIA_RELATIONSHIPS/,
  );

  const occ0 = {
    sourceBlockId: 'docx:block:0:synth0',
    sourceOrder: 0,
    sourcePath: 'word/document.xml/body/p[0]',
    relationshipId: 'rIdExt',
  };
  const externalIr = makeSyntheticIR(
    [makeSyntheticParagraph(0, '', { media: [occ0] })],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: [SYNTH_HTTPS_TARGET],
        occurrences: [occ0],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(externalIr, [SYNTH_SHA_A]), /EXTERNAL_MEDIA_TARGET/);

  const restrictedIr = makeSyntheticIR(
    [makeSyntheticParagraph(0, '', { media: [occ0] })],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/a.png'],
        occurrences: [occ0],
        captions: [],
        rights: {
          status: 'restricted',
          rightsHolder: 'Agency',
          evidence: 'No local export',
          provenance: 'explicit-preparation-input',
        },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-restricted'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(restrictedIr, [SYNTH_SHA_A]), /MEDIA_NOT_AVAILABLE/);

  const noteOcc = {
    sourceBlockId: 'note:footnote:1',
    sourceOrder: Number.MAX_SAFE_INTEGER,
    sourcePath: 'word/footnotes.xml/footnote[1]',
    relationshipId: 'rIdNote1',
  };
  const noteIr = makeSyntheticIR([], [
    {
      id: `sha256:${SYNTH_SHA_A}`,
      sha256: SYNTH_SHA_A,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/note.png'],
      occurrences: [noteOcc],
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
  ]);
  const notePlan = associateWordMediaLibrary(noteIr, [SYNTH_SHA_A]);
  assert.equal(notePlan.assets[0].occurrences[0].scope, 'note');
  assert.equal(notePlan.assets[0].occurrences[0].sourcePosition, null);

  assert.throws(() => validateEmbeddedImageBytes(Buffer.from('not-a-png'), 'image/png'), /UNSUPPORTED_WORD_IMAGE/);
  assert.equal(validateEmbeddedImageBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]), 'image/jpeg'), 'jpg');
});

test('W03: enforces resource limits and deterministic source-order sorting across multiple assets', () => {
  const occA = {
    sourceBlockId: 'docx:block:0:synth0',
    sourceOrder: 0,
    sourcePath: 'word/document.xml/body/p[0]',
    relationshipId: 'rId1',
  };
  const occB = {
    sourceBlockId: 'docx:block:3:synth3',
    sourceOrder: 3,
    sourcePath: 'word/document.xml/body/p[3]',
    relationshipId: 'rId2',
  };
  const blocks = [
    makeSyntheticParagraph(0, '', { media: [occA] }),
    makeSyntheticParagraph(1, 'Şekil 1: İlk görsel.'),
    makeSyntheticParagraph(2, 'Ara metin.'),
    makeSyntheticParagraph(3, '', { media: [occB] }),
    makeSyntheticParagraph(4, 'Şekil 2: İkinci görsel.'),
  ];
  const ir = makeSyntheticIR(blocks, [
    {
      id: `sha256:${SYNTH_SHA_B}`,
      sha256: SYNTH_SHA_B,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/b.png'],
      occurrences: [occB],
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
    {
      id: `sha256:${SYNTH_SHA_A}`,
      sha256: SYNTH_SHA_A,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/a.png'],
      occurrences: [occA],
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
  ]);

  const planAB = associateWordMediaLibrary(ir, [SYNTH_SHA_A, SYNTH_SHA_B]);
  const planBA = associateWordMediaLibrary(ir, [SYNTH_SHA_B, SYNTH_SHA_A]);
  assert.deepEqual(planBA, planAB, 'asset order must follow source order deterministically regardless of input order');
  assert.deepEqual(planAB.assets.map((a) => a.sha256), [SYNTH_SHA_A, SYNTH_SHA_B]);

  // Resource limit: oversized .rels buffer (> 2 MiB)
  const oversizedRels = Buffer.alloc(2 * 1024 * 1024 + 1, ' ');
  assert.throws(() => parseSafeRelsRelationships(oversizedRels, 'word/document.xml'), /MEDIA_EXPORT_TOO_LARGE/);

  // Resource limit: > 2000 total occurrences
  const manyOccurrences = Array.from({ length: 2001 }, (_, idx) => ({
    sourceBlockId: `note:footnote:${idx + 1}`,
    sourceOrder: Number.MAX_SAFE_INTEGER,
    sourcePath: `word/footnotes.xml/footnote[${idx + 1}]`,
    relationshipId: `rId${idx + 1}`,
  }));
  const floodIr = makeSyntheticIR([], [
    {
      id: `sha256:${SYNTH_SHA_A}`,
      sha256: SYNTH_SHA_A,
      byteLength: 64,
      contentType: 'image/png',
      sourceTargets: ['word/media/a.png'],
      occurrences: manyOccurrences,
      captions: [],
      rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
      preparationStatus: 'blocked',
      blockedReasons: ['rights-unverified'],
    },
  ]);
  assert.throws(() => associateWordMediaLibrary(floodIr, [SYNTH_SHA_A]), /MEDIA_EXPORT_TOO_LARGE/);
});

test('W03: exportWordImages refuses DOCX with external TargetMode relationship without fetching URLs', async () => {
  const source = await buildSyntheticDocxBuffer('fidelity-ledger');
  const ledger = await buildDocxContentLedger(source);
  const originalSha = ledger.blocks[3].media[0].sha256!;
  const zip = await JSZip.loadAsync(source);
  const relsPath = 'word/_rels/document.xml.rels';
  const rels = await zip.file(relsPath)!.async('string');
  zip.file(
    relsPath,
    rels.replace('Target="media/kapak.png"', `Target="${SYNTH_HTTPS_TARGET}" TargetMode="External"`),
  );
  const externalDocx = await zip.generateAsync({ type: 'nodebuffer' });
  const { repo, sourceSha256, projectId, fileId } = await makeSyntheticRepo(externalDocx);

  await assert.rejects(
    () =>
      exportWordImages(repo, {
        projectId,
        fileId,
        sourceSha256,
        approved: [originalSha],
        localUseConfirmed: true,
      }),
    /(?:EXTERNAL_MEDIA_TARGET|MEDIA_NOT_AVAILABLE)/,
  );
});

test('W03: re-audit regressions reject kind-mismatched sandwiched captions, diverged caption text, out-of-order blocks and malformed rels', () => {
  const occA = {
    sourceBlockId: 'docx:block:0:synth0',
    sourceOrder: 0,
    sourcePath: 'word/document.xml/body/p[0]',
    relationshipId: 'rId1',
  };
  const occB = {
    sourceBlockId: 'docx:block:2:synth2',
    sourceOrder: 2,
    sourcePath: 'word/document.xml/body/p[2]',
    relationshipId: 'rId2',
  };

  // Image A -> Caption -> Image B -> Credit-only (Image B lacks its own caption, so middle caption is ambiguous)
  const kindMismatchedIr = makeSyntheticIR(
    [
      makeSyntheticParagraph(0, '', { media: [occA] }),
      makeSyntheticParagraph(1, 'Şekil 1: Belirsiz başlık.'),
      makeSyntheticParagraph(2, '', { media: [occB] }),
      makeSyntheticParagraph(3, 'Fotoğraf: Yalnızca Künye'),
    ],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/a.png'],
        occurrences: [occA],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
      {
        id: `sha256:${SYNTH_SHA_B}`,
        sha256: SYNTH_SHA_B,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/b.png'],
        occurrences: [occB],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(kindMismatchedIr, [SYNTH_SHA_A, SYNTH_SHA_B]), /AMBIGUOUS_MEDIA_PAIRING/);
  assert.throws(() => associateWordMediaLibrary(kindMismatchedIr, [SYNTH_SHA_B]), /AMBIGUOUS_MEDIA_PAIRING/);

  // Diverged ledger caption text vs actual paragraph block text -> fail closed
  const divergedCaptionIr = makeSyntheticIR(
    [makeSyntheticParagraph(0, 'Şekil 1: Özgün metin.', { media: [occA] })],
    [
      {
        id: `sha256:${SYNTH_SHA_A}`,
        sha256: SYNTH_SHA_A,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/a.png'],
        occurrences: [occA],
        captions: [
          {
            text: 'Şekil 1: Değiştirilmiş metin.',
            evidencePath: occA.sourcePath,
            method: 'content-ledger-caption-heuristic',
            status: 'candidate',
          },
        ],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(divergedCaptionIr, [SYNTH_SHA_A]), /IMAGE_SELECTION_CHANGED/);

  // Non-monotonic block sourceOrder -> fail closed
  const outOfOrderIr = makeSyntheticIR(
    [
      makeSyntheticParagraph(2, '', { media: [occB] }),
      makeSyntheticParagraph(0, 'Şekil 1: Sırasız blok.'),
    ],
    [
      {
        id: `sha256:${SYNTH_SHA_B}`,
        sha256: SYNTH_SHA_B,
        byteLength: 64,
        contentType: 'image/png',
        sourceTargets: ['word/media/b.png'],
        occurrences: [occB],
        captions: [],
        rights: { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' },
        preparationStatus: 'blocked',
        blockedReasons: ['rights-unverified'],
      },
    ],
  );
  assert.throws(() => associateWordMediaLibrary(outOfOrderIr, [SYNTH_SHA_B]), /IMAGE_SELECTION_CHANGED/);

  // NUL byte and unclosed comment in .rels XML -> fail closed
  assert.throws(
    () => parseSafeRelsRelationships(Buffer.from('<Relationships>\u0000</Relationships>', 'utf8'), 'word/document.xml'),
    /UNSAFE_MEDIA_RELATIONSHIPS/,
  );
  assert.throws(
    () => parseSafeRelsRelationships(Buffer.from('<Relationships><!-- unclosed', 'utf8'), 'word/document.xml'),
    /UNSAFE_MEDIA_RELATIONSHIPS/,
  );
});

test('relationship parsing rejects duplicate attributes, spoofed roots and hidden entries',()=>{
  for(const body of [
    '<Relationship Id="r" Type="image" Target="a" Target="b"/>',
    '<Other><Relationship Id="r" Type="image" Target="a"/></Other>',
    '<![CDATA[<Relationship Id="r" Type="image" Target="a"/>]]>',
    '<Relationship Id="r" Type="image" Target="a" TargetMode="Unknown"/>',
  ]) assert.throws(()=>parseSafeRelsRelationships(Buffer.from('<Relationships>'+body+'</Relationships>'),'word/document.xml'),/UNSAFE_MEDIA_RELATIONSHIPS/);
});
