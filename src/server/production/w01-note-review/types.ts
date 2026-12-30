import type { wordReviewMaterial } from '../../word-review-material.ts';

export type WordReviewMaterial = Awaited<ReturnType<typeof wordReviewMaterial>>;
export type NoteSource = WordReviewMaterial['noteSources'][number];
export type NoteRun = NoteSource['runs'][number];
export type IrDocument = WordReviewMaterial['ir'];
export type IrBlock = IrDocument['blocks'][number];
export type IrParagraphBlock = Extract<IrBlock, { kind: 'paragraph' }>;
export type IrTableBlock = Extract<IrBlock, { kind: 'table' }>;
export type IrTableCell = IrTableBlock['table']['rows'][number]['cells'][number];
export type IrNoteDefinition = IrDocument['notes']['definitions'][number];
export type IrNoteReference = IrDocument['notes']['references'][number];
export type IrParagraphNoteRef = IrParagraphBlock['noteReferences'][number];

export interface EditableIssue {
  position: number;
  reason: string;
}

export interface EditableFailure {
  rtf?: never;
  issues?: never;
  reason: string;
  position: number | null;
}

export interface EditableSuccess {
  readback: ReturnType<typeof import('./rtf-readback.ts').reconcileEditableRtf>;
  reason?: never;
  position?: never;
  rtf: string;
  issues: EditableIssue[];
}

export type EditableResult = EditableSuccess | EditableFailure;

export interface RenderedNoteRef {
  blockId: string;
  blockOrder: number;
  anchorUtf16: number;
  anchorCodePoint: number;
}

export const MAX_NOTE_PARAGRAPHS = 1024;
export const MAX_NOTE_RUNS = 16384;
export const MAX_NOTE_TEXT_CHARS = 512 * 1024;
export const MAX_EDITABLE_BYTES = 16 * 1024 * 1024;
export const MAX_TABLE_COLUMNS = 32;
