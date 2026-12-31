import type { BoundsPt } from './r11/contracts.ts';

/**
 * Pure, browser-safe (zero node:* imports) 2D uniform spatial grid for
 * deterministic AABB obstacle collision queries.
 *
 * Conservative boundary inclusion guarantees zero false negatives compared to
 * exact `hasAabbOverlap` checks, including touching and near-boundary boxes.
 */

export const SPATIAL_GRID_GEOMETRY_EPS = 1e-6;
export const DEFAULT_SPATIAL_GRID_CELL_SIZE_PT = 72;
const CONSERVATIVE_BOUNDARY_PAD = 1e-6;
const MAX_CELLS_PER_ITEM = 4096;
const SLOT_GEOMETRY_EPS = 1e-6;

interface CellRange {
  minCx: number;
  maxCx: number;
  minCy: number;
  maxCy: number;
}

export interface FindNonOverlappingSlotRequest {
  safeBox: BoundsPt;
  frameWidthPt: number;
  frameHeightPt: number;
  obstaclesOrGrid: UniformSpatialGrid2D | readonly BoundsPt[];
  gapPt: number;
}

interface SlotRowSearchContext {
  safeBox: BoundsPt;
  maxLeft: number;
  frameWidthPt: number;
  top: number;
  bottom: number;
  xs: readonly number[];
  grid: UniformSpatialGrid2D | null;
  yBandObstacles: readonly BoundsPt[] | null;
}

export function hasAabbOverlap(
  a: BoundsPt,
  b: BoundsPt,
  eps = SPATIAL_GRID_GEOMETRY_EPS
): boolean {
  return (
    a.left < b.right - eps &&
    a.right > b.left + eps &&
    a.top < b.bottom - eps &&
    a.bottom > b.top + eps
  );
}

function computeCellRange(bounds: BoundsPt, cellSizePt: number, pad: number): CellRange {
  const minX = Math.min(bounds.left, bounds.right);
  const maxX = Math.max(bounds.left, bounds.right);
  const minY = Math.min(bounds.top, bounds.bottom);
  const maxY = Math.max(bounds.top, bounds.bottom);
  return {
    minCx: Math.floor((minX - pad) / cellSizePt),
    maxCx: Math.floor((maxX + pad) / cellSizePt),
    minCy: Math.floor((minY - pad) / cellSizePt),
    maxCy: Math.floor((maxY + pad) / cellSizePt),
  };
}

function exceedsMaxCellsPerItem(range: CellRange): boolean {
  const spanX = range.maxCx - range.minCx + 1;
  const spanY = range.maxCy - range.minCy + 1;
  if (!Number.isFinite(spanX) || !Number.isFinite(spanY)) {
    return true;
  }
  return spanX * spanY > MAX_CELLS_PER_ITEM;
}

export class UniformSpatialGrid2D {
  public readonly cellSizePt: number;
  private readonly items: BoundsPt[] = [];
  private readonly largeItemIndices: number[] = [];
  private readonly cells = new Map<number, Map<number, number[]>>();
  private readonly seenStamp: number[] = [];
  private queryStamp = 0;

  public constructor(cellSizePt = DEFAULT_SPATIAL_GRID_CELL_SIZE_PT) {
    if (!Number.isFinite(cellSizePt) || cellSizePt <= 0) {
      throw new RangeError(
        `Spatial grid cellSizePt must be a finite positive number, got ${cellSizePt}`
      );
    }
    this.cellSizePt = cellSizePt;
  }

  public get size(): number {
    return this.items.length;
  }

  public getObstacles(): readonly BoundsPt[] {
    return this.items;
  }

  public insert(bounds: BoundsPt): void {
    const idx = this.items.length;
    this.items.push(bounds);
    this.seenStamp.push(0);

    const range = computeCellRange(bounds, this.cellSizePt, CONSERVATIVE_BOUNDARY_PAD);
    if (exceedsMaxCellsPerItem(range)) {
      this.largeItemIndices.push(idx);
      return;
    }

    for (let cy = range.minCy; cy <= range.maxCy; cy++) {
      this.addIndexToRow(this.getOrCreateRow(cy), range, idx);
    }
  }

  public hasOverlap(candidate: BoundsPt, eps = SPATIAL_GRID_GEOMETRY_EPS): boolean {
    if (this.items.length === 0) return false;
    return this.visitCandidateObstacles(candidate, eps, (obs) =>
      hasAabbOverlap(candidate, obs, eps)
    );
  }

  public queryOverlapping(candidate: BoundsPt, eps = SPATIAL_GRID_GEOMETRY_EPS): BoundsPt[] {
    if (this.items.length === 0) return [];
    const hits: BoundsPt[] = [];
    this.visitCandidateObstacles(candidate, eps, (obs) => {
      if (hasAabbOverlap(candidate, obs, eps)) {
        hits.push(obs);
      }
      return false;
    });
    return hits;
  }

  private getOrCreateRow(cy: number): Map<number, number[]> {
    let row = this.cells.get(cy);
    if (!row) {
      row = new Map<number, number[]>();
      this.cells.set(cy, row);
    }
    return row;
  }

  private addIndexToRow(row: Map<number, number[]>, range: CellRange, idx: number): void {
    for (let cx = range.minCx; cx <= range.maxCx; cx++) {
      const bucket: number[] | undefined = row.get(cx);
      if (bucket) {
        bucket.push(idx);
      } else {
        row.set(cx, [idx]);
      }
    }
  }

  private nextStamp(): number {
    if (this.queryStamp >= 0x7fffffff) {
      this.seenStamp.fill(0);
      this.queryStamp = 0;
    }
    this.queryStamp += 1;
    return this.queryStamp;
  }

  private visitLargeItems(stamp: number, visitor: (obs: BoundsPt) => boolean): boolean {
    for (let i = 0; i < this.largeItemIndices.length; i++) {
      const idx = this.largeItemIndices[i];
      this.seenStamp[idx] = stamp;
      if (visitor(this.items[idx])) return true;
    }
    return false;
  }

  private visitBucketUnseen(
    bucket: number[],
    stamp: number,
    visitor: (obs: BoundsPt) => boolean
  ): boolean {
    for (let i = 0; i < bucket.length; i++) {
      const idx = bucket[i];
      if (this.seenStamp[idx] === stamp) continue;
      this.seenStamp[idx] = stamp;
      if (visitor(this.items[idx])) return true;
    }
    return false;
  }

  private visitRowCells(
    row: Map<number, number[]>,
    range: CellRange,
    stamp: number,
    visitor: (obs: BoundsPt) => boolean
  ): boolean {
    for (let cx = range.minCx; cx <= range.maxCx; cx++) {
      const bucket: number[] | undefined = row.get(cx);
      if (bucket && this.visitBucketUnseen(bucket, stamp, visitor)) {
        return true;
      }
    }
    return false;
  }

  private visitCandidateObstacles(
    candidate: BoundsPt,
    eps: number,
    visitor: (obs: BoundsPt) => boolean
  ): boolean {
    const stamp = this.nextStamp();
    if (this.visitLargeItems(stamp, visitor)) return true;

    const pad = CONSERVATIVE_BOUNDARY_PAD + Math.max(0, -eps);
    const range = computeCellRange(candidate, this.cellSizePt, pad);
    for (let cy = range.minCy; cy <= range.maxCy; cy++) {
      const row = this.cells.get(cy);
      if (row && this.visitRowCells(row, range, stamp, visitor)) {
        return true;
      }
    }
    return false;
  }
}

export class PageObstacleIndex {
  private readonly cellSizePt: number;
  private readonly gridsByPage = new Map<number, UniformSpatialGrid2D>();
  private readonly occupiedPages = new Set<number>();

  public constructor(cellSizePt = DEFAULT_SPATIAL_GRID_CELL_SIZE_PT) {
    this.cellSizePt = cellSizePt;
  }

  public addObstacle(pageIndex: number, bounds: BoundsPt): void {
    this.occupiedPages.add(pageIndex);
    let grid = this.gridsByPage.get(pageIndex);
    if (!grid) {
      grid = new UniformSpatialGrid2D(this.cellSizePt);
      this.gridsByPage.set(pageIndex, grid);
    }
    grid.insert(bounds);
  }

  public getGridForPage(pageIndex: number): UniformSpatialGrid2D | undefined {
    return this.gridsByPage.get(pageIndex);
  }

  public getObstaclesOnPage(pageIndex: number): readonly BoundsPt[] {
    return this.gridsByPage.get(pageIndex)?.getObstacles() ?? [];
  }

  public getOccupiedPageIndices(): ReadonlySet<number> {
    return this.occupiedPages;
  }
}

function isInsideBounds(inner: BoundsPt, outer: BoundsPt, eps = SLOT_GEOMETRY_EPS): boolean {
  return (
    inner.left >= outer.left - eps &&
    inner.top >= outer.top - eps &&
    inner.right <= outer.right + eps &&
    inner.bottom <= outer.bottom + eps
  );
}

function dedupeSortedCoords(values: number[], eps = SLOT_GEOMETRY_EPS): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || Math.abs(v - out[out.length - 1]) > eps) {
      out.push(v);
    }
  }
  return out;
}

function canFitFrameInSafeBox(
  safeBox: BoundsPt,
  frameWidthPt: number,
  frameHeightPt: number
): boolean {
  const fitsWidth = safeBox.right - safeBox.left >= frameWidthPt - SLOT_GEOMETRY_EPS;
  const fitsHeight = safeBox.bottom - safeBox.top >= frameHeightPt - SLOT_GEOMETRY_EPS;
  return fitsWidth && fitsHeight;
}

function collectCandidateAxes(
  request: FindNonOverlappingSlotRequest,
  obstacles: readonly BoundsPt[],
  maxLeft: number,
  maxTop: number
): { xs: number[]; ys: number[] } {
  const { safeBox, frameWidthPt, frameHeightPt, gapPt } = request;
  const rawXs: number[] = [safeBox.left];
  const rawYs: number[] = [safeBox.top];
  for (const obs of obstacles) {
    rawXs.push(obs.right + gapPt, obs.left - gapPt - frameWidthPt);
    rawYs.push(obs.bottom + gapPt, obs.top - gapPt - frameHeightPt);
  }
  const xs = dedupeSortedCoords(
    rawXs.filter((x) => x >= safeBox.left - SLOT_GEOMETRY_EPS && x <= maxLeft + SLOT_GEOMETRY_EPS)
  );
  const ys = dedupeSortedCoords(
    rawYs.filter((y) => y >= safeBox.top - SLOT_GEOMETRY_EPS && y <= maxTop + SLOT_GEOMETRY_EPS)
  );
  return { xs, ys };
}

function filterObstaclesInVerticalBand(
  obstacles: readonly BoundsPt[],
  top: number,
  bottom: number
): BoundsPt[] {
  return obstacles.filter(
    (obs) => top < obs.bottom - SLOT_GEOMETRY_EPS && bottom > obs.top + SLOT_GEOMETRY_EPS
  );
}

function hasHorizontalOverlap(
  obstacles: readonly BoundsPt[],
  left: number,
  right: number
): boolean {
  return obstacles.some(
    (obs) => left < obs.right - SLOT_GEOMETRY_EPS && right > obs.left + SLOT_GEOMETRY_EPS
  );
}

function candidateCollides(
  candidate: BoundsPt,
  grid: UniformSpatialGrid2D | null,
  yBandObstacles: readonly BoundsPt[] | null
): boolean {
  if (grid) {
    return grid.hasOverlap(candidate, SLOT_GEOMETRY_EPS);
  }
  return hasHorizontalOverlap(yBandObstacles ?? [], candidate.left, candidate.right);
}

function findSlotInRow(ctx: SlotRowSearchContext): BoundsPt | null {
  for (const x of ctx.xs) {
    const left = Math.max(ctx.safeBox.left, Math.min(ctx.maxLeft, x));
    const candidate: BoundsPt = {
      top: ctx.top,
      left,
      bottom: ctx.bottom,
      right: left + ctx.frameWidthPt,
    };
    if (!isInsideBounds(candidate, ctx.safeBox)) continue;
    if (!candidateCollides(candidate, ctx.grid, ctx.yBandObstacles)) {
      return candidate;
    }
  }
  return null;
}

function tryFindSlotAtY(
  y: number,
  request: FindNonOverlappingSlotRequest,
  search: {
    maxLeft: number;
    maxTop: number;
    xs: readonly number[];
    grid: UniformSpatialGrid2D | null;
    obstacles: readonly BoundsPt[];
  }
): BoundsPt | null {
  const { safeBox, frameWidthPt, frameHeightPt } = request;
  const top = Math.max(safeBox.top, Math.min(search.maxTop, y));
  const bottom = top + frameHeightPt;
  if (top < safeBox.top - SLOT_GEOMETRY_EPS || bottom > safeBox.bottom + SLOT_GEOMETRY_EPS) {
    return null;
  }
  const yBandObstacles = search.grid
    ? null
    : filterObstaclesInVerticalBand(search.obstacles, top, bottom);
  return findSlotInRow({
    safeBox,
    maxLeft: search.maxLeft,
    frameWidthPt,
    top,
    bottom,
    xs: search.xs,
    grid: search.grid,
    yBandObstacles,
  });
}

export function findNonOverlappingSlot(
  request: FindNonOverlappingSlotRequest
): BoundsPt | null {
  const { safeBox, frameWidthPt, frameHeightPt, obstaclesOrGrid } = request;
  if (!canFitFrameInSafeBox(safeBox, frameWidthPt, frameHeightPt)) {
    return null;
  }

  const maxLeft = safeBox.right - frameWidthPt;
  const maxTop = safeBox.bottom - frameHeightPt;
  const grid = obstaclesOrGrid instanceof UniformSpatialGrid2D ? obstaclesOrGrid : null;
  const obstacles = grid ? grid.getObstacles() : (obstaclesOrGrid as readonly BoundsPt[]);
  const { xs, ys } = collectCandidateAxes(request, obstacles, maxLeft, maxTop);
  const search = { maxLeft, maxTop, xs, grid, obstacles };

  for (const y of ys) {
    const slot = tryFindSlotAtY(y, request, search);
    if (slot) return slot;
  }

  return null;
}
