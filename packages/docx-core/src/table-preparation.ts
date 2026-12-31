import { XMLValidator } from 'fast-xml-parser';
import type { ContentLedgerTable } from './content-ledger.ts';
import {
  children,
  consumeNode,
  getRootTableInspection,
  is,
  unique,
  type ResourceBudget,
  type RootTableInspection,
  type XmlNode,
} from './table-xml.ts';
import {
  assemblePreparedCell,
  collectRawCellContents,
  extractLedgerNestedTables,
  processAllCellContents,
  verifyCellConsistencyAndOrder,
} from './w02-table-review/cell-content-and-notes.ts';
import {
  inspectRowChildren,
  inspectRowProperties,
  inspectTableChildren,
  inspectTableProperties,
  readCellMergeProperties,
  readDeclaredGridColumns,
  resolveCellMergeOrigin,
} from './w02-table-review/properties-and-merges.ts';
import {
  createCellBuildState,
  createRowMergeTracker,
  createTableAccumulator,
  createUnsupportedTable,
  MAX_TABLE_CELLS,
  MAX_TABLE_NESTING_DEPTH,
  MAX_TABLE_ROWS,
  MAX_TABLE_XML_BYTES,
  recordCellIssue,
  type BuildTableInternalResult,
  type CellBuildContext,
  type PreparedDocxTable,
  type PreparedDocxTableCell,
  type RowBuildContext,
  type RowMergeTracker,
  type TableAccumulator,
  type TableBuildContext,
} from './w02-table-review/types.ts';

export type {
  PreparedDocxCellSourceMapEntry,
  PreparedDocxTable,
  PreparedDocxTableCell,
  PreparedDocxTableNoteRef,
  PreparedDocxTableParagraphSource,
} from './w02-table-review/types.ts';

function buildEmptyInternalResult(reasons: string[]): BuildTableInternalResult {
  return {
    table: createUnsupportedTable(reasons),
    computedTableText: '',
    observedMerges: new Set<string>(),
    observedNotes: new Set<string>(),
    hasVerifiedNotes: false,
  };
}

function processSingleCell(
  cellCtx: CellBuildContext,
  rowCells: PreparedDocxTableCell[],
): { computedCellText: string; gridSpan: number } {
  const cellState = createCellBuildState();
  const { ledgerCell, cellPath, gridCursor, tableAcc, rowMerge } = cellCtx;

  if (ledgerCell.sourceOrder !== cellCtx.cellIndex) {
    recordCellIssue(tableAcc, cellState, `table-cell-order-mismatch:${cellPath}`);
  }

  const props = readCellMergeProperties(cellCtx, cellState);
  const mergeOriginCellPath = resolveCellMergeOrigin(cellCtx, cellState, props);
  const rawContents = collectRawCellContents(cellCtx, cellState);

  if (rawContents.length !== ledgerCell.contents.length) {
    recordCellIssue(tableAcc, cellState, `table-cell-content-shape-mismatch:${cellPath}`);
  }

  const nestedTables = extractLedgerNestedTables(ledgerCell);
  const rawNestedCount = rawContents.filter((item) => is(item, 'tbl')).length;
  if (rawNestedCount !== nestedTables.length) {
    recordCellIssue(tableAcc, cellState, `nested-table-shape-mismatch:${cellPath}`);
  }

  processAllCellContents({
    rawContents,
    cellCtx,
    cellState,
    nestedTables,
    buildNested: buildPreparedTable,
  });
  const { computedCellText, contents } = verifyCellConsistencyAndOrder({
    cellCtx,
    cellState,
    props,
    rawNestedCount,
    nestedTables,
  });
  const { cell, mapEntry } = assemblePreparedCell({
    cellCtx,
    cellState,
    props,
    mergeOriginCellPath,
    contents,
  });

  if (props.vMerge === 'restart') {
    rowMerge.nextVerticalMerges.set(gridCursor, {
      gridSpan: props.gridSpan,
      originCellPath: cellPath,
      originCell: cell,
      originMapEntry: mapEntry,
    });
  }

  rowCells.push(cell);
  tableAcc.cellSourceMap.push(mapEntry);
  return { computedCellText, gridSpan: props.gridSpan };
}

function recordRowGridWidth(rowPath: string, gridCursor: number, tableAcc: TableAccumulator): void {
  if (tableAcc.declaredGridCols !== null && gridCursor !== tableAcc.declaredGridCols) {
    tableAcc.localUnsupported.push(`table-grid-column-count-mismatch:${rowPath}`);
  } else if (tableAcc.expectedRowGridWidth === null) {
    tableAcc.expectedRowGridWidth = gridCursor;
  } else if (gridCursor !== tableAcc.expectedRowGridWidth) {
    tableAcc.localUnsupported.push(`inconsistent-row-grid-width:${rowPath}`);
  }
}

function processRowCells(
  xmlCells: XmlNode[],
  ledgerRow: ContentLedgerTable['rows'][number],
  rowCtx: RowBuildContext,
  rowMerge: RowMergeTracker,
): { cells: PreparedDocxTableCell[]; computedCellTexts: string[]; gridCursor: number } {
  const { rowIndex, rowPath, tableCtx, tableAcc } = rowCtx;
  const cells: PreparedDocxTableCell[] = [];
  const computedCellTexts: string[] = [];
  let gridCursor = 0;

  for (let cellIndex = 0; cellIndex < xmlCells.length; cellIndex++) {
    if (tableCtx.budget.exceeded) break;
    tableCtx.budget.totalCells += 1;
    const cellPath = `${rowPath}c${cellIndex}`;
    if (tableCtx.budget.totalCells > MAX_TABLE_CELLS) {
      tableAcc.localUnsupported.push(`table-cell-limit-exceeded:${cellPath}`);
      break;
    }
    const ledgerCell = ledgerRow.cells[cellIndex];
    if (!ledgerCell) {
      tableAcc.localUnsupported.push(`table-cell-missing-ledger:${cellPath}`);
      continue;
    }
    const outcome = processSingleCell(
      {
        cellNode: xmlCells[cellIndex],
        ledgerCell,
        rowIndex,
        cellIndex,
        cellPath,
        cellCoordinates: [...tableCtx.parentCoordinates, rowIndex, cellIndex],
        gridCursor,
        tableCtx,
        tableAcc,
        rowMerge,
      },
      cells,
    );
    computedCellTexts.push(outcome.computedCellText);
    gridCursor += outcome.gridSpan;
  }

  return { cells, computedCellTexts, gridCursor };
}

function processTableRow(rowCtx: RowBuildContext): void {
  const { rowNode, rowIndex, rowPath, tableCtx, tableAcc } = rowCtx;
  inspectRowChildren(rowCtx);
  inspectRowProperties(rowCtx);
  if (tableCtx.budget.exceeded) return;

  const xmlCells = children(rowNode).filter((item) => is(item, 'tc'));
  if (xmlCells.length === 0) {
    tableAcc.localUnsupported.push(`empty-table-row-without-cells:${rowPath}`);
  }
  const ledgerRow = tableCtx.ledger.rows[rowIndex];
  if (!ledgerRow) {
    tableAcc.localUnsupported.push(`table-row-missing-ledger:${rowPath}`);
    return;
  }
  if (xmlCells.length !== ledgerRow.cells.length) {
    tableAcc.localUnsupported.push(`table-cell-shape-mismatch:${rowPath}`);
  }
  if (ledgerRow.sourceOrder !== rowIndex) {
    tableAcc.localUnsupported.push(`table-row-order-mismatch:${rowPath}`);
  }

  const rowMerge = createRowMergeTracker();
  const { cells, computedCellTexts, gridCursor } = processRowCells(xmlCells, ledgerRow, rowCtx, rowMerge);

  if (ledgerRow.cells.length > xmlCells.length) {
    tableAcc.localUnsupported.push(`table-cell-missing-xml:${rowPath}`);
  }
  recordRowGridWidth(rowPath, gridCursor, tableAcc);
  tableAcc.rows.push({ sourceOrder: rowIndex, cells });
  tableAcc.computedRowTexts.push(computedCellTexts.join('\t'));
  tableAcc.priorVerticalMerges = rowMerge.nextVerticalMerges;
}

function reconcileSingleLedgerFinding(finding: string, acc: TableAccumulator): void {
  if (finding.startsWith('merged-or-spanned-table-cell:')) {
    const kind = finding.split(':').at(-1);
    if (!kind || !acc.observedMerges.has(kind)) {
      acc.localUnsupported.push(`unresolved-ledger-merge-construct:${finding}`);
    }
    return;
  }
  if (finding === 'footnote-reference' || finding === 'endnote-reference') {
    if (!acc.observedNotes.has(finding)) {
      acc.localUnsupported.push(`unresolved-ledger-note-construct:${finding}`);
    }
    return;
  }
  acc.localUnsupported.push(`ledger:${finding}`);
}

function reconcileLedgerConstructs(ctx: TableBuildContext, acc: TableAccumulator): void {
  for (const finding of ctx.ledger.unsupportedConstructs) {
    reconcileSingleLedgerFinding(finding, acc);
  }
  if (ctx.ledger.classification === 'unsupported' && ctx.ledger.unsupportedConstructs.length === 0) {
    acc.localUnsupported.push(`ledger-unsupported-classification-unexplained:${ctx.path}`);
  }
}

function resolveTableClassification(
  findings: string[],
  ctx: TableBuildContext,
  acc: TableAccumulator,
): PreparedDocxTable['classification'] {
  if (findings.length > 0) return 'unsupported';
  if (acc.hasVerifiedNotes || ctx.ledger.classification === 'review-required') {
    return 'review-required';
  }
  return 'preparation-ready';
}

function buildPreparedTable(ctx: TableBuildContext): BuildTableInternalResult {
  if (ctx.depth > MAX_TABLE_NESTING_DEPTH) {
    return buildEmptyInternalResult([
      `table-text-nesting-depth-exceeded:${ctx.path}`,
      `table-nesting-depth-exceeded:${ctx.path}`,
    ]);
  }

  const acc = createTableAccumulator();
  if (!consumeNode(ctx.budget, ctx.path, acc.localUnsupported)) {
    return buildEmptyInternalResult(unique(acc.localUnsupported));
  }

  inspectTableChildren(ctx, acc);
  inspectTableProperties(ctx, acc);
  acc.declaredGridCols = readDeclaredGridColumns(ctx, acc);
  acc.expectedRowGridWidth = acc.declaredGridCols;

  const xmlRows = children(ctx.tableNode).filter((item) => is(item, 'tr'));
  if (xmlRows.length !== ctx.ledger.rows.length) {
    acc.localUnsupported.push(`table-row-shape-mismatch:${ctx.path}`);
  }

  for (let rowIndex = 0; rowIndex < xmlRows.length; rowIndex++) {
    if (ctx.budget.exceeded) break;
    ctx.budget.totalRows += 1;
    if (ctx.budget.totalRows > MAX_TABLE_ROWS) {
      acc.localUnsupported.push(`table-row-limit-exceeded:${ctx.path}:r${rowIndex}`);
      break;
    }
    processTableRow({
      rowNode: xmlRows[rowIndex],
      rowIndex,
      rowPath: `${ctx.path}:r${rowIndex}`,
      tableCtx: ctx,
      tableAcc: acc,
    });
  }

  reconcileLedgerConstructs(ctx, acc);
  const findings = unique(acc.localUnsupported);

  return {
    table: {
      classification: resolveTableClassification(findings, ctx, acc),
      nativePlacement: 'blocked-goal-a',
      rows: acc.rows,
      unsupportedConstructs: findings,
      gridColumnCount: acc.expectedRowGridWidth ?? 0,
      cellSourceMap: acc.cellSourceMap,
      ...(acc.headerRowIndices.length > 0 ? { headerRowIndices: acc.headerRowIndices } : {}),
    },
    computedTableText: acc.computedRowTexts.join('\n'),
    observedMerges: acc.observedMerges,
    observedNotes: acc.observedNotes,
    hasVerifiedNotes: acc.hasVerifiedNotes,
  };
}

function validateRootTableXml(tableXml: string): { tableNode: XmlNode } | { failureCode: string } {
  if (Buffer.byteLength(tableXml, 'utf8') > MAX_TABLE_XML_BYTES) {
    return { failureCode: 'table-xml-size-limit-exceeded' };
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(tableXml)) {
    return { failureCode: 'unsafe-xml-declaration' };
  }
  if (XMLValidator.validate(tableXml) !== true) {
    return { failureCode: 'malformed-table-xml' };
  }
  let inspection: RootTableInspection;
  try {
    inspection = getRootTableInspection(tableXml);
  } catch {
    return { failureCode: 'table-xml-parser-refused' };
  }
  if (inspection.tables.length === 0) return { failureCode: 'table-xml-root-missing' };
  if (inspection.tables.length > 1) return { failureCode: 'multiple-root-tables-unsupported' };
  if (inspection.hasUnexpectedSiblings) return { failureCode: 'unexpected-sibling-content-outside-table' };
  return { tableNode: inspection.tables[0] };
}

/**
 * Maps Word table merge declarations, empty cells, nested tables, multiple paragraphs,
 * and cell-local note references onto the Content Ledger's ordered cell tree.
 * This is structural preparation only; native placement still requires Goal A.
 */
export function prepareDocxTablePlacement(tableXml: string, ledger: ContentLedgerTable): PreparedDocxTable {
  const validated = validateRootTableXml(tableXml);
  if ('failureCode' in validated) {
    return createUnsupportedTable([validated.failureCode]);
  }

  const budget: ResourceBudget = {
    nodesVisited: 0,
    exceeded: false,
    totalRows: 0,
    totalCells: 0,
    seenNoteKeys: new Set<string>(),
  };
  const result = buildPreparedTable({
    tableNode: validated.tableNode,
    ledger,
    path: 'table',
    parentCoordinates: [],
    depth: 0,
    budget,
  });
  return result.table;
}
