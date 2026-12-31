import { assertXmlTraversalDepth, DEFAULT_MAX_XML_DEPTH } from '../../idml-core/src/xml-security-gate.ts';
import {
  collectAllText,
  getChildren,
  getTagName,
  isTag,
  isUnsupportedConstructFlag,
  type OrderedXmlNode,
} from './ooxml-traversal.ts';

export interface TraversedTableCell<TParagraph> {
  sourceOrder: number;
  paragraphs: TParagraph[];
  nestedTables: TraversedTable<TParagraph>[];
  contents: Array<
    | { kind: 'paragraph'; sourceOrder: number; paragraph: TParagraph }
    | { kind: 'table'; sourceOrder: number; table: TraversedTable<TParagraph> }
  >;
}

export interface TraversedTable<TParagraph> {
  rows: Array<{ sourceOrder: number; cells: TraversedTableCell<TParagraph>[] }>;
  rowCount: number;
  maxCols: number;
  unsupportedFlags: string[];
  hasUnsupportedConstruct: boolean;
}

export interface TraverseTableCallbacks<TParagraph> {
  parseParagraph: (
    node: OrderedXmlNode,
    pPath: string,
    pIndex: number
  ) => {
    paragraph: TParagraph;
    unsupportedFlags: string[];
    hasUnsupportedConstruct: boolean;
  };
  onIssue?: (
    sourcePath: string,
    construct: string,
    disposition: 'review-required' | 'unsupported',
    evidenceText: string | null
  ) => void;
}

interface CellTraversalState<TParagraph> {
  cellPath: string;
  paragraphs: TParagraph[];
  nestedTables: TraversedTable<TParagraph>[];
  contents: TraversedTableCell<TParagraph>['contents'];
  localUnsupported: string[];
  hasUnsupportedConstruct: boolean;
}

interface TableWalkContext<TParagraph> {
  callbacks: TraverseTableCallbacks<TParagraph>;
  depth: number;
  maxDepth: number;
}

function inspectTableCellProperties(
  tcPrNode: OrderedXmlNode,
  cellPath: string,
  localUnsupported: string[],
  onIssue: TraverseTableCallbacks<unknown>['onIssue']
): boolean {
  let hasUnsupported = false;
  for (const property of getChildren(tcPrNode)) {
    if (isTag(property, 'gridSpan') || isTag(property, 'vMerge') || isTag(property, 'hMerge')) {
      const construct = `merged-or-spanned-table-cell:${getTagName(property)}`;
      localUnsupported.push(construct);
      hasUnsupported = true;
      onIssue?.(cellPath, construct, 'unsupported', null);
    } else if (!('#text' in property) && getTagName(property)) {
      const construct = `table-cell-property-review:${getTagName(property)}`;
      localUnsupported.push(construct);
      onIssue?.(cellPath, construct, 'review-required', null);
    }
  }
  return hasUnsupported;
}

function recordCellTextNode<TParagraph>(
  item: OrderedXmlNode,
  state: CellTraversalState<TParagraph>,
  callbacks: TraverseTableCallbacks<TParagraph>,
): void {
  const directText = String(item['#text'] ?? '');
  if (!directText.trim()) return;
  const construct = 'table-cell-child-unsupported:#text';
  state.localUnsupported.push(construct);
  state.hasUnsupportedConstruct = true;
  callbacks.onIssue?.(state.cellPath, construct, 'unsupported', directText);
}

function recordCellParagraph<TParagraph>(
  item: OrderedXmlNode,
  state: CellTraversalState<TParagraph>,
  callbacks: TraverseTableCallbacks<TParagraph>,
): void {
  const pIndex = state.paragraphs.length;
  const parsed = callbacks.parseParagraph(item, `${state.cellPath}/p[${pIndex}]`, pIndex);
  state.paragraphs.push(parsed.paragraph);
  state.contents.push({ kind: 'paragraph', sourceOrder: state.contents.length, paragraph: parsed.paragraph });
  state.localUnsupported.push(...parsed.unsupportedFlags);
  if (parsed.hasUnsupportedConstruct) state.hasUnsupportedConstruct = true;
}

function recordNestedCellTable<TParagraph>(
  item: OrderedXmlNode,
  state: CellTraversalState<TParagraph>,
  ctx: TableWalkContext<TParagraph>,
): void {
  const nested = traverseTableNode(
    item,
    `${state.cellPath}/tbl[${state.nestedTables.length}]`,
    ctx.callbacks,
    ctx.depth + 1,
    ctx.maxDepth,
  );
  state.nestedTables.push(nested);
  state.contents.push({ kind: 'table', sourceOrder: state.contents.length, table: nested });
  state.localUnsupported.push(...nested.unsupportedFlags);
  if (nested.hasUnsupportedConstruct) state.hasUnsupportedConstruct = true;
}

function processCellChildItem<TParagraph>(
  item: OrderedXmlNode,
  state: CellTraversalState<TParagraph>,
  ctx: TableWalkContext<TParagraph>,
): void {
  if ('#text' in item) return recordCellTextNode(item, state, ctx.callbacks);
  if (isTag(item, 'p')) return recordCellParagraph(item, state, ctx.callbacks);
  if (isTag(item, 'tbl')) return recordNestedCellTable(item, state, ctx);
  if (isTag(item, 'tcPr')) {
    if (inspectTableCellProperties(item, state.cellPath, state.localUnsupported, ctx.callbacks.onIssue)) {
      state.hasUnsupportedConstruct = true;
    }
    return;
  }
  const construct = `table-cell-child-unsupported:${getTagName(item) ?? 'unknown'}`;
  state.localUnsupported.push(construct);
  state.hasUnsupportedConstruct = true;
  ctx.callbacks.onIssue?.(state.cellPath, construct, 'unsupported', collectAllText(getChildren(item)) || null);
}

function traverseTableCell<TParagraph>(
  cellNode: OrderedXmlNode,
  cellPath: string,
  sourceOrder: number,
  ctx: TableWalkContext<TParagraph>,
): { cell: TraversedTableCell<TParagraph>; localUnsupported: string[]; hasUnsupportedConstruct: boolean } {
  const state: CellTraversalState<TParagraph> = {
    cellPath,
    paragraphs: [],
    nestedTables: [],
    contents: [],
    localUnsupported: [],
    hasUnsupportedConstruct: false,
  };
  for (const item of getChildren(cellNode)) {
    processCellChildItem(item, state, ctx);
  }
  return {
    cell: {
      sourceOrder,
      paragraphs: state.paragraphs,
      nestedTables: state.nestedTables,
      contents: state.contents,
    },
    localUnsupported: state.localUnsupported,
    hasUnsupportedConstruct: state.hasUnsupportedConstruct,
  };
}

/**
 * Shared recursive OOXML table traversal (`w:tbl` -> `w:tr` -> `w:tc` -> `w:p` | nested `w:tbl` | `w:tcPr`).
 * Propagates nested tables, cell metadata, and unsupported cell children/merges consistently.
 */
export function traverseTableNode<TParagraph>(
  tblNode: OrderedXmlNode,
  prefix: string,
  callbacks: TraverseTableCallbacks<TParagraph>,
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): TraversedTable<TParagraph> {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML table traversal');
  const ctx: TableWalkContext<TParagraph> = { callbacks, depth, maxDepth };
  const rows: TraversedTable<TParagraph>['rows'] = [];
  const localUnsupported: string[] = [];
  let hasUnsupportedConstruct = false;
  let rowIndex = 0;
  let maxCols = 0;

  for (const row of getChildren(tblNode).filter((item) => isTag(item, 'tr'))) {
    const cells: TraversedTableCell<TParagraph>[] = [];
    let cellIndex = 0;
    for (const cellNode of getChildren(row).filter((item) => isTag(item, 'tc'))) {
      const outcome = traverseTableCell(cellNode, `${prefix}/tr[${rowIndex}]/tc[${cellIndex}]`, cellIndex++, ctx);
      cells.push(outcome.cell);
      localUnsupported.push(...outcome.localUnsupported);
      if (outcome.hasUnsupportedConstruct) hasUnsupportedConstruct = true;
    }
    if (cells.length > maxCols) maxCols = cells.length;
    rows.push({ sourceOrder: rowIndex++, cells });
  }

  const uniqueUnsupported = [...new Set(localUnsupported)];
  if (!hasUnsupportedConstruct && uniqueUnsupported.some(isUnsupportedConstructFlag)) {
    hasUnsupportedConstruct = true;
  }

  return {
    rows,
    rowCount: rows.length,
    maxCols,
    unsupportedFlags: uniqueUnsupported,
    hasUnsupportedConstruct,
  };
}
