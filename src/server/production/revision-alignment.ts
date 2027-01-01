import { createHash } from 'node:crypto';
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

export type ThreeWayBlockClassification =
  | 'unchanged'
  | 'word-only-edit'
  | 'layout-only-retouch'
  | 'dual-edited-conflict'
  | 'inserted'
  | 'deleted';

export type ThreeWayResolutionDecision = 'accept-word' | 'keep-layout' | 'hold';
export type ThreeWayConflictPolicy = 'hold-all-on-conflict' | 'apply-non-conflicting-only';
export type ThreeWayStructuralPolicy = 'hold-all-on-structural' | 'apply-in-place-and-hold-structural';

export interface ThreeWaySourceBlock {
  readonly sourceBlockId: string;
  readonly orderIndex: number;
  readonly kind: 'paragraph' | 'table' | 'unsupported';
  readonly text: string;
  readonly styleName?: string | null;
  readonly formattingSignature?: string;
  readonly plainEditable?: boolean;
  readonly unsupportedConstructs?: readonly string[];
}

export interface ThreeWayRetouchedParagraph {
  readonly paragraphIndex: number;
  readonly text: string;
  readonly paragraphStyleId?: string | null;
  readonly characterStyleId?: string | null;
  readonly styleName?: string | null;
  readonly fontName?: string | null;
  readonly pointSize?: number | null;
  readonly leading?: number | null;
  readonly tracking?: number | null;
  readonly hasInlineObjects?: boolean;
}

export interface ThreeWayMergeBlock {
  readonly sourceBlockId: string;
  readonly revisedSourceBlockId: string | null;
  readonly classification: ThreeWayBlockClassification;
  readonly originalIndex: number | null;
  readonly revisedIndex: number | null;
  readonly retouchedParagraphIndex: number | null;
  readonly wordTextChanged: boolean;
  readonly wordFormatChanged: boolean;
  readonly layoutTextChanged: boolean;
  readonly layoutStyleChanged: boolean;
  readonly eligibleForSelectiveUpdate: boolean;
  readonly requiresHumanResolution: boolean;
  readonly resolution: ThreeWayResolutionDecision | null;
  readonly safeInsertionEligible: boolean;
  readonly reason: string;
  readonly originalText?: string;
  readonly revisedText?: string;
  readonly retouchedText?: string;
}

export interface SelectiveStoryEdit {
  readonly sourceBlockId: string;
  readonly paragraphIndex: number;
  readonly expectedCurrentText: string;
  readonly replacementText: string;
  readonly styleName?: string;
}

export interface ThreeWayMergeCounts {
  readonly unchanged: number;
  readonly wordOnlyEdit: number;
  readonly layoutOnlyRetouch: number;
  readonly dualEditedConflict: number;
  readonly inserted: number;
  readonly deleted: number;
}

export interface ThreeWayMergeResult {
  readonly blocks: ThreeWayMergeBlock[];
  readonly counts: ThreeWayMergeCounts;
  readonly selectiveEdits: SelectiveStoryEdit[];
  readonly heldConflicts: ThreeWayMergeBlock[];
  readonly structuralChanges: ThreeWayMergeBlock[];
  readonly layoutInsertedParagraphIndices: number[];
  readonly canApplySelectiveRevision: boolean;
  readonly requiresStructuralRecomposition: boolean;
  readonly expectedParagraphCount: number;
  readonly mergeDigest: string;
}

export interface ThreeWayMergeInput {
  readonly original: readonly ThreeWaySourceBlock[];
  readonly revised: readonly ThreeWaySourceBlock[];
  readonly retouched: readonly ThreeWayRetouchedParagraph[];
  readonly baseline?: readonly ThreeWayRetouchedParagraph[];
  readonly expectedParagraphStyleIds?: Readonly<Record<string, string | null | undefined>>;
  readonly expectedStyleNames?: Readonly<Record<string, string | null | undefined>>;
  readonly resolutions?: Readonly<Record<string, ThreeWayResolutionDecision>>;
  readonly conflictPolicy?: ThreeWayConflictPolicy;
  readonly structuralPolicy?: ThreeWayStructuralPolicy;
  readonly includeExcerpts?: boolean;
  readonly preserveLayoutStyleOnWordEdit?: boolean;
}

const plainRange =
  /^<ParagraphStyleRange(?: AppliedParagraphStyle="[^"<>]*")?>\s*<CharacterStyleRange(?: AppliedCharacterStyle="[^"<>]*")?>\s*<Content>[^<]*<\/Content>\s*(?:<Br\s*\/>)?\s*<\/CharacterStyleRange>\s*<\/ParagraphStyleRange>$/u;

const DISALLOWED_CONTROL_CHARS = /[\u0000-\u001f\u2028\u2029]/u;
const STYLE_DIFF_KEYS = [
  'paragraphStyleId',
  'characterStyleId',
  'styleName',
  'fontName',
  'pointSize',
  'leading',
  'tracking',
] as const;

const sha256Hex = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const asIdmlText = (text: string) => text.replace(/\r\n?|\n/g, '\u2028');
const format = (p: Paragraph) => fingerprint([p.styleName, p.runs[0]?.formatting ?? null]);

function spacerOrigins(before: readonly Paragraph[], after: readonly Paragraph[], conflict: (i: number) => never) {
  const key = (rows: readonly Paragraph[], i: number) =>
    fingerprint([rows[i - 1]?.text ?? null, rows[i + 1]?.text ?? null, format(rows[i])]);
  const original = new Map<string, number>();
  before.forEach((p, i) => {
    if (p.text !== '') return;
    const id = key(before, i);
    if (original.has(id)) conflict(i);
    original.set(id, i);
  });
  const result = new Map<number, number>();
  after.forEach((p, i) => {
    if (p.text !== '') return;
    const donor = original.get(key(after, i));
    if (donor === undefined) return conflict(i);
    result.set(i, donor);
    original.delete(key(after, i));
  });
  if (original.size) conflict(-1);
  return result;
}

export function needsAlignment(before: readonly Paragraph[], after: readonly Paragraph[]) {
  if (before.length !== after.length) return true;
  const originals = new Set(before.map((p) => p.text));
  return after.some((p, i) => p.text !== before[i].text && originals.has(p.text));
}

function isEmptyParagraphValid(p: Paragraph): boolean {
  if (p.text !== '') return false;
  if (p.runs.length === 0) return true;
  return p.runs.length === 1 && p.runs[0].text === '';
}

function isSingleRunValid(p: Paragraph): boolean {
  return p.runs.length === 1 && p.runs[0].text === p.text;
}

function validateParagraphs(rows: readonly Paragraph[], conflict: (i: number) => never): void {
  const seen = new Set<string>();
  for (const [i, p] of rows.entries()) {
    if (isEmptyParagraphValid(p)) continue;
    if (!p.text || seen.has(p.text)) conflict(i);
    if (!isSingleRunValid(p) || DISALLOWED_CONTROL_CHARS.test(p.text)) conflict(i);
    seen.add(p.text);
  }
}

function validateSpanBoundary(params: {
  spans: readonly RegExpMatchArray[];
  breaks: readonly boolean[];
  xml: string;
  index: number;
  total: number;
  conflict: (i: number) => never;
}): void {
  const { spans, breaks, xml, index, total, conflict } = params;
  const span = spans[index];
  if (!plainRange.test(span[0])) conflict(index);
  if (index < total - 1 && !breaks[index]) conflict(index);
  if (index === 0) return;
  const prev = spans[index - 1];
  if (xml.slice(prev.index! + prev[0].length, span.index).trim()) conflict(index);
}

interface AlignedTemplateSummary {
  readonly firstIndex: number;
  readonly paragraphStyleId: string | null | undefined;
  readonly characterStyleId: string | null | undefined;
  mixed: boolean;
}

function recordTemplateDonor<T extends Observed>(
  templates: Map<string, AlignedTemplateSummary>,
  formatKey: string,
  index: number,
  observed: T,
): void {
  const existing = templates.get(formatKey);
  if (!existing) {
    templates.set(formatKey, {
      firstIndex: index,
      paragraphStyleId: observed.paragraphStyleId,
      characterStyleId: observed.characterStyleId,
      mixed: false,
    });
    return;
  }
  if (
    observed.paragraphStyleId !== existing.paragraphStyleId ||
    observed.characterStyleId !== existing.characterStyleId
  ) {
    existing.mixed = true;
  }
}

function selectAlignedDonor<T extends Observed>(params: {
  p: Paragraph;
  i: number;
  original: number | undefined;
  before: readonly Paragraph[];
  current: readonly T[];
  templates: ReadonlyMap<string, AlignedTemplateSummary>;
  record: (i: number, oldText: string, newText: string, from?: number) => void;
  conflict: (i: number) => never;
}): number {
  const { p, i, original, before, current, templates, record, conflict } = params;
  if (original !== undefined) {
    if (format(before[original]) !== format(p)) return conflict(i);
    if (original !== i) record(i, current[original].text, current[original].text, original);
    return original;
  }
  const summary = templates.get(format(p));
  if (!summary || summary.mixed) return conflict(i);
  record(i, '', p.text);
  return summary.firstIndex;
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
  if (!before.length || !after.length || before.length !== current.length || spans.length !== before.length) {
    conflict(-1);
  }
  validateParagraphs(before, conflict);
  validateParagraphs(after, conflict);
  const spacers = spacerOrigins(before, after, conflict);
  const index = new Map(before.map((p, i) => [p.text, i]));
  const retained = new Set(after.map((p) => p.text));
  const templates = new Map<string, AlignedTemplateSummary>();
  const breaks = spans.map((span) => /<Br\s*\/>/.test(span[0]));
  let reviewBytes = ctx.reviewBytes;

  const record = (i: number, oldText: string, newText: string, from?: number) => {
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
  };

  before.forEach((p, i) => {
    validateSpanBoundary({ spans, breaks, xml, index: i, total: before.length, conflict });
    if (!p.text) {
      if (current[i].text !== '') conflict(i);
      return;
    }
    const changed = current[i].text !== p.text;
    if (changed && (index.has(current[i].text) || retained.has(current[i].text))) conflict(i);
    if (!retained.has(p.text)) {
      if (changed) conflict(i);
      record(i, p.text, '');
      return;
    }
    recordTemplateDonor(templates, format(p), i, current[i]);
  });
  if (!templates.size) conflict(-1);

  const expected: T[] = [];
  let size = 0;
  const ranges = after.map((p, i) => {
    const original = p.text ? index.get(p.text) : spacers.get(i);
    const donor = selectAlignedDonor({ p, i, original, before, current, templates, record, conflict });
    if (original !== undefined && current[original].text !== p.text) preserved.push({ position, paragraph: i + 1 });
    const text = original === undefined ? p.text : current[donor].text;
    expected.push({ ...current[donor], text });
    let range = spans[donor][0];
    if (original === undefined) {
      range = range.replace(/<Content>[^<]*<\/Content>/, () => '<Content>' + escapeXmlText(text) + '</Content>');
    }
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

// ---------------------------------------------------------------------------
// Deterministic 3-Way Editorial Diff & Merge Engine (P38 / V12)
// ---------------------------------------------------------------------------

interface AnchorPair {
  readonly leftIndex: number;
  readonly rightIndex: number;
}

interface AlignedSourcePair {
  readonly originalIndex: number | null;
  readonly revisedIndex: number | null;
}

function uniqueStringPositions(keys: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  keys.forEach((key, idx) => map.set(key, map.has(key) ? -1 : idx));
  return map;
}

function findLisSlot(candidates: ReadonlyArray<{ rightIndex: number }>, tails: readonly number[], target: number): number {
  let lo = 0;
  let hi = tails.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candidates[tails[mid]].rightIndex < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function computeUniqueLisAnchors(leftKeys: readonly string[], rightKeys: readonly string[]): AnchorPair[] {
  const leftPos = uniqueStringPositions(leftKeys);
  const rightPos = uniqueStringPositions(rightKeys);
  const candidates: Array<{ leftIndex: number; rightIndex: number; prev: number }> = [];
  const tails: number[] = [];
  for (const [key, lIdx] of leftPos) {
    const rIdx = rightPos.get(key) ?? -1;
    if (lIdx < 0 || rIdx < 0) continue;
    const lo = findLisSlot(candidates, tails, rIdx);
    candidates.push({ leftIndex: lIdx, rightIndex: rIdx, prev: lo > 0 ? tails[lo - 1] : -1 });
    tails[lo] = candidates.length - 1;
  }
  const out: AnchorPair[] = [];
  for (let cur = tails.at(-1) ?? -1; cur >= 0; cur = candidates[cur].prev) {
    out.push({ leftIndex: candidates[cur].leftIndex, rightIndex: candidates[cur].rightIndex });
  }
  return out.reverse();
}

function hasSameBlockTextAt(
  orig: readonly ThreeWaySourceBlock[],
  rev: readonly ThreeWaySourceBlock[],
  l: number,
  r: number,
): boolean {
  return asIdmlText(orig[l].text) === asIdmlText(rev[r].text);
}

function countMatchingPrefix(
  orig: readonly ThreeWaySourceBlock[],
  rev: readonly ThreeWaySourceBlock[],
  span: { ls: number; le: number; rs: number; re: number },
): number {
  let matched = 0;
  while (span.ls + matched < span.le && span.rs + matched < span.re) {
    if (!hasSameBlockTextAt(orig, rev, span.ls + matched, span.rs + matched)) break;
    matched += 1;
  }
  return matched;
}

function countMatchingSuffix(
  orig: readonly ThreeWaySourceBlock[],
  rev: readonly ThreeWaySourceBlock[],
  span: { ls: number; le: number; rs: number; re: number },
): number {
  let matched = 0;
  while (span.le - 1 - matched >= span.ls && span.re - 1 - matched >= span.rs) {
    if (!hasSameBlockTextAt(orig, rev, span.le - 1 - matched, span.re - 1 - matched)) break;
    matched += 1;
  }
  return matched;
}

function appendAlignedGapPairs(
  out: AlignedSourcePair[],
  orig: readonly ThreeWaySourceBlock[],
  rev: readonly ThreeWaySourceBlock[],
  span: { ls: number; le: number; rs: number; re: number },
): void {
  const prefixCount = countMatchingPrefix(orig, rev, span);
  for (let k = 0; k < prefixCount; k++) out.push({ originalIndex: span.ls + k, revisedIndex: span.rs + k });
  const ls = span.ls + prefixCount;
  const rs = span.rs + prefixCount;
  const suffixCount = countMatchingSuffix(orig, rev, { ls, le: span.le, rs, re: span.re });
  const le = span.le - suffixCount;
  const re = span.re - suffixCount;
  const paired = Math.min(le - ls, re - rs);
  for (let k = 0; k < paired; k++) out.push({ originalIndex: ls + k, revisedIndex: rs + k });
  for (let k = paired; k < le - ls; k++) out.push({ originalIndex: ls + k, revisedIndex: null });
  for (let k = paired; k < re - rs; k++) out.push({ originalIndex: null, revisedIndex: rs + k });
  for (let k = 0; k < suffixCount; k++) out.push({ originalIndex: le + k, revisedIndex: re + k });
}

function alignOriginalAndRevised(
  original: readonly ThreeWaySourceBlock[],
  revised: readonly ThreeWaySourceBlock[],
): AlignedSourcePair[] {
  const anchors = computeUniqueLisAnchors(
    original.map((b) => sha256Hex([b.kind, asIdmlText(b.text)])),
    revised.map((b) => sha256Hex([b.kind, asIdmlText(b.text)])),
  );
  const out: AlignedSourcePair[] = [];
  let ls = 0;
  let rs = 0;
  for (const anchor of [...anchors, { leftIndex: original.length, rightIndex: revised.length }]) {
    appendAlignedGapPairs(out, original, revised, { ls, le: anchor.leftIndex, rs, re: anchor.rightIndex });
    if (anchor.leftIndex < original.length) out.push({ originalIndex: anchor.leftIndex, revisedIndex: anchor.rightIndex });
    ls = anchor.leftIndex + 1;
    rs = anchor.rightIndex + 1;
  }
  return out;
}

function alignOriginalAndRetouched(
  original: readonly ThreeWaySourceBlock[],
  retouched: readonly ThreeWayRetouchedParagraph[],
): { origToRetouched: Map<number, number>; layoutInsertedIndices: number[] } {
  const origToRetouched = new Map<number, number>();
  const layoutInsertedIndices: number[] = [];
  if (original.length === retouched.length) {
    original.forEach((_, i) => origToRetouched.set(i, i));
    return { origToRetouched, layoutInsertedIndices };
  }
  const anchors = computeUniqueLisAnchors(
    original.map((b) => sha256Hex(asIdmlText(b.text))),
    retouched.map((p) => sha256Hex(p.text)),
  );
  let ls = 0;
  let rs = 0;
  for (const anchor of [...anchors, { leftIndex: original.length, rightIndex: retouched.length }]) {
    const paired = Math.min(anchor.leftIndex - ls, anchor.rightIndex - rs);
    for (let k = 0; k < paired; k++) origToRetouched.set(ls + k, rs + k);
    for (let k = paired; k < anchor.rightIndex - rs; k++) layoutInsertedIndices.push(rs + k);
    if (anchor.leftIndex < original.length) origToRetouched.set(anchor.leftIndex, anchor.rightIndex);
    ls = anchor.leftIndex + 1;
    rs = anchor.rightIndex + 1;
  }
  return { origToRetouched, layoutInsertedIndices };
}

function hasExpectedMismatch(
  expected: Readonly<Record<string, string | null | undefined>> | undefined,
  key: string,
  actual: string | null | undefined,
): boolean {
  return Boolean(expected && Object.hasOwn(expected, key) && (actual ?? null) !== (expected[key] ?? null));
}

function indexBaselineByParagraphIndex(
  baseline: readonly ThreeWayRetouchedParagraph[] | undefined,
): Map<number, ThreeWayRetouchedParagraph> | undefined {
  if (!baseline || baseline.length === 0) return undefined;
  const byParagraphIndex = new Map<number, ThreeWayRetouchedParagraph>();
  for (const entry of baseline) {
    if (!byParagraphIndex.has(entry.paragraphIndex)) {
      byParagraphIndex.set(entry.paragraphIndex, entry);
    }
  }
  return byParagraphIndex;
}

function detectLayoutStyleRetouch(params: {
  input: ThreeWayMergeInput;
  baselineByParagraphIndex?: ReadonlyMap<number, ThreeWayRetouchedParagraph>;
  sourceBlockId: string;
  origOrderIndex: number;
  retouched: ThreeWayRetouchedParagraph | null;
}): boolean {
  const { input, baselineByParagraphIndex, sourceBlockId, origOrderIndex, retouched } = params;
  if (!retouched) return false;
  const baseMatch = baselineByParagraphIndex?.get(origOrderIndex) ?? input.baseline?.[origOrderIndex];
  if (baseMatch && STYLE_DIFF_KEYS.some((k) => (retouched[k] ?? null) !== (baseMatch[k] ?? null))) return true;
  if (hasExpectedMismatch(input.expectedParagraphStyleIds, sourceBlockId, retouched.paragraphStyleId)) return true;
  return hasExpectedMismatch(input.expectedStyleNames, sourceBlockId, retouched.styleName);
}

const isPlainTextBlock = (block: ThreeWaySourceBlock) =>
  block.kind === 'paragraph' && block.plainEditable !== false && !DISALLOWED_CONTROL_CHARS.test(block.text);

const excerptsFor = (include: boolean, orig?: string, rev?: string, ret?: string) =>
  include ? { ...(orig !== undefined ? { originalText: orig } : {}), ...(rev !== undefined ? { revisedText: rev } : {}), ...(ret !== undefined ? { retouchedText: ret } : {}) } : {};

function buildInsertedBlockEntry(rev: ThreeWaySourceBlock, retLen: number, include: boolean): ThreeWayMergeBlock {
  const safe = retLen > 0 && isPlainTextBlock(rev);
  return {
    sourceBlockId: `inserted:${rev.sourceBlockId}`,
    revisedSourceBlockId: rev.sourceBlockId,
    classification: 'inserted',
    originalIndex: null,
    revisedIndex: rev.orderIndex,
    retouchedParagraphIndex: null,
    wordTextChanged: true,
    wordFormatChanged: false,
    layoutTextChanged: false,
    layoutStyleChanged: false,
    eligibleForSelectiveUpdate: false,
    requiresHumanResolution: true,
    resolution: null,
    safeInsertionEligible: safe,
    reason: safe ? 'inserted-block-requires-bounded-insertion' : 'inserted-block-requires-review',
    ...excerptsFor(include, undefined, rev.text, undefined),
  };
}

function buildDeletedBlockEntry(params: {
  orig: ThreeWaySourceBlock;
  retouched: ThreeWayRetouchedParagraph | null;
  layoutTextChanged: boolean;
  layoutStyleChanged: boolean;
  resolution: ThreeWayResolutionDecision | null;
  includeExcerpts: boolean;
}): ThreeWayMergeBlock {
  const { orig, retouched, layoutTextChanged, layoutStyleChanged, resolution, includeExcerpts } = params;
  const layoutRetouched = layoutTextChanged || layoutStyleChanged;
  return {
    sourceBlockId: orig.sourceBlockId,
    revisedSourceBlockId: null,
    classification: layoutRetouched ? 'dual-edited-conflict' : 'deleted',
    originalIndex: orig.orderIndex,
    revisedIndex: null,
    retouchedParagraphIndex: retouched?.paragraphIndex ?? null,
    wordTextChanged: true,
    wordFormatChanged: false,
    layoutTextChanged,
    layoutStyleChanged,
    eligibleForSelectiveUpdate: false,
    requiresHumanResolution: resolution !== 'keep-layout',
    resolution,
    safeInsertionEligible: false,
    reason: layoutRetouched ? 'deleted-in-word-but-retouched-in-layout' : 'deleted-block-requires-bounded-removal-or-review',
    ...excerptsFor(includeExcerpts, orig.text, undefined, retouched?.text),
  };
}

type PairedBaseFields = Omit<
  ThreeWayMergeBlock,
  'classification' | 'eligibleForSelectiveUpdate' | 'requiresHumanResolution' | 'resolution' | 'reason'
>;

function isEligibleSelectiveUpdate(
  orig: ThreeWaySourceBlock,
  rev: ThreeWaySourceBlock,
  retouched: ThreeWayRetouchedParagraph | null,
  wordFormatChanged: boolean,
): boolean {
  if (!retouched || retouched.hasInlineObjects || wordFormatChanged) return false;
  return isPlainTextBlock(orig) && isPlainTextBlock(rev);
}

function buildEditPayload(
  orig: ThreeWaySourceBlock,
  rev: ThreeWaySourceBlock,
  retouched: ThreeWayRetouchedParagraph,
  preserveLayoutStyle: boolean,
): SelectiveStoryEdit {
  return {
    sourceBlockId: orig.sourceBlockId,
    paragraphIndex: retouched.paragraphIndex,
    expectedCurrentText: retouched.text,
    replacementText: asIdmlText(rev.text),
    ...(!preserveLayoutStyle && rev.styleName ? { styleName: rev.styleName } : {}),
  };
}

function buildUnchangedOrLayoutRetouch(base: PairedBaseFields): { entry: ThreeWayMergeBlock } {
  if (!base.layoutTextChanged && !base.layoutStyleChanged) {
    return {
      entry: {
        ...base,
        classification: 'unchanged',
        eligibleForSelectiveUpdate: false,
        requiresHumanResolution: false,
        resolution: null,
        reason: 'unchanged',
      },
    };
  }
  let reason = 'preserve-layout-text-retouch';
  if (base.layoutTextChanged && base.layoutStyleChanged) reason = 'preserve-layout-text-and-style-retouch';
  else if (base.layoutStyleChanged) reason = 'preserve-layout-style-retouch';
  return {
    entry: {
      ...base,
      classification: 'layout-only-retouch',
      eligibleForSelectiveUpdate: false,
      requiresHumanResolution: false,
      resolution: null,
      reason,
    },
  };
}

function buildWordOnlyMergeEntry(params: {
  base: PairedBaseFields;
  orig: ThreeWaySourceBlock;
  rev: ThreeWaySourceBlock;
  retouched: ThreeWayRetouchedParagraph | null;
  preserveLayoutStyle: boolean;
}): { entry: ThreeWayMergeBlock; edit?: SelectiveStoryEdit } {
  const { base, orig, rev, retouched, preserveLayoutStyle } = params;
  const eligible = base.wordTextChanged && isEligibleSelectiveUpdate(orig, rev, retouched, base.wordFormatChanged);
  return {
    entry: {
      ...base,
      classification: 'word-only-edit',
      eligibleForSelectiveUpdate: eligible,
      requiresHumanResolution: !eligible,
      resolution: null,
      reason: eligible ? 'eligible-word-only-update' : 'word-formatting-or-complex-block-requires-review',
    },
    ...(eligible && retouched ? { edit: buildEditPayload(orig, rev, retouched, preserveLayoutStyle) } : {}),
  };
}

function resolveConflictReason(resolution: ThreeWayResolutionDecision | null, canApply: boolean): string {
  if (resolution === 'accept-word') {
    return canApply ? 'conflict-resolved-accept-word' : 'conflict-accept-word-blocked-by-complex-block';
  }
  return resolution === 'keep-layout' ? 'conflict-resolved-keep-layout' : 'dual-edited-conflict-held-for-editor';
}

function buildDualConflictMergeEntry(params: {
  base: PairedBaseFields;
  orig: ThreeWaySourceBlock;
  rev: ThreeWaySourceBlock;
  retouched: ThreeWayRetouchedParagraph | null;
  resolution: ThreeWayResolutionDecision | null;
  preserveLayoutStyle: boolean;
}): { entry: ThreeWayMergeBlock; edit?: SelectiveStoryEdit } {
  const { base, orig, rev, retouched, resolution, preserveLayoutStyle } = params;
  const canApply = resolution === 'accept-word' && isEligibleSelectiveUpdate(orig, rev, retouched, base.wordFormatChanged);
  const resolved = resolution === 'keep-layout' || canApply;
  return {
    entry: {
      ...base,
      classification: 'dual-edited-conflict',
      eligibleForSelectiveUpdate: canApply,
      requiresHumanResolution: !resolved,
      resolution,
      reason: resolveConflictReason(resolution, canApply),
    },
    ...(canApply && retouched ? { edit: buildEditPayload(orig, rev, retouched, preserveLayoutStyle) } : {}),
  };
}

const BENIGN_WORD_CONSTRUCT_RE =
  /^(?:rendered-page-break-hint|unhandled-word-element:w:(?:bookmarkStart|bookmarkEnd|proofErr))$/;

function formattingConstructKey(block: ThreeWaySourceBlock): string {
  const relevant = (block.unsupportedConstructs ?? []).filter((c) => !BENIGN_WORD_CONSTRUCT_RE.test(c));
  return JSON.stringify(relevant);
}

function buildPairedBaseFields(params: {
  orig: ThreeWaySourceBlock;
  rev: ThreeWaySourceBlock;
  retouched: ThreeWayRetouchedParagraph | null;
  layoutStyleChanged: boolean;
  includeExcerpts: boolean;
}): PairedBaseFields {
  const { orig, rev, retouched, layoutStyleChanged, includeExcerpts } = params;
  const wordTextChanged = asIdmlText(orig.text) !== asIdmlText(rev.text);
  const sameSig = (orig.formattingSignature ?? '') === (rev.formattingSignature ?? '');
  const sameStyle = (orig.styleName ?? null) === (rev.styleName ?? null);
  const sameConstructs = formattingConstructKey(orig) === formattingConstructKey(rev);
  return {
    sourceBlockId: orig.sourceBlockId,
    revisedSourceBlockId: rev.sourceBlockId,
    originalIndex: orig.orderIndex,
    revisedIndex: rev.orderIndex,
    retouchedParagraphIndex: retouched?.paragraphIndex ?? null,
    wordTextChanged,
    wordFormatChanged: !sameSig || !sameStyle || !sameConstructs,
    layoutTextChanged: retouched === null || retouched.text !== asIdmlText(orig.text),
    layoutStyleChanged,
    safeInsertionEligible: false,
    ...excerptsFor(includeExcerpts, orig.text, rev.text, retouched?.text),
  };
}

function buildPairedMergeEntry(params: {
  orig: ThreeWaySourceBlock;
  rev: ThreeWaySourceBlock;
  retouched: ThreeWayRetouchedParagraph | null;
  layoutStyleChanged: boolean;
  resolution: ThreeWayResolutionDecision | null;
  includeExcerpts: boolean;
  preserveLayoutStyle: boolean;
}): { entry: ThreeWayMergeBlock; edit?: SelectiveStoryEdit } {
  const base = buildPairedBaseFields(params);
  const wordEdited = base.wordTextChanged || base.wordFormatChanged;
  const layoutRetouched = base.layoutTextChanged || base.layoutStyleChanged;
  if (!wordEdited) return buildUnchangedOrLayoutRetouch(base);
  if (!layoutRetouched) {
    return buildWordOnlyMergeEntry({
      base,
      orig: params.orig,
      rev: params.rev,
      retouched: params.retouched,
      preserveLayoutStyle: params.preserveLayoutStyle,
    });
  }
  return buildDualConflictMergeEntry({
    base,
    orig: params.orig,
    rev: params.rev,
    retouched: params.retouched,
    resolution: params.resolution,
    preserveLayoutStyle: params.preserveLayoutStyle,
  });
}

function classifySinglePair(params: {
  pair: AlignedSourcePair;
  input: ThreeWayMergeInput;
  origToRetouched: ReadonlyMap<number, number>;
  baselineByParagraphIndex?: ReadonlyMap<number, ThreeWayRetouchedParagraph>;
}): { entry: ThreeWayMergeBlock; edit?: SelectiveStoryEdit } {
  const { pair, input, origToRetouched, baselineByParagraphIndex } = params;
  const includeExcerpts = input.includeExcerpts ?? false;
  const preserveLayoutStyle = input.preserveLayoutStyleOnWordEdit ?? true;
  if (pair.originalIndex === null) {
    return { entry: buildInsertedBlockEntry(input.revised[pair.revisedIndex!], input.retouched.length, includeExcerpts) };
  }
  const orig = input.original[pair.originalIndex];
  const retIdx = origToRetouched.get(orig.orderIndex);
  const retouched = retIdx !== undefined ? (input.retouched[retIdx] ?? null) : null;
  const layoutStyleChanged = detectLayoutStyleRetouch({
    input,
    baselineByParagraphIndex,
    sourceBlockId: orig.sourceBlockId,
    origOrderIndex: orig.orderIndex,
    retouched,
  });
  const resolution = input.resolutions?.[orig.sourceBlockId] ?? null;
  if (pair.revisedIndex === null) {
    const layoutTextChanged = retouched === null || retouched.text !== asIdmlText(orig.text);
    return { entry: buildDeletedBlockEntry({ orig, retouched, layoutTextChanged, layoutStyleChanged, resolution, includeExcerpts }) };
  }
  return buildPairedMergeEntry({
    orig,
    rev: input.revised[pair.revisedIndex],
    retouched,
    layoutStyleChanged,
    resolution,
    includeExcerpts,
    preserveLayoutStyle,
  });
}

const CLASSIFICATION_COUNT_KEY: Record<ThreeWayBlockClassification, keyof ThreeWayMergeCounts> = {
  unchanged: 'unchanged',
  'word-only-edit': 'wordOnlyEdit',
  'layout-only-retouch': 'layoutOnlyRetouch',
  'dual-edited-conflict': 'dualEditedConflict',
  inserted: 'inserted',
  deleted: 'deleted',
};

function summarizeThreeWayCounts(blocks: readonly ThreeWayMergeBlock[]): ThreeWayMergeCounts {
  const counts = {
    unchanged: 0,
    wordOnlyEdit: 0,
    layoutOnlyRetouch: 0,
    dualEditedConflict: 0,
    inserted: 0,
    deleted: 0,
  };
  for (const block of blocks) {
    counts[CLASSIFICATION_COUNT_KEY[block.classification]] += 1;
  }
  return counts;
}

export function computeThreeWayEditorialMerge(input: ThreeWayMergeInput): ThreeWayMergeResult {
  const conflictPolicy = input.conflictPolicy ?? 'hold-all-on-conflict';
  const structuralPolicy = input.structuralPolicy ?? 'hold-all-on-structural';
  const alignedPairs = alignOriginalAndRevised(input.original, input.revised);
  const { origToRetouched, layoutInsertedIndices } = alignOriginalAndRetouched(input.original, input.retouched);

  const baselineByParagraphIndex = indexBaselineByParagraphIndex(input.baseline);

  const blocks: ThreeWayMergeBlock[] = [];
  const selectiveEdits: SelectiveStoryEdit[] = [];
  for (const pair of alignedPairs) {
    const classified = classifySinglePair({
      pair,
      input,
      origToRetouched,
      baselineByParagraphIndex,
    });
    blocks.push(classified.entry);
    if (classified.edit) selectiveEdits.push(classified.edit);
  }

  const counts = summarizeThreeWayCounts(blocks);
  const heldConflicts = blocks.filter((b) => b.classification === 'dual-edited-conflict' && b.requiresHumanResolution);
  // A Word deletion can also be a dual edit when the layout was retouched.
  // Resolving its text conflict does not authorize a structural operation.
  const structuralChanges = blocks.filter((b) => b.originalIndex === null || b.revisedIndex === null);
  const hasConflictBlock = conflictPolicy === 'hold-all-on-conflict' && heldConflicts.length > 0;
  const hasStructuralBlock = structuralPolicy === 'hold-all-on-structural' && structuralChanges.length > 0;
  const hasComplexWordEdit = blocks.some((b) => b.classification === 'word-only-edit' && b.requiresHumanResolution);

  return {
    blocks,
    counts,
    selectiveEdits,
    heldConflicts,
    structuralChanges,
    layoutInsertedParagraphIndices: layoutInsertedIndices,
    canApplySelectiveRevision: selectiveEdits.length > 0 && !hasConflictBlock && !hasStructuralBlock && !hasComplexWordEdit,
    requiresStructuralRecomposition: structuralChanges.length > 0,
    expectedParagraphCount: input.retouched.length,
    mergeDigest: sha256Hex({ counts, selectiveEdits, heldConflicts, structuralChanges, layoutInsertedIndices }),
  };
}
