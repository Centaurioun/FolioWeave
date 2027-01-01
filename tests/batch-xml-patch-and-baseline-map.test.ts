import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/index.ts';
import {
  applyParagraphTextPatch,
  escapeXmlText,
  patchStoryParagraphs,
  type RetouchEditRecord,
  type RetouchPreservedRecord,
} from '../src/server/production/neon106/retouched-layout-helpers.ts';
import {
  computeThreeWayEditorialMerge,
  type ThreeWayRetouchedParagraph,
  type ThreeWaySourceBlock,
} from '../src/server/production/revision-alignment.ts';

type PatchBlock = Parameters<typeof patchStoryParagraphs>[0]['beforeBlocks'][number];

function makeBlock(text: string, styleName = 'Govde'): PatchBlock {
  const nfc = text.normalize('NFC');
  return {
    kind: 'paragraph',
    text: nfc,
    styleName,
    codePointCount: Array.from(nfc).length,
    fieldReferences: [],
    hyperlinks: [],
    revisions: [],
    media: [],
    noteReferences: [],
    unsupportedConstructs: [],
    runs: [{ text: nfc, formatting: { bold: false } }],
  };
}

function buildStoryXml(paragraphs: string[]): string {
  const body = paragraphs
    .map(
      (text, idx) =>
        `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde">` +
        `<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">` +
        `<Content>${escapeXmlText(text)}</Content>` +
        (idx < paragraphs.length - 1 ? '<Br/>' : '') +
        `</CharacterStyleRange></ParagraphStyleRange>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="u100">${body}</Story></idPkg:Story>`;
}

function getParagraphSpans(xml: string): RegExpMatchArray[] {
  return [...xml.matchAll(/<ParagraphStyleRange(?:\s[^<>]*)?>[\s\S]*?<\/ParagraphStyleRange>/g)];
}

function applySequentialReferencePatches(ctx: {
  xml: string;
  beforeBlocks: PatchBlock[];
  afterBlocks: PatchBlock[];
  current: ReturnType<typeof extractStoryParagraphsFromXml>;
  spans: RegExpMatchArray[];
  position: number;
  localReview: boolean;
}) {
  let xml = ctx.xml;
  let reviewBytes = 0;
  const edits: RetouchEditRecord[] = [];
  const preserved: RetouchPreservedRecord[] = [];
  const expected = ctx.current.map((p) => p.text);

  for (let i = ctx.beforeBlocks.length - 1; i >= 0; i--) {
    const before = ctx.beforeBlocks[i];
    const after = ctx.afterBlocks[i];
    const currentText = ctx.current[i].text;
    const paragraph = i + 1;
    if (before.text === after.text && currentText !== before.text) {
      preserved.push({ position: ctx.position, paragraph });
    }
    if (before.text === after.text) continue;
    const patched = applyParagraphTextPatch({
      xml,
      span: ctx.spans[i],
      currentText,
      before,
      after,
      position: ctx.position,
      paragraph,
      localReview: ctx.localReview,
      edits,
      reviewBytes,
    });
    xml = patched.xml;
    reviewBytes = patched.reviewBytes;
    expected[i] = after.text;
  }

  return { xml, expected, reviewBytes, edits, preserved };
}

test('patchStoryParagraphs matches sequential applyParagraphTextPatch byte-for-byte on Turkish UTF-8 & XML entities', () => {
  const beforeTexts = [
    'Başlık: İstanbul & Boğaziçi',
    'Çiğdem, Şeker ve Iğdır üzerine notlar.',
    'Bu paragraf mizanpajda rötuşlandı ama Word tarafında değişmedi.',
    'Özel karakterler: <etiket> & "tırnak" 😃',
    'Son paragraf: Öğretmenler Günü',
  ];
  const afterTexts = [
    'Başlık: İstanbul <Boğaz> & Galata',
    'Çiğdem, Şeker ve Iğdır üzerine yeni notlar — güncellendi.',
    'Bu paragraf mizanpajda rötuşlandı ama Word tarafında değişmedi.',
    'Özel karakterler sadeleşti: ok',
    'Son paragraf: Öğretmenler Günü & Şiirler 🌟',
  ];
  const storyParagraphs = [
    beforeTexts[0],
    beforeTexts[1],
    'Tasarımcı bu paragrafı kısaltıp rötuşladı.',
    beforeTexts[3],
    beforeTexts[4],
  ];
  const xml = buildStoryXml(storyParagraphs);
  const beforeBlocks = beforeTexts.map((t) => makeBlock(t));
  const afterBlocks = afterTexts.map((t) => makeBlock(t));
  const current = extractStoryParagraphsFromXml(xml);
  const spans = getParagraphSpans(xml);

  for (const localReview of [false, true]) {
    const batchEdits: RetouchEditRecord[] = [];
    const batchPreserved: RetouchPreservedRecord[] = [];
    const batchResult = patchStoryParagraphs({
      xml,
      beforeBlocks,
      afterBlocks,
      current,
      spans,
      position: 3,
      localReview,
      edits: batchEdits,
      preserved: batchPreserved,
      reviewBytes: 0,
    });

    const ref = applySequentialReferencePatches({
      xml,
      beforeBlocks,
      afterBlocks,
      current,
      spans,
      position: 3,
      localReview,
    });

    assert.equal(Buffer.from(batchResult.xml).equals(Buffer.from(ref.xml)), true);
    assert.deepEqual(batchResult.expected, ref.expected);
    assert.equal(batchResult.reviewBytes, ref.reviewBytes);
    assert.deepEqual(batchEdits, ref.edits);
    assert.deepEqual(batchPreserved, ref.preserved);
    assert.deepEqual(
      extractStoryParagraphsFromXml(batchResult.xml).map((p) => p.text),
      batchResult.expected,
    );
  }
});

test('patchStoryParagraphs enforces exact 16 MiB UTF-8 limit with Turkish multi-byte deltas and intermediate overshoot', () => {
  const MAX_STORY_XML_BYTES = 16 * 1024 * 1024;
  // Build a story with 2 paragraphs: paragraph 1 carries bulk filler, paragraph 2 exercises multi-byte Turkish UTF-8 delta.
  const filler = 'a'.repeat(MAX_STORY_XML_BYTES - 1024);
  const beforeP2 = 'Şğüöçıİ'; // 7 chars, 14 UTF-8 bytes
  const xml = buildStoryXml([filler, beforeP2]);
  const baseBytes = Buffer.byteLength(xml);
  const headroom = MAX_STORY_XML_BYTES - baseBytes;
  assert.ok(headroom > 20, `expected positive headroom, got ${headroom}`);

  // Construct Turkish replacement whose escaped UTF-8 byte delta hits exact 16 MiB.
  // Each 'ğ' is 2 UTF-8 bytes, '&' escapes to '&amp;' (5 UTF-8 bytes).
  const beforeP2Bytes = Buffer.byteLength(escapeXmlText(beforeP2));
  const targetReplacementBytes = beforeP2Bytes + headroom;
  // Use '&' (5 bytes escaped) + 'ğ' (2 bytes) + optional 'a' (1 byte) to hit exact targetReplacementBytes.
  const remainingAfterAmp = targetReplacementBytes - 5;
  const gCount = Math.floor(remainingAfterAmp / 2);
  const padA = remainingAfterAmp % 2;
  const exactAfterP2 = '&' + 'ğ'.repeat(gCount) + 'a'.repeat(padA);
  assert.equal(Buffer.byteLength(escapeXmlText(exactAfterP2)), targetReplacementBytes);

  const fillerBlock: PatchBlock = {
    kind: 'paragraph',
    text: filler,
    styleName: 'Govde',
    codePointCount: filler.length,
    fieldReferences: [],
    hyperlinks: [],
    revisions: [],
    media: [],
    noteReferences: [],
    unsupportedConstructs: [],
    runs: [{ text: filler, formatting: { bold: false } }],
  };
  const beforeP2Block = makeBlock(beforeP2);
  const current = extractStoryParagraphsFromXml(xml);
  const spans = getParagraphSpans(xml);

  const runPatch = (afterP1Block: PatchBlock, afterP2: string) => {
    return patchStoryParagraphs({
      xml,
      beforeBlocks: [fillerBlock, beforeP2Block],
      afterBlocks: [afterP1Block, makeBlock(afterP2)],
      current,
      spans,
      position: 1,
      localReview: false,
      edits: [],
      preserved: [],
      reviewBytes: 0,
    });
  };

  // Exact 16 MiB passes.
  const exactRes = runPatch(fillerBlock, exactAfterP2);
  assert.equal(Buffer.byteLength(exactRes.xml), MAX_STORY_XML_BYTES);

  // 16 MiB + 1 byte fails with REVISION_LIMIT.
  assert.throws(() => runPatch(fillerBlock, exactAfterP2 + 'x'), /REVISION_LIMIT/);

  // Intermediate overshoot during reverse loop (paragraph 2 pushes > 16 MiB even though paragraph 1 shrinks it)
  // must still throw REVISION_LIMIT to match sequential reverse-loop semantics.
  assert.throws(() => runPatch(makeBlock('kısa'), exactAfterP2 + 'x'), /REVISION_LIMIT/);
});

test('patchStoryParagraphs enforces exact 500-edit limit, 2 MiB reviewBytes limit, and conflict error codes', () => {
  const buildNParagraphs = (n: number) => {
    const beforeTexts = Array.from({ length: n }, (_, i) => `Paragraf ${i + 1}: İstanbul`);
    const afterTexts = Array.from({ length: n }, (_, i) => `Paragraf ${i + 1}: İzmir & Şişli`);
    const xml = buildStoryXml(beforeTexts);
    return {
      xml,
      beforeBlocks: beforeTexts.map((t) => makeBlock(t)),
      afterBlocks: afterTexts.map((t) => makeBlock(t)),
      current: extractStoryParagraphsFromXml(xml),
      spans: getParagraphSpans(xml),
    };
  };

  // Exactly 500 edits succeeds.
  const p500 = buildNParagraphs(500);
  const edits500: RetouchEditRecord[] = [];
  const res500 = patchStoryParagraphs({
    ...p500,
    position: 2,
    localReview: false,
    edits: edits500,
    preserved: [],
    reviewBytes: 0,
  });
  assert.equal(edits500.length, 500);
  assert.equal(res500.expected.length, 500);
  assert.equal(res500.expected[0], 'Paragraf 1: İzmir & Şişli');
  assert.equal(res500.expected[499], 'Paragraf 500: İzmir & Şişli');

  // 501 edits throws REVISION_LIMIT.
  const p501 = buildNParagraphs(501);
  assert.throws(
    () =>
      patchStoryParagraphs({
        ...p501,
        position: 2,
        localReview: false,
        edits: [],
        preserved: [],
        reviewBytes: 0,
      }),
    /REVISION_LIMIT/,
  );

  // Exact 2 MiB reviewBytes succeeds; +1 byte throws REVISION_LIMIT.
  const MAX_REVIEW_BYTES = 2 * 1024 * 1024;
  const half = 'ğ'.repeat(MAX_REVIEW_BYTES / 4); // MAX_REVIEW_BYTES / 2 UTF-8 bytes
  const reviewXml = buildStoryXml([half]);
  const reviewOk = patchStoryParagraphs({
    xml: reviewXml,
    beforeBlocks: [makeBlock(half)],
    afterBlocks: [makeBlock('ş'.repeat(MAX_REVIEW_BYTES / 4))],
    current: extractStoryParagraphsFromXml(reviewXml),
    spans: getParagraphSpans(reviewXml),
    position: 4,
    localReview: false,
    edits: [],
    preserved: [],
    reviewBytes: 0,
  });
  assert.equal(reviewOk.reviewBytes, MAX_REVIEW_BYTES);

  assert.throws(
    () =>
      patchStoryParagraphs({
        xml: reviewXml,
        beforeBlocks: [makeBlock(half)],
        afterBlocks: [makeBlock('ş'.repeat(MAX_REVIEW_BYTES / 4) + 'a')],
        current: extractStoryParagraphsFromXml(reviewXml),
        spans: getParagraphSpans(reviewXml),
        position: 4,
        localReview: false,
        edits: [],
        preserved: [],
        reviewBytes: 0,
      }),
    /REVISION_LIMIT/,
  );

  // Conflict error code preserves position and 1-based paragraph number.
  const conflictXml = buildStoryXml(['A', 'Elle değiştirildi']);
  assert.throws(
    () =>
      patchStoryParagraphs({
        xml: conflictXml,
        beforeBlocks: [makeBlock('A'), makeBlock('B')],
        afterBlocks: [makeBlock('A'), makeBlock('C')],
        current: extractStoryParagraphsFromXml(conflictXml),
        spans: getParagraphSpans(conflictXml),
        position: 7,
        localReview: false,
        edits: [],
        preserved: [],
        reviewBytes: 0,
      }),
    /MANUAL_REVISION_REQUIRED_7_2/,
  );
});

test('applyParagraphTextPatch preserves single-paragraph contract and behavior', () => {
  const xml = buildStoryXml(['İlk paragraf', 'İkinci paragraf']);
  const spans = getParagraphSpans(xml);
  const current = extractStoryParagraphsFromXml(xml);
  const edits: RetouchEditRecord[] = [];
  const before = makeBlock('İkinci paragraf');
  const after = makeBlock('Güncel <ikinci> & paragraf');

  const patched = applyParagraphTextPatch({
    xml,
    span: spans[1],
    currentText: current[1].text,
    before,
    after,
    position: 1,
    paragraph: 2,
    localReview: true,
    edits,
    reviewBytes: 0,
  });

  assert.equal(patched.xml, buildStoryXml(['İlk paragraf', 'Güncel <ikinci> & paragraf']));
  assert.equal(patched.reviewBytes, Buffer.byteLength(before.text) + Buffer.byteLength(after.text));
  assert.deepEqual(edits, [
    {
      position: 1,
      paragraph: 2,
      before: before.codePointCount,
      after: after.codePointCount,
      previousText: before.text,
      revisedText: after.text,
    },
  ]);
});

test('computeThreeWayEditorialMerge baseline Map preserves first-match, positional fallback, and large-scale digest parity', () => {
  const makeSource = (idx: number, text: string): ThreeWaySourceBlock => ({
    sourceBlockId: `block-${idx + 1}`,
    orderIndex: idx,
    kind: 'paragraph',
    text,
    styleName: 'Govde',
    plainEditable: true,
  });

  // 1) Duplicate paragraphIndex in baseline must honor first-match semantics (not last-match).
  const dupOriginal = [makeSource(0, 'Birinci paragraf')];
  const dupRevised = [makeSource(0, 'Birinci paragraf')];
  const dupRetouched: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'Birinci paragraf', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
  ];
  const dupBaseline: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'Birinci paragraf', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
    { paragraphIndex: 0, text: 'Birinci paragraf', styleName: 'Baslik', fontName: 'Helvetica', pointSize: 18, leading: 22, tracking: -10 },
  ];
  const dupMerge = computeThreeWayEditorialMerge({
    original: dupOriginal,
    revised: dupRevised,
    retouched: dupRetouched,
    baseline: dupBaseline,
  });
  assert.equal(dupMerge.blocks[0].layoutStyleChanged, false);
  assert.equal(dupMerge.blocks[0].classification, 'unchanged');

  // 2) Missing paragraphIndex in baseline must fall back to positional input.baseline?.[origOrderIndex].
  const fallbackOriginal = [makeSource(0, 'İlk cümle'), makeSource(1, 'İkinci cümle')];
  const fallbackRevised = [makeSource(0, 'İlk cümle'), makeSource(1, 'İkinci cümle')];
  const fallbackRetouched: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'İlk cümle', styleName: 'Govde', pointSize: 10 },
    { paragraphIndex: 1, text: 'İkinci cümle', styleName: 'Govde', pointSize: 11 },
  ];
  const fallbackBaseline: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 99, text: 'İlk cümle', styleName: 'Govde', pointSize: 10 },
    { paragraphIndex: 100, text: 'İkinci cümle', styleName: 'Govde', pointSize: 10 },
  ];
  const fallbackMerge = computeThreeWayEditorialMerge({
    original: fallbackOriginal,
    revised: fallbackRevised,
    retouched: fallbackRetouched,
    baseline: fallbackBaseline,
  });
  assert.equal(fallbackMerge.blocks[0].layoutStyleChanged, false);
  assert.equal(fallbackMerge.blocks[1].layoutStyleChanged, true);
  assert.equal(fallbackMerge.blocks[1].classification, 'layout-only-retouch');

  // 3) Large-scale (5,000 paragraphs) merge digest parity & latency check.
  const N = 5000;
  const largeOriginal: ThreeWaySourceBlock[] = [];
  const largeRevised: ThreeWaySourceBlock[] = [];
  const largeBaseline: ThreeWayRetouchedParagraph[] = [];
  const largeRetouched: ThreeWayRetouchedParagraph[] = [];

  for (let i = 0; i < N; i++) {
    const baseText = `Paragraf ${i}: İstanbul ve Anadolu kültürü üzerine deneme ${i}.`;
    const isWordEdited = i % 10 === 0;
    const isStyleRetouched = i % 15 === 0;
    largeOriginal.push(makeSource(i, baseText));
    largeRevised.push(makeSource(i, isWordEdited ? `${baseText} (güncellendi)` : baseText));
    largeBaseline.push({
      paragraphIndex: i,
      text: baseText,
      styleName: 'Govde',
      fontName: 'Minion Pro',
      pointSize: 10,
      leading: 13,
      tracking: 0,
    });
    largeRetouched.push({
      paragraphIndex: i,
      text: baseText,
      styleName: 'Govde',
      fontName: 'Minion Pro',
      pointSize: isStyleRetouched ? 9.5 : 10,
      leading: 13,
      tracking: 0,
    });
  }

  const start = performance.now();
  const merge1 = computeThreeWayEditorialMerge({
    original: largeOriginal,
    revised: largeRevised,
    retouched: largeRetouched,
    baseline: largeBaseline,
  });
  const elapsedMs = performance.now() - start;

  const merge2 = computeThreeWayEditorialMerge({
    original: largeOriginal,
    revised: largeRevised,
    retouched: largeRetouched,
    baseline: largeBaseline,
  });

  // i % 10 === 0 -> 500 word-edited; i % 15 === 0 -> 334 style-retouched; LCM(10,15)=30 -> 167 dual conflicts
  assert.equal(merge1.counts.dualEditedConflict, 167);
  assert.equal(merge1.counts.wordOnlyEdit, 500 - 167);
  assert.equal(merge1.counts.layoutOnlyRetouch, 334 - 167);
  assert.equal(merge1.counts.unchanged, N - 500 - (334 - 167));
  assert.equal(merge1.mergeDigest, merge2.mergeDigest);
  assert.ok(elapsedMs < 2000, `expected 5,000-paragraph 3-way merge to complete quickly, took ${elapsedMs.toFixed(2)} ms`);
});
