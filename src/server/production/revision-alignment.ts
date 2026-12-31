import { fingerprint } from '../agent-proposal-store.ts';
import {
  escapeXmlText,
  throwRevisionConflict,
  type RetouchEditRecord,
  type RetouchPreservedRecord,
} from './neon106/retouched-layout-helpers.ts';

type Paragraph = {
  text: string;
  styleName?: string | null;
  runs: readonly { text: string; formatting: unknown }[];
};
type Observed = { text: string; paragraphStyleId?: string | null; characterStyleId?: string | null };

// Reorder only whole, unambiguous paragraphs. Never clone IDs, inline objects or other XML payloads.
const plainRange =
  /^<ParagraphStyleRange(?: AppliedParagraphStyle="[^"<>]*")?>\s*<CharacterStyleRange(?: AppliedCharacterStyle="[^"<>]*")?>\s*<Content>[^<]*<\/Content>\s*(?:<Br\s*\/>)?\s*<\/CharacterStyleRange>\s*<\/ParagraphStyleRange>$/u;
function format(p: Paragraph) {
  return fingerprint([p.styleName, p.runs[0]?.formatting ?? null]);
}

// Only move an empty line together with both unchanged neighbours. Never
// borrow its XML as a template or infer whether a stanza break was deleted.
function spacerOrigins(before: readonly Paragraph[], after: readonly Paragraph[], conflict: (i:number)=>never) {
  const key = (rows: readonly Paragraph[], i:number) =>
    fingerprint([rows[i-1]?.text ?? null, rows[i+1]?.text ?? null, format(rows[i])]);
  const original = new Map<string,number>();
  before.forEach((p,i)=>{
    if (p.text !== '') return;
    const id = key(before,i);
    if (original.has(id)) conflict(i);
    original.set(id,i);
  });
  const result = new Map<number,number>();
  after.forEach((p,i)=>{
    if (p.text !== '') return;
    const id = key(after,i);
    const donor = original.get(id);
    if (donor === undefined) return conflict(i);
    result.set(i,donor);
    original.delete(id);
  });
  if (original.size) conflict(-1);
  return result;
}

export function needsAlignment(before: readonly Paragraph[], after: readonly Paragraph[]) {
  if (before.length !== after.length) return true;
  const originals = new Set(before.map((p) => p.text));
  return after.some((p, i) => p.text !== before[i].text && originals.has(p.text));
}

export function alignStory<T extends Observed>(ctx: {
  before: readonly Paragraph[];
  after: readonly Paragraph[];
  current: T[];
  spans: RegExpMatchArray[];
  xml: string;
  position: number;
  localReview: boolean;
  edits: RetouchEditRecord[];
  preserved: RetouchPreservedRecord[];
  reviewBytes: number;
}) {
  const { before, after, current, spans, xml, position, localReview, edits, preserved } = ctx;
  const conflict = (index: number): never => throwRevisionConflict(position, index + 1);
  if (!before.length || !after.length) conflict(-1);
  if (before.length !== current.length || spans.length !== before.length) conflict(-1);
  validateParagraphs(before, conflict);
  validateParagraphs(after, conflict);
  const spacers = spacerOrigins(before,after,conflict);
  const index = new Map(before.map((p, i) => [p.text, i]));
  const retained = new Set(after.map((p) => p.text));
  const templates = new Map<string, number[]>();
  const breaks = spans.map((span) => /<Br\s*\/>/.test(span[0]));
  let reviewBytes = ctx.reviewBytes;
  function record(i: number, oldText: string, newText: string, from?: number) {
    reviewBytes += Buffer.byteLength(oldText) + Buffer.byteLength(newText);
    if (reviewBytes > 2 * 1024 * 1024 || edits.length >= 500) conflict(i);
    edits.push({
      position,
      paragraph: i + 1,
      before: Array.from(oldText).length,
      after: Array.from(newText).length,
      ...(from === undefined ? {} : { fromParagraph: from + 1 }),
      ...(localReview ? { previousText: oldText, revisedText: newText } : {}),
    });
  }
  function validateSpan(i: number) {
    const span = spans[i];
    if (!plainRange.test(span[0])) conflict(i);
    if (i < before.length - 1 && !breaks[i]) conflict(i);
    if (i && xml.slice(spans[i - 1].index! + spans[i - 1][0].length, span.index).trim()) conflict(i);
  }
  function inspectOriginal(p: Paragraph, i: number) {
    validateSpan(i);
    if (!p.text) {
      if (current[i].text !== '') conflict(i);
      return;
    }
    const changed = current[i].text !== p.text;
    const ambiguous = index.has(current[i].text) || retained.has(current[i].text);
    if (changed && ambiguous) conflict(i);
    if (!retained.has(p.text)) {
      if (current[i].text !== p.text) conflict(i);
      record(i, p.text, '');
      return;
    }
    const key = format(p);
    const group = templates.get(key) ?? [];
    group.push(i);
    templates.set(key, group);
  }
  before.forEach(inspectOriginal);
  if (!templates.size) conflict(-1);
  const expected: T[] = [];
  let size = 0;
  function selectDonor(p: Paragraph, i: number, original: number | undefined): number {
    if (original !== undefined) {
      const donor = original;
      if (format(before[donor]) !== format(p)) return conflict(i);
      if (current[donor].text !== p.text) preserved.push({ position, paragraph: i + 1 });
      if (donor !== i) record(i, current[donor].text, current[donor].text, donor);
      return donor;
    }
    return insertFromTemplate(p, i);
  }
  function insertFromTemplate(p: Paragraph, i: number) {
    const candidates = templates.get(format(p));
    if (!candidates?.length) return conflict(i);
    const donor = candidates[0];
    const first = current[donor];
    const mixed = candidates.some(
      (j) =>
        current[j].paragraphStyleId !== first.paragraphStyleId ||
        current[j].characterStyleId !== first.characterStyleId,
    );
    if (mixed) return conflict(i);
    record(i, '', p.text);
    return donor;
  }
  const ranges = after.map((p, i) => {
    const original = p.text ? index.get(p.text) : spacers.get(i);
    const donor = selectDonor(p, i, original);
    const text = original === undefined ? p.text : current[donor].text;
    expected.push({ ...current[donor], text });
    let range = spans[donor][0];
    if (original === undefined)
      range = range.replace(
        /<Content>[^<]*<\/Content>/,
        () => '<Content>' + escapeXmlText(text) + '</Content>',
      );
    const needsBreak = i < after.length - 1 || breaks[breaks.length - 1];
    if (!needsBreak) range = range.replace(/<Br\s*\/>/, '');
    else if (!breaks[donor]) range = range.replace('</Content>', '</Content><Br/>');
    size += Buffer.byteLength(range);
    if (size > 16 * 1024 * 1024) conflict(i);
    return range;
  });
  const last = spans[spans.length - 1];
  const result = xml.slice(0, spans[0].index) + ranges.join('') + xml.slice(last.index! + last[0].length);
  if (Buffer.byteLength(result) > 16 * 1024 * 1024) conflict(-1);
  return { xml: result, expected, reviewBytes };
}

function validateParagraphs(rows: readonly Paragraph[], conflict: (i: number) => never) {
  const seen = new Set<string>();
  for (const [i, p] of rows.entries()) {
    if (p.text === '' && (p.runs.length === 0 || (p.runs.length === 1 && p.runs[0].text === ''))) continue;
    if (!p.text || seen.has(p.text)) conflict(i);
    if (p.runs.length !== 1 || p.runs[0].text !== p.text) conflict(i);
    if (/[\u0000-\u001f\u2028\u2029]/u.test(p.text)) conflict(i);
    seen.add(p.text);
  }
}
