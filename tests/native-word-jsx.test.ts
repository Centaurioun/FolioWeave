import test from 'node:test';
import assert from 'node:assert/strict';
import { wordHost } from './helpers/native-word-jsx.ts';

const emph = (startUtf16: number, endUtf16: number, flags: object) => ({ startUtf16, endUtf16, ...flags });
const box = (text: string) => ({
  anchorUtf16: 3, widthPt: 80, heightPt: 30, paragraphs: ['Üst', text],
  emphasis: [emph(4, 5, { position: 'subscript' })],
});
const blocks = [
  {
    kind: 'paragraph', text: 'A😀B\r\nCD', styleName: 'Başlık',
    emphasis: [emph(0, 4, { bold: true, italic: true }), emph(6, 8, { underline: true })],
    footnotes: [
      { anchorUtf16: 3, text: 'Bir\nİki', emphasis: [emph(4, 7, { position: 'superscript' })] },
      { anchorUtf16: 3, text: 'İkinci' },
    ],
    textBoxes: [box('Xy'), box('Zz')],
  },
  { kind: 'paragraph', text: '', styleName: 'Gövde' },
  {
    kind: 'table', rows: [['sol', 'A😀\nBCD\u2028son']],
    cellEmphasis: [{ row: 0, column: 1, emphasis: [emph(4, 7, { italic: true })] }],
  },
  { kind: 'paragraph', text: 'son', emphasis: [emph(0, 1, { bold: true })] },
];

for (const byScalar of [true, false]) {
  test('Word JSX handles coincident anchors and ' + (byScalar ? 'scalar' : 'UTF-16') + ' native indices', () => {
    const host = wordHost(byScalar);
    assert.equal(host.compose(blocks, true).ok, true);
    assert.equal(host.story.contents, 'A😀\u0004\u0004\uFFFC\uFFFCB\u2028CD\r\r\u0016\rson');
    const glyphs = host.story.glyphs;
    assert.equal(glyphs.filter(g => g.fontStyle === 'Bold Italic').map(g => g.text).join(''), 'A😀B');
    assert.equal(glyphs.filter(g => g.underline).map(g => g.text).join(''), 'CD');
    assert.equal(glyphs.filter(g => g.fontStyle === 'Bold').map(g => g.text).join(''), 's');
    assert.deepEqual(host.applied.map(style => style.name), ['Başlık', 'Gövde']);
    assert.equal(host.notes[0].text.contents, '\u0004\tBir\rİki');
    assert.equal(host.notes[0].text.glyphs.filter(g => g.position === 'super').map(g => g.text).join(''), 'İki');
    for (const frame of host.boxes) assert.equal(frame.parentStory.glyphs[4].position, 'sub');
    const cell = host.tables[0].data[0][1];
    assert.equal(cell.contents, 'A😀\rBCD\u2028son');
    assert.equal(cell.glyphs.filter(g => g.fontStyle === 'Italic').map(g => g.text).join(''), 'BCD');
    assert.equal(host.reopen(blocks, true).verified, 1);
  });
}

test('Word JSX rejects changed emphasis in each native text container after reopening', () => {
  const host = wordHost();
  host.compose(blocks, true);
  const changed = [
    host.story.glyphs[0], host.notes[0].text.glyphs[6], host.boxes[0].parentStory.glyphs[4],
    host.tables[0].data[0][1].glyphs[3], host.story.glyphs.find(g => g.text === 'D')!,
  ];
  for (const item of changed) {
    const saved = { ...item };
    Object.assign(item, { fontStyle: 'Regular', position: 'normal', underline: false });
    assert.throws(() => host.reopen(blocks, true), /native-word-emphasis-mismatch/);
    Object.assign(item, saved);
  }
  host.applied[0] = host.styles[1];
  assert.throws(() => host.reopen(blocks, true), /native-word-paragraph-style-mismatch/);
});

test('Word JSX applies explicit emphasis on matching text and checks it on the plain reopen path', () => {
  const host = wordHost();
  const plain = [{ text: 'initial', emphasis: [emph(1, 5, { underline: true })] }];
  const first = host.story.glyphs[0];
  host.compose(plain);
  assert.equal(host.story.glyphs[0], first);
  assert.equal(host.story.glyphs[1].underline, true);
  assert.equal(host.reopen(plain).verified, 1);
  host.story.glyphs[3].underline = false;
  assert.throws(() => host.reopen(plain), /native-word-emphasis-mismatch/);
});

test('Word JSX rejects unsafe offsets and ambiguous native styles before changing story contents', () => {
  const host = wordHost();
  const bad = [emph(2, 3, { bold: true })];
  for (const block of [
    { text: 'A😀', emphasis: bad },
    { text: 'A\r\nB', emphasis: bad },
    { text: 'abc', emphasis: [emph(0, 2, { italic: true }), emph(1, 3, { bold: true })] },
    { text: 'abc', emphasis: [emph(0, 2, { position: 'unknown' })] },
    { text: 'A', footnotes: [{ text: 'A😀', anchorUtf16: 1, emphasis: bad }] },
    { text: 'ABC', textBoxes: [{ ...box('ok'), paragraphs: ['A😀'], emphasis: bad }] },
    { kind: 'table', rows: [['A']], cellEmphasis: [{ row: 0, column: 3, emphasis: bad }] },
  ]) {
    assert.throws(() => host.compose([{ text: 'new' }, block]), /native-word-/);
    assert.equal(host.story.contents, 'initial');
  }
  assert.throws(() => host.compose([{ text: 'new', styleName: 'Eksik' }], true), /native-word-paragraph-style/);
  host.styles.push({ ...host.styles[0], id: 999 });
  assert.throws(() => host.compose(blocks, true), /native-word-paragraph-style/);
  assert.equal(host.story.contents, 'initial');
});

test('Word JSX excludes zero, end and boundary markers and verifies the order of coincident notes', () => {
  const host = wordHost();
  const source = [{
    text: 'a😀b',
    emphasis: [emph(0, 1, { bold: true }), emph(1, 4, { italic: true })],
    footnotes: [
      { anchorUtf16: 0, text: 'first' }, { anchorUtf16: 0, text: 'next' },
      { anchorUtf16: 1, text: 'middle' }, { anchorUtf16: 4, text: 'last' },
    ],
    textBoxes: [{ ...box('Xa'), anchorUtf16: 1 }, { ...box('Xb'), anchorUtf16: 4 }],
  }, { text: '' }];
  host.compose(source, true);
  assert.equal(host.story.contents, '\x04\x04a\x04\uFFFC😀b\x04\uFFFC\r');
  assert.equal(host.story.glyphs.filter(g => g.fontStyle === 'Bold').map(g => g.text).join(''), 'a');
  assert.equal(host.story.glyphs.filter(g => g.fontStyle === 'Italic').map(g => g.text).join(''), '😀b');
  assert.equal(host.reopen(source, true).verified, 1);
  host.notes[0].text.contents = host.notes[1].text.contents;
  assert.throws(() => host.reopen(source, true), /native-reopened-footnote-mismatch/);
});

test('Word JSX preserves the inherited bold face when adding italics to matching text', () => {
  const host = wordHost();
  host.story.glyphs[1].fontStyle = 'Bold';
  const source = [{ text: 'initial', emphasis: [emph(1, 2, { italic: true })] }];
  host.compose(source);
  assert.equal(host.story.glyphs[1].fontStyle, 'Bold Italic');
  assert.equal(host.reopen(source).verified, 1);
  host.story.glyphs[1].fontStyle = 'Bold';
  assert.throws(() => host.reopen(source), /native-word-emphasis-mismatch/);
});

test('Word JSX keeps a leading soft break distinct from the preceding text-box paragraph return', () => {
  const host = wordHost();
  const source = [{
    text: 'abc',
    textBoxes: [{
      ...box('ignored'), paragraphs: ['A', '\nB'],
      emphasis: [emph(2, 3, { underline: true }), emph(3, 4, { bold: true })],
    }],
  }];
  host.compose(source);
  const text = host.boxes[0].parentStory;
  assert.equal(text.contents, 'A\r\u2028B');
  assert.deepEqual(text.glyphs.map(g => g.underline), [false, false, true, false]);
  assert.equal(text.glyphs[3].fontStyle, 'Bold');
  assert.equal(host.reopen(source).verified, 1);
  text.glyphs[3].fontStyle = 'Regular';
  assert.throws(() => host.reopen(source), /native-word-emphasis-mismatch/);
});

test('Word JSX verifies header rows after reopening without adding body rows',()=>{
  const host=wordHost(true);
  const story=[{kind:'paragraph',text:'Intro'},{kind:'table',headerRows:1,rows:[['Label'],['Body']]}];
  host.compose(story);
  assert.equal(host.tables[0].data.length,2);
  assert.equal(host.reopen(story).verified,1);
  host.tables[0].headerRowCount=0;
  assert.throws(()=>host.reopen(story),/native-reopened-header-mismatch/);
});

test('nested cell anchors must be ordered UTF-16 boundaries before the first native write', () => {
  const host = wordHost();
  const child = (anchorUtf16: number) => ({ row: 0, column: 0, anchorUtf16, table: { kind: 'table', rows: [['inside']] } });
  for (const nested of [[child(2)], [child(3), child(1)], [child(3), child(3)], [{ ...child(1), row: 1 }]]) {
    assert.throws(() => host.compose([{ text: 'new' }, { kind: 'table', rows: [['A😀B']], nested }]), /native-nested-anchor/);
    assert.equal(host.story.contents, 'initial');
  }
});
