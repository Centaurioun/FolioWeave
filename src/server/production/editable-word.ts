import { reconcileEditableRtf } from './w01-note-review/rtf-readback.ts';
import { isEligibleNoteSource, reconstructNoteParagraphs } from './w01-note-review/note-provenance.ts';
import {
  collectParagraphNoteAnchors,
  reconcileFinalNotes,
  renderParagraphRuns,
  type NoteTrackingState,
} from './w01-note-review/note-reconciliation.ts';
import {
  createRtfBuffer,
  renderNoteParagraphs,
  renderTableBlock,
  rtfHeader,
  rtfText,
  type RtfBuffer,
} from './w01-note-review/rtf-render.ts';
import type {
  EditableFailure,
  EditableIssue,
  EditableResult,
  IrBlock,
  IrParagraphBlock,
  NoteSource,
  WordReviewMaterial,
} from './w01-note-review/types.ts';

export { rtfHeader, rtfText };

// Review drafts only. Never convert an unsupported production note to an approved one.
export function reviewedNoteRuns(source: NoteSource, text: string): string | null {
  if (!isEligibleNoteSource(source, text)) return null;
  const paragraphs = reconstructNoteParagraphs(source, text);
  if (!paragraphs) return null;
  return renderNoteParagraphs(paragraphs);
}

function isEditableParagraphBlock(block: IrBlock): block is IrParagraphBlock {
  if (block.kind !== 'paragraph') return false;
  if (block.revisions.length > 0) return false;
  if (block.runs.some((run) => Boolean(run.revision))) return false;
  return block.runs.map((run) => run.text).join('') === block.text;
}

function renderParagraphBlock(
  block: IrParagraphBlock,
  position: number,
  state: NoteTrackingState,
  buffer: RtfBuffer,
  review: (reason: string) => void,
): EditableFailure | null {
  if (block.hyperlinks.length > 0 || block.fieldReferences.length > 0) {
    review('display-text-only-inert-links-and-fields');
  }
  if (block.media.length > 0) review('place-media-separately');
  const collected = collectParagraphNoteAnchors(block, position, state, buffer, review);
  if ('reason' in collected) return collected;
  return renderParagraphRuns(block, position, collected.anchors, buffer);
}

function renderBlock(
  block: IrBlock,
  position: number,
  state: NoteTrackingState,
  buffer: RtfBuffer,
  issues: EditableIssue[],
): EditableFailure | null {
  const review = (reason: string) => issues.push({ position, reason });
  if (block.unsupportedConstructs.length > 0) review('review-source-constructs');
  if (block.kind === 'table') return renderTableBlock(block, position, buffer, review);
  if (!isEditableParagraphBlock(block)) return { reason: 'manual-word-review', position };
  return renderParagraphBlock(block, position, state, buffer, review);
}

function buildNoteTrackingState(material: WordReviewMaterial): NoteTrackingState | EditableFailure {
  const { ir } = material;
  const notes = new Map(ir.notes.definitions.map((note) => [note.kind + '/' + note.id, note]));
  if (notes.size !== ir.notes.definitions.length) return { reason: 'duplicate-note', position: null };
  const sources = new Map(material.noteSources?.map((note) => [note.kind + '/' + note.id, note]));
  if (sources.size !== (material.noteSources?.length ?? 0)) return { reason: 'duplicate-note', position: null };
  if (sources.size !== ir.notes.definitions.length) return { reason: 'review-notes', position: null };
  return {
    notes,
    sources,
    used: new Set<string>(),
    checkedNotes: new Set<string>(),
    renderedRefs: new Map(),
    reviewNoteRuns: reviewedNoteRuns,
  };
}

export function editableWord(material: WordReviewMaterial): EditableResult {
  const state = buildNoteTrackingState(material);
  if ('reason' in state) return state;

  const buffer = createRtfBuffer();
  const issues: EditableIssue[] = [];

  for (const [i, block] of material.ir.blocks.entries()) {
    const failure = renderBlock(block, i + 1, state, buffer, issues);
    if (failure) return failure;
  }

  if (!reconcileFinalNotes(material.ir.notes, state)) return { reason: 'review-notes', position: null };
  const rtf=buffer.finish();
  try {
    return {rtf,issues,readback:reconcileEditableRtf(material.ir,rtf)};
  } catch {
    return {reason:'rtf-reconciliation-failed',position:null};
  }
}
