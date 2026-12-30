import { createHash } from 'node:crypto';
import { rtfHeader } from './rtf-render.ts';
import {
  MAX_EDITABLE_BYTES,
  type IrDocument,
  type IrParagraphBlock,
  type IrTableBlock,
  type IrTableCell,
} from './types.ts';

const normalize = (s: string) => s.replace(/\r\n?|\u2028/g, '\n');
function mismatch(): never {
  throw new Error('WORD_RTF_READBACK_MISMATCH');
}

// Accept only the local writer's grammar. Never evaluate RTF fields or external destinations.
export function reconcileEditableRtf(ir: IrDocument, rtf: string) {
  if (rtf.length > MAX_EDITABLE_BYTES || !rtf.startsWith(rtfHeader)) mismatch();
  let at = rtfHeader.length;
  let cells = 0,
    rows = 0,
    notes = 0;
  const digest = createHash('sha256');
  const definitions = new Map(ir.notes.definitions.map((n) => [n.kind + '/' + n.id, n]));
  const take = (s: string) => {
    if (!rtf.startsWith(s, at)) return false;
    at += s.length;
    return true;
  };
  const expect = (s: string) => {
    if (!take(s)) mismatch();
  };
  const token = /[^{}\\]+|\\(?:[{}\\]|u-?\d{1,5}\?|tab |line )/y;
  function readText() {
    let text = '';
    for (;;) {
      token.lastIndex = at;
      const match = token.exec(rtf);
      if (!match) return text;
      at = token.lastIndex;
      const part = match[0];
      if (part[0] !== '\\') text += part;
      else if (part === '\\tab ') text += '\t';
      else if (part === '\\line ') text += '\n';
      else if (part[1] === 'u') text += String.fromCharCode(Number(part.slice(2, -1)));
      else text += part[1];
    }
  }
  function check(source: string, actual: string, identity: unknown) {
    if (normalize(source) !== actual) mismatch();
    digest.update(JSON.stringify([identity, actual]));
  }
  function noteText() {
    let text = '';
    while (!take('}')) {
      if (take('\\par ')) {
        text += '\n';
        continue;
      }
      expect('{');
      take('\\b ');
      take('\\i ');
      take('\\ul ');
      text += readText();
      expect('}');
    }
    return text;
  }
  function checkCell(cell: IrTableCell, id: IrTableBlock['id']) {
    expect('\\pard\\intbl ');
    let text = readText();
    while (take('\\par ')) text += '\n' + readText();
    expect('\\cell ');
    check(cell.text, text, [id, rows, cells++]);
  }
  function checkRow(row: IrTableBlock['table']['rows'][number], id: IrTableBlock['id']) {
    expect('\\trowd\\trgaph60 ');
    for (let c = 1; c <= row.cells.length; c++)
      expect('\\cellx' + Math.floor((8400 * c) / row.cells.length) + ' ');
    for (const cell of row.cells) checkCell(cell, id);
    expect('\\row ');
    rows++;
  }
  function markerReader(block: IrParagraphBlock) {
    const refs = [...block.noteReferences].sort((a, b) => a.anchorUtf16 - b.anchorUtf16);
    let refIndex = 0;
    function markers(offset: number) {
      while (take('{\\super\\chftn}')) {
        const ref = refs[refIndex++];
        if (!ref || ref.anchorUtf16 !== offset) mismatch();
        const key = ref.kind + '/' + ref.noteId;
        const note = definitions.get(key);
        if (!note) mismatch();
        expect(ref.kind === 'endnote' ? '{\\footnote\\ftnalt ' : '{\\footnote ');
        expect('{\\super\\chftn}');
        check(note.text, noteText(), [block.id, key, offset]);
        notes++;
      }
    }
    return { markers, next: () => refs[refIndex]?.anchorUtf16, complete: () => refIndex === refs.length };
  }
  function checkRun(
    block: IrParagraphBlock,
    reader: ReturnType<typeof markerReader>,
    run: IrParagraphBlock['runs'][number],
  ) {
    expect('{');
    if (run.formatting.bold) expect('\\b ');
    if (run.formatting.italic) expect('\\i ');
    if (run.formatting.underline) expect('\\ul ');
    let text = '';
    let cursor = run.startUtf16;
    while (cursor < run.endUtf16) {
      reader.markers(cursor);
      const end = Math.min(reader.next() ?? run.endUtf16, run.endUtf16);
      if (end <= cursor) mismatch();
      const segment = readText();
      check(block.text.slice(cursor, end), segment, [block.id, cursor, end]);
      text += segment;
      cursor = end;
    }
    expect('}');
    check(run.text, text, [block.id, run.sourceOrder, run.formatting]);
  }
  function checkParagraph(block: IrParagraphBlock) {
    const reader = markerReader(block);
    for (const run of block.runs) checkRun(block, reader, run);
    reader.markers(block.text.length);
    if (!reader.complete()) mismatch();
    expect('\\par ');
  }

  for (const block of ir.blocks) {
    if (block.kind === 'table') {
      for (const row of block.table.rows) checkRow(row, block.id);
      expect('\\pard ');
    } else if (block.kind === 'paragraph') {
      expect('\\pard ');
      checkParagraph(block);
    } else mismatch();
  }
  expect('}');
  if (at !== rtf.length || notes !== definitions.size) mismatch();
  return {
    scope: 'generated-rtf-readback',
    blocks: ir.blocks.length,
    rows,
    cells,
    notes,
    lineBreaks: 'normalized-lf',
    contentSha256: digest.digest('hex'),
    rtfSha256: createHash('sha256').update(rtf).digest('hex'),
    nativeVerified: false,
  };
}
