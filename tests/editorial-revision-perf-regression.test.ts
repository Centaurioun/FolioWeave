import test from 'node:test';
import assert from 'node:assert/strict';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/index.ts';
import {
  escapeXmlText,
  patchStoryParagraphs,
  type RetouchEditRecord,
  type RetouchPreservedRecord,
} from '../src/server/production/neon106/retouched-layout-helpers.ts';
import {
  alignStory,
  computeThreeWayEditorialMerge,
  type ThreeWayRetouchedParagraph,
  type ThreeWaySourceBlock,
} from '../src/server/production/revision-alignment.ts';
import { benchmarkEditorialRevision } from '../scripts/benchmark-synthetic-issue.ts';

const SPAN_RE = /<ParagraphStyleRange(?:\s[^<>]*)?>[\s\S]*?<\/ParagraphStyleRange>/g;

function makeCompiledParagraph(text: string, styleName = 'Govde', codePointCount?: number) {
  return {
    kind: 'paragraph',
    styleName,
    text,
    codePointCount: codePointCount ?? Array.from(text).length,
    fieldReferences: [] as unknown[],
    hyperlinks: [] as unknown[],
    revisions: [] as unknown[],
    media: [] as unknown[],
    noteReferences: [] as unknown[],
    unsupportedConstructs: [] as unknown[],
    runs: [{ text, formatting: { font: 'Minion Pro', size: 10 } }],
  };
}

function buildStoryXml(
  paragraphs: ReadonlyArray<{ text: string; pStyle?: string; cStyle?: string }>,
): string {
  const body = paragraphs
    .map((p, idx) => {
      const pStyle = p.pStyle ?? 'ParagraphStyle/Govde';
      const cStyle = p.cStyle ?? 'CharacterStyle/$ID/[No character style]';
      const br = idx < paragraphs.length - 1 ? '<Br/>' : '';
      return (
        `<ParagraphStyleRange AppliedParagraphStyle="${pStyle}">` +
        `<CharacterStyleRange AppliedCharacterStyle="${cStyle}">` +
        `<Content>${escapeXmlText(p.text)}</Content>${br}` +
        `</CharacterStyleRange></ParagraphStyleRange>`
      );
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Story Self="s1">${body}</Story>`;
}

function naiveReferencePatch(
  xml: string,
  beforeTexts: readonly string[],
  afterTexts: readonly string[],
  spans: readonly RegExpMatchArray[],
): string {
  let out = xml;
  for (let i = beforeTexts.length - 1; i >= 0; i--) {
    if (beforeTexts[i] === afterTexts[i]) continue;
    const span = spans[i]!;
    const nodes = [...span[0].matchAll(/<Content>([^<]*)<\/Content>/g)];
    const at = span.index! + nodes[0]!.index! + 9;
    out = out.slice(0, at) + escapeXmlText(afterTexts[i]!) + out.slice(at + nodes[0]![1].length);
  }
  return out;
}

test('patchStoryParagraphs produces byte-identical XML, edits, and preserved records on Turkish UTF-8 multi-byte inputs', () => {
  const beforeTexts = [
    'İstanbul & İzmir çağdaş tipografi ölçüsü <1>',
    'Tasarımcı rötuşlu değişmeyen paragraf',
    'Iğdır ve Şanlıurfa mimarlık sütun boşluğu',
    'Değişmeyen sade paragraf',
    'Üsküdar kültür yayını & harf aralığı > 0',
  ];
  const afterTexts = [
    'İSTANBUL & İZMİR çağdaş tipografi ölçüsü <güncel>',
    'Tasarımcı rötuşlu değişmeyen paragraf',
    'Iğdır, Şanlıurfa & Ağrı mimarlık sütun boşluğu — ığşçöüİI',
    'Değişmeyen sade paragraf',
    'Üsküdar kültür yayını & harf aralığı > 10',
  ];
  const storyTexts = [...beforeTexts];
  storyTexts[1] = 'Tasarımcı eliyle rötuşlanan korunmuş paragraf';

  const xml = buildStoryXml(storyTexts.map((text) => ({ text })));
  const current = extractStoryParagraphsFromXml(xml);
  const spans = [...xml.matchAll(SPAN_RE)];
  const edits: RetouchEditRecord[] = [];
  const preserved: RetouchPreservedRecord[] = [];

  const result = patchStoryParagraphs({
    xml,
    beforeBlocks: beforeTexts.map((t) => makeCompiledParagraph(t)),
    afterBlocks: afterTexts.map((t) => makeCompiledParagraph(t)),
    current,
    spans,
    position: 2,
    localReview: true,
    edits,
    preserved,
    reviewBytes: 0,
  });

  const referenceXml = naiveReferencePatch(xml, beforeTexts, afterTexts, spans);
  assert.equal(result.xml, referenceXml);
  assert.equal(Buffer.from(result.xml, 'utf8').equals(Buffer.from(referenceXml, 'utf8')), true);
  assert.deepEqual(result.expected, [
    afterTexts[0],
    storyTexts[1],
    afterTexts[2],
    beforeTexts[3],
    afterTexts[4],
  ]);
  assert.deepEqual(
    edits.map((e) => e.paragraph),
    [5, 3, 1],
  );
  assert.equal(edits[0]!.previousText, beforeTexts[4]);
  assert.equal(edits[0]!.revisedText, afterTexts[4]);
  assert.deepEqual(preserved, [{ position: 2, paragraph: 2 }]);
  const extracted = extractStoryParagraphsFromXml(result.xml);
  assert.deepEqual(
    extracted.map((p) => p.text),
    result.expected,
  );
});

test('patchStoryParagraphs enforces exact 500-edit REVISION_LIMIT boundary', () => {
  const buildAndPatch = (count: number) => {
    const beforeTexts = Array.from({ length: count }, (_, i) => `Eski İstanbul paragrafı ${i}`);
    const afterTexts = Array.from({ length: count }, (_, i) => `Yeni İzmir paragrafı ${i}`);
    const xml = buildStoryXml(beforeTexts.map((text) => ({ text })));
    const edits: RetouchEditRecord[] = [];
    const res = patchStoryParagraphs({
      xml,
      beforeBlocks: beforeTexts.map((t) => makeCompiledParagraph(t)),
      afterBlocks: afterTexts.map((t) => makeCompiledParagraph(t)),
      current: extractStoryParagraphsFromXml(xml),
      spans: [...xml.matchAll(SPAN_RE)],
      position: 1,
      localReview: false,
      edits,
      preserved: [],
      reviewBytes: 0,
    });
    return { res, editCount: edits.length };
  };

  const atLimit = buildAndPatch(500);
  assert.equal(atLimit.editCount, 500);
  assert.equal(atLimit.res.expected[0], 'Yeni İzmir paragrafı 0');
  assert.throws(() => buildAndPatch(501), /REVISION_LIMIT/);
});

test('patchStoryParagraphs enforces exact 16 MiB Story XML byte limit with Turkish multi-byte UTF-8 growth', () => {
  const limitBytes = 16 * 1024 * 1024;
  const untouchedBody = 'a'.repeat(limitBytes - 2048);
  const initialEditable = 'x'.repeat(10);
  const xml = buildStoryXml([{ text: untouchedBody }, { text: initialEditable }]);
  const initialBytes = Buffer.byteLength(xml, 'utf8');
  const headroom = limitBytes - initialBytes;
  assert.ok(headroom > 20, 'fixture must leave positive headroom below 16 MiB');

  // 'ğ' is 2 bytes in UTF-8; fill exact headroom with ASCII + Turkish 'ğ'
  const exactReplacement = 'x'.repeat(10) + 'ğ'.repeat(Math.floor(headroom / 2)) + (headroom % 2 === 1 ? 'a' : '');
  assert.equal(Buffer.byteLength(exactReplacement, 'utf8') - Buffer.byteLength(initialEditable, 'utf8'), headroom);

  const runWithReplacement = (replacement: string) =>
    patchStoryParagraphs({
      xml,
      beforeBlocks: [makeCompiledParagraph(untouchedBody, 'Govde', untouchedBody.length), makeCompiledParagraph(initialEditable)],
      afterBlocks: [makeCompiledParagraph(untouchedBody, 'Govde', untouchedBody.length), makeCompiledParagraph(replacement)],
      current: extractStoryParagraphsFromXml(xml),
      spans: [...xml.matchAll(SPAN_RE)],
      position: 1,
      localReview: false,
      edits: [],
      preserved: [],
      reviewBytes: 0,
    });

  const exactResult = runWithReplacement(exactReplacement);
  assert.equal(Buffer.byteLength(exactResult.xml, 'utf8'), limitBytes);
  assert.throws(() => runWithReplacement(exactReplacement + 'a'), /REVISION_LIMIT/);
});

test('computeThreeWayEditorialMerge preserves first-match duplicate paragraphIndex baseline and index fallback', () => {
  const original: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'İstanbul ilk paragraf' },
    { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'İzmir ikinci paragraf' },
  ];
  const revised: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'İstanbul ilk paragraf' },
    { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'İzmir ikinci paragraf' },
  ];
  const retouched: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'İstanbul ilk paragraf', styleName: 'Govde', tracking: 0 },
    { paragraphIndex: 1, text: 'İzmir ikinci paragraf', styleName: 'GovdeDar', tracking: -5 },
  ];
  // Duplicate paragraphIndex: 0 — first entry matches retouched[0], second entry differs.
  // No entry has paragraphIndex: 1 — must fall back to baseline[1] (which has styleName: 'Govde').
  const baseline: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'İstanbul ilk paragraf', styleName: 'Govde', tracking: 0 },
    { paragraphIndex: 0, text: 'İstanbul ilk paragraf', styleName: 'FarkliStil', tracking: 20 },
  ];

  const merge = computeThreeWayEditorialMerge({ original, revised, retouched, baseline });
  assert.equal(merge.blocks[0]!.layoutStyleChanged, false);
  assert.equal(merge.blocks[0]!.classification, 'unchanged');
  assert.equal(merge.blocks[1]!.layoutStyleChanged, true);
  assert.equal(merge.blocks[1]!.classification, 'layout-only-retouch');
  assert.equal(merge.counts.unchanged, 1);
  assert.equal(merge.counts.layoutOnlyRetouch, 1);
});

test('alignStory pre-indexed donors accept uniform styles and reject mixed paragraph/character styles', () => {
  const mkPara = (text: string) => ({ text, styleName: 'Govde', runs: [{ text, formatting: { size: 10 } }] });
  const before = [mkPara('Birinci Şehir'), mkPara('İkinci Şehir')];
  const after = [mkPara('Birinci Şehir'), mkPara('Yeni Eklenen Şehir'), mkPara('İkinci Şehir')];

  const uniformXml = buildStoryXml([
    { text: 'Birinci Şehir', pStyle: 'ParagraphStyle/Govde', cStyle: 'CharacterStyle/Normal' },
    { text: 'İkinci Şehir', pStyle: 'ParagraphStyle/Govde', cStyle: 'CharacterStyle/Normal' },
  ]);
  const edits: RetouchEditRecord[] = [];
  const aligned = alignStory({
    before,
    after,
    current: extractStoryParagraphsFromXml(uniformXml),
    spans: [...uniformXml.matchAll(SPAN_RE)],
    xml: uniformXml,
    position: 3,
    localReview: false,
    edits,
    preserved: [],
    reviewBytes: 0,
  });
  assert.deepEqual(
    aligned.expected.map((p) => p.text),
    ['Birinci Şehir', 'Yeni Eklenen Şehir', 'İkinci Şehir'],
  );

  const mixedParagraphXml = buildStoryXml([
    { text: 'Birinci Şehir', pStyle: 'ParagraphStyle/Govde', cStyle: 'CharacterStyle/Normal' },
    { text: 'İkinci Şehir', pStyle: 'ParagraphStyle/Spot', cStyle: 'CharacterStyle/Normal' },
  ]);
  assert.throws(
    () =>
      alignStory({
        before,
        after,
        current: extractStoryParagraphsFromXml(mixedParagraphXml),
        spans: [...mixedParagraphXml.matchAll(SPAN_RE)],
        xml: mixedParagraphXml,
        position: 3,
        localReview: false,
        edits: [],
        preserved: [],
        reviewBytes: 0,
      }),
    /MANUAL_REVISION_REQUIRED_3_2/,
  );

  const mixedCharXml = buildStoryXml([
    { text: 'Birinci Şehir', pStyle: 'ParagraphStyle/Govde', cStyle: 'CharacterStyle/Normal' },
    { text: 'İkinci Şehir', pStyle: 'ParagraphStyle/Govde', cStyle: 'CharacterStyle/Vurgu' },
  ]);
  assert.throws(
    () =>
      alignStory({
        before,
        after,
        current: extractStoryParagraphsFromXml(mixedCharXml),
        spans: [...mixedCharXml.matchAll(SPAN_RE)],
        xml: mixedCharXml,
        position: 3,
        localReview: false,
        edits: [],
        preserved: [],
        reviewBytes: 0,
      }),
    /MANUAL_REVISION_REQUIRED_3_2/,
  );
});

test('benchmarkEditorialRevision runs deterministically on synthetic Turkish UTF-8 workloads', () => {
  const opts = {
    warmRuns: 1,
    patchParagraphCount: 40,
    patchEditCount: 20,
    patchFillerBytesPerParagraph: 256,
    mergeParagraphCount: 200,
    alignParagraphCount: 30,
    alignInsertedCount: 10,
  };
  const first = benchmarkEditorialRevision(opts);
  const second = benchmarkEditorialRevision(opts);

  assert.equal(first.storyPatch.editCount, 20);
  assert.ok(first.storyPatch.storyXmlBytes > 0);
  assert.ok(first.storyPatch.coldMs >= 0);
  assert.ok(first.storyPatch.memory.coldRssBytes > 0);
  assert.equal(first.storyPatch.patchedSha256, second.storyPatch.patchedSha256);

  assert.equal(first.threeWayMerge.paragraphCount, 200);
  assert.ok(first.threeWayMerge.selectiveEditCount > 0);
  assert.ok(first.threeWayMerge.layoutRetouchCount > 0);
  assert.equal(first.threeWayMerge.mergeDigest, second.threeWayMerge.mergeDigest);

  assert.equal(first.storyAlign.retainedCount, 30);
  assert.equal(first.storyAlign.insertedCount, 10);
  assert.equal(first.storyAlign.alignedSha256, second.storyAlign.alignedSha256);
});
