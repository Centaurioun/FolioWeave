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
  const lines = pages[pageIndex]!.split(/\r?\n/);
  const candidates: [number, number][] = [];
  for (let start = 0; start < lines.length; start++) {
    const head = words(lines[start]!);
    if (!head || !expected.startsWith(head)) continue;
    let found = head;
    let end = start;
    while (found.length < expected.length && end + 1 < lines.length) {
      const part = words(lines[++end]!);
      if (part) found += ' ' + part;
    }
    if (found === expected) candidates.push([start, end]);
    if (candidates.length > 1) mismatch();
  }
  if (!candidates.length) mismatch();
  const [start, end] = candidates[0]!;
  const result = [...pages];
  result[pageIndex] = lines.fill('', start, end + 1).join('\n');
  return result;
}
