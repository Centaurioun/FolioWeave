import { formatNoteMarker, formatRunPrefix, rtfText, type RtfBuffer } from './rtf-render.ts';
import type {
  EditableFailure,
  IrDocument,
  IrNoteDefinition,
  IrNoteReference,
  IrParagraphBlock,
  IrParagraphNoteRef,
  NoteSource,
  RenderedNoteRef,
} from './types.ts';

const LOW_SURROGATE = /[\uDC00-\uDFFF]/;

export interface NoteTrackingState {
  notes: ReadonlyMap<string, IrNoteDefinition>;
  sources: ReadonlyMap<string, NoteSource>;
  used: Set<string>;
  checkedNotes: Set<string>;
  renderedRefs: Map<string, RenderedNoteRef>;
  reviewNoteRuns: (source: NoteSource, text: string) => string | null;
}

function isOwnedBySingleBlock(blockIds: readonly string[], blockId: string): boolean {
  return blockIds.length === 1 && blockIds[0] === blockId;
}

function isNoteAnchorOffsetValid(blockText: string, ref: IrParagraphNoteRef): boolean {
  if (!Number.isInteger(ref.anchorUtf16)) return false;
  if (ref.anchorUtf16 < 0 || ref.anchorUtf16 > blockText.length) return false;
  if (ref.anchorCodePoint === null || !Number.isInteger(ref.anchorCodePoint)) return false;
  if (ref.anchorCodePoint < 0) return false;
  if (LOW_SURROGATE.test(blockText.charAt(ref.anchorUtf16))) return false;
  return Array.from(blockText.slice(0, ref.anchorUtf16)).length === ref.anchorCodePoint;
}

function isLinkedNoteTargetValid(
  blockId: string,
  ref: IrParagraphNoteRef,
  note: IrNoteDefinition | undefined,
  used: ReadonlySet<string>,
): boolean {
  if (ref.kind !== 'footnote' && ref.kind !== 'endnote') return false;
  if (!ref.noteId || !note) return false;
  if (note.resolution !== 'linked') return false;
  if (!isOwnedBySingleBlock(note.referencedByBlockIds, blockId)) return false;
  if (ref.tableCoordinates != null) return false;
  return !used.has(ref.kind + '/' + ref.noteId);
}

function resolveNoteMarker(
  block: IrParagraphBlock,
  ref: IrParagraphNoteRef,
  position: number,
  state: NoteTrackingState,
): { marker: string } | EditableFailure {
  const key = ref.kind + '/' + ref.noteId;
  const note = state.notes.get(key);
  if (!isLinkedNoteTargetValid(block.id, ref, note, state.used)) {
    return { reason: 'ambiguous-note-anchor', position };
  }
  if (!isNoteAnchorOffsetValid(block.text, ref)) {
    return { reason: 'ambiguous-note-anchor', position };
  }
  state.used.add(key);
  const source = state.sources.get(key);
  if (!source || !isOwnedBySingleBlock(source.referencedBy, block.id)) {
    return { reason: 'review-notes', position };
  }
  const content = state.reviewNoteRuns(source, note!.text);
  if (content === null) return { reason: 'review-notes', position };
  state.checkedNotes.add(key);
  state.renderedRefs.set(key, {
    blockId: block.id,
    blockOrder: block.sourceOrder,
    anchorUtf16: ref.anchorUtf16,
    anchorCodePoint: ref.anchorCodePoint!,
  });
  return { marker: formatNoteMarker(ref.kind, content) };
}

export function collectParagraphNoteAnchors(
  block: IrParagraphBlock,
  position: number,
  state: NoteTrackingState,
  buffer: RtfBuffer,
  review: (reason: string) => void,
): { anchors: Map<number, string[]> } | EditableFailure {
  const anchors = new Map<number, string[]>();
  let pendingNoteBytes = 0;

  for (const ref of block.noteReferences) {
    const resolved = resolveNoteMarker(block, ref, position, state);
    if ('reason' in resolved) return resolved;
    pendingNoteBytes += resolved.marker.length;
    buffer.checkBudget(pendingNoteBytes);
    const existing = anchors.get(ref.anchorUtf16) ?? [];
    anchors.set(ref.anchorUtf16, [...existing, resolved.marker]);
    review('check-note-numbering-and-format');
  }

  return { anchors };
}

function isBodyRunOffsetValid(
  run: IrParagraphBlock['runs'][number],
  expectedIndex: number,
  at: number,
  cp: number,
  runCpLen: number,
): boolean {
  if (run.sourceOrder !== expectedIndex) return false;
  if (run.startUtf16 !== at || run.endUtf16 !== at + run.text.length) return false;
  return run.startCodePoint === cp && run.endCodePoint === cp + runCpLen;
}

function appendRunWithAnchors(
  blockText: string,
  startAt: number,
  endUtf16: number,
  anchors: ReadonlyMap<number, string[]>,
  buffer: RtfBuffer,
): number {
  let start = startAt;
  let at = startAt;
  for (; at < endUtf16; at++) {
    const markers = anchors.get(at);
    if (markers) {
      buffer.append(rtfText(blockText.slice(start, at)) + markers.join(''));
      start = at;
    }
  }
  buffer.append(rtfText(blockText.slice(start, at)) + '}');
  return at;
}

function hasConsistentParagraphTotals(block: IrParagraphBlock, at: number, cp: number): boolean {
  if (at !== block.text.length) return false;
  if (cp !== block.codePointCount) return false;
  return cp === Array.from(block.text).length;
}

export function renderParagraphRuns(
  block: IrParagraphBlock,
  position: number,
  anchors: ReadonlyMap<number, string[]>,
  buffer: RtfBuffer,
): EditableFailure | null {
  buffer.append('\\pard ');
  let at = 0;
  let cp = 0;

  for (let runIndex = 0; runIndex < block.runs.length; runIndex++) {
    const run = block.runs[runIndex];
    buffer.append(formatRunPrefix(run.formatting));
    const runCpLen = Array.from(run.text).length;
    if (!isBodyRunOffsetValid(run, runIndex, at, cp, runCpLen)) {
      return { reason: 'run-offset', position };
    }
    cp += runCpLen;
    at = appendRunWithAnchors(block.text, at, run.endUtf16, anchors, buffer);
  }

  if (!hasConsistentParagraphTotals(block, at, cp)) {
    return { reason: 'run-offset', position };
  }
  buffer.append((anchors.get(at) ?? []).join('') + '\\par ');
  return null;
}

function matchesReferenceSourceLocation(
  source: IrNoteReference['source'],
  rendered: RenderedNoteRef,
): boolean {
  if (!source.anchorValid || source.tableCoordinates !== null) return false;
  if (source.blockId !== rendered.blockId || source.blockOrder !== rendered.blockOrder) return false;
  return source.anchorUtf16 === rendered.anchorUtf16 && source.anchorCodePoint === rendered.anchorCodePoint;
}

function matchesRenderedReference(
  ref: IrNoteReference,
  rendered: RenderedNoteRef | undefined,
  note: IrNoteDefinition | undefined,
): boolean {
  if (!rendered || !note) return false;
  if (ref.resolution !== 'resolved' || ref.noteText !== note.text) return false;
  return matchesReferenceSourceLocation(ref.source, rendered);
}

function areAllIrReferencesReconciled(
  irNotes: IrDocument['notes'],
  state: NoteTrackingState,
): boolean {
  if (irNotes.references.length !== state.used.size) return false;
  const seenIrRefs = new Set<string>();
  for (const ref of irNotes.references) {
    const key = ref.kind + '/' + ref.noteId;
    if (seenIrRefs.has(key)) return false;
    seenIrRefs.add(key);
    if (!matchesRenderedReference(ref, state.renderedRefs.get(key), state.notes.get(key))) {
      return false;
    }
  }
  return seenIrRefs.size === state.used.size;
}

export function reconcileFinalNotes(
  irNotes: IrDocument['notes'],
  state: NoteTrackingState,
): boolean {
  if (irNotes.unlinkedNotes.length > 0) return false;
  if (state.used.size !== irNotes.definitions.length) return false;
  if (!areAllIrReferencesReconciled(irNotes, state)) return false;
  return !irNotes.issues.some(
    (issue) => issue.code !== 'unsupported-note-content' || !state.checkedNotes.has(issue.kind + '/' + issue.noteId),
  );
}
