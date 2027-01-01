import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const jsx = readFileSync('tools/native-inspector/extendscript/folioweave-r14-operations.jsx', 'utf8');
const runtime = readFileSync('tools/native-inspector/extendscript/folioweave-host-runtime.jsx', 'utf8');

export function loadNativeOperations(doc: unknown, globals: object = {}) {
  const rt = {
    localLinkFile: runInNewContext(runtime.replace('return main();', 'return localLinkFile;'), globals, {timeout: 1000}),
    isArray: Array.isArray, isSafeInt: Number.isSafeInteger, isFiniteNum: Number.isFinite,
    numericId: String, isNothing: (value: unknown) => value == null, getModalState: () => false,
    isoNow: () => '2026-12-31T00:00:00Z', writeHeartbeat() {},
    findExactTargetDocument: () => doc, withLiteralText: (_doc: unknown, fn: () => void) => fn(),
  };
  return runInNewContext(jsx + '\n$.global.__fwRuntime.dispatchR14;', {
    $: { global: { __fwRuntime: rt } },
    app: { documents: [doc], scriptPreferences: {}, pdfPlacePreferences: {} },
    Position: { SUPERSCRIPT: 'super', SUBSCRIPT: 'sub' },
    AnchorPosition: { INLINE_POSITION: 'inline' }, TextWrapModes: { NONE: 'none' },
    MeasurementUnits: { POINTS: 'points' }, ...globals,
  }, { timeout: 1000 }) as (op: string, params: object) => Record<string, unknown>;
}

function glyph(text: string) {
  return { text, fontStyle: 'Regular', underline: false, position: 'normal' };
}
type Glyph = ReturnType<typeof glyph>;

function characterView(glyphs: Glyph[]) {
  return {
    get length() { return glyphs.length; },
    item(index: number) { return glyphs[index]; },
    itemByRange(start: number, end: number) {
      if (start < 0 || end >= glyphs.length) throw new Error('range out of bounds');
      if (start > end) throw new Error('inverted range');
      const selection = glyphs.slice(start, end + 1);
      return {
        get contents() { return selection.map(item => item.text); },
        get fontStyle(): string[] | string { return selection.map(item => item.fontStyle); },
        set fontStyle(value: string) { selection.forEach(item => { item.fontStyle = value; }); },
        get underline(): boolean[] | boolean { return selection.map(item => item.underline); },
        set underline(value: boolean) { selection.forEach(item => { item.underline = value; }); },
        get position(): string[] | string { return selection.map(item => item.position); },
        set position(value: string) { selection.forEach(item => { item.position = value; }); },
      };
    },
  };
}

function textRange(split: (text: string) => string[], initial = '') {
  const glyphs = split(initial).map(glyph);
  return {
    glyphs,
    get contents() { return glyphs.map(item => item.text).join(''); },
    set contents(value: string) { glyphs.splice(0, glyphs.length, ...split(value).map(glyph)); },
    characters: characterView(glyphs),
    insertionPoints: { item: () => ({ set contents(value: string) { glyphs.push(...split(value).map(glyph)); } }) },
  };
}

type TextRange = ReturnType<typeof textRange>;
function collection<T>(values: T[]) {
  return { get length() { return values.length; }, item: (i: number) => values[i]! };
}

function createTable(rows: number, columns: number, split: (text: string) => string[], storyOffset: { index: number }) {
  const data = Array.from({ length: rows }, () => Array.from({ length: columns }, () => textRange(split)));
  return {
    storyOffset, data, headerRowCount: 0, columns: { length: columns },
    rows: collection(data.map(row => ({
      cells: collection(row.map(text => ({
        texts: collection([text]), set contents(value: string) { text.contents = value; },
      }))),
    }))),
  };
}

export function wordHost(byScalar = true) {
  const split = (text: string) => byScalar ? Array.from(text) : text.split('');
  const body = textRange(split, 'initial');
  const notes: { storyOffset: { index: number }; text: TextRange; texts: ReturnType<typeof collection<TextRange>>; isValid: boolean }[] = [];
  const boxes: { parentStory: TextRange; parent: { index: number }; label: string }[] = [];
  const tables: ReturnType<typeof createTable>[] = [];
  const styles = [{ name: 'Başlık', id: 103, isValid: true }, { name: 'Gövde', id: 104, isValid: true }];
  const applied: typeof styles = [];
  function insertMarker(index: number, value: string) {
    const mark = glyph(value);
    body.glyphs.splice(index, 0, mark);
    return { get index() { return body.glyphs.indexOf(mark); }, parentStory: { id: 77 } };
  }
  function insertionPoint(at: number) {
    const index = at === -1 ? body.glyphs.length : at;
    return {
      index,
      set contents(text: string) { body.glyphs.splice(index, 0, ...split(text).map(glyph)); },
      footnotes: { add() {
        const text = textRange(split, '\u0004\t');
        const note = { storyOffset: insertMarker(index, '\u0004'), text, texts: collection([text]), isValid: true };
        notes.push(note);
        notes.sort((a, b) => a.storyOffset.index - b.storyOffset.index);
        return note;
      } },
      textFrames: { add(options: { label: string; geometricBounds: string[] }) {
        const parentStory = textRange(split);
        const frame = {
          parent: insertMarker(index, '\uFFFC'), parentStory, label: options.label, overflows: false,
          anchoredObjectSettings: {}, textWrapPreferences: {}, geometricBounds: options.geometricBounds.map(parseFloat),
          set contents(value: string) { parentStory.contents = value; },
        };
        boxes.push(frame);
        return frame;
      } },
      tables: { add(options: { bodyRowCount: number; headerRowCount: number; columnCount: number }) {
        const table = createTable(options.bodyRowCount + options.headerRowCount, options.columnCount, split, insertMarker(index, '\u0016'));
        table.headerRowCount = options.headerRowCount;
        tables.push(table);
        return table;
      } },
    };
  }
  const paragraphs = {
    get length() { return body.contents.split('\r').length; },
    item(index: number) {
      const parts = body.contents.split('\r');
      const start = split(parts.slice(0, index).join('\r')).length + (index ? 1 : 0);
      const contents = parts[index] + (index < parts.length - 1 ? '\r' : '');
      return {
        contents, characters: characterView(body.glyphs.slice(start, start + split(contents).length)),
        get appliedParagraphStyle() { return applied[index]; },
        set appliedParagraphStyle(style: typeof styles[number]) { applied[index] = style; },
      };
    },
  };
  const story = Object.assign(body, {
    id: 77, isValid: true, overflows: false, paragraphs, insertionPoints: { item: insertionPoint },
    textContainers: [{ id: 7, parentPage: { parent: {} } }],
    allPageItems: boxes, tables: collection(tables), footnotes: collection(notes),
  });
  const doc = {
    id: 55, saved: true, modified: false, allParagraphStyles: styles,
    stories: { itemByID: () => story }, footnoteOptions: { separatorText: '\t' }, recompose() {},
  };
  const dispatch = loadNativeOperations(doc);
  function params(blocks: unknown[], strict: boolean) {
    return {
      expectedPath: '/synthetic/word.indd', allowUnsaved: false, preserveMatchingStoryFormatting: true,
      articles: [{ articleId: 'word', targetStoryId: '77', requireExactParagraphStyles: strict, blocks }],
    };
  }
  return {
    story, notes, boxes, tables, styles, applied,
    compose: (blocks: unknown[], strict = false) => dispatch('compose-multi-article', params(blocks, strict)),
    reopen: (blocks: unknown[], strict = false) => dispatch('verify-reopened-article-stories', params(blocks, strict)),
  };
}
