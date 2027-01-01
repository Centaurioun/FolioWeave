import type { CompiledArticleArtifact } from '../compiled-manuscript-composition.ts';
import { reviewRequired } from './native-word-emphasis.ts';

type Table = Extract<CompiledArticleArtifact['compilation']['ir']['blocks'][number], {kind:'table'}>['table'];
type Cell = Table['rows'][number]['cells'][number];
type Merge = {row:number; column:number; width:number; height:number};

// Continuations occupy XML cells but disappear from the InDesign row.
// They must be empty, and match the full width of the originating cell.
function continuation(cell: Cell, prior: Merge, row: number) {
  if (cell.verticalMerge !== 'continue' || cell.gridSpan !== prior.width) reviewRequired();
  if (cell.text !== '' || cell.nestedTables.length || cell.contents.length !== 1) reviewRequired();
  return prior.row + prior.height === row + 1;
}

function origin(cell: Cell, row: number, headerRows: number, total: number) {
  const height = cell.rowSpan ?? 1;
  if (cell.verticalMerge === 'continue' || height < 1 || row + height > total) reviewRequired();
  if ((height > 1) !== (cell.verticalMerge === 'restart')) reviewRequired();
  if (row < headerRows && row + height > headerRows) reviewRequired();
  return {row, column:cell.gridStart, width:cell.gridSpan, height};
}

interface Grid {
  active: Map<number,Merge>; merges: Merge[]; headers: number; total: number;
}

function registerCell(grid: Grid, cell: Cell, row: number) {
  const column = cell.gridStart;
  const prior = grid.active.get(column);
  if (prior) {
    if (continuation(cell,prior,row)) grid.active.delete(column);
    return;
  }
  const span = origin(cell,row,grid.headers,grid.total);
  if (span.height > 1) grid.active.set(column,span);
  if (span.width > 1 || span.height > 1) grid.merges.push(span);
}

function rejectCrossingSpan(grid:Grid, start:number, end:number) {
  for (let i = start + 1; i < end; i++) {
    if (grid.active.has(i)) reviewRequired();
  }
}

function gridRow(cells: readonly Cell[], row: number, grid: Grid) {
  let column = 0;
  for (const cell of cells) {
    if (cell.gridStart !== column || cell.horizontalMerge !== 'none') reviewRequired();
    registerCell(grid,cell,row);
    column += cell.gridSpan;
    if (column > 200) reviewRequired();
    rejectCrossingSpan(grid,cell.gridStart,column);
  }
  return column;
}

export function wordGrid(table: Table) {
  const headers = table.headerRowIndices ?? [];
  if (headers.length >= table.rows.length || headers.some((row,i) => row !== i)) reviewRequired();
  const grid = {active:new Map<number,Merge>(), merges:[] as Merge[], headers:headers.length, total:table.rows.length};
  let width = 0;
  for (const [row, line] of table.rows.entries()) {
    const columns = gridRow(line.cells,row,grid);
    if (row === 0) width = columns;
    if (!width || columns !== width || width > 200 || width * grid.total > 100000) reviewRequired();
  }
  if (grid.active.size || !width) reviewRequired();
  return {width, merges:grid.merges};
}
