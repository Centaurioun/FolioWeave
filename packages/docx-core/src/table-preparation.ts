import { XMLValidator } from 'fast-xml-parser';
import type { ContentLedgerCell, ContentLedgerParagraph, ContentLedgerTable } from './content-ledger.ts';
import { type XmlNode, type ResourceBudget, type RawParagraphNoteRef, nodeTag, children, is, attr, unique, consumeNode, parseStrictNonNegativeInt, extractAcceptedParagraphInfo, getRootTableInspection } from './table-xml.ts';

type MergeState = 'none' | 'restart' | 'continue';

const MAX_TABLE_XML_BYTES = 16 * 1024 * 1024;
const MAX_TABLE_NESTING_DEPTH = 16;
const MAX_TABLE_ROWS = 10_000;
const MAX_TABLE_CELLS = 100_000;
const MAX_GRID_SPAN = 1_000;

export interface PreparedDocxTableNoteRef {
  kind: 'footnote' | 'endnote';
  noteId: string;
  anchorUtf16: number;
  contentOrder: number;
  paragraphIndex: number;
  sourcePath: string;
  tableCoordinates: number[];
}

export interface PreparedDocxTableParagraphSource {
  sourceOrder: number;
  contentOrder: number;
  sourcePath: string;
  text: string;
  isEmpty: boolean;
  noteReferences: PreparedDocxTableNoteRef[];
}

export interface PreparedDocxCellSourceMapEntry {
  cellPath: string;
  tablePath: string;
  nestingDepth: number;
  rowIndex: number;
  cellIndex: number;
  gridStart: number;
  gridEnd: number;
  gridSpan: number;
  rowSpan: number;
  horizontalMerge: MergeState;
  verticalMerge: MergeState;
  mergeOriginCellPath: string | null;
  isEmpty: boolean;
  text: string;
  sourceOrderPath: number[];
  contentOrder: Array<{ kind: 'paragraph' | 'table'; sourceOrder: number; sourcePath: string }>;
  paragraphs: PreparedDocxTableParagraphSource[];
  nestedTablePaths: string[];
  noteReferences: PreparedDocxTableNoteRef[];
  mappingStatus: 'mapped' | 'ambiguous';
  ambiguousReasons: string[];
}

export interface PreparedDocxTableCell {
  sourceOrder: number;
  gridStart: number;
  gridSpan: number;
  horizontalMerge: MergeState;
  verticalMerge: MergeState;
  text: string;
  contents: Array<{ kind: 'paragraph' | 'table'; sourceOrder: number }>;
  nestedTables: PreparedDocxTable[];
  cellPath?: string;
  rowSpan?: number;
  mergeOriginCellPath?: string | null;
  isEmpty?: boolean;
  paragraphs?: PreparedDocxTableParagraphSource[];
  noteReferences?: PreparedDocxTableNoteRef[];
}

export interface PreparedDocxTable {
  classification: 'preparation-ready' | 'review-required' | 'unsupported';
  nativePlacement: 'blocked-goal-a';
  rows: Array<{ sourceOrder: number; cells: PreparedDocxTableCell[] }>;
  unsupportedConstructs: string[];
  gridColumnCount?: number;
  cellSourceMap?: PreparedDocxCellSourceMapEntry[];
}

interface ActiveVerticalMerge {
  gridSpan: number;
  originCellPath: string;
  originCell: PreparedDocxTableCell;
  originMapEntry: PreparedDocxCellSourceMapEntry;
}

interface BuildTableInternalResult {
  table: PreparedDocxTable;
  computedTableText: string;
  observedMerges: Set<string>;
  observedNotes: Set<string>;
  hasVerifiedNotes: boolean;
}

function inspectTableProperties(
  tableNode: XmlNode,
  path: string,
  unsupported: string[],
  budget: ResourceBudget,
): void {
  const tblPrNodes = children(tableNode).filter((child) => is(child, 'tblPr'));
  for (const tblPr of tblPrNodes) {
    if (!consumeNode(budget, path, unsupported)) return;
    for (const prop of children(tblPr)) {
      if (!consumeNode(budget, path, unsupported)) return;
      if ('#text' in prop) continue;
      if (is(prop, 'tblPrChange')) {
        unsupported.push(`tracked-table-property-change:${path}`);
      }
    }
  }
}

function readDeclaredGridColumns(
  tableNode: XmlNode,
  path: string,
  unsupported: string[],
  budget: ResourceBudget,
): number | null {
  const grids = children(tableNode).filter((child) => is(child, 'tblGrid'));
  if (grids.length === 0) return null;
  if (grids.length > 1) {
    unsupported.push(`duplicate-table-grid:${path}`);
  }
  for (const grid of grids) {
    if (!consumeNode(budget, path, unsupported)) return null;
    for (const child of children(grid)) {
      if (!consumeNode(budget, path, unsupported)) return null;
      if ('#text' in child) {
        if (String(child['#text'] ?? '').trim().length > 0) {
          unsupported.push(`table-grid-child-unsupported:#text:${path}`);
        }
        continue;
      }
      if (is(child, 'tblGridChange')) {
        unsupported.push(`tracked-table-grid-change:${path}`);
      } else if (!is(child, 'gridCol')) {
        unsupported.push(`table-grid-child-unsupported:${nodeTag(child) ?? 'unknown'}:${path}`);
      }
    }
  }
  const gridCols = children(grids[0]).filter((child) => is(child, 'gridCol'));
  if (gridCols.length > MAX_GRID_SPAN) {
    unsupported.push(`table-grid-column-limit-exceeded:${path}`);
  }
  return gridCols.length;
}

function inspectRowProperties(
  rowNode: XmlNode,
  rowPath: string,
  unsupported: string[],
  budget: ResourceBudget,
): void {
  const trPrNodes = children(rowNode).filter((child) => is(child, 'trPr'));
  for (const trPr of trPrNodes) {
    if (!consumeNode(budget, rowPath, unsupported)) return;
    for (const prop of children(trPr)) {
      if (!consumeNode(budget, rowPath, unsupported)) return;
      if ('#text' in prop) continue;
      if (is(prop, 'gridBefore') || is(prop, 'gridAfter')) {
        const propName = is(prop, 'gridBefore') ? 'gridBefore' : 'gridAfter';
        const value = parseStrictNonNegativeInt(attr(prop, 'val'));
        if (value === null) {
          unsupported.push(`invalid-row-${propName}:${rowPath}`);
        } else if (value > 0) {
          unsupported.push(`row-grid-offset-unsupported:${rowPath}:${propName}`);
        }
      } else if (is(prop, 'trPrChange') || is(prop, 'ins') || is(prop, 'del')) {
        unsupported.push(`tracked-table-row-change:${rowPath}:${nodeTag(prop) ?? 'unknown'}`);
      }
    }
  }
}

function mergeProperties(
  cell: XmlNode,
  path: string,
  unsupported: string[],
  budget: ResourceBudget,
): { gridSpan: number; hMerge: MergeState; vMerge: MergeState; ambiguousReasons: string[] } {
  const ambiguousReasons: string[] = [];
  const tcPrNodes = children(cell).filter((child) => is(child, 'tcPr'));
  if (tcPrNodes.length > 1) {
    const code = `duplicate-table-cell-properties:${path}`;
    unsupported.push(code);
    ambiguousReasons.push(code);
  }
  const properties = tcPrNodes[0] ? children(tcPrNodes[0]) : [];
  for (const tcPr of tcPrNodes) {
    if (!consumeNode(budget, path, unsupported)) {
      return { gridSpan: 1, hMerge: 'none', vMerge: 'none', ambiguousReasons };
    }
    for (const prop of children(tcPr)) {
      if (!consumeNode(budget, path, unsupported)) {
        return { gridSpan: 1, hMerge: 'none', vMerge: 'none', ambiguousReasons };
      }
      if ('#text' in prop) continue;
      if (is(prop, 'tcPrChange') || is(prop, 'cellIns') || is(prop, 'cellDel') || is(prop, 'cellMerge')) {
        const code = `tracked-table-cell-change:${path}:${nodeTag(prop) ?? 'unknown'}`;
        unsupported.push(code);
        ambiguousReasons.push(code);
      }
    }
  }

  const read = (name: 'gridSpan' | 'hMerge' | 'vMerge'): XmlNode[] =>
    properties.filter((property) => is(property, name));

  let gridSpan = 1;
  const spans = read('gridSpan');
  if (spans.length > 1) {
    const code = `duplicate-grid-span:${path}`;
    unsupported.push(code);
    ambiguousReasons.push(code);
  }
  if (spans.length) {
    const value = parseStrictNonNegativeInt(attr(spans[0], 'val'));
    if (value === null || value < 1) {
      const code = `invalid-grid-span:${path}`;
      unsupported.push(code);
      ambiguousReasons.push(code);
    } else if (value > MAX_GRID_SPAN) {
      const code = `grid-span-limit-exceeded:${path}`;
      unsupported.push(code);
      ambiguousReasons.push(code);
    } else {
      gridSpan = value;
    }
  }

  const getMerge = (name: 'hMerge' | 'vMerge'): MergeState => {
    const nodes = read(name);
    if (nodes.length > 1) {
      const code = `duplicate-${name}:${path}`;
      unsupported.push(code);
      ambiguousReasons.push(code);
    }
    if (!nodes.length) return 'none';
    const value = attr(nodes[0], 'val');
    if (value === 'restart') return 'restart';
    if (value === null || value === '' || value === 'continue') return 'continue';
    const code = `invalid-${name}:${path}:${value}`;
    unsupported.push(code);
    ambiguousReasons.push(code);
    return 'none';
  };

  const hMerge = getMerge('hMerge');
  const vMerge = getMerge('vMerge');

  if (hMerge !== 'none' && gridSpan > 1) {
    const code = `ambiguous-horizontal-merge-with-grid-span:${path}`;
    unsupported.push(code);
    ambiguousReasons.push(code);
  }
  if (hMerge !== 'none' && vMerge !== 'none') {
    const code = `ambiguous-combined-merge:${path}`;
    unsupported.push(code);
    ambiguousReasons.push(code);
  }

  return { gridSpan, hMerge, vMerge, ambiguousReasons };
}

function validateParagraphNotes(
  xmlNotes: RawParagraphNoteRef[],
  ledgerParagraph: ContentLedgerParagraph,
  cellPath: string,
  contentOrder: number,
  paragraphIndex: number,
  tableCoordinates: number[],
  localUnsupported: string[],
  cellAmbiguousReasons: string[],
  observedNotes: Set<string>,
  seenNoteKeys: Set<string>,
): PreparedDocxTableNoteRef[] {
  const verified: PreparedDocxTableNoteRef[] = [];
  const ledgerNotes = ledgerParagraph.noteReferences ?? [];

  for (const xmlNote of xmlNotes) {
    if (xmlNote.noteId === null) {
      const code = `table-cell-note-reference-invalid:${cellPath}:content${contentOrder}`;
      localUnsupported.push(code);
      cellAmbiguousReasons.push(code);
    }
  }

  if (xmlNotes.length !== ledgerNotes.length) {
    const code = `table-cell-note-reference-mismatch:${cellPath}:content${contentOrder}`;
    localUnsupported.push(code);
    cellAmbiguousReasons.push(code);
    return verified;
  }

  for (let i = 0; i < xmlNotes.length; i++) {
    const xmlNote = xmlNotes[i];
    const ledgerNote = ledgerNotes[i];
    if (
      xmlNote.noteId === null ||
      xmlNote.kind !== ledgerNote.kind ||
      xmlNote.noteId !== ledgerNote.noteId ||
      xmlNote.anchorUtf16 !== ledgerNote.startUtf16 ||
      ledgerNote.startUtf16 !== ledgerNote.endUtf16
    ) {
      const code = `table-cell-note-reference-mismatch:${cellPath}:content${contentOrder}`;
      localUnsupported.push(code);
      cellAmbiguousReasons.push(code);
      continue;
    }
    if (ledgerNote.startUtf16 < 0 || ledgerNote.startUtf16 > ledgerParagraph.text.length) {
      const code = `table-cell-note-anchor-out-of-bounds:${cellPath}:content${contentOrder}`;
      localUnsupported.push(code);
      cellAmbiguousReasons.push(code);
      continue;
    }
    const noteKey = `${ledgerNote.kind}:${ledgerNote.noteId}`;
    if (seenNoteKeys.has(noteKey)) {
      const code = `duplicate-table-note-reference:${cellPath}:${noteKey}`;
      localUnsupported.push(code);
      cellAmbiguousReasons.push(code);
      continue;
    }
    seenNoteKeys.add(noteKey);
    observedNotes.add(`${ledgerNote.kind}-reference`);
    verified.push({
      kind: ledgerNote.kind,
      noteId: ledgerNote.noteId,
      anchorUtf16: ledgerNote.startUtf16,
      contentOrder,
      paragraphIndex,
      sourcePath: ledgerNote.sourcePath || ledgerParagraph.sourcePath,
      tableCoordinates: [...tableCoordinates],
    });
  }

  return verified;
}

function buildPreparedTable(
  tableNode: XmlNode,
  ledger: ContentLedgerTable,
  path: string,
  parentCoordinates: number[],
  depth: number,
  budget: ResourceBudget,
): BuildTableInternalResult {
  const localUnsupported: string[] = [];
  const observedMerges = new Set<string>();
  const observedNotes = new Set<string>();
  let hasVerifiedNotes = false;

  if (depth > MAX_TABLE_NESTING_DEPTH) {
    const codes = [
      `table-text-nesting-depth-exceeded:${path}`,
      `table-nesting-depth-exceeded:${path}`,
    ];
    return {
      table: {
        classification: 'unsupported',
        nativePlacement: 'blocked-goal-a',
        rows: [],
        unsupportedConstructs: codes,
        gridColumnCount: 0,
        cellSourceMap: [],
      },
      computedTableText: '',
      observedMerges,
      observedNotes,
      hasVerifiedNotes,
    };
  }

  if (!consumeNode(budget, path, localUnsupported)) {
    return {
      table: {
        classification: 'unsupported',
        nativePlacement: 'blocked-goal-a',
        rows: [],
        unsupportedConstructs: unique(localUnsupported),
        gridColumnCount: 0,
        cellSourceMap: [],
      },
      computedTableText: '',
      observedMerges,
      observedNotes,
      hasVerifiedNotes,
    };
  }

  for (const child of children(tableNode)) {
    if (!consumeNode(budget, path, localUnsupported)) break;
    if ('#text' in child) {
      if (String(child['#text'] ?? '').trim().length > 0) {
        localUnsupported.push(`table-child-unsupported:#text:${path}`);
      }
      continue;
    }
    if (!is(child, 'tr') && !is(child, 'tblPr') && !is(child, 'tblGrid')) {
      localUnsupported.push(`table-child-unsupported:${nodeTag(child) ?? 'unknown'}:${path}`);
    }
  }

  inspectTableProperties(tableNode, path, localUnsupported, budget);
  const declaredGridCols = readDeclaredGridColumns(tableNode, path, localUnsupported, budget);
  const xmlRows = children(tableNode).filter((item) => is(item, 'tr'));

  if (xmlRows.length !== ledger.rows.length) {
    localUnsupported.push(`table-row-shape-mismatch:${path}`);
  }

  const rows: PreparedDocxTable['rows'] = [];
  const computedRowTexts: string[] = [];
  const cellSourceMap: PreparedDocxCellSourceMapEntry[] = [];
  let priorVerticalMerges = new Map<number, ActiveVerticalMerge>();
  let expectedRowGridWidth: number | null = declaredGridCols;

  for (let rowIndex = 0; rowIndex < xmlRows.length; rowIndex++) {
    if (budget.exceeded) break;
    budget.totalRows += 1;
    if (budget.totalRows > MAX_TABLE_ROWS) {
      localUnsupported.push(`table-row-limit-exceeded:${path}:r${rowIndex}`);
      break;
    }

    const rowNode = xmlRows[rowIndex];
    const rowPath = `${path}:r${rowIndex}`;
    for (const rowChild of children(rowNode)) {
      if (!consumeNode(budget, rowPath, localUnsupported)) break;
      if ('#text' in rowChild) {
        if (String(rowChild['#text'] ?? '').trim().length > 0) {
          localUnsupported.push(`table-row-child-unsupported:#text:${rowPath}`);
        }
        continue;
      }
      if (!is(rowChild, 'tc') && !is(rowChild, 'trPr') && !is(rowChild, 'tblPrEx')) {
        localUnsupported.push(`table-row-child-unsupported:${nodeTag(rowChild) ?? 'unknown'}:${rowPath}`);
      }
    }
    inspectRowProperties(rowNode, rowPath, localUnsupported, budget);
    if (budget.exceeded) break;

    const xmlCells = children(rowNode).filter((item) => is(item, 'tc'));
    if (xmlCells.length === 0) {
      localUnsupported.push(`empty-table-row-without-cells:${rowPath}`);
    }
    const ledgerRow = ledger.rows[rowIndex];
    if (!ledgerRow) {
      localUnsupported.push(`table-row-missing-ledger:${rowPath}`);
      continue;
    }
    if (xmlCells.length !== ledgerRow.cells.length) {
      localUnsupported.push(`table-cell-shape-mismatch:${rowPath}`);
    }
    if (ledgerRow.sourceOrder !== rowIndex) {
      localUnsupported.push(`table-row-order-mismatch:${rowPath}`);
    }

    const cells: PreparedDocxTableCell[] = [];
    const computedCellTexts: string[] = [];
    let gridCursor = 0;
    let previousHorizontalMerge: MergeState = 'none';
    let activeHorizontalMergeOrigin: string | null = null;
    const nextVerticalMerges = new Map<number, ActiveVerticalMerge>();

    for (let cellIndex = 0; cellIndex < xmlCells.length; cellIndex++) {
      if (budget.exceeded) break;
      budget.totalCells += 1;
      if (budget.totalCells > MAX_TABLE_CELLS) {
        localUnsupported.push(`table-cell-limit-exceeded:${rowPath}c${cellIndex}`);
        break;
      }

      const ledgerCell = ledgerRow.cells[cellIndex];
      const cellPath = `${rowPath}c${cellIndex}`;
      if (!ledgerCell) {
        localUnsupported.push(`table-cell-missing-ledger:${cellPath}`);
        continue;
      }

      const cellAmbiguousReasons: string[] = [];
      const recordCellIssue = (code: string): void => {
        localUnsupported.push(code);
        cellAmbiguousReasons.push(code);
      };

      if (ledgerCell.sourceOrder !== cellIndex) {
        recordCellIssue(`table-cell-order-mismatch:${cellPath}`);
      }

      const cellCoordinates = [...parentCoordinates, rowIndex, cellIndex];

      const properties = mergeProperties(xmlCells[cellIndex], cellPath, localUnsupported, budget);
      cellAmbiguousReasons.push(...properties.ambiguousReasons);
      if (properties.gridSpan > 1) observedMerges.add('gridSpan');
      if (properties.hMerge !== 'none') observedMerges.add('hMerge');
      if (properties.vMerge !== 'none') observedMerges.add('vMerge');

      let mergeOriginCellPath: string | null = null;
      const priorVMerge = priorVerticalMerges.get(gridCursor);

      if (properties.vMerge === 'continue') {
        if (!priorVMerge || priorVMerge.gridSpan !== properties.gridSpan) {
          const suffix = depth === 0 ? `r${rowIndex}c${cellIndex}` : cellPath;
          recordCellIssue(`invalid-vertical-merge-continuation:${suffix}`);
        } else {
          mergeOriginCellPath = priorVMerge.originCellPath;
          priorVMerge.originMapEntry.rowSpan += 1;
          priorVMerge.originCell.rowSpan = priorVMerge.originMapEntry.rowSpan;
          nextVerticalMerges.set(gridCursor, priorVMerge);
        }
      }

      if (properties.hMerge === 'continue') {
        if (
          (previousHorizontalMerge !== 'restart' && previousHorizontalMerge !== 'continue') ||
          activeHorizontalMergeOrigin === null
        ) {
          const suffix = depth === 0 ? `r${rowIndex}c${cellIndex}` : cellPath;
          recordCellIssue(`invalid-horizontal-merge-continuation:${suffix}`);
        } else if (mergeOriginCellPath === null) {
          mergeOriginCellPath = activeHorizontalMergeOrigin;
        }
      } else if (properties.hMerge === 'restart') {
        activeHorizontalMergeOrigin = cellPath;
      } else {
        activeHorizontalMergeOrigin = null;
      }
      previousHorizontalMerge = properties.hMerge;

      const rawContents: XmlNode[] = [];
      for (const child of children(xmlCells[cellIndex])) {
        if (!consumeNode(budget, cellPath, localUnsupported)) {
          cellAmbiguousReasons.push(`table-xml-node-limit-exceeded:${cellPath}`);
          break;
        }
        if ('#text' in child) {
          if (String(child['#text'] ?? '').trim().length > 0) {
            recordCellIssue('table-cell-child-unsupported:#text');
          }
          continue;
        }
        if (is(child, 'p') || is(child, 'tbl')) {
          rawContents.push(child);
        } else if (!is(child, 'tcPr')) {
          recordCellIssue(`table-cell-child-unsupported:${nodeTag(child) ?? 'unknown'}`);
        }
      }

      if (rawContents.length !== ledgerCell.contents.length) {
        recordCellIssue(`table-cell-content-shape-mismatch:${cellPath}`);
      }

      const ledgerNested = ledgerCell.contents
        .filter((content): content is Extract<ContentLedgerCell['contents'][number], { kind: 'table' }> => content.kind === 'table')
        .map((content) => content.table);
      const nestedTables = ledgerNested.length ? ledgerNested : ledgerCell.nestedTables;
      const rawNestedCount = rawContents.filter((item) => is(item, 'tbl')).length;
      if (rawNestedCount !== nestedTables.length) {
        recordCellIssue(`nested-table-shape-mismatch:${cellPath}`);
      }

      const paragraphSources: PreparedDocxTableParagraphSource[] = [];
      const cellNoteRefs: PreparedDocxTableNoteRef[] = [];
      const contentOrderEntries: PreparedDocxCellSourceMapEntry['contentOrder'] = [];
      const preparedNested: PreparedDocxTable[] = [];
      const nestedTablePaths: string[] = [];
      const computedContentTextParts: string[] = [];
      let paragraphIdx = 0;
      let nestedTblIdx = 0;

      for (let contentIndex = 0; contentIndex < Math.max(rawContents.length, ledgerCell.contents.length); contentIndex++) {
        if (budget.exceeded) break;
        const xmlContent = rawContents[contentIndex];
        const ledgerContent = ledgerCell.contents[contentIndex];

        if (xmlContent && is(xmlContent, 'p')) {
          const extracted = extractAcceptedParagraphInfo(xmlContent, `${cellPath}:content${contentIndex}`, budget);
          for (const issue of extracted.issues) recordCellIssue(issue);
          computedContentTextParts.push(extracted.text);

          if (!ledgerContent) continue;
          if (ledgerContent.sourceOrder !== contentIndex || ledgerContent.kind !== 'paragraph') {
            recordCellIssue(`table-cell-content-order-mismatch:${cellPath}`);
            continue;
          }
          if (extracted.text !== ledgerContent.paragraph.text) {
            recordCellIssue(`table-cell-paragraph-text-mismatch:${cellPath}:content${contentIndex}`);
          }
          const verifiedNotes = validateParagraphNotes(
            extracted.noteRefs,
            ledgerContent.paragraph,
            cellPath,
            contentIndex,
            paragraphIdx,
            cellCoordinates,
            localUnsupported,
            cellAmbiguousReasons,
            observedNotes,
            budget.seenNoteKeys,
          );
          if (verifiedNotes.length > 0) {
            hasVerifiedNotes = true;
            cellNoteRefs.push(...verifiedNotes);
          }
          const pSourcePath = ledgerContent.paragraph.sourcePath || `${cellPath}/p[${paragraphIdx}]`;
          paragraphSources.push({
            sourceOrder: paragraphIdx,
            contentOrder: contentIndex,
            sourcePath: pSourcePath,
            text: ledgerContent.paragraph.text,
            isEmpty: ledgerContent.paragraph.text.length === 0 && verifiedNotes.length === 0,
            noteReferences: verifiedNotes,
          });
          contentOrderEntries.push({
            kind: 'paragraph',
            sourceOrder: contentIndex,
            sourcePath: pSourcePath,
          });
          paragraphIdx += 1;
        } else if (xmlContent && is(xmlContent, 'tbl')) {
          const nestedIndex = nestedTblIdx++;
          const nestedPath = `${cellPath}:tbl${nestedIndex}`;
          const nestedLedger = nestedTables[nestedIndex];
          if (nestedLedger) {
            nestedTablePaths.push(nestedPath);
            const nestedResult = buildPreparedTable(
              xmlContent,
              nestedLedger,
              nestedPath,
              [...cellCoordinates, nestedIndex],
              depth + 1,
              budget,
            );
            preparedNested.push(nestedResult.table);
            computedContentTextParts.push(nestedResult.computedTableText);
            localUnsupported.push(...nestedResult.table.unsupportedConstructs);
            for (const m of nestedResult.observedMerges) observedMerges.add(m);
            for (const n of nestedResult.observedNotes) observedNotes.add(n);
            if (nestedResult.hasVerifiedNotes) hasVerifiedNotes = true;
          } else {
            computedContentTextParts.push('');
          }

          if (!ledgerContent) continue;
          if (ledgerContent.sourceOrder !== contentIndex || ledgerContent.kind !== 'table') {
            recordCellIssue(`table-cell-content-order-mismatch:${cellPath}`);
            continue;
          }
          contentOrderEntries.push({
            kind: 'table',
            sourceOrder: contentIndex,
            sourcePath: nestedPath,
          });
        }
      }

      const computedCellText = computedContentTextParts.join('\n');
      computedCellTexts.push(computedCellText);
      if (computedCellText !== ledgerCell.text) {
        recordCellIssue(`table-cell-text-mismatch:${cellPath}`);
      }

      if (ledgerCell.paragraphs.length > 0) {
        const contentParagraphs = ledgerCell.contents
          .filter((item): item is Extract<ContentLedgerCell['contents'][number], { kind: 'paragraph' }> => item.kind === 'paragraph')
          .map((item) => item.paragraph);
        if (
          ledgerCell.paragraphs.length !== contentParagraphs.length ||
          ledgerCell.paragraphs.some(
            (p, idx) => p.text !== contentParagraphs[idx]?.text || p.sourcePath !== contentParagraphs[idx]?.sourcePath,
          )
        ) {
          recordCellIssue(`table-cell-paragraph-ledger-mismatch:${cellPath}`);
        }
      }

      const isMergeContinuation = properties.vMerge === 'continue' || properties.hMerge === 'continue';
      if (isMergeContinuation && cellNoteRefs.length > 0) {
        recordCellIssue(`ambiguous-merged-continuation-note-reference:${cellPath}`);
      }
      if (isMergeContinuation && rawNestedCount > 0) {
        recordCellIssue(`ambiguous-merged-continuation-nested-table:${cellPath}`);
      }

      const contents = ledgerCell.contents.map((content, contentIndex) => {
        if (content.sourceOrder !== contentIndex) {
          recordCellIssue(`table-cell-content-order-mismatch:${cellPath}`);
        }
        return { kind: content.kind, sourceOrder: content.sourceOrder };
      });
      if (!contents.length && (ledgerCell.paragraphs.length || nestedTables.length)) {
        recordCellIssue(`table-content-order-unavailable:${cellPath}`);
      }

      const isEmpty =
        ledgerCell.text.length === 0 &&
        preparedNested.length === 0 &&
        cellNoteRefs.length === 0;

      const preparedCell: PreparedDocxTableCell = {
        sourceOrder: ledgerCell.sourceOrder,
        gridStart: gridCursor,
        gridSpan: properties.gridSpan,
        horizontalMerge: properties.hMerge,
        verticalMerge: properties.vMerge,
        text: ledgerCell.text,
        contents,
        nestedTables: preparedNested,
        cellPath,
        rowSpan: 1,
        mergeOriginCellPath,
        isEmpty,
        paragraphs: paragraphSources,
        noteReferences: cellNoteRefs,
      };

      const uniqueAmbiguous = unique(cellAmbiguousReasons);
      const mapEntry: PreparedDocxCellSourceMapEntry = {
        cellPath,
        tablePath: path,
        nestingDepth: depth,
        rowIndex,
        cellIndex,
        gridStart: gridCursor,
        gridEnd: gridCursor + properties.gridSpan,
        gridSpan: properties.gridSpan,
        rowSpan: 1,
        horizontalMerge: properties.hMerge,
        verticalMerge: properties.vMerge,
        mergeOriginCellPath,
        isEmpty,
        text: ledgerCell.text,
        sourceOrderPath: cellCoordinates,
        contentOrder: contentOrderEntries,
        paragraphs: paragraphSources,
        nestedTablePaths,
        noteReferences: cellNoteRefs,
        mappingStatus: uniqueAmbiguous.length > 0 ? 'ambiguous' : 'mapped',
        ambiguousReasons: uniqueAmbiguous,
      };

      if (properties.vMerge === 'restart') {
        nextVerticalMerges.set(gridCursor, {
          gridSpan: properties.gridSpan,
          originCellPath: cellPath,
          originCell: preparedCell,
          originMapEntry: mapEntry,
        });
      }

      cells.push(preparedCell);
      cellSourceMap.push(mapEntry);
      gridCursor += properties.gridSpan;
    }

    if (ledgerRow.cells.length > xmlCells.length) {
      localUnsupported.push(`table-cell-missing-xml:${rowPath}`);
    }

    if (declaredGridCols !== null && gridCursor !== declaredGridCols) {
      localUnsupported.push(`table-grid-column-count-mismatch:${rowPath}`);
    } else if (expectedRowGridWidth === null) {
      expectedRowGridWidth = gridCursor;
    } else if (gridCursor !== expectedRowGridWidth) {
      localUnsupported.push(`inconsistent-row-grid-width:${rowPath}`);
    }

    rows.push({ sourceOrder: rowIndex, cells });
    computedRowTexts.push(computedCellTexts.join('\t'));
    priorVerticalMerges = nextVerticalMerges;
  }

  for (const finding of ledger.unsupportedConstructs) {
    if (finding.startsWith('merged-or-spanned-table-cell:')) {
      const kind = finding.split(':').at(-1);
      if (!kind || !observedMerges.has(kind)) {
        localUnsupported.push(`unresolved-ledger-merge-construct:${finding}`);
      }
      continue;
    }
    if (finding === 'footnote-reference' || finding === 'endnote-reference') {
      if (!observedNotes.has(finding)) {
        localUnsupported.push(`unresolved-ledger-note-construct:${finding}`);
      }
      continue;
    }
    localUnsupported.push(`ledger:${finding}`);
  }

  if (ledger.classification === 'unsupported' && ledger.unsupportedConstructs.length === 0) {
    localUnsupported.push(`ledger-unsupported-classification-unexplained:${path}`);
  }

  const findings = unique(localUnsupported);
  const classification: PreparedDocxTable['classification'] =
    findings.length > 0
      ? 'unsupported'
      : hasVerifiedNotes || ledger.classification === 'review-required'
        ? 'review-required'
        : 'preparation-ready';

  return {
    table: {
      classification,
      nativePlacement: 'blocked-goal-a',
      rows,
      unsupportedConstructs: findings,
      gridColumnCount: expectedRowGridWidth ?? 0,
      cellSourceMap,
    },
    computedTableText: computedRowTexts.join('\n'),
    observedMerges,
    observedNotes,
    hasVerifiedNotes,
  };
}

/**
 * Maps Word table merge declarations, empty cells, nested tables, multiple paragraphs,
 * and cell-local note references onto the Content Ledger's ordered cell tree.
 * This is structural preparation only; native placement still requires Goal A.
 */
export function prepareDocxTablePlacement(tableXml: string, ledger: ContentLedgerTable): PreparedDocxTable {
  if (Buffer.byteLength(tableXml, 'utf8') > MAX_TABLE_XML_BYTES) {
    return {
      classification: 'unsupported',
      nativePlacement: 'blocked-goal-a',
      rows: [],
      unsupportedConstructs: ['table-xml-size-limit-exceeded'],
      gridColumnCount: 0,
      cellSourceMap: [],
    };
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(tableXml)) {
    return {
      classification: 'unsupported',
      nativePlacement: 'blocked-goal-a',
      rows: [],
      unsupportedConstructs: ['unsafe-xml-declaration'],
      gridColumnCount: 0,
      cellSourceMap: [],
    };
  }
  if (XMLValidator.validate(tableXml) !== true) {
    return {
      classification: 'unsupported',
      nativePlacement: 'blocked-goal-a',
      rows: [],
      unsupportedConstructs: ['malformed-table-xml'],
      gridColumnCount: 0,
      cellSourceMap: [],
    };
  }
  let rootInspection: { tables: XmlNode[]; hasUnexpectedSiblings: boolean };
  try {
    rootInspection = getRootTableInspection(tableXml);
  } catch {
    return {
      classification: 'unsupported',
      nativePlacement: 'blocked-goal-a',
      rows: [],
      unsupportedConstructs: ['table-xml-parser-refused'],
      gridColumnCount: 0,
      cellSourceMap: [],
    };
  }
  if (rootInspection.tables.length === 0) {
    return {
      classification: 'unsupported',
      nativePlacement: 'blocked-goal-a',
      rows: [],
      unsupportedConstructs: ['table-xml-root-missing'],
      gridColumnCount: 0,
      cellSourceMap: [],
    };
  }
  if (rootInspection.tables.length > 1) {
    return {
      classification: 'unsupported',
      nativePlacement: 'blocked-goal-a',
      rows: [],
      unsupportedConstructs: ['multiple-root-tables-unsupported'],
      gridColumnCount: 0,
      cellSourceMap: [],
    };
  }
  if (rootInspection.hasUnexpectedSiblings) {
    return {
      classification: 'unsupported',
      nativePlacement: 'blocked-goal-a',
      rows: [],
      unsupportedConstructs: ['unexpected-sibling-content-outside-table'],
      gridColumnCount: 0,
      cellSourceMap: [],
    };
  }

  const budget: ResourceBudget = {
    nodesVisited: 0,
    exceeded: false,
    totalRows: 0,
    totalCells: 0,
    seenNoteKeys: new Set<string>(),
  };
  const result = buildPreparedTable(rootInspection.tables[0], ledger, 'table', [], 0, budget);
  return result.table;
}
