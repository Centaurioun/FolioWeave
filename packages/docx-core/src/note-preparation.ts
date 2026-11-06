import type {
  ContentLedgerBlock,
  ContentLedgerParagraph,
  ContentLedgerTable,
  DocxContentLedger,
} from './content-ledger.ts';

export interface PreparedDocxNoteReference {
  kind: 'footnote' | 'endnote';
  noteId: string;
  noteText: string | null;
  resolution: 'resolved' | 'missing-note' | 'ambiguous-note';
  source: {
    blockId: string;
    blockOrder: number;
    sourcePath: string;
    tableCoordinates: number[] | null;
    anchorUtf16: number;
    anchorCodePoint: number | null;
    anchorValid: boolean;
  };
}

export interface PreparedDocxNoteDefinition {
  kind: 'footnote' | 'endnote';
  id: string;
  text: string;
  referencedByBlockIds: string[];
  resolution: 'linked' | 'unlinked' | 'ambiguous';
}

export interface DocxNotePreparationIssue {
  code:
    | 'missing-note-definition'
    | 'ambiguous-note-definition'
    | 'unlinked-note-definition'
    | 'invalid-note-anchor'
    | 'unsupported-note-content'
    | 'nested-note-reference';
  kind: 'footnote' | 'endnote';
  noteId: string;
  sourcePath: string;
}

export interface DocxNotePlacementPreparation {
  format: 'folioweave-docx-note-placement-preparation';
  version: 1;
  sourceFingerprint: string;
  execution: 'preparation-only';
  nativeExecution: 'not-performed';
  references: PreparedDocxNoteReference[];
  definitions: PreparedDocxNoteDefinition[];
  unlinkedNotes: PreparedDocxNoteDefinition[];
  issues: DocxNotePreparationIssue[];
}

interface SourceReference {
  kind: 'footnote' | 'endnote';
  noteId: string;
  startUtf16: number;
  endUtf16: number;
  sourcePath: string;
  paragraphText: string;
  tableCoordinates: number[] | null;
}

function collectParagraphReferences(paragraph: ContentLedgerParagraph, tableCoordinates: number[] | null): SourceReference[] {
  return paragraph.noteReferences.map((reference) => ({
    kind: reference.kind,
    noteId: reference.noteId,
    startUtf16: reference.startUtf16,
    endUtf16: reference.endUtf16,
    sourcePath: reference.sourcePath,
    paragraphText: paragraph.text,
    tableCoordinates,
  }));
}

function collectTableReferences(table: ContentLedgerTable, prefix: number[] = []): SourceReference[] {
  const references: SourceReference[] = [];
  for (const row of table.rows) for (const cell of row.cells) for (const item of cell.contents) {
    const coordinates = [...prefix, row.sourceOrder, cell.sourceOrder, item.sourceOrder];
    if (item.kind === 'paragraph') references.push(...collectParagraphReferences(item.paragraph, coordinates));
    else references.push(...collectTableReferences(item.table, coordinates));
  }
  return references;
}

function collectBlockReferences(block: ContentLedgerBlock): SourceReference[] {
  if (block.table) return collectTableReferences(block.table);
  return block.noteReferences.map((reference) => ({
    kind: reference.kind,
    noteId: reference.noteId,
    startUtf16: reference.startUtf16,
    endUtf16: reference.endUtf16,
    sourcePath: reference.sourcePath,
    paragraphText: block.text,
    tableCoordinates: null,
  }));
}

function noteKey(kind: string, id: string): string { return `${kind}\0${id}`; }

function compareTableCoordinates(left: number[] | null, right: number[] | null): number {
  if (left === null || right === null) return left === right ? 0 : left === null ? -1 : 1;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.length - right.length;
}

/**
 * Maps the ledger's source references to exact note definitions and local anchors.
 * This creates preparation data only; it never inserts note text into an IDML story.
 */
export function prepareDocxNotePlacement(ledger: DocxContentLedger): DocxNotePlacementPreparation {
  const definitionsByKey = new Map<string, typeof ledger.notes>();
  for (const note of ledger.notes) {
    const key = noteKey(note.kind, note.id);
    const definitions = definitionsByKey.get(key) ?? [];
    definitions.push(note);
    definitionsByKey.set(key, definitions);
  }

  const sourceReferences = ledger.blocks.flatMap((block) => collectBlockReferences(block).map((reference) => ({
    ...reference,
    blockId: block.id,
    blockOrder: block.sourceOrder,
  }))).sort((left, right) => left.blockOrder - right.blockOrder
    || compareTableCoordinates(left.tableCoordinates, right.tableCoordinates)
    || left.startUtf16 - right.startUtf16);

  const referencedKeys = new Set(sourceReferences.map((reference) => noteKey(reference.kind, reference.noteId)));
  const issues: DocxNotePreparationIssue[] = [];
  const references: PreparedDocxNoteReference[] = sourceReferences.map((reference) => {
    const definitions = definitionsByKey.get(noteKey(reference.kind, reference.noteId)) ?? [];
    const resolution: PreparedDocxNoteReference['resolution'] = definitions.length === 0
      ? 'missing-note'
      : definitions.length > 1 ? 'ambiguous-note' : 'resolved';
    if (resolution === 'missing-note') issues.push({ code: 'missing-note-definition', kind: reference.kind, noteId: reference.noteId, sourcePath: reference.sourcePath });
    if (resolution === 'ambiguous-note') issues.push({ code: 'ambiguous-note-definition', kind: reference.kind, noteId: reference.noteId, sourcePath: reference.sourcePath });

    const splitsSurrogatePair = reference.startUtf16 > 0 && reference.startUtf16 < reference.paragraphText.length
      && reference.paragraphText.charCodeAt(reference.startUtf16 - 1) >= 0xD800
      && reference.paragraphText.charCodeAt(reference.startUtf16 - 1) <= 0xDBFF
      && reference.paragraphText.charCodeAt(reference.startUtf16) >= 0xDC00
      && reference.paragraphText.charCodeAt(reference.startUtf16) <= 0xDFFF;
    const anchorValid = Number.isInteger(reference.startUtf16)
      && reference.startUtf16 >= 0 && reference.startUtf16 <= reference.paragraphText.length
      && reference.endUtf16 === reference.startUtf16 && !splitsSurrogatePair;
    if (!anchorValid) issues.push({ code: 'invalid-note-anchor', kind: reference.kind, noteId: reference.noteId, sourcePath: reference.sourcePath });
    const prefix = anchorValid ? reference.paragraphText.slice(0, reference.startUtf16) : null;
    const codePointOffset = prefix === null ? null : Array.from(prefix).length;

    return {
      kind: reference.kind,
      noteId: reference.noteId,
      noteText: resolution === 'resolved' ? definitions[0].text : null,
      resolution,
      source: {
        blockId: reference.blockId,
        blockOrder: reference.blockOrder,
        sourcePath: reference.sourcePath,
        tableCoordinates: reference.tableCoordinates,
        anchorUtf16: reference.startUtf16,
        anchorCodePoint: codePointOffset,
        anchorValid,
      },
    };
  });

  const preparedDefinitions: PreparedDocxNoteDefinition[] = ledger.notes.map((note) => {
    const duplicate = (definitionsByKey.get(noteKey(note.kind, note.id))?.length ?? 0) > 1;
    const resolution: PreparedDocxNoteDefinition['resolution'] = duplicate
      ? 'ambiguous' : referencedKeys.has(noteKey(note.kind, note.id)) ? 'linked' : 'unlinked';
    if (resolution === 'unlinked') {
      const sourcePath = `word/${note.kind === 'footnote' ? 'footnotes' : 'endnotes'}.xml/${note.kind}[${note.id}]`;
      issues.push({ code: 'unlinked-note-definition', kind: note.kind, noteId: note.id, sourcePath });
    }
    if (note.unsupportedConstructs.length > 0) {
      issues.push({
        code: 'unsupported-note-content', kind: note.kind, noteId: note.id,
        sourcePath: `word/${note.kind === 'footnote' ? 'footnotes' : 'endnotes'}.xml/${note.kind}[${note.id}]`,
      });
    }
    for (const reference of note.noteReferences) {
      issues.push({ code: 'nested-note-reference', kind: reference.kind, noteId: reference.noteId, sourcePath: reference.sourcePath });
    }
    return { kind: note.kind, id: note.id, text: note.text, referencedByBlockIds: [...note.referencedBy], resolution };
  });

  return {
    format: 'folioweave-docx-note-placement-preparation',
    version: 1,
    sourceFingerprint: ledger.fingerprints.sourceBytesSha256,
    execution: 'preparation-only',
    nativeExecution: 'not-performed',
    references,
    definitions: preparedDefinitions,
    unlinkedNotes: preparedDefinitions.filter((note) => note.resolution === 'unlinked'),
    issues,
  };
}
