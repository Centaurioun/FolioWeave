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

const SLOT_GEOMETRY_EPS = 1e-6;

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

export function findNonOverlappingSlotOnPage(
  safeBox: BoundsPt,
  frameWidthPt: number,
  frameHeightPt: number,
  obstaclesOrGrid: UniformSpatialGrid2D | readonly BoundsPt[],
  gapPt: number
): BoundsPt | null {
  if (
    safeBox.right - safeBox.left < frameWidthPt - SLOT_GEOMETRY_EPS ||
    safeBox.bottom - safeBox.top < frameHeightPt - SLOT_GEOMETRY_EPS
  ) {
    return null;
  }

  const maxLeft = safeBox.right - frameWidthPt;
  const maxTop = safeBox.bottom - frameHeightPt;

  const grid =
    obstaclesOrGrid instanceof UniformSpatialGrid2D ? obstaclesOrGrid : null;
  const obstacles = grid ? grid.getObstacles() : (obstaclesOrGrid as readonly BoundsPt[]);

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

  for (const y of ys) {
    const top = Math.max(safeBox.top, Math.min(maxTop, y));
    const bottom = top + frameHeightPt;
    if (top < safeBox.top - SLOT_GEOMETRY_EPS || bottom > safeBox.bottom + SLOT_GEOMETRY_EPS) {
      continue;
    }
    let yBandObstacles: BoundsPt[] | null = null;
    if (!grid) {
      yBandObstacles = [];
      for (const obs of obstacles) {
        if (top < obs.bottom - SLOT_GEOMETRY_EPS && bottom > obs.top + SLOT_GEOMETRY_EPS) {
          yBandObstacles.push(obs);
        }
      }
    }
    for (const x of xs) {
      const left = Math.max(safeBox.left, Math.min(maxLeft, x));
      const right = left + frameWidthPt;
      const candidate: BoundsPt = {
        top,
        left,
        bottom,
        right,
      };
      if (!isInsideBounds(candidate, safeBox)) continue;
      let collides: boolean;
      if (grid) {
        collides = grid.hasOverlap(candidate, SLOT_GEOMETRY_EPS);
      } else {
        collides = false;
        for (const obs of yBandObstacles!) {
          if (left < obs.right - SLOT_GEOMETRY_EPS && right > obs.left + SLOT_GEOMETRY_EPS) {
            collides = true;
            break;
          }
        }
      }
      if (!collides) return candidate;
    }
  }

  return null;
}
