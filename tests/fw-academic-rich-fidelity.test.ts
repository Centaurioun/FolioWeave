import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import type { DocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import {
  buildAcademicRichObjectInventory,
} from '../packages/docx-core/src/rich-objects.ts';
import {
  assertBookmarkMapSidecarValid,
  buildBookmarkMapSidecar,
  verifyBookmarkMapSidecarIntegrity,
} from '../packages/docx-core/src/bookmark-sidecar.ts';
import {
  assertNoUnapprovedRevisionRewrite,
  inspectTrackedChangesAndConflicts,
} from '../packages/docx-core/src/revision-policy.ts';
import {
  ComposerRichObjectGuardError,
  inspectStoryRichObjectGuards,
  rewriteStoryXml,
} from '../packages/idml-core/src/composer/index.ts';

function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function buildSyntheticDocx(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  for (const [path, content] of Object.entries(files)) {
    zip.file(path, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function makeLedger(
  sourceSha256: string,
  overrides: Partial<DocxContentLedger> = {},
): DocxContentLedger {
  const defaultBlocks: DocxContentLedger['blocks'] = [
    {
      id: 'block-1',
      sourcePart: 'word/document.xml',
      sourcePath: 'word/document.xml/body/p[0]',
      sourceOrder: 0,
      kind: 'paragraph',
      styleName: 'Normal',
      text: 'Çağdaş araştırmalar İstanbul’da yürütüldü; bkz. [Şek. 1].',
      runs: [],
      hyperlinks: [
        {
          relationshipId: 'rId1',
          target: 'https://example.org/turkce-kaynak',
          displayText: 'kaynak',
          startUtf16: 0,
          endUtf16: 6,
          sourcePath: 'word/document.xml/body/p[0]/hyperlink[0]',
        },
      ],
      fieldReferences: [
        {
          instruction: 'REF fig_turkce_1 \\h',
          cachedResult: '[Şek. 1]',
          startUtf16: 'Çağdaş araştırmalar İstanbul’da yürütüldü; bkz. [Şek. 1].'.indexOf('[Şek. 1]'),
          startCodePoint: Array.from(
            'Çağdaş araştırmalar İstanbul’da yürütüldü; bkz. [Şek. 1].'.slice(
              0,
              'Çağdaş araştırmalar İstanbul’da yürütüldü; bkz. [Şek. 1].'.indexOf('[Şek. 1]'),
            ),
          ).length,
          endUtf16: 'Çağdaş araştırmalar İstanbul’da yürütüldü; bkz. [Şek. 1].'.indexOf('[Şek. 1]') + '[Şek. 1]'.length,
          endCodePoint: Array.from(
            'Çağdaş araştırmalar İstanbul’da yürütüldü; bkz. [Şek. 1].'.slice(
              0,
              'Çağdaş araştırmalar İstanbul’da yürütüldü; bkz. [Şek. 1].'.indexOf('[Şek. 1]') + '[Şek. 1]'.length,
            ),
          ).length,
          sourcePath: 'word/document.xml/body/p[0]/fld[0]',
          revision: null,
        },
      ],
      noteReferences: [
        {
          kind: 'footnote',
          noteId: '1',
          startUtf16: 10,
          endUtf16: 10,
          sourcePath: 'word/document.xml/body/p[0]/fn[1]',
        },
      ],
      table: null,
      media: [
        {
          relationshipId: 'rIdImg1',
          target: 'media/figure1.png',
          sha256: sha256('fake-png-bytes'),
          byteLength: 14,
          contentType: 'image/png',
          captionText: 'Şekil 1: Öğrenci dağılımı',
        },
      ],
      revisions: [],
      classification: 'supported-text',
      unsupportedConstructs: [],
    },
    {
      id: 'block-2',
      sourcePart: 'word/document.xml',
      sourcePath: 'word/document.xml/body/tbl[1]',
      sourceOrder: 1,
      kind: 'table',
      styleName: 'TableGrid',
      text: 'Başlık\tDeğer',
      runs: [],
      hyperlinks: [],
      noteReferences: [],
      table: {
        classification: 'review-required',
        unsupportedConstructs: [],
        rows: [
          {
            sourceOrder: 0,
            cells: [
              {
                sourceOrder: 0,
                text: 'Başlık',
                paragraphs: [],
                nestedTables: [
                  {
                    classification: 'unsupported',
                    unsupportedConstructs: ['nested-table-depth-review'],
                    rows: [
                      {
                        sourceOrder: 0,
                        cells: [
                          {
                            sourceOrder: 0,
                            text: 'Alt',
                            paragraphs: [],
                            nestedTables: [],
                            contents: [],
                          },
                        ],
                      },
                    ],
                  },
                ],
                contents: [
                  {
                    kind: 'table',
                    sourceOrder: 0,
                    table: {
                      classification: 'unsupported',
                      unsupportedConstructs: ['nested-table-depth-review'],
                      rows: [
                        {
                          sourceOrder: 0,
                          cells: [
                            {
                              sourceOrder: 0,
                              text: 'Alt',
                              paragraphs: [],
                              nestedTables: [],
                              contents: [],
                            },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      media: [],
      revisions: [],
      classification: 'review-required',
      unsupportedConstructs: [],
    },
  ];

  return {
    format: 'folioweave-docx-content-ledger',
    version: 1,
    source: {
      articleId: 'art-1',
      fileId: 'file-1',
      fileName: 'academic.docx',
      sha256: sourceSha256,
      byteLength: 100,
    },
    normalization: {
      unicode: 'none',
      lineEndings: 'w:br-and-w:cr-map-to-lf',
      paragraphSeparators: 'represented-by-block-boundaries',
      tabs: 'w:tab-maps-to-tab',
      offsetUnit: 'utf16-code-units-and-unicode-code-points',
      revisionView: 'accepted-insertions-included-deletions-excluded',
    },
    fingerprints: {
      sourceBytesSha256: sourceSha256,
      sourceTextSha256: sha256('text'),
      representationSha256: sha256('repr'),
    },
    blocks: defaultBlocks,
    notes: [
      {
        kind: 'footnote',
        id: '1',
        text: 'Birinci dipnot: Türkçe karakterler çğışöü.',
        referencedBy: ['block-1'],
        runs: [],
        hyperlinks: [],
        noteReferences: [],
        media: [],
        revisions: [],
        unsupportedConstructs: [],
      },
    ],
    unsupportedConstructs: [],
    accounting: {
      blockCount: defaultBlocks.length,
      runCount: 0,
      topLevelRunCount: 0,
      tableRunCount: 0,
      noteRunCount: 0,
      hyperlinkCount: 1,
      noteReferenceCount: 1,
      mediaReferenceCount: 1,
      revisionCount: 0,
      unsupportedConstructCount: 0,
      reviewRequiredBlocks: 1,
      unsupportedBlocks: 0,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// FW-2.3.1 & FW-2.3.2 — Rich Objects Inventory & Fail-Closed Loss Accounting
// ---------------------------------------------------------------------------

test('FW-2.3.1: inventories tables, nested tables, figures/captions, hyperlinks, fields, and OMML equations with zero silent drops', async () => {
  const docxBytes = await buildSyntheticDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
        <w:body>
          <w:p><m:oMathPara><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></m:oMathPara></w:p>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Başlık</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        </w:body>
      </w:document>`,
  });
  const ledger = makeLedger(sha256(docxBytes));
  const inventory = await buildAcademicRichObjectInventory({
    ledger,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(inventory.overallDisposition, 'unsupported');
  assert.equal(inventory.lossAccounting.tablesCount, 1);
  assert.equal(inventory.lossAccounting.nestedTablesCount, 1);
  assert.equal(inventory.lossAccounting.figuresCount, 1);
  assert.equal(inventory.lossAccounting.captionsCount, 1);
  assert.equal(inventory.lossAccounting.hyperlinksCount, 1);
  assert.equal(inventory.lossAccounting.fieldReferencesCount, 1);
  assert.equal(inventory.lossAccounting.equationsCount, 1);
  assert.equal(inventory.lossAccounting.silentDrops, 0);
  assert.equal(inventory.lossAccounting.proseRewrites, 0);

  const fig = inventory.entries.find((e) => e.kind === 'figure');
  assert.ok(fig);
  assert.deepEqual(fig.metadata.captions, ['Şekil 1: Öğrenci dağılımı']);

  const eq = inventory.entries.find((e) => e.kind === 'equation');
  assert.ok(eq);
  assert.equal(eq.reasonCode, 'FW-05-006:EQUATION_OMML_UNSUPPORTED');
  assert.equal(eq.nativePlacement, 'blocked-goal-a');
});

test('FW-2.3.1: fails closed on source SHA-256 mismatch and unsafe XML DOCTYPE in equation scan', async () => {
  const docxBytes = await buildSyntheticDocx({
    'word/document.xml': '<!DOCTYPE foo [<!ENTITY xxe "bad">]><w:document><w:body/></w:document>',
  });

  await assert.rejects(
    () => buildAcademicRichObjectInventory({ ledger: makeLedger(sha256('wrong')), sourceDocxBytes: docxBytes }),
    /RICH_OBJECT_SOURCE_HASH_MISMATCH/,
  );

  await assert.rejects(
    () => buildAcademicRichObjectInventory({ ledger: makeLedger(sha256(docxBytes)), sourceDocxBytes: docxBytes }),
    /DOCTYPE|ENTITY|güvenlik/i,
  );
});

// ---------------------------------------------------------------------------
// FW-05-006 — IDML AST Composer Fail-Closed Guards
// ---------------------------------------------------------------------------

test('FW-05-006: inspectStoryRichObjectGuards passes clean story XML and blocks rich constructs with reason codes', () => {
  const cleanStory = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
      <Story Self="u100">
        <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body">
          <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
            <Content>İstanbul’da ölçüm.</Content>
          </CharacterStyleRange>
        </ParagraphStyleRange>
      </Story>
    </idPkg:Story>`;

  const cleanReport = inspectStoryRichObjectGuards(cleanStory);
  assert.equal(cleanReport.contractId, 'FW-05-006');
  assert.equal(cleanReport.safeToCompose, true);
  assert.equal(cleanReport.unsupportedEntries.length, 0);
  assert.equal(cleanReport.lossAccounting.silentDrops, 0);

  const richStory = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
      <Story Self="u100">
        <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body">
          <CharacterStyleRange>
            <Content>Before</Content>
            <Table Self="t1"/>
            <Footnote Self="fn1"/>
            <HyperlinkTextSource Self="hl1"/>
            <Change Self="chg1"/>
          </CharacterStyleRange>
        </ParagraphStyleRange>
      </Story>
    </idPkg:Story>`;

  const richReport = inspectStoryRichObjectGuards(richStory);
  assert.equal(richReport.safeToCompose, false);
  assert.equal(richReport.lossAccounting.silentDrops, 0);
  assert.deepEqual(
    richReport.unsupportedEntries.map((e) => e.reasonCode),
    [
      'FW-05-006:UNSUPPORTED_TABLE',
      'FW-05-006:UNSUPPORTED_FOOTNOTE',
      'FW-05-006:UNSUPPORTED_HYPERLINK',
      'FW-05-006:UNSUPPORTED_CHANGE_TRACKING',
    ],
  );

  assert.throws(
    () => rewriteStoryXml(richStory, [{ text: 'Yeni metin', paragraphStyleId: 'ParagraphStyle/Body' }]),
    (err: unknown) => {
      assert.ok(err instanceof ComposerRichObjectGuardError);
      assert.equal(err.contractId, 'FW-05-006');
      assert.equal(err.reasonCode, 'FW-05-006:UNSUPPORTED_TABLE');
      assert.equal(err.lossAccounting.length, 1);
      assert.match(err.message, /Target Story uses unsupported or ambiguous XML structure/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// FW-2.4.1 & FW-2.4.2 — Bookmark-Map Sidecar (FW-03-004)
// ---------------------------------------------------------------------------

test('FW-03-004: valid bookmark-map sidecar tracks bookmarks, citations, fields, and notes with intact SHA-256', () => {
  const ledger = makeLedger(sha256('doc'));
  const sidecar = buildBookmarkMapSidecar({
    ledger,
    bookmarks: [
      { bookmarkId: 'fig_turkce_1', sourceBlockId: 'block-1', sourceOrder: 0, label: 'Şekil 1' },
      { bookmarkId: 'unused_bm', sourceBlockId: 'block-2', sourceOrder: 1, label: 'Kullanılmayan' },
    ],
    citations: [
      { citationId: 'cit-1', sourceBlockId: 'block-1', sourceOrder: 0, targetBookmarkId: 'fig_turkce_1', displayText: '[1]' },
    ],
    expectedSourceBlockOrder: ['block-1', 'block-2'],
  });

  assert.equal(sidecar.contractId, 'FW-03-004');
  assert.equal(sidecar.valid, true);
  assert.equal(sidecar.summary.errorCount, 0);
  assert.equal(sidecar.summary.bookmarksCount, 2);
  assert.equal(sidecar.summary.citationsCount, 1);
  assert.equal(sidecar.summary.footnotesCount, 1);
  assert.equal(verifyBookmarkMapSidecarIntegrity(sidecar), true);
  assert.doesNotThrow(() => assertBookmarkMapSidecarValid(sidecar));

  const unused = sidecar.entries.find((e) => e.id === 'unused_bm');
  assert.equal(unused?.linkageStatus, 'unreferenced');

  // Tampering fails integrity guard.
  const tampered = { ...sidecar, valid: false };
  assert.equal(verifyBookmarkMapSidecarIntegrity(tampered), false);
  assert.throws(() => assertBookmarkMapSidecarValid(tampered), /BOOKMARK_SIDECAR_INTEGRITY_MISMATCH/);
});

test('FW-03-004: rejects duplicate IDs, dangling citations/REF fields, missing blocks, and ordering violations fail-closed', () => {
  const ledger = makeLedger(sha256('doc'));
  const sidecar = buildBookmarkMapSidecar({
    ledger,
    bookmarks: [
      { bookmarkId: 'dup_bm', sourceBlockId: 'block-1', sourceOrder: 0 },
      { bookmarkId: 'dup_bm', sourceBlockId: 'block-2', sourceOrder: 1 },
      { bookmarkId: 'ghost_bm', sourceBlockId: 'block-99', sourceOrder: 99 },
    ],
    citations: [
      { citationId: 'cit-dup', sourceBlockId: 'block-1', sourceOrder: 0, targetBookmarkId: 'missing_target' },
      { citationId: 'cit-dup', sourceBlockId: 'block-1', sourceOrder: 0 },
    ],
    expectedSourceBlockOrder: ['block-2', 'block-1'],
  });

  assert.equal(sidecar.valid, false);
  const codes = new Set(sidecar.issues.map((i) => i.code));
  assert.ok(codes.has('duplicate-bookmark-id'));
  assert.ok(codes.has('duplicate-citation-id'));
  assert.ok(codes.has('dangling-bookmark-reference'));
  assert.ok(codes.has('missing-source-block'));
  assert.ok(codes.has('ordering-violation'));
  assert.throws(() => assertBookmarkMapSidecarValid(sidecar), /BOOKMARK_SIDECAR_INVALID/);
});

// ---------------------------------------------------------------------------
// FW-2.5.1 — Tracked Changes, Comments & Conflict Preservation
// ---------------------------------------------------------------------------

test('FW-2.5.1: preserves unaccepted revisions and comments as conflict records and rejects unapproved rewrites', async () => {
  const docxBytes = await buildSyntheticDocx({
    'word/document.xml': '<w:document><w:body/></w:document>',
    'word/comments.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:comment w:id="7" w:author="Editör" w:date="2026-12-23T10:00:00Z">
          <w:p><w:r><w:t>Şehir adı doğrulansın: İstanbul.</w:t></w:r></w:p>
        </w:comment>
      </w:comments>`,
  });

  const ledger = makeLedger(sha256(docxBytes));
  ledger.blocks[0]!.revisions = [
    {
      kind: 'insertion',
      revisionId: 'r1',
      author: 'Yazar',
      date: '2026-12-23T09:00:00Z',
      text: 'yeni ifade',
      startUtf16: 0,
      endUtf16: 10,
      sourcePath: 'word/document.xml/body/p[0]/ins[0]',
    },
    {
      kind: 'deletion',
      revisionId: 'r2',
      author: 'Editör',
      date: '2026-12-23T09:05:00Z',
      text: 'eski ifade',
      startUtf16: null,
      endUtf16: null,
      sourcePath: 'word/document.xml/body/p[0]/del[0]',
    },
  ];

  // Policy: preserve-original with untouched prose
  const preserved = await inspectTrackedChangesAndConflicts({
    ledger,
    sourceDocxBytes: docxBytes,
    policy: 'preserve-original',
  });
  assert.equal(preserved.contractId, 'FW-2.5.1');
  assert.equal(preserved.silentlyFlattened, false);
  assert.equal(preserved.autoAppliedToProse, false);
  assert.equal(preserved.hasUnacceptedRevisions, true);
  assert.equal(preserved.hasComments, true);
  assert.equal(preserved.summary.insertionsCount, 1);
  assert.equal(preserved.summary.deletionsCount, 1);
  assert.equal(preserved.summary.commentsCount, 1);
  assert.equal(preserved.policyDecision, 'preserved-original');
  assert.ok(preserved.conflicts.some((c) => c.kind === 'overlapping-revisions'));
  assert.equal(preserved.comments[0]?.text, 'Şehir adı doğrulansın: İstanbul.');
  assert.doesNotThrow(() => assertNoUnapprovedRevisionRewrite(preserved));

  // Unapproved rewrite rejected fail-closed
  const rejected = await inspectTrackedChangesAndConflicts({
    ledger,
    sourceDocxBytes: docxBytes,
    policy: 'reject-unapproved-rewrite',
    candidateParagraphs: ['Sessizce değiştirilmiş metin.', ledger.blocks[1]!.text],
    humanApproved: false,
  });
  assert.equal(rejected.policyDecision, 'rejected-unapproved-rewrite');
  assert.ok(rejected.conflicts.some((c) => c.kind === 'unapproved-prose-rewrite'));
  assert.throws(() => assertNoUnapprovedRevisionRewrite(rejected), /REVISION_POLICY_VIOLATION/);

  // Explicit human approval allows candidate change without violation
  const approved = await inspectTrackedChangesAndConflicts({
    ledger,
    sourceDocxBytes: docxBytes,
    policy: 'reject-unapproved-rewrite',
    candidateParagraphs: ['Onaylanmış yeni metin.', ledger.blocks[1]!.text],
    humanApproved: true,
  });
  assert.equal(approved.conflicts.some((c) => c.kind === 'unapproved-prose-rewrite'), false);
  assert.doesNotThrow(() => assertNoUnapprovedRevisionRewrite(approved));
});
