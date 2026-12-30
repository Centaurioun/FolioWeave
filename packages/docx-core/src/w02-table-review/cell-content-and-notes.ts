import type { ContentLedgerCell, ContentLedgerParagraph, ContentLedgerTable } from '../content-ledger.ts';
import {
  children,
  consumeNode,
  extractAcceptedParagraphInfo,
  hasNonEmptyText,
  is,
  nodeTag,
  unique,
  type RawParagraphNoteRef,
  type XmlNode,
} from '../table-xml.ts';
import {
  recordCellIssue,
  type BuildTableInternalResult,
  type CellBuildContext,
  type CellBuildState,
  type CellMergeInfo,
  type NestedTableBuilder,
  type PreparedDocxCellSourceMapEntry,
  type PreparedDocxTableCell,
  type PreparedDocxTableNoteRef,
} from './types.ts';

interface NoteValidationContext {
  xmlNotes: RawParagraphNoteRef[];
  ledgerParagraph: ContentLedgerParagraph;
  contentOrder: number;
  paragraphIndex: number;
  cellCtx: CellBuildContext;
  cellState: CellBuildState;
}

interface ContentStepInput {
  xmlContent: XmlNode | undefined;
  ledgerContent: ContentLedgerCell['contents'][number] | undefined;
  contentIndex: number;
  cellCtx: CellBuildContext;
  cellState: CellBuildState;
}

export interface CellContentsWalkInput {
  rawContents: XmlNode[];
  cellCtx: CellBuildContext;
  cellState: CellBuildState;
  nestedTables: ContentLedgerTable[];
  buildNested: NestedTableBuilder;
}

export interface CellConsistencyInput {
  cellCtx: CellBuildContext;
  cellState: CellBuildState;
  props: CellMergeInfo;
  rawNestedCount: number;
  nestedTables: ContentLedgerTable[];
}

export interface CellAssemblyInput {
  cellCtx: CellBuildContext;
  cellState: CellBuildState;
  props: CellMergeInfo;
  mergeOriginCellPath: string | null;
  contents: Array<{ kind: 'paragraph' | 'table'; sourceOrder: number }>;
}

function isLedgerNoteMismatched(
  xmlNote: RawParagraphNoteRef,
  ledgerNote: ContentLedgerParagraph['noteReferences'][number],
): boolean {
  if (xmlNote.noteId === null || xmlNote.kind !== ledgerNote.kind) return true;
  if (xmlNote.noteId !== ledgerNote.noteId) return true;
  return xmlNote.anchorUtf16 !== ledgerNote.startUtf16 || ledgerNote.startUtf16 !== ledgerNote.endUtf16;
}

function verifySingleNoteReference(
  xmlNote: RawParagraphNoteRef,
  ledgerNote: ContentLedgerParagraph['noteReferences'][number],
  ctx: NoteValidationContext,
): PreparedDocxTableNoteRef | null {
  const { cellPath, cellCoordinates, tableCtx, tableAcc } = ctx.cellCtx;
  const noteLocation = `${cellPath}:content${ctx.contentOrder}`;

  if (isLedgerNoteMismatched(xmlNote, ledgerNote)) {
    recordCellIssue(tableAcc, ctx.cellState, `table-cell-note-reference-mismatch:${noteLocation}`);
    return null;
  }
  if (ledgerNote.startUtf16 < 0 || ledgerNote.startUtf16 > ctx.ledgerParagraph.text.length) {
    recordCellIssue(tableAcc, ctx.cellState, `table-cell-note-anchor-out-of-bounds:${noteLocation}`);
    return null;
  }
  const noteKey = `${ledgerNote.kind}:${ledgerNote.noteId}`;
  if (tableCtx.budget.seenNoteKeys.has(noteKey)) {
    recordCellIssue(tableAcc, ctx.cellState, `duplicate-table-note-reference:${cellPath}:${noteKey}`);
    return null;
  }

  tableCtx.budget.seenNoteKeys.add(noteKey);
  tableAcc.observedNotes.add(`${ledgerNote.kind}-reference`);
  return {
    kind: ledgerNote.kind,
    noteId: ledgerNote.noteId,
    anchorUtf16: ledgerNote.startUtf16,
    contentOrder: ctx.contentOrder,
    paragraphIndex: ctx.paragraphIndex,
    sourcePath: ledgerNote.sourcePath || ctx.ledgerParagraph.sourcePath,
    tableCoordinates: [...cellCoordinates],
  };
}

function validateParagraphNotes(ctx: NoteValidationContext): PreparedDocxTableNoteRef[] {
  const { cellPath, tableAcc } = ctx.cellCtx;
  const ledgerNotes = ctx.ledgerParagraph.noteReferences ?? [];

  for (const xmlNote of ctx.xmlNotes) {
    if (xmlNote.noteId === null) {
      recordCellIssue(tableAcc, ctx.cellState, `table-cell-note-reference-invalid:${cellPath}:content${ctx.contentOrder}`);
    }
  }
  if (ctx.xmlNotes.length !== ledgerNotes.length) {
    recordCellIssue(tableAcc, ctx.cellState, `table-cell-note-reference-mismatch:${cellPath}:content${ctx.contentOrder}`);
    return [];
  }

  const verified: PreparedDocxTableNoteRef[] = [];
  for (let i = 0; i < ctx.xmlNotes.length; i++) {
    const entry = verifySingleNoteReference(ctx.xmlNotes[i], ledgerNotes[i], ctx);
    if (entry !== null) verified.push(entry);
  }
  return verified;
}

export function collectRawCellContents(
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
): XmlNode[] {
  const { cellNode, cellPath, tableCtx, tableAcc } = cellCtx;
  const rawContents: XmlNode[] = [];
  for (const child of children(cellNode)) {
    if (!consumeNode(tableCtx.budget, cellPath, tableAcc.localUnsupported)) {
      cellState.cellAmbiguousReasons.push(`table-xml-node-limit-exceeded:${cellPath}`);
      break;
    }
    if ('#text' in child) {
      if (hasNonEmptyText(child)) {
        recordCellIssue(tableAcc, cellState, 'table-cell-child-unsupported:#text');
      }
      continue;
    }
    if (is(child, 'p') || is(child, 'tbl')) {
      rawContents.push(child);
    } else if (!is(child, 'tcPr')) {
      recordCellIssue(tableAcc, cellState, `table-cell-child-unsupported:${nodeTag(child) ?? 'unknown'}`);
    }
  }
  return rawContents;
}

function appendVerifiedParagraphSource(
  step: ContentStepInput,
  ledgerParagraph: ContentLedgerParagraph,
  verifiedNotes: PreparedDocxTableNoteRef[],
): void {
  const { contentIndex, cellCtx, cellState } = step;
  const paragraphIndex = cellState.paragraphIdx;
  if (verifiedNotes.length > 0) {
    cellCtx.tableAcc.hasVerifiedNotes = true;
    cellState.cellNoteRefs.push(...verifiedNotes);
  }
  const pSourcePath = ledgerParagraph.sourcePath || `${cellCtx.cellPath}/p[${paragraphIndex}]`;
  cellState.paragraphSources.push({
    sourceOrder: paragraphIndex,
    contentOrder: contentIndex,
    sourcePath: pSourcePath,
    text: ledgerParagraph.text,
    isEmpty: ledgerParagraph.text.length === 0 && verifiedNotes.length === 0,
    noteReferences: verifiedNotes,
  });
  cellState.contentOrderEntries.push({
    kind: 'paragraph',
    sourceOrder: contentIndex,
    sourcePath: pSourcePath,
  });
  cellState.paragraphIdx += 1;
}

function processParagraphContent(step: ContentStepInput): void {
  const { xmlContent, ledgerContent, contentIndex, cellCtx, cellState } = step;
  if (!xmlContent) return;
  const { cellPath, tableCtx, tableAcc } = cellCtx;

  const extracted = extractAcceptedParagraphInfo(xmlContent, `${cellPath}:content${contentIndex}`, tableCtx.budget);
  for (const issue of extracted.issues) {
    recordCellIssue(tableAcc, cellState, issue);
  }
  cellState.computedContentTextParts.push(extracted.text);

  if (!ledgerContent) return;
  if (ledgerContent.sourceOrder !== contentIndex || ledgerContent.kind !== 'paragraph') {
    recordCellIssue(tableAcc, cellState, `table-cell-content-order-mismatch:${cellPath}`);
    return;
  }
  if (extracted.text !== ledgerContent.paragraph.text) {
    recordCellIssue(tableAcc, cellState, `table-cell-paragraph-text-mismatch:${cellPath}:content${contentIndex}`);
  }

  const verifiedNotes = validateParagraphNotes({
    xmlNotes: extracted.noteRefs,
    ledgerParagraph: ledgerContent.paragraph,
    contentOrder: contentIndex,
    paragraphIndex: cellState.paragraphIdx,
    cellCtx,
    cellState,
  });
  appendVerifiedParagraphSource(step, ledgerContent.paragraph, verifiedNotes);
}

function mergeNestedTableResult(
  nestedResult: BuildTableInternalResult,
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
): void {
  const { tableAcc } = cellCtx;
  cellState.preparedNested.push(nestedResult.table);
  cellState.computedContentTextParts.push(nestedResult.computedTableText);
  tableAcc.localUnsupported.push(...nestedResult.table.unsupportedConstructs);
  for (const mergeKind of nestedResult.observedMerges) tableAcc.observedMerges.add(mergeKind);
  for (const noteKind of nestedResult.observedNotes) tableAcc.observedNotes.add(noteKind);
  if (nestedResult.hasVerifiedNotes) tableAcc.hasVerifiedNotes = true;
}

function processNestedTableContent(
  step: ContentStepInput,
  nestedTables: ContentLedgerTable[],
  buildNested: NestedTableBuilder,
): void {
  const { xmlContent, ledgerContent, contentIndex, cellCtx, cellState } = step;
  if (!xmlContent) return;
  const { cellPath, cellCoordinates, tableCtx, tableAcc } = cellCtx;

  const nestedIndex = cellState.nestedTblIdx;
  cellState.nestedTblIdx += 1;
  const nestedPath = `${cellPath}:tbl${nestedIndex}`;
  const nestedLedger = nestedTables[nestedIndex];

  if (nestedLedger) {
    cellState.nestedTablePaths.push(nestedPath);
    const nestedResult = buildNested({
      tableNode: xmlContent,
      ledger: nestedLedger,
      path: nestedPath,
      parentCoordinates: [...cellCoordinates, nestedIndex],
      depth: tableCtx.depth + 1,
      budget: tableCtx.budget,
    });
    mergeNestedTableResult(nestedResult, cellCtx, cellState);
  } else {
    cellState.computedContentTextParts.push('');
  }

  if (!ledgerContent) return;
  if (ledgerContent.sourceOrder !== contentIndex || ledgerContent.kind !== 'table') {
    recordCellIssue(tableAcc, cellState, `table-cell-content-order-mismatch:${cellPath}`);
    return;
  }
  cellState.contentOrderEntries.push({
    kind: 'table',
    sourceOrder: contentIndex,
    sourcePath: nestedPath,
  });
}

export function extractLedgerNestedTables(ledgerCell: ContentLedgerCell): ContentLedgerTable[] {
  const ledgerNested = ledgerCell.contents
    .filter((content): content is Extract<ContentLedgerCell['contents'][number], { kind: 'table' }> => content.kind === 'table')
    .map((content) => content.table);
  return ledgerNested.length ? ledgerNested : ledgerCell.nestedTables;
}

export function processAllCellContents(input: CellContentsWalkInput): void {
  const { rawContents, cellCtx, cellState, nestedTables, buildNested } = input;
  const totalCount = Math.max(rawContents.length, cellCtx.ledgerCell.contents.length);
  for (let contentIndex = 0; contentIndex < totalCount; contentIndex++) {
    if (cellCtx.tableCtx.budget.exceeded) break;
    const xmlContent = rawContents[contentIndex];
    const step: ContentStepInput = {
      xmlContent,
      ledgerContent: cellCtx.ledgerCell.contents[contentIndex],
      contentIndex,
      cellCtx,
      cellState,
    };
    if (xmlContent && is(xmlContent, 'p')) {
      processParagraphContent(step);
    } else if (xmlContent && is(xmlContent, 'tbl')) {
      processNestedTableContent(step, nestedTables, buildNested);
    }
  }
}

function hasParagraphLedgerMismatch(ledgerCell: ContentLedgerCell): boolean {
  if (ledgerCell.paragraphs.length === 0) return false;
  const contentParagraphs = ledgerCell.contents
    .filter((item): item is Extract<ContentLedgerCell['contents'][number], { kind: 'paragraph' }> => item.kind === 'paragraph')
    .map((item) => item.paragraph);
  if (ledgerCell.paragraphs.length !== contentParagraphs.length) return true;
  return ledgerCell.paragraphs.some(
    (p, idx) => p.text !== contentParagraphs[idx]?.text || p.sourcePath !== contentParagraphs[idx]?.sourcePath,
  );
}

function checkMergeContinuationAmbiguity(input: CellConsistencyInput): void {
  const { cellCtx, cellState, props, rawNestedCount } = input;
  const isMergeContinuation = props.vMerge === 'continue' || props.hMerge === 'continue';
  if (!isMergeContinuation) return;
  if (cellState.cellNoteRefs.length > 0) {
    recordCellIssue(cellCtx.tableAcc, cellState, `ambiguous-merged-continuation-note-reference:${cellCtx.cellPath}`);
  }
  if (rawNestedCount > 0) {
    recordCellIssue(cellCtx.tableAcc, cellState, `ambiguous-merged-continuation-nested-table:${cellCtx.cellPath}`);
  }
}

function collectOrderedLedgerContents(
  input: CellConsistencyInput,
): Array<{ kind: 'paragraph' | 'table'; sourceOrder: number }> {
  const { cellCtx, cellState, nestedTables } = input;
  const { ledgerCell, cellPath, tableAcc } = cellCtx;
  const contents = ledgerCell.contents.map((content, contentIndex) => {
    if (content.sourceOrder !== contentIndex) {
      recordCellIssue(tableAcc, cellState, `table-cell-content-order-mismatch:${cellPath}`);
    }
    return { kind: content.kind, sourceOrder: content.sourceOrder };
  });
  const hasUnorderedContent = ledgerCell.paragraphs.length > 0 || nestedTables.length > 0;
  if (contents.length === 0 && hasUnorderedContent) {
    recordCellIssue(tableAcc, cellState, `table-content-order-unavailable:${cellPath}`);
  }
  return contents;
}

export function verifyCellConsistencyAndOrder(
  input: CellConsistencyInput,
): { computedCellText: string; contents: Array<{ kind: 'paragraph' | 'table'; sourceOrder: number }> } {
  const { cellCtx, cellState } = input;
  const { ledgerCell, cellPath, tableAcc } = cellCtx;
  const computedCellText = cellState.computedContentTextParts.join('\n');
  if (computedCellText !== ledgerCell.text) {
    recordCellIssue(tableAcc, cellState, `table-cell-text-mismatch:${cellPath}`);
  }
  if (hasParagraphLedgerMismatch(ledgerCell)) {
    recordCellIssue(tableAcc, cellState, `table-cell-paragraph-ledger-mismatch:${cellPath}`);
  }
  checkMergeContinuationAmbiguity(input);
  const contents = collectOrderedLedgerContents(input);
  return { computedCellText, contents };
}

export function assemblePreparedCell(
  input: CellAssemblyInput,
): { cell: PreparedDocxTableCell; mapEntry: PreparedDocxCellSourceMapEntry } {
  const { cellCtx, cellState, props, mergeOriginCellPath, contents } = input;
  const { ledgerCell, cellPath, rowIndex, cellIndex, gridCursor, cellCoordinates, tableCtx } = cellCtx;
  const isEmpty =
    ledgerCell.text.length === 0 &&
    cellState.preparedNested.length === 0 &&
    cellState.cellNoteRefs.length === 0;

  const cell: PreparedDocxTableCell = {
    sourceOrder: ledgerCell.sourceOrder,
    gridStart: gridCursor,
    gridSpan: props.gridSpan,
    horizontalMerge: props.hMerge,
    verticalMerge: props.vMerge,
    text: ledgerCell.text,
    contents,
    nestedTables: cellState.preparedNested,
    cellPath,
    rowSpan: 1,
    mergeOriginCellPath,
    isEmpty,
    paragraphs: cellState.paragraphSources,
    noteReferences: cellState.cellNoteRefs,
  };

  const uniqueAmbiguous = unique(cellState.cellAmbiguousReasons);
  const mapEntry: PreparedDocxCellSourceMapEntry = {
    cellPath,
    tablePath: tableCtx.path,
    nestingDepth: tableCtx.depth,
    rowIndex,
    cellIndex,
    gridStart: gridCursor,
    gridEnd: gridCursor + props.gridSpan,
    gridSpan: props.gridSpan,
    rowSpan: 1,
    horizontalMerge: props.hMerge,
    verticalMerge: props.vMerge,
    mergeOriginCellPath,
    isEmpty,
    text: ledgerCell.text,
    sourceOrderPath: cellCoordinates,
    contentOrder: cellState.contentOrderEntries,
    paragraphs: cellState.paragraphSources,
    nestedTablePaths: cellState.nestedTablePaths,
    noteReferences: cellState.cellNoteRefs,
    mappingStatus: uniqueAmbiguous.length > 0 ? 'ambiguous' : 'mapped',
    ambiguousReasons: uniqueAmbiguous,
  };

  return { cell, mapEntry };
}
