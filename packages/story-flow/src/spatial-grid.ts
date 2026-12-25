import type { BoundsPt } from './overflow-layout.ts';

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

export class UniformSpatialGrid2D {
  public readonly cellSizePt: number;
  private readonly items: BoundsPt[] = [];
  private readonly largeItemIndices: number[] = [];
  private readonly cells = new Map<number, Map<number, number[]>>();
  private readonly seenStamp: number[] = [];
  private queryStamp = 0;

  public constructor(cellSizePt = DEFAULT_SPATIAL_GRID_CELL_SIZE_PT) {
    if (!Number.isFinite(cellSizePt) || cellSizePt <= 0) {
      throw new RangeError(`Spatial grid cellSizePt must be a finite positive number, got ${cellSizePt}`);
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

    const minX = Math.min(bounds.left, bounds.right);
    const maxX = Math.max(bounds.left, bounds.right);
    const minY = Math.min(bounds.top, bounds.bottom);
    const maxY = Math.max(bounds.top, bounds.bottom);

    const minCx = Math.floor((minX - CONSERVATIVE_BOUNDARY_PAD) / this.cellSizePt);
    const maxCx = Math.floor((maxX + CONSERVATIVE_BOUNDARY_PAD) / this.cellSizePt);
    const minCy = Math.floor((minY - CONSERVATIVE_BOUNDARY_PAD) / this.cellSizePt);
    const maxCy = Math.floor((maxY + CONSERVATIVE_BOUNDARY_PAD) / this.cellSizePt);

    const spanX = maxCx - minCx + 1;
    const spanY = maxCy - minCy + 1;
    if (!Number.isFinite(spanX) || !Number.isFinite(spanY) || spanX * spanY > MAX_CELLS_PER_ITEM) {
      this.largeItemIndices.push(idx);
      return;
    }

    for (let cy = minCy; cy <= maxCy; cy++) {
      let row = this.cells.get(cy);
      if (!row) {
        row = new Map<number, number[]>();
        this.cells.set(cy, row);
      }
      for (let cx = minCx; cx <= maxCx; cx++) {
        let bucket = row.get(cx);
        if (!bucket) {
          bucket = [idx];
          row.set(cx, bucket);
        } else {
          bucket.push(idx);
        }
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

  public hasOverlap(candidate: BoundsPt, eps = SPATIAL_GRID_GEOMETRY_EPS): boolean {
    if (this.items.length === 0) return false;

    for (let i = 0; i < this.largeItemIndices.length; i++) {
      if (hasAabbOverlap(candidate, this.items[this.largeItemIndices[i]], eps)) {
        return true;
      }
    }

    const pad = CONSERVATIVE_BOUNDARY_PAD + Math.max(0, -eps);
    const minX = Math.min(candidate.left, candidate.right);
    const maxX = Math.max(candidate.left, candidate.right);
    const minY = Math.min(candidate.top, candidate.bottom);
    const maxY = Math.max(candidate.top, candidate.bottom);

    const minCx = Math.floor((minX - pad) / this.cellSizePt);
    const maxCx = Math.floor((maxX + pad) / this.cellSizePt);
    const minCy = Math.floor((minY - pad) / this.cellSizePt);
    const maxCy = Math.floor((maxY + pad) / this.cellSizePt);

    const stamp = this.nextStamp();

    for (let cy = minCy; cy <= maxCy; cy++) {
      const row = this.cells.get(cy);
      if (!row) continue;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket: number[] | undefined = row.get(cx);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          if (this.seenStamp[idx] === stamp) continue;
          this.seenStamp[idx] = stamp;
          if (hasAabbOverlap(candidate, this.items[idx], eps)) {
            return true;
          }
        }
      }
    }

    return false;
  }

  public queryOverlapping(candidate: BoundsPt, eps = SPATIAL_GRID_GEOMETRY_EPS): BoundsPt[] {
    if (this.items.length === 0) return [];

    const stamp = this.nextStamp();
    const hits: BoundsPt[] = [];

    for (let i = 0; i < this.largeItemIndices.length; i++) {
      const idx = this.largeItemIndices[i];
      this.seenStamp[idx] = stamp;
      const obs = this.items[idx];
      if (hasAabbOverlap(candidate, obs, eps)) {
        hits.push(obs);
      }
    }

    const pad = CONSERVATIVE_BOUNDARY_PAD + Math.max(0, -eps);
    const minX = Math.min(candidate.left, candidate.right);
    const maxX = Math.max(candidate.left, candidate.right);
    const minY = Math.min(candidate.top, candidate.bottom);
    const maxY = Math.max(candidate.top, candidate.bottom);

    const minCx = Math.floor((minX - pad) / this.cellSizePt);
    const maxCx = Math.floor((maxX + pad) / this.cellSizePt);
    const minCy = Math.floor((minY - pad) / this.cellSizePt);
    const maxCy = Math.floor((maxY + pad) / this.cellSizePt);

    for (let cy = minCy; cy <= maxCy; cy++) {
      const row = this.cells.get(cy);
      if (!row) continue;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket: number[] | undefined = row.get(cx);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          if (this.seenStamp[idx] === stamp) continue;
          this.seenStamp[idx] = stamp;
          const obs = this.items[idx];
          if (hasAabbOverlap(candidate, obs, eps)) {
            hits.push(obs);
          }
        }
      }
    }

    return hits;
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
