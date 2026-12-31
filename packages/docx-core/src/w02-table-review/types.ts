import type { ContentLedgerCell, ContentLedgerTable } from '../content-ledger.ts';
import type { ResourceBudget, XmlNode } from '../table-xml.ts';

export type MergeState = 'none' | 'restart' | 'continue';

export const MAX_TABLE_XML_BYTES = 16 * 1024 * 1024;
export const MAX_TABLE_NESTING_DEPTH = 16;
export const MAX_TABLE_ROWS = 10_000;
export const MAX_TABLE_CELLS = 100_000;
export const MAX_GRID_SPAN = 1_000;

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
  headerRowIndices?: number[];
}

export interface ActiveVerticalMerge {
  gridSpan: number;
  originCellPath: string;
  originCell: PreparedDocxTableCell;
  originMapEntry: PreparedDocxCellSourceMapEntry;
}

export interface CellMergeInfo {
  gridSpan: number;
  hMerge: MergeState;
  vMerge: MergeState;
}

export interface BuildTableInternalResult {
  table: PreparedDocxTable;
  computedTableText: string;
  observedMerges: Set<string>;
  observedNotes: Set<string>;
  hasVerifiedNotes: boolean;
}

export interface TableBuildContext {
  tableNode: XmlNode;
  ledger: ContentLedgerTable;
  path: string;
  parentCoordinates: number[];
  depth: number;
  budget: ResourceBudget;
}

export interface TableAccumulator {
  localUnsupported: string[];
  observedMerges: Set<string>;
  observedNotes: Set<string>;
  hasVerifiedNotes: boolean;
  rows: PreparedDocxTable['rows'];
  computedRowTexts: string[];
  cellSourceMap: PreparedDocxCellSourceMapEntry[];
  priorVerticalMerges: Map<number, ActiveVerticalMerge>;
  declaredGridCols: number | null;
  expectedRowGridWidth: number | null;
  headerRowIndices: number[];
}

export interface RowMergeTracker {
  previousHorizontalMerge: MergeState;
  activeHorizontalMergeOrigin: string | null;
  nextVerticalMerges: Map<number, ActiveVerticalMerge>;
}

export interface RowBuildContext {
  rowNode: XmlNode;
  rowIndex: number;
  rowPath: string;
  tableCtx: TableBuildContext;
  tableAcc: TableAccumulator;
}

export interface CellBuildContext {
  cellNode: XmlNode;
  ledgerCell: ContentLedgerCell;
  rowIndex: number;
  cellIndex: number;
  cellPath: string;
  cellCoordinates: number[];
  gridCursor: number;
  tableCtx: TableBuildContext;
  tableAcc: TableAccumulator;
  rowMerge: RowMergeTracker;
}

export interface CellBuildState {
  cellAmbiguousReasons: string[];
  paragraphSources: PreparedDocxTableParagraphSource[];
  cellNoteRefs: PreparedDocxTableNoteRef[];
  contentOrderEntries: PreparedDocxCellSourceMapEntry['contentOrder'];
  preparedNested: PreparedDocxTable[];
  nestedTablePaths: string[];
  computedContentTextParts: string[];
  paragraphIdx: number;
  nestedTblIdx: number;
}

export type NestedTableBuilder = (ctx: TableBuildContext) => BuildTableInternalResult;

export function createUnsupportedTable(unsupportedConstructs: string[]): PreparedDocxTable {
  return {
    classification: 'unsupported',
    nativePlacement: 'blocked-goal-a',
    rows: [],
    unsupportedConstructs,
    gridColumnCount: 0,
    cellSourceMap: [],
  };
}

export function createTableAccumulator(): TableAccumulator {
  return {
    localUnsupported: [],
    observedMerges: new Set<string>(),
    observedNotes: new Set<string>(),
    hasVerifiedNotes: false,
    rows: [],
    computedRowTexts: [],
    cellSourceMap: [],
    priorVerticalMerges: new Map<number, ActiveVerticalMerge>(),
    declaredGridCols: null,
    expectedRowGridWidth: null,
    headerRowIndices: [],
  };
}

export function createRowMergeTracker(): RowMergeTracker {
  return {
    previousHorizontalMerge: 'none',
    activeHorizontalMergeOrigin: null,
    nextVerticalMerges: new Map<number, ActiveVerticalMerge>(),
  };
}

export function createCellBuildState(): CellBuildState {
  return {
    cellAmbiguousReasons: [],
    paragraphSources: [],
    cellNoteRefs: [],
    contentOrderEntries: [],
    preparedNested: [],
    nestedTablePaths: [],
    computedContentTextParts: [],
    paragraphIdx: 0,
    nestedTblIdx: 0,
  };
}

export function recordCellIssue(
  tableAcc: TableAccumulator,
  cellState: CellBuildState,
  code: string,
): void {
  tableAcc.localUnsupported.push(code);
  cellState.cellAmbiguousReasons.push(code);
}
