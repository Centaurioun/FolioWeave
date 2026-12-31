import {
  attr,
  children,
  consumeNode,
  hasNonEmptyText,
  is,
  localTagName,
  nodeTag,
  parseStrictNonNegativeInt,
  type XmlNode,
} from '../table-xml.ts';
import {
  MAX_GRID_SPAN,
  recordCellIssue,
  type CellBuildContext,
  type CellBuildState,
  type CellMergeInfo,
  type MergeState,
  type RowBuildContext,
  type TableAccumulator,
  type TableBuildContext,
} from './types.ts';

const ALLOWED_TABLE_CHILDREN = new Set(['tr', 'tblPr', 'tblGrid']);
const ALLOWED_ROW_CHILDREN = new Set(['tc', 'trPr', 'tblPrEx']);
const ROW_GRID_OFFSET_TAGS = new Set(['gridBefore', 'gridAfter']);
const TRACKED_ROW_CHANGE_TAGS = new Set(['trPrChange', 'ins', 'del']);
const TRACKED_CELL_CHANGE_TAGS = new Set(['tcPrChange', 'cellIns', 'cellDel', 'cellMerge']);

function inspectTablePropertyBlock(
  tblPr: XmlNode,
  ctx: TableBuildContext,
  acc: TableAccumulator,
): void {
  if (!consumeNode(ctx.budget, ctx.path, acc.localUnsupported)) return;
  for (const prop of children(tblPr)) {
    if (!consumeNode(ctx.budget, ctx.path, acc.localUnsupported)) return;
    if (!('#text' in prop) && is(prop, 'tblPrChange')) {
      acc.localUnsupported.push(`tracked-table-property-change:${ctx.path}`);
    }
  }
}

export function inspectTableProperties(ctx: TableBuildContext, acc: TableAccumulator): void {
  const tblPrNodes = children(ctx.tableNode).filter((child) => is(child, 'tblPr'));
  for (const tblPr of tblPrNodes) {
    inspectTablePropertyBlock(tblPr, ctx, acc);
    if (ctx.budget.exceeded) return;
  }
}

function inspectAllowedChildren(params: {
  parent: XmlNode;
  allowed: ReadonlySet<string>;
  issuePrefix: string;
  budget: TableBuildContext['budget'];
  path: string;
  localUnsupported: string[];
}): void {
  const { parent, allowed, issuePrefix, budget, path, localUnsupported } = params;
  for (const child of children(parent)) {
    if (!consumeNode(budget, path, localUnsupported)) return;
    if ('#text' in child) {
      if (hasNonEmptyText(child)) localUnsupported.push(`${issuePrefix}:#text:${path}`);
      continue;
    }
    const local = localTagName(child);
    if (local === null || !allowed.has(local)) {
      localUnsupported.push(`${issuePrefix}:${nodeTag(child) ?? 'unknown'}:${path}`);
    }
  }
}

export function inspectTableChildren(ctx: TableBuildContext, acc: TableAccumulator): void {
  inspectAllowedChildren({
    parent: ctx.tableNode,
    allowed: ALLOWED_TABLE_CHILDREN,
    issuePrefix: 'table-child-unsupported',
    budget: ctx.budget,
    path: ctx.path,
    localUnsupported: acc.localUnsupported,
  });
}

function inspectSingleTableGrid(
  grid: XmlNode,
  ctx: TableBuildContext,
  acc: TableAccumulator,
): boolean {
  if (!consumeNode(ctx.budget, ctx.path, acc.localUnsupported)) return false;
  for (const child of children(grid)) {
    if (!consumeNode(ctx.budget, ctx.path, acc.localUnsupported)) return false;
    if ('#text' in child) {
      if (hasNonEmptyText(child)) {
        acc.localUnsupported.push(`table-grid-child-unsupported:#text:${ctx.path}`);
      }
      continue;
    }
    if (is(child, 'tblGridChange')) {
      acc.localUnsupported.push(`tracked-table-grid-change:${ctx.path}`);
    } else if (!is(child, 'gridCol')) {
      acc.localUnsupported.push(`table-grid-child-unsupported:${nodeTag(child) ?? 'unknown'}:${ctx.path}`);
    }
  }
  return true;
}

export function readDeclaredGridColumns(ctx: TableBuildContext, acc: TableAccumulator): number | null {
  const grids = children(ctx.tableNode).filter((child) => is(child, 'tblGrid'));
  if (grids.length === 0) return null;
  if (grids.length > 1) {
    acc.localUnsupported.push(`duplicate-table-grid:${ctx.path}`);
  }
  for (const grid of grids) {
    if (!inspectSingleTableGrid(grid, ctx, acc)) return null;
  }
  const gridCols = children(grids[0]).filter((child) => is(child, 'gridCol'));
  if (gridCols.length > MAX_GRID_SPAN) {
    acc.localUnsupported.push(`table-grid-column-limit-exceeded:${ctx.path}`);
  }
  return gridCols.length;
}

export function inspectRowChildren(rowCtx: RowBuildContext): void {
  const { rowNode, rowPath, tableCtx, tableAcc } = rowCtx;
  inspectAllowedChildren({
    parent: rowNode,
    allowed: ALLOWED_ROW_CHILDREN,
    issuePrefix: 'table-row-child-unsupported',
    budget: tableCtx.budget,
    path: rowPath,
    localUnsupported: tableAcc.localUnsupported,
  });
}

function isEnabledHeaderToggle(prop: XmlNode): boolean {
  const val = attr(prop, 'val');
  return val !== '0' && val !== 'false' && val !== 'off';
}

function inspectSingleRowProperty(prop: XmlNode, rowCtx: RowBuildContext): void {
  const { rowIndex, rowPath, tableAcc } = rowCtx;
  const local = localTagName(prop);
  if (local === null) return;
  if (local === 'tblHeader') {
    if (isEnabledHeaderToggle(prop) && !tableAcc.headerRowIndices.includes(rowIndex)) {
      tableAcc.headerRowIndices.push(rowIndex);
    }
    return;
  }
  if (ROW_GRID_OFFSET_TAGS.has(local)) {
    const value = parseStrictNonNegativeInt(attr(prop, 'val'));
    if (value === null) tableAcc.localUnsupported.push(`invalid-row-${local}:${rowPath}`);
    else if (value > 0) tableAcc.localUnsupported.push(`row-grid-offset-unsupported:${rowPath}:${local}`);
    return;
  }
  if (TRACKED_ROW_CHANGE_TAGS.has(local)) {
    tableAcc.localUnsupported.push(`tracked-table-row-change:${rowPath}:${nodeTag(prop) ?? 'unknown'}`);
  }
}

export function inspectRowProperties(rowCtx: RowBuildContext): void {
  const { rowNode, rowPath, tableCtx, tableAcc } = rowCtx;
  const trPrNodes = children(rowNode).filter((child) => is(child, 'trPr'));
  for (const trPr of trPrNodes) {
    if (!consumeNode(tableCtx.budget, rowPath, tableAcc.localUnsupported)) return;
    for (const prop of children(trPr)) {
      if (!consumeNode(tableCtx.budget, rowPath, tableAcc.localUnsupported)) return;
      if (!('#text' in prop)) inspectSingleRowProperty(prop, rowCtx);
    }
  }
}

function inspectCellPropertyBlocks(
  tcPrNodes: XmlNode[],
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
): boolean {
  const { cellPath, tableCtx, tableAcc } = cellCtx;
  for (const tcPr of tcPrNodes) {
    if (!consumeNode(tableCtx.budget, cellPath, tableAcc.localUnsupported)) return false;
    for (const prop of children(tcPr)) {
      if (!consumeNode(tableCtx.budget, cellPath, tableAcc.localUnsupported)) return false;
      if ('#text' in prop) continue;
      const local = localTagName(prop);
      if (local !== null && TRACKED_CELL_CHANGE_TAGS.has(local)) {
        recordCellIssue(tableAcc, cellState, `tracked-table-cell-change:${cellPath}:${nodeTag(prop) ?? 'unknown'}`);
      }
    }
  }
  return true;
}

function parseCellGridSpan(
  properties: XmlNode[],
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
): number {
  const { cellPath, tableAcc } = cellCtx;
  const spans = properties.filter((property) => is(property, 'gridSpan'));
  if (spans.length > 1) {
    recordCellIssue(tableAcc, cellState, `duplicate-grid-span:${cellPath}`);
  }
  if (spans.length === 0) return 1;
  const value = parseStrictNonNegativeInt(attr(spans[0], 'val'));
  if (value === null || value < 1) {
    recordCellIssue(tableAcc, cellState, `invalid-grid-span:${cellPath}`);
    return 1;
  }
  if (value > MAX_GRID_SPAN) {
    recordCellIssue(tableAcc, cellState, `grid-span-limit-exceeded:${cellPath}`);
    return 1;
  }
  return value;
}

function isContinueMergeVal(value: string | null): boolean {
  return value === null || value === '' || value === 'continue';
}

function parseCellMergeAxis(
  properties: XmlNode[],
  axis: 'hMerge' | 'vMerge',
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
): MergeState {
  const { cellPath, tableAcc } = cellCtx;
  const nodes = properties.filter((property) => is(property, axis));
  if (nodes.length > 1) {
    recordCellIssue(tableAcc, cellState, `duplicate-${axis}:${cellPath}`);
  }
  if (nodes.length === 0) return 'none';
  const value = attr(nodes[0], 'val');
  if (value === 'restart') return 'restart';
  if (isContinueMergeVal(value)) return 'continue';
  recordCellIssue(tableAcc, cellState, `invalid-${axis}:${cellPath}:${value}`);
  return 'none';
}

function recordObservedAndConflictingMerges(
  props: CellMergeInfo,
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
): void {
  const { cellPath, tableAcc } = cellCtx;
  if (props.hMerge !== 'none' && props.gridSpan > 1) {
    recordCellIssue(tableAcc, cellState, `ambiguous-horizontal-merge-with-grid-span:${cellPath}`);
  }
  if (props.hMerge !== 'none' && props.vMerge !== 'none') {
    recordCellIssue(tableAcc, cellState, `ambiguous-combined-merge:${cellPath}`);
  }
  if (props.gridSpan > 1) tableAcc.observedMerges.add('gridSpan');
  if (props.hMerge !== 'none') tableAcc.observedMerges.add('hMerge');
  if (props.vMerge !== 'none') tableAcc.observedMerges.add('vMerge');
}

export function readCellMergeProperties(
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
): CellMergeInfo {
  const { cellNode, cellPath, tableAcc } = cellCtx;
  const tcPrNodes = children(cellNode).filter((child) => is(child, 'tcPr'));
  if (tcPrNodes.length > 1) {
    recordCellIssue(tableAcc, cellState, `duplicate-table-cell-properties:${cellPath}`);
  }
  if (!inspectCellPropertyBlocks(tcPrNodes, cellCtx, cellState)) {
    return { gridSpan: 1, hMerge: 'none', vMerge: 'none' };
  }
  const properties = tcPrNodes[0] ? children(tcPrNodes[0]) : [];
  const props: CellMergeInfo = {
    gridSpan: parseCellGridSpan(properties, cellCtx, cellState),
    hMerge: parseCellMergeAxis(properties, 'hMerge', cellCtx, cellState),
    vMerge: parseCellMergeAxis(properties, 'vMerge', cellCtx, cellState),
  };
  recordObservedAndConflictingMerges(props, cellCtx, cellState);
  return props;
}

function mergeErrorSuffix(cellCtx: CellBuildContext): string {
  return cellCtx.tableCtx.depth === 0
    ? `r${cellCtx.rowIndex}c${cellCtx.cellIndex}`
    : cellCtx.cellPath;
}

function resolveVerticalMergeOrigin(
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
  props: CellMergeInfo,
): string | null {
  if (props.vMerge !== 'continue') return null;
  const priorVMerge = cellCtx.tableAcc.priorVerticalMerges.get(cellCtx.gridCursor);
  if (!priorVMerge || priorVMerge.gridSpan !== props.gridSpan) {
    recordCellIssue(
      cellCtx.tableAcc,
      cellState,
      `invalid-vertical-merge-continuation:${mergeErrorSuffix(cellCtx)}`,
    );
    return null;
  }
  priorVMerge.originMapEntry.rowSpan += 1;
  priorVMerge.originCell.rowSpan = priorVMerge.originMapEntry.rowSpan;
  cellCtx.rowMerge.nextVerticalMerges.set(cellCtx.gridCursor, priorVMerge);
  return priorVMerge.originCellPath;
}

function isHorizontalContinuationValid(cellCtx: CellBuildContext): boolean {
  const { previousHorizontalMerge, activeHorizontalMergeOrigin } = cellCtx.rowMerge;
  const hasPriorMerge = previousHorizontalMerge === 'restart' || previousHorizontalMerge === 'continue';
  return hasPriorMerge && activeHorizontalMergeOrigin !== null;
}

export function resolveCellMergeOrigin(
  cellCtx: CellBuildContext,
  cellState: CellBuildState,
  props: CellMergeInfo,
): string | null {
  let originPath = resolveVerticalMergeOrigin(cellCtx, cellState, props);
  const { rowMerge, cellPath, tableAcc } = cellCtx;

  if (props.hMerge === 'continue') {
    if (!isHorizontalContinuationValid(cellCtx)) {
      recordCellIssue(tableAcc, cellState, `invalid-horizontal-merge-continuation:${mergeErrorSuffix(cellCtx)}`);
    } else if (originPath === null) {
      originPath = rowMerge.activeHorizontalMergeOrigin;
    }
  } else if (props.hMerge === 'restart') {
    rowMerge.activeHorizontalMergeOrigin = cellPath;
  } else {
    rowMerge.activeHorizontalMergeOrigin = null;
  }

  rowMerge.previousHorizontalMerge = props.hMerge;
  return originPath;
}
