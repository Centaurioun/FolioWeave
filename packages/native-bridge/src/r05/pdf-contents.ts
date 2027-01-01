import { PdfProofExportError } from './contracts.ts';

export type ReopenedContents = { readonly pageIndex: number; readonly rows: readonly string[] };

function mismatch(): never {
  throw new PdfProofExportError('PDF_TEXT_COVERAGE_FAILED', 'The proof does not contain one matching contents block on its measured page.');
}

function words(text: string) {
  return text.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

// The host has just re-read the dedicated contents frame on the reopened
// derivative. Claim only this exact sequence, once, on that physical page.
// A repeated heading must not supply a missing article or a missing text box.
export function separateContentsRows(pages: readonly string[], contents?: ReopenedContents): readonly string[] {
  if (!contents) return pages;
  const { rows, pageIndex } = contents;
  if (!Number.isSafeInteger(pageIndex) || !pages[pageIndex] || !rows.length || rows.length > 500) mismatch();
  if (rows.some(row => !/^[^\t\r\n]+\t[^\t\r\n]+$/u.test(row))) mismatch();
  const expected = words(rows.join(' '));
  if (!expected) mismatch();
  const lines = pages[pageIndex]!.split(/\r?\n/);
  const tokens = lines.map((line, index) => ({ text: words(line), index })).filter(t => t.text);
  // Require both edges to coincide with a whole line, even if Poppler
  // placed the folio on its own line. Keep indices for the original page.
  let cursor = 0;
  const starts = new Map<number, number>();
  const ends = new Map<number, number>();
  for (const token of tokens) {
    starts.set(cursor, token.index);
    cursor += token.text.length;
    ends.set(cursor, token.index);
    cursor++;
  }
  const stream = tokens.map(token => token.text).join(' ');
  let start = -1, end = -1;
  for (let i = stream.indexOf(expected); i >= 0; i = stream.indexOf(expected, i + 1)) {
    const first = starts.get(i);
    const last = ends.get(i + expected.length);
    if (first === undefined || last === undefined) continue;
    if (start >= 0) mismatch();
    start = first;
    end = last;
  }
  if (start < 0) mismatch();
  const result = [...pages];
  result[pageIndex] = lines.fill('', start, end + 1).join('\n');
  return result;
}
