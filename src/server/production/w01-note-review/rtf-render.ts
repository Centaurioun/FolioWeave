import {
  MAX_EDITABLE_BYTES,
  MAX_TABLE_COLUMNS,
  type EditableFailure,
  type IrTableBlock,
  type IrTableCell,
  type NoteRun,
} from './types.ts';

// RTF control words are constant. Never interpolate raw Word strings, URLs or field instructions.
export const rtfHeader = '{\\rtf1\\ansi\\uc1\\deff0{\\fonttbl{\\f0\\fnil Arial;}}\\f0\\fs22 ';

const LINE_BREAK_CODES = new Set([13, 10, 8232]);
const RTF_SPECIAL_CODES = new Set([92, 123, 125]);

export interface RtfBuffer {
  append(fragment: string): void;
  checkBudget(extraBytes: number): void;
  finish(): string;
}

export function createRtfBuffer(): RtfBuffer {
  const fragments = [rtfHeader];
  let bytes = rtfHeader.length + 1;

  return {
    append(fragment: string) {
      bytes += fragment.length;
      if (bytes > MAX_EDITABLE_BYTES) throw new Error('EDITABLE_TEXT_LIMIT');
      fragments.push(fragment);
    },
    checkBudget(extraBytes: number) {
      if (bytes + extraBytes > MAX_EDITABLE_BYTES) throw new Error('EDITABLE_TEXT_LIMIT');
    },
    finish() {
      return fragments.join('') + '}';
    },
  };
}

function formatUnicodeEscape(code: number): string {
  const signed = code > 32767 ? code - 65536 : code;
  return '\\u' + signed + '?';
}

function encodeRtfChar(code: number, ch: string): string {
  if (code === 9) return '\\tab ';
  if (LINE_BREAK_CODES.has(code)) return '\\line ';
  if (RTF_SPECIAL_CODES.has(code)) return '\\' + ch;
  if (code >= 32 && code < 127) return ch;
  return formatUnicodeEscape(code);
}

export function rtfText(text: string): string {
  let result = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    result += encodeRtfChar(code, text[i]);
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
  }
  return result;
}

export function formatRunPrefix(formatting: { bold: boolean; italic: boolean; underline: boolean }): string {
  let prefix = '{';
  if (formatting.bold) prefix += '\\b ';
  if (formatting.italic) prefix += '\\i ';
  if (formatting.underline) prefix += '\\ul ';
  return prefix;
}

export function renderNoteParagraphs(paragraphs: readonly NoteRun[][]): string {
  return paragraphs
    .map((pRuns) => pRuns.map((run) => formatRunPrefix(run.formatting) + rtfText(run.text) + '}').join(''))
    .join('\\par ');
}

export function formatNoteMarker(kind: 'footnote' | 'endnote', content: string): string {
  const destination = kind === 'endnote' ? '\\footnote\\ftnalt' : '\\footnote';
  return '{\\super\\chftn}{' + destination + ' {\\super\\chftn}' + content + '}';
}

function isSimpleTableCell(cell: IrTableCell, expectedIndex: number): boolean {
  if (cell.gridStart !== expectedIndex) return false;
  if (cell.gridSpan !== 1) return false;
  if (cell.horizontalMerge !== 'none') return false;
  if (cell.verticalMerge !== 'none') return false;
  return cell.nestedTables.length === 0;
}

function hasInvalidCellSourceMap(block: IrTableBlock): boolean {
  const sourceMap = block.table.cellSourceMap;
  if (!sourceMap) return false;
  return sourceMap.some((cell) => cell.mappingStatus !== 'mapped' || cell.noteReferences.length > 0);
}

function isSimpleTableGrid(block: IrTableBlock): boolean {
  const rows = block.table.rows;
  const width = rows[0]?.cells.length ?? 0;
  if (width === 0 || width > MAX_TABLE_COLUMNS) return false;
  return rows.every((row) => row.cells.length === width && row.cells.every(isSimpleTableCell));
}

function renderTableCellText(cell: IrTableCell): string {
  const paragraphs = cell.paragraphs;
  if (paragraphs?.length && paragraphs.map((p) => p.text).join('\n') === cell.text) {
    return paragraphs.map((p) => rtfText(p.text)).join('\\par ');
  }
  return rtfText(cell.text);
}

function appendTableRow(row: IrTableBlock['table']['rows'][number], width: number, buffer: RtfBuffer): void {
  buffer.append('\\trowd\\trgaph60 ');
  for (let col = 1; col <= width; col++) {
    buffer.append('\\cellx' + Math.floor((8400 * col) / width) + ' ');
  }
  for (const cell of row.cells) {
    buffer.append('\\pard\\intbl ' + renderTableCellText(cell) + '\\cell ');
  }
  buffer.append('\\row ');
}

export function renderTableBlock(
  block: IrTableBlock,
  position: number,
  buffer: RtfBuffer,
  review: (reason: string) => void,
): EditableFailure | null {
  if (hasInvalidCellSourceMap(block) || !isSimpleTableGrid(block)) {
    return { reason: 'complex-table', position };
  }
  review('editable-cell-text-only');
  const rows = block.table.rows;
  const width = rows[0].cells.length;
  for (const row of rows) {
    appendTableRow(row, width, buffer);
  }
  buffer.append('\\pard ');
  return null;
}
