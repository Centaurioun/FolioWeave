import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import {
  buildThreeWaySourceBlocks,
  extractRetouchedParagraphsFromIdml,
  extractRetouchedParagraphsFromNativeStory,
  reconcileThreeWayStoryRevision,
} from '../src/server/editorial-reconciliation.ts';
import {
  computeThreeWayEditorialMerge,
  type ThreeWayRetouchedParagraph,
  type ThreeWaySourceBlock,
} from '../src/server/production/revision-alignment.ts';
import { compileRawDocxBody, compileSyntheticDocx } from './helpers/m6-three-way-host.ts';

function buildRetouchedMergeFixtures() {
  const baselineLayout: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'Başlık: Şehir ve Bellek', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22, tracking: 0 },
    { paragraphIndex: 1, text: 'Birinci paragraf özgün metindir.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
    { paragraphIndex: 2, text: 'İkinci paragraf tasarımcı tarafından rötuşlanacak.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
    { paragraphIndex: 3, text: 'Üçüncü paragraf hem Word hem InDesign tarafında değişecek.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
  ];
  const retouchedLayoutParagraphs: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'Başlık: Şehir ve Bellek', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22, tracking: -5 },
    { paragraphIndex: 1, text: 'Ara Alıntı: Mimarinin Sesi', styleName: 'Spot', fontName: 'Minion Pro', pointSize: 12, leading: 15, tracking: 0 },
    { paragraphIndex: 2, text: 'Birinci paragraf özgün metindir.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
    { paragraphIndex: 3, text: 'İkinci paragraf tasarımcı eliyle kısaltıldı.', styleName: 'GovdeDar', fontName: 'Minion Pro', pointSize: 9.5, leading: 12, tracking: -5 },
    { paragraphIndex: 4, text: 'Üçüncü paragraf mizanpajda elle düzeltildi.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
  ];
  return { baselineLayout, retouchedLayoutParagraphs };
}

test('M6 P38/V12: 3-way merge preserves unchanged blocks, layout retouches, and isolates dual-edited conflicts', async () => {
  const originalDocx = await compileSyntheticDocx([
    'Başlık: Şehir ve Bellek',
    'Birinci paragraf özgün metindir.',
    'İkinci paragraf tasarımcı tarafından rötuşlanacak.',
    'Üçüncü paragraf hem Word hem InDesign tarafında değişecek.',
  ]);
  const revisedDocx = await compileSyntheticDocx([
    'Başlık: Şehir ve Bellek',
    'Birinci paragraf editör tarafından güncellendi.',
    'İkinci paragraf tasarımcı tarafından rötuşlanacak.',
    'Üçüncü paragraf Word tarafında yeniden yazıldı.',
  ]);
  const original = buildThreeWaySourceBlocks(originalDocx);
  const revised = buildThreeWaySourceBlocks(revisedDocx);
  const { baselineLayout, retouchedLayoutParagraphs } = buildRetouchedMergeFixtures();

  const held = computeThreeWayEditorialMerge({
    original,
    revised,
    retouched: retouchedLayoutParagraphs,
    baseline: baselineLayout,
    conflictPolicy: 'hold-all-on-conflict',
    includeExcerpts: true,
  });
  assert.equal(held.counts.layoutOnlyRetouch, 2);
  assert.equal(held.counts.wordOnlyEdit, 1);
  assert.equal(held.counts.dualEditedConflict, 1);
  assert.deepEqual(held.layoutInsertedParagraphIndices, [1]);
  assert.equal(held.canApplySelectiveRevision, false);
  assert.equal(held.heldConflicts[0]!.revisedText, 'Üçüncü paragraf Word tarafında yeniden yazıldı.');
  assert.equal(held.heldConflicts[0]!.retouchedText, 'Üçüncü paragraf mizanpajda elle düzeltildi.');
  assert.equal(held.selectiveEdits[0]!.paragraphIndex, 2);

  const partial = computeThreeWayEditorialMerge({
    original,
    revised,
    retouched: retouchedLayoutParagraphs,
    baseline: baselineLayout,
    conflictPolicy: 'apply-non-conflicting-only',
  });
  assert.equal(partial.canApplySelectiveRevision, true);
  assert.equal(partial.heldConflicts.length, 1);
  assert.deepEqual(partial.selectiveEdits.map((e) => e.paragraphIndex), [2]);

  const resolved = computeThreeWayEditorialMerge({
    original,
    revised,
    retouched: retouchedLayoutParagraphs,
    baseline: baselineLayout,
    resolutions: { [original[3]!.sourceBlockId]: 'keep-layout' },
  });
  assert.equal(resolved.canApplySelectiveRevision, true);
  assert.equal(resolved.heldConflicts.length, 0);
});

async function compileVmHostFixture() {
  const r14Js = await readFile('tools/native-inspector/extendscript/folioweave-r14-operations.jsx', 'utf8');
  const paras = [
    { contents: 'Başlık\r', appliedParagraphStyle: { name: 'Baslik' } },
    { contents: 'Eski cümle.\r', appliedParagraphStyle: { name: 'Govde' } },
    { contents: 'Tasarımcı rötuşu.', appliedParagraphStyle: { name: 'GovdeDar' } },
  ];
  const story = {
    id: 77,
    get contents() { return paras.map((paragraph) => paragraph.contents).join(''); },
    set contents(_value: string) { throw new Error('fixture story must not be replaced'); },
    characters: { length: 36 },
    overflows: false,
    paragraphs: { length: paras.length, item: (idx: number) => paras[idx]! },
    textContainers: [{ id: 12, visible: true, locked: false, itemLayer: { visible: true, locked: false } }],
  };
  const doc = { id: 501, saved: true, fullName: '/tmp/work.indd', stories: [story], paragraphStyles: { length: 3, itemByName: () => null }, recompose() {} };
  const rt = {
    isArray: Array.isArray,
    isSafeInt: Number.isSafeInteger,
    numericId: String,
    isoNow: () => '2026-12-31T00:00:00Z',
    getModalState: () => false,
    findExactTargetDocument: () => doc,
    writeHeartbeat: () => undefined,
    withLiteralText: (_d: unknown, fn: () => void) => fn(),
  };
  const wrapped = `var $ = { global: { __fwRuntime: rt } };\n${r14Js.replace('(function (rt) {', '(function (rt) { var evaluateStoryActiveVisibleCheck = this.evaluateStoryActiveVisibleCheck; var resolveNamedStyle = this.resolveNamedStyle;')}\nrt.dispatchR14;`;
  const execR14 = runInNewContext(
    wrapped,
    {
      app: { documents: [doc], scriptPreferences: {} },
      rt,
      MeasurementUnits: { POINTS: 1 },
      evaluateStoryActiveVisibleCheck: (_d: unknown, id: string) =>
        id === '77' ? { story, check: { checkStatus: 'verified-active' } } : { story: null, check: { checkStatus: 'orphan-or-unplaced' } },
      resolveNamedStyle: () => null,
    },
    { timeout: 1000 },
  ) as (op: string, params: Record<string, unknown>, hb: string) => Record<string, unknown>;
  return { execR14, paras };
}

test('M6 P38/V12: ExtendScript handleApplySelectiveStoryRevision VM contract preserves untouched paragraphs & styles', async () => {
  const { execR14, paras } = await compileVmHostFixture();
  const res = execR14('apply-selective-story-revision', {
    expectedNativeDocumentId: 501,
    expectedPath: '/tmp/work.indd',
    allowUnsaved: false,
    targetStoryId: '77',
    expectedParagraphCount: 3,
    edits: [{ paragraphIndex: 1, expectedCurrentText: 'Eski cümle.', replacementText: 'Yeni cümle.' }],
  }, '/tmp/hb.json');

  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.updatedParagraphIndices as number[]), [1]);
  assert.equal(res.preservedParagraphCount, 2);
  assert.equal(paras[0]!.contents, 'Başlık\r');
  assert.equal(paras[1]!.contents, 'Yeni cümle.\r');
  assert.equal(paras[2]!.contents, 'Tasarımcı rötuşu.');
  assert.equal(paras[2]!.appliedParagraphStyle.name, 'GovdeDar');

  assert.throws(
    () => execR14('apply-selective-story-revision', {
      expectedNativeDocumentId: 501,
      expectedPath: '/tmp/work.indd',
      allowUnsaved: false,
      targetStoryId: 'uc29',
      expectedParagraphCount: 3,
      edits: [{ paragraphIndex: 1, expectedCurrentText: 'Eski cümle.', replacementText: 'Yeni cümle.' }],
    }, '/tmp/hb.json'),
    /target-story-not-active-visible:uc29/,
  );
});

test('M6 P38/V12: IDML story extraction & native reconciliation catch unexpected mutations', () => {
  const storyXml =
    '<Story Self="s1">' +
    '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik"><CharacterStyleRange><Content>Başlık</Content><Br/></CharacterStyleRange></ParagraphStyleRange>' +
    '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde"><CharacterStyleRange><Content>İlk metin</Content><Br/></CharacterStyleRange></ParagraphStyleRange>' +
    '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Alinti"><CharacterStyleRange><Content>Rötuşlu alıntı</Content></CharacterStyleRange></ParagraphStyleRange>' +
    '</Story>';
  const idmlParas = extractRetouchedParagraphsFromIdml(storyXml);
  assert.equal(idmlParas.length, 3);
  assert.equal(idmlParas[2]!.styleName, 'Alinti');

  const nativeParas = extractRetouchedParagraphsFromNativeStory({
    id: 'story-1',
    context: 'document-active',
    containerFrameIds: ['f1'],
    uniformTracking: -5,
    paragraphCount: 3,
    contents: 'Başlık\rİlk metin\rRötuşlu alıntı',
    paragraphs: [
      { index: 0, styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22, textLength: 7 },
      { index: 1, styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, textLength: 10 },
      { index: 2, styleName: 'Alinti', fontName: 'Minion Pro', pointSize: 11, leading: 14, textLength: 15 },
    ],
  });
  assert.equal(nativeParas[2]!.tracking, -5);

  const orig: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
    { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'İlk metin' },
    { sourceBlockId: 'b2', orderIndex: 2, kind: 'paragraph', text: 'Eski alıntı' },
  ];
  const rev: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
    { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'Güncel metin' },
    { sourceBlockId: 'b2', orderIndex: 2, kind: 'paragraph', text: 'Eski alıntı' },
  ];
  const merge = computeThreeWayEditorialMerge({ original: orig, revised: rev, retouched: nativeParas });
  assert.equal(merge.canApplySelectiveRevision, true);

  const mutatedAfter = nativeParas.map((p, idx) =>
    idx === 1 ? { ...p, text: 'Güncel metin' } : idx === 2 ? { ...p, tracking: 0 } : p,
  );
  const badReport = reconcileThreeWayStoryRevision({ targetStoryId: 'story-1', merge, beforeParagraphs: nativeParas, afterParagraphs: mutatedAfter });
  assert.equal(badReport.ok, false);
  assert.equal(badReport.violations[0]!.code, 'UNTOUCHED_STYLE_MUTATED');
});

test('M6 review fix #1a: formatting boundary shifts & mixed-inline-format runs require review', async () => {
  const shiftOrig = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t xml:space="preserve">Birinci </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>kelime</w:t></w:r></w:p>'),
  );
  const shiftRev = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t>Bir</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">inci kelime</w:t></w:r></w:p>'),
  );
  assert.equal(shiftOrig[0]!.plainEditable, false);
  assert.equal(shiftRev[0]!.plainEditable, false);
  const shiftMerge = computeThreeWayEditorialMerge({
    original: shiftOrig,
    revised: shiftRev,
    retouched: [{ paragraphIndex: 0, text: 'Birinci kelime' }],
  });
  assert.equal(shiftMerge.blocks[0]!.wordTextChanged, false);
  assert.equal(shiftMerge.blocks[0]!.wordFormatChanged, true);
  assert.equal(shiftMerge.canApplySelectiveRevision, false);

  const mixedOrig = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t xml:space="preserve">Normal </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>kalın</w:t></w:r></w:p>'),
  );
  const mixedRev = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t xml:space="preserve">Yeni </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>kalın</w:t></w:r></w:p>'),
  );
  const mixedMerge = computeThreeWayEditorialMerge({
    original: mixedOrig,
    revised: mixedRev,
    retouched: [{ paragraphIndex: 0, text: 'Normal kalın' }],
  });
  assert.equal(mixedMerge.blocks[0]!.eligibleForSelectiveUpdate, false);
  assert.equal(mixedMerge.blocks[0]!.requiresHumanResolution, true);
  assert.equal(mixedMerge.canApplySelectiveRevision, false);
});

test('M6 review fix #1b: formattingHints & property constructs trigger wordFormatChanged; benign _GoBack bookmark stays clean', async () => {
  const hintOrig = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:pPr><w:ind w:left="240"/></w:pPr><w:r><w:rPr><w:smallCaps/></w:rPr><w:t>Sabit</w:t></w:r></w:p>'),
  );
  const hintChanged = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:pPr><w:ind w:left="240"/></w:pPr><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>Sabit</w:t></w:r></w:p>'),
  );
  const propChanged = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:pPr><w:ind w:left="240"/><w:shd w:val="clear" w:fill="FFFF00"/></w:pPr><w:r><w:rPr><w:smallCaps/></w:rPr><w:t>Sabit</w:t></w:r></w:p>'),
  );
  const benignOrig = buildThreeWaySourceBlocks(await compileRawDocxBody('<w:p><w:r><w:t>Sabit</w:t></w:r></w:p>'));
  const benignRev = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:bookmarkStart w:id="1" w:name="_GoBack"/><w:bookmarkEnd w:id="1"/><w:r><w:t>Güncel</w:t></w:r></w:p>'),
  );

  assert.equal(computeThreeWayEditorialMerge({ original: hintOrig, revised: hintChanged, retouched: [{ paragraphIndex: 0, text: 'Sabit' }] }).blocks[0]!.wordFormatChanged, true);
  assert.equal(computeThreeWayEditorialMerge({ original: hintOrig, revised: propChanged, retouched: [{ paragraphIndex: 0, text: 'Sabit' }] }).blocks[0]!.wordFormatChanged, true);
  assert.equal(computeThreeWayEditorialMerge({ original: benignOrig, revised: benignRev, retouched: [{ paragraphIndex: 0, text: 'Sabit' }] }).blocks[0]!.wordFormatChanged, false);
});

test('native composition refuses a nonrectangular table before writing any story', async () => {
  const { execR14, paras } = await compileVmHostFixture();
  const before = paras.map((paragraph) => paragraph.contents);
  assert.throws(() => execR14('compose-multi-article', {
    expectedNativeDocumentId: 501,
    expectedPath: '/tmp/work.indd',
    articles: [{
      articleId: 'fixture-article',
      targetStoryId: '77',
      blocks: [{ kind: 'table', rows: [['A', 'B'], ['C']] }],
    }],
  }, 'heartbeat.json'), /native-table-shape-invalid:0/);
  assert.deepEqual(paras.map((paragraph) => paragraph.contents), before);
});

test('native composition refuses a footnote anchor inside a surrogate pair before writing any story', async () => {
  const { execR14, paras } = await compileVmHostFixture();
  const before = paras.map((paragraph) => paragraph.contents);
  assert.throws(() => execR14('compose-multi-article', {
    expectedNativeDocumentId: 501,
    expectedPath: '/tmp/work.indd',
    articles: [{
      articleId: 'fixture-article',
      targetStoryId: '77',
      blocks: [{
        kind: 'paragraph',
        text: 'A😀B',
        footnotes: [{ text: 'Source note', anchorUtf16: 2 }],
      }],
    }],
  }, 'heartbeat.json'), /native-footnote-anchor-invalid:0:0/);
  assert.deepEqual(paras.map((paragraph) => paragraph.contents), before);
});

test('native production preserves the composed story and its styles when source text matches', async () => {
  const { execR14, paras } = await compileVmHostFixture();
  const before = structuredClone(paras);
  const outcome = execR14('compose-multi-article', {
    expectedNativeDocumentId: 501,
    expectedPath: '/tmp/work.indd',
    preserveMatchingStoryFormatting: true,
    articles: [{
      articleId: 'fixture-article',
      targetStoryId: '77',
      blocks: paras.map((paragraph) => ({ text: paragraph.contents.replace(/\r$/, '') })),
    }],
  }, 'heartbeat.json');
  assert.equal(outcome.ok, true);
  assert.deepEqual(paras, before);
});

test('native reopened verification rejects changed text in an active story', async () => {
  const { execR14, paras } = await compileVmHostFixture();
  const blocks = paras.map((paragraph) => ({ text: paragraph.contents.replace(/\r$/, '') }));
  const params = {
    expectedNativeDocumentId: 501,
    expectedPath: '/tmp/work.indd',
    allowUnsaved: false,
    articles: [{ articleId: 'reopen-fixture', targetStoryId: '77', blocks }],
  };
  assert.equal(execR14('verify-reopened-article-stories', params, 'heartbeat.json').verified, 1);
  paras[1]!.contents = 'Farklı cümle.\r';
  assert.throws(
    () => execR14('verify-reopened-article-stories', params, 'heartbeat.json'),
    /native-reopened-story-text-mismatch:1/,
  );
});
