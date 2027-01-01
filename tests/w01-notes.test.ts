import { reconcileEditableRtf } from '../src/server/production/w01-note-review/rtf-readback.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  editableWord,
  reviewedNoteRuns,
  rtfHeader,
  rtfText,
} from '../src/server/production/editable-word.ts';

type Material = Parameters<typeof editableWord>[0];
type NoteSource = Parameters<typeof reviewedNoteRuns>[0];
type NoteRun = NoteSource['runs'][number];
type Formatting = { bold?: boolean; italic?: boolean; underline?: boolean; characterStyle?: string | null };

function sha12(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function makeParagraphRuns(
  prefix: string,
  segments: Array<{ text: string; formatting?: Formatting }>,
): NoteRun[] {
  let utf16 = 0;
  let cp = 0;
  return segments.map((seg, index) => {
    const startUtf16 = utf16;
    const endUtf16 = utf16 + seg.text.length;
    const cpLen = Array.from(seg.text).length;
    const startCodePoint = cp;
    const endCodePoint = cp + cpLen;
    utf16 = endUtf16;
    cp = endCodePoint;
    return {
      id: `${prefix}:run-${index}:${sha12(seg.text)}`,
      sourceOrder: index,
      text: seg.text,
      startUtf16,
      endUtf16,
      startCodePoint,
      endCodePoint,
      formatting: {
        bold: Boolean(seg.formatting?.bold),
        italic: Boolean(seg.formatting?.italic),
        underline: Boolean(seg.formatting?.underline),
        characterStyle: seg.formatting?.characterStyle ?? null,
      },
      revision: null,
      hyperlinkTarget: null,
    };
  });
}

function makeNoteSource(params: {
  kind: 'footnote' | 'endnote';
  id: string;
  paragraphs: Array<Array<{ text: string; formatting?: Formatting }>>;
  referencedBy?: string[];
  unsupportedConstructs?: string[];
}): NoteSource {
  const runs: NoteRun[] = [];
  const paraTexts: string[] = [];
  params.paragraphs.forEach((segments, pIndex) => {
    const pRuns = makeParagraphRuns(`${params.kind}-${params.id}-p-${pIndex}`, segments);
    runs.push(...pRuns);
    paraTexts.push(segments.map((s) => s.text).join(''));
  });
  const marker = `unhandled-word-element:w:${params.kind}Ref`;
  return {
    kind: params.kind,
    id: params.id,
    text: paraTexts.join('\n'),
    referencedBy: params.referencedBy ?? ['docx:block:0:aaaa1111bbbb2222'],
    runs,
    hyperlinks: [],
    fieldReferences: [],
    noteReferences: [],
    media: [],
    revisions: [],
    unsupportedConstructs: params.unsupportedConstructs ?? [marker],
  };
}

function makeMaterial(params: {
  bodyText: string;
  bodyRuns?: Array<{ text: string; formatting?: Formatting }>;
  notes: Array<{
    source: NoteSource;
    anchorUtf16: number;
    anchorCodePoint?: number | null;
    definitionResolution?: 'linked' | 'unlinked' | 'ambiguous';
    referenceResolution?: 'resolved' | 'missing-note' | 'ambiguous-note';
    anchorValid?: boolean;
    tableCoordinates?: number[] | null;
    issueCodes?: Array<
      | 'missing-note-definition'
      | 'ambiguous-note-definition'
      | 'unlinked-note-definition'
      | 'invalid-note-anchor'
      | 'unsupported-note-content'
      | 'nested-note-reference'
    >;
  }>;
}): Material {
  const blockId = 'docx:block:0:aaaa1111bbbb2222';
  const segments = params.bodyRuns ?? (params.bodyText ? [{ text: params.bodyText }] : []);
  const runs = makeParagraphRuns(blockId, segments).map(({ hyperlinkTarget: _h, ...rest }) => rest);
  const noteReferences = params.notes.map((n) => ({
    kind: n.source.kind,
    noteId: n.source.id,
    anchorUtf16: n.anchorUtf16,
    anchorCodePoint:
      n.anchorCodePoint !== undefined
        ? n.anchorCodePoint
        : n.anchorUtf16 >= 0 && n.anchorUtf16 <= params.bodyText.length
          ? Array.from(params.bodyText.slice(0, n.anchorUtf16)).length
          : null,
    sourcePath: 'word/document.xml/body/p[0]',
    tableCoordinates: n.tableCoordinates ?? null,
  }));

  const definitions = params.notes.map((n) => ({
    kind: n.source.kind,
    id: n.source.id,
    text: n.source.text,
    referencedByBlockIds: [...n.source.referencedBy],
    resolution: n.definitionResolution ?? ('linked' as const),
  }));

  const references = params.notes.map((n, idx) => ({
    kind: n.source.kind,
    noteId: n.source.id,
    noteText: n.source.text,
    resolution: n.referenceResolution ?? ('resolved' as const),
    source: {
      blockId,
      blockOrder: 0,
      sourcePath: 'word/document.xml/body/p[0]',
      tableCoordinates: n.tableCoordinates ?? null,
      anchorUtf16: noteReferences[idx].anchorUtf16,
      anchorCodePoint: noteReferences[idx].anchorCodePoint,
      anchorValid: n.anchorValid ?? true,
    },
  }));

  const issues = params.notes.flatMap((n) => {
    const codes = n.issueCodes ?? (n.source.unsupportedConstructs.length ? ['unsupported-note-content' as const] : []);
    return codes.map((code) => ({
      code,
      kind: n.source.kind,
      noteId: n.source.id,
      sourcePath: `word/${n.source.kind === 'footnote' ? 'footnotes' : 'endnotes'}.xml/${n.source.kind}[${n.source.id}]`,
    }));
  });

  const sha = 'a'.repeat(64);
  return {
    noteSources: params.notes.map((n) => n.source),
    summary: { sourceSha256: sha } as Material['summary'],
    notes: [],
    media: [],
    objects: [],
    reviewFragments: [],
    textBoxes: [],
    omittedTextBoxes: 0,
    paragraphs: [],
    lossReport: {} as Material['lossReport'],
    lossReportDigest: sha,
    ir: {
      schemaVersion: '1.0.0',
      format: 'folioweave-docx-fidelity-ir',
      source: {
        articleId: 'article-1',
        fileId: 'file-1',
        fileName: 'synthetic.docx',
        sha256: sha,
        byteLength: 1024,
        importedAt: '2026-12-30T00:00:00Z',
      },
      fingerprints: {
        sourceBytesSha256: sha,
        sourceTextSha256: sha,
        representationSha256: sha,
      },
      blocks: [
        {
          kind: 'paragraph',
          id: blockId,
          sourceOrder: 0,
          sourcePart: 'word/document.xml',
          sourcePath: 'word/document.xml/body/p[0]',
          styleName: null,
          text: params.bodyText,
          codePointCount: Array.from(params.bodyText).length,
          runs,
          hyperlinks: [],
          fieldReferences: [],
          noteReferences,
          media: [],
          revisions: [],
          classification: 'review-required',
          unsupportedConstructs: [],
        },
      ],
      notes: {
        references,
        definitions,
        unlinkedNotes: definitions.filter((d) => d.resolution === 'unlinked'),
        issues,
      },
      mediaLibrary: {
        format: 'folioweave-docx-media-library',
        version: 1,
        sourceSha256: sha,
        assets: [],
        accounting: { uniqueAssets: 0, occurrences: 0, captionCandidates: 0, blockedAssets: 0 },
      },
      accounting: {
        totalBlocks: 1,
        paragraphBlocks: 1,
        tableBlocks: 0,
        unsupportedBlocks: 0,
        totalCharacters: params.bodyText.length,
        totalCodePoints: Array.from(params.bodyText).length,
        totalRuns: runs.length,
        footnoteCount: params.notes.filter((n) => n.source.kind === 'footnote').length,
        endnoteCount: params.notes.filter((n) => n.source.kind === 'endnote').length,
        mediaAssetCount: 0,
        fieldReferenceCount: 0,
      },
    },
  };
}

test('multi-paragraph footnote preserves exact paragraph boundaries, inline emphasis, original whitespace and no invented separators', () => {
  const source = makeNoteSource({
    kind: 'footnote',
    id: '2',
    paragraphs: [
      [
        { text: '  İlk ', formatting: { italic: true } },
        { text: 'paragraf\t', formatting: { bold: true } },
        { text: 'sonu ' },
      ],
      [
        { text: ' İkinci ', formatting: { underline: true } },
        { text: 'satır1\nsatır2' },
      ],
    ],
  });

  const rendered = reviewedNoteRuns(source, source.text);
  assert.equal(
    rendered,
    '{\\i   \\u304?lk }{\\b paragraf\\tab }{sonu }\\par {\\ul  \\u304?kinci }{sat\\u305?r1\\line sat\\u305?r2}',
  );

  const material = makeMaterial({
    bodyText: 'Merhaba 👋 dünya',
    notes: [{ source, anchorUtf16: 'Merhaba 👋'.length }],
  });
  const before = JSON.stringify(material);
  const out = editableWord(material);
  assert.ok('rtf' in out && typeof out.rtf === 'string');
  assert.equal(JSON.stringify(material), before, 'input material must remain immutable');
  assert.ok(out.rtf.startsWith(rtfHeader));
  assert.equal(out.readback.notes,1);
  assert.throws(()=>reconcileEditableRtf(material.ir,out.rtf!.replace('paragraf','changed')),/READBACK/);
  assert.throws(()=>reconcileEditableRtf(material.ir,out.rtf!.replace('Merhaba','Merhaba!')),/READBACK/);
  assert.ok(
    out.rtf.includes(
      `{\\super\\chftn}{\\footnote {\\super\\chftn}${rendered}}`,
    ),
    'must not invent separators between \\chftn and note text',
  );
  assert.ok(
    out.issues.some((i) => i.position === 1 && i.reason === 'check-note-numbering-and-format'),
    'review-only issue must always be emitted (never approved)',
  );
  assert.deepEqual(editableWord(material), out, 'output must be deterministic');
});

test('multi-paragraph endnote preserves empty leading, middle and trailing paragraphs without inventing text', () => {
  const source = makeNoteSource({
    kind: 'endnote',
    id: '5',
    paragraphs: [
      [],
      [{ text: 'Başlık', formatting: { bold: true } }],
      [],
      [{ text: 'Son paragraf {escaped}\\', formatting: { italic: true } }],
      [],
    ],
  });
  assert.equal(source.text, '\nBaşlık\n\nSon paragraf {escaped}\\\n');

  const rendered = reviewedNoteRuns(source, source.text);
  assert.equal(
    rendered,
    '\\par {\\b Ba\\u351?l\\u305?k}\\par \\par {\\i Son paragraf \\{escaped\\}\\\\}\\par ',
  );

  const material = makeMaterial({
    bodyText: 'Metin',
    notes: [{ source, anchorUtf16: 5 }],
  });
  const out = editableWord(material);
  assert.ok('rtf' in out && typeof out.rtf === 'string');
  assert.ok(out.rtf.includes(`{\\super\\chftn}{\\footnote\\ftnalt {\\super\\chftn}${rendered}}`));
});

test('multiple distinct notes at the same anchor preserve exact source ordering without invented separators', () => {
  const fn = makeNoteSource({ kind: 'footnote', id: '1', paragraphs: [[{ text: 'Dipnot A' }], [{ text: 'Dipnot B' }]] });
  const en = makeNoteSource({ kind: 'endnote', id: '1', paragraphs: [[{ text: 'Sonnot A' }], [{ text: 'Sonnot B' }]] });
  const anchor = 'Giriş 👋'.length;
  const material = makeMaterial({
    bodyText: 'Giriş 👋 devam',
    notes: [
      { source: fn, anchorUtf16: anchor },
      { source: en, anchorUtf16: anchor },
    ],
  });
  const out = editableWord(material);
  assert.ok('rtf' in out && typeof out.rtf === 'string');
  const fnSeq = '{\\super\\chftn}{\\footnote {\\super\\chftn}{Dipnot A}\\par {Dipnot B}}';
  const enSeq = '{\\super\\chftn}{\\footnote\\ftnalt {\\super\\chftn}{Sonnot A}\\par {Sonnot B}}';
  assert.ok(out.rtf.includes(fnSeq + enSeq), 'co-located notes must stay in exact source order');
  assert.equal(out.issues.filter((i) => i.reason === 'check-note-numbering-and-format').length, 2);
});

test('rejects missing footnoteRef / endnoteRef marker and cross-kind markers instead of falling back to plain rtfText', () => {
  const missingMarker = makeNoteSource({
    kind: 'footnote',
    id: '10',
    paragraphs: [[{ text: 'İşaretsiz not', formatting: { italic: true } }]],
    unsupportedConstructs: [],
  });
  assert.equal(reviewedNoteRuns(missingMarker, missingMarker.text), null);

  const wrongKindMarker = makeNoteSource({
    kind: 'footnote',
    id: '10',
    paragraphs: [[{ text: 'Yanlış işaret' }]],
    unsupportedConstructs: ['unhandled-word-element:w:endnoteRef'],
  });
  assert.equal(reviewedNoteRuns(wrongKindMarker, wrongKindMarker.text), null);

  const material = makeMaterial({
    bodyText: 'Gövde',
    notes: [{ source: missingMarker, anchorUtf16: 5, issueCodes: [] }],
  });
  assert.deepEqual(editableWord(material), { reason: 'review-notes', position: 1 });
});

test('rejects nested notes, active fields, hyperlinks, media, revisions and non-allowlisted constructs', () => {
  const base = makeNoteSource({
    kind: 'footnote',
    id: '11',
    paragraphs: [[{ text: 'Paragraf 1' }], [{ text: 'Paragraf 2' }]],
  });

  const nested: NoteSource = {
    ...structuredClone(base),
    noteReferences: [{ kind: 'footnote', noteId: '99', startUtf16: 0, endUtf16: 0, sourcePath: 'word/footnotes.xml/footnote[11]/p[1]' }],
  };
  assert.equal(reviewedNoteRuns(nested, nested.text), null);

  const withField: NoteSource = {
    ...structuredClone(base),
    fieldReferences: [{
      instruction: 'HYPERLINK "https://example.com"',
      cachedResult: 'Paragraf 1',
      startUtf16: 0,
      endUtf16: 10,
      startCodePoint: 0,
      endCodePoint: 10,
      sourcePath: 'word/footnotes.xml/footnote[11]/p[0]/fldSimple[0]',
      revision: null,
    }],
  };
  assert.equal(reviewedNoteRuns(withField, withField.text), null);

  const withNumbering: NoteSource = {
    ...structuredClone(base),
    unsupportedConstructs: [...base.unsupportedConstructs, 'paragraph-property:w:numPr'],
  };
  assert.equal(reviewedNoteRuns(withNumbering, withNumbering.text), null);

  const nestedMaterial = makeMaterial({
    bodyText: 'Metin',
    notes: [{ source: nested, anchorUtf16: 5, issueCodes: ['unsupported-note-content', 'nested-note-reference'] }],
  });
  assert.deepEqual(editableWord(nestedMaterial), { reason: 'review-notes', position: 1 });
});

test('rejects mismatched offsets, split surrogates across runs, empty runs, and spoofed provenance', () => {
  const valid = makeNoteSource({
    kind: 'footnote',
    id: '12',
    paragraphs: [
      [{ text: 'A👋' }, { text: 'B' }],
      [{ text: 'C' }],
    ],
  });

  // Mismatched UTF-16 offset in second paragraph
  const badUtf16 = structuredClone(valid);
  badUtf16.runs[2].startUtf16 = 1;
  badUtf16.runs[2].endUtf16 = 2;
  assert.equal(reviewedNoteRuns(badUtf16, badUtf16.text), null);

  // Mismatched code point offset after surrogate pair
  const badCp = structuredClone(valid);
  badCp.runs[0].endCodePoint = 3;
  assert.equal(reviewedNoteRuns(badCp, badCp.text), null);

  // Split surrogate pair across two consecutive note runs
  const splitSurrogate = makeNoteSource({
    kind: 'footnote',
    id: '13',
    paragraphs: [[{ text: '\uD83D' }, { text: '\uDC4B' }]],
  });
  assert.equal(reviewedNoteRuns(splitSurrogate, splitSurrogate.text), null);

  // Empty run inside a note paragraph
  const emptyRun = makeNoteSource({
    kind: 'footnote',
    id: '14',
    paragraphs: [[{ text: '' }, { text: 'Metin' }]],
  });
  assert.equal(reviewedNoteRuns(emptyRun, emptyRun.text), null);

  // Out-of-order paragraph indices (p-1 before p-0)
  const reordered = structuredClone(valid);
  reordered.runs = [reordered.runs[2], reordered.runs[0], reordered.runs[1]];
  assert.equal(reviewedNoteRuns(reordered, reordered.text), null);

  // Cross-note run provenance spoof (footnote-99 inside footnote-12)
  const spoofed = structuredClone(valid);
  spoofed.runs[2].id = `footnote-99-p-1:run-0:${sha12('C')}`;
  assert.equal(reviewedNoteRuns(spoofed, spoofed.text), null);

  // Negative, fractional, NaN and surrogate-splitting body anchors
  for (const badAnchor of [-1, 1.5, Number.NaN, 'A👋'.indexOf('👋') + 1, 99]) {
    const m = makeMaterial({
      bodyText: 'A👋Z',
      notes: [{ source: structuredClone(valid), anchorUtf16: badAnchor, anchorCodePoint: 1 }],
    });
    assert.deepEqual(editableWord(m), { reason: 'ambiguous-note-anchor', position: 1 });
  }

  // Mismatched body run codePoint offset
  const badBodyCp = makeMaterial({
    bodyText: 'A👋Z',
    notes: [{ source: structuredClone(valid), anchorUtf16: 0 }],
  });
  if (badBodyCp.ir.blocks[0].kind === 'paragraph') {
    badBodyCp.ir.blocks[0].runs[0].endCodePoint = 99;
  }
  assert.deepEqual(editableWord(badBodyCp), { reason: 'run-offset', position: 1 });
});

test('rejects ambiguous references, duplicate definitions, duplicate IR references, extra orphan noteSources, and table notes', () => {
  const s1 = makeNoteSource({ kind: 'footnote', id: '1', paragraphs: [[{ text: 'Not 1' }]] });
  const s2 = makeNoteSource({ kind: 'footnote', id: '2', paragraphs: [[{ text: 'Not 2' }]] });

  // Duplicate note reference to the same noteId
  const dupRef = makeMaterial({
    bodyText: 'İki referans',
    notes: [
      { source: structuredClone(s1), anchorUtf16: 3 },
      { source: structuredClone(s1), anchorUtf16: 6 },
    ],
  });
  assert.deepEqual(editableWord(dupRef), { reason: 'duplicate-note', position: null });

  // Duplicate definition with single noteSource
  const dupDef = makeMaterial({
    bodyText: 'Tek kaynak',
    notes: [{ source: structuredClone(s1), anchorUtf16: 3 }],
  });
  dupDef.ir.notes.definitions.push(structuredClone(dupDef.ir.notes.definitions[0]));
  assert.deepEqual(editableWord(dupDef), { reason: 'duplicate-note', position: null });

  // Duplicate ir.notes.references entry masking another note
  const dupIrRef = makeMaterial({
    bodyText: 'Maskeleme testi',
    notes: [
      { source: structuredClone(s1), anchorUtf16: 0 },
      { source: structuredClone(s2), anchorUtf16: 5 },
    ],
  });
  dupIrRef.ir.notes.references[1] = structuredClone(dupIrRef.ir.notes.references[0]);
  assert.deepEqual(editableWord(dupIrRef), { reason: 'review-notes', position: null });

  // Mismatched noteText in ir.notes.references
  const mismatchIrText = makeMaterial({
    bodyText: 'Metin uyuşmazlığı',
    notes: [{ source: structuredClone(s1), anchorUtf16: 0 }],
  });
  mismatchIrText.ir.notes.references[0].noteText = 'Başka metin';
  assert.deepEqual(editableWord(mismatchIrText), { reason: 'review-notes', position: null });

  // Extra unlinked noteSource not present in ir.notes.definitions
  const extraSource = makeMaterial({
    bodyText: 'Fazla kaynak',
    notes: [{ source: structuredClone(s1), anchorUtf16: 0 }],
  });
  extraSource.noteSources.push(structuredClone(s2));
  assert.deepEqual(editableWord(extraSource), { reason: 'review-notes', position: null });

  // Reference blockId mismatch with note.referencedByBlockIds
  const wrongBlock = makeMaterial({
    bodyText: 'Yanlış blok',
    notes: [{ source: makeNoteSource({ kind: 'footnote', id: '2', paragraphs: [[{ text: 'Not 2' }]], referencedBy: ['docx:block:99:deadbeef'] }), anchorUtf16: 0 }],
  });
  assert.deepEqual(editableWord(wrongBlock), { reason: 'ambiguous-note-anchor', position: 1 });

  // Table-embedded note reference
  const tableRef = makeMaterial({
    bodyText: 'Tablo notu',
    notes: [{ source: structuredClone(s1), anchorUtf16: 0, tableCoordinates: [0, 0, 0] }],
  });
  assert.deepEqual(editableWord(tableRef), { reason: 'ambiguous-note-anchor', position: 1 });
});

test('enforces resource limits against crafted sparse paragraph indices, excessive newlines and oversized notes', () => {
  const sparse = makeNoteSource({
    kind: 'footnote',
    id: '20',
    paragraphs: [[{ text: 'A' }]],
  });
  sparse.runs[0].id = `footnote-20-p-9999999:run-0:${sha12('A')}`;
  assert.equal(reviewedNoteRuns(sparse, sparse.text), null);

  const manyNewlines = makeNoteSource({
    kind: 'footnote',
    id: '21',
    paragraphs: [[{ text: 'A' }]],
  });
  manyNewlines.text = 'A' + '\n'.repeat(2000);
  assert.equal(reviewedNoteRuns(manyNewlines, manyNewlines.text), null);

  const hugeNote = makeNoteSource({
    kind: 'footnote',
    id: '22',
    paragraphs: [[{ text: 'x'.repeat(512 * 1024 + 1) }]],
  });
  assert.equal(reviewedNoteRuns(hugeNote, hugeNote.text), null);

  // Cumulative note markers exceeding 16 MiB must fail early with EDITABLE_TEXT_LIMIT
  const bigChunk = 'a'.repeat(500 * 1024);
  const manyBigNotes = Array.from({ length: 35 }, (_, idx) => ({
    source: makeNoteSource({ kind: 'footnote', id: String(100 + idx), paragraphs: [[{ text: bigChunk }]] }),
    anchorUtf16: 0,
  }));
  const hugeMaterial = makeMaterial({ bodyText: 'Limit testi', notes: manyBigNotes });
  assert.throws(() => editableWord(hugeMaterial), /EDITABLE_TEXT_LIMIT/);
});

test('supports documents with zero notes and preserves rtfText escaping behavior', () => {
  const noNotes = makeMaterial({ bodyText: 'Düz paragraf', notes: [] });
  const out = editableWord(noNotes);
  assert.ok('rtf' in out && typeof out.rtf === 'string');
  assert.equal(out.issues.length, 0);
  assert.equal(rtfText('Ş\t{a}\\b\r\nc\nd'), '\\u350?\\tab \\{a\\}\\\\b\\line c\\line d');
});

test('rejects leading-zero paragraph indices and mismatched run indices while distinguishing soft breaks from paragraph boundaries', () => {
  const leadZero = makeNoteSource({ kind: 'footnote', id: '30', paragraphs: [[{ text: 'A' }]] });
  leadZero.runs[0].id = `footnote-30-p-00:run-0:${sha12('A')}`;
  assert.equal(reviewedNoteRuns(leadZero, leadZero.text), null);

  const badRunIdx = makeNoteSource({ kind: 'footnote', id: '31', paragraphs: [[{ text: 'A' }]] });
  badRunIdx.runs[0].id = `footnote-31-p-0:run-1:${sha12('A')}`;
  assert.equal(reviewedNoteRuns(badRunIdx, badRunIdx.text), null);

  const softBreakNote = makeNoteSource({
    kind: 'footnote',
    id: '32',
    paragraphs: [
      [{ text: 'A\r\nB\u2028C', formatting: { italic: true } }],
      [{ text: 'D', formatting: { bold: true } }],
    ],
  });
  assert.equal(
    reviewedNoteRuns(softBreakNote, softBreakNote.text),
    '{\\i A\\line B\\line C}\\par {\\b D}',
  );
});
