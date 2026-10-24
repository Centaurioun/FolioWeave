/** Deterministic 2D affine geometry helpers for approximate IDML previews.
 *
 * Points use x/y coordinates. Bounds use the IDML convention (top, left,
 * bottom, right). A transform maps (x, y) to (a*x + c*y + e, b*x + d*y + f).
 */
export interface Point2D {
  x: number;
  y: number;
}

export interface Bounds2D {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface AffineTransform {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export interface PageBounds {
  pageId: string;
  bounds: Bounds2D | null;
}

export type PageAssignment =
  | { status: 'resolved'; pageId: string }
  | { status: 'ambiguous'; reason: 'missing-bounds' | 'no-containing-page' | 'multiple-containing-pages'; candidatePageIds: string[] };

function finite(...values: number[]): boolean {
  return values.every(Number.isFinite);
}

export const IDENTITY_TRANSFORM: Readonly<AffineTransform> = Object.freeze({
  a: 1, b: 0, c: 0, d: 1, e: 0, f: 0,
});

export function affineTransform(
  a: number, b: number, c: number, d: number, e: number, f: number
): AffineTransform {
  if (!finite(a, b, c, d, e, f)) throw new RangeError('Affine transform values must be finite');
  return { a, b, c, d, e, f };
}

export function translation(tx: number, ty: number): AffineTransform {
  return affineTransform(1, 0, 0, 1, tx, ty);
}

export function scale(sx: number, sy: number = sx): AffineTransform {
  return affineTransform(sx, 0, 0, sy, 0, 0);
}

/** Rotation angle is in radians; positive angles rotate counter-clockwise. */
export function rotation(radians: number): AffineTransform {
  if (!Number.isFinite(radians)) throw new RangeError('Rotation angle must be finite');
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return affineTransform(cos, sin, -sin, cos, 0, 0);
}

/** x' = x + shearX*y, y' = shearY*x + y. */
export function shear(shearX: number, shearY: number): AffineTransform {
  return affineTransform(1, shearY, shearX, 1, 0, 0);
}

/** Returns outer(inner(point)); composition order is explicit and noncommutative. */
export function composeTransforms(outer: AffineTransform, inner: AffineTransform): AffineTransform {
  const { a: A, b: B, c: C, d: D, e: E, f: F } = outer;
  const { a, b, c, d, e, f } = inner;
  return affineTransform(
    A * a + C * b,
    B * a + D * b,
    A * c + C * d,
    B * c + D * d,
    A * e + C * f + E,
    B * e + D * f + F
  );
}

export function transformPoint(transform: AffineTransform, point: Point2D): Point2D {
  return {
    x: transform.a * point.x + transform.c * point.y + transform.e,
    y: transform.b * point.x + transform.d * point.y + transform.f,
  };
}

/** Transforms all four corners and returns their axis-aligned envelope. */
export function transformBounds(transform: AffineTransform, bounds: Bounds2D): Bounds2D {
  if (!finite(bounds.top, bounds.left, bounds.bottom, bounds.right)) {
    throw new RangeError('Bounds values must be finite');
  }
  const points = [
    transformPoint(transform, { x: bounds.left, y: bounds.top }),
    transformPoint(transform, { x: bounds.right, y: bounds.top }),
    transformPoint(transform, { x: bounds.left, y: bounds.bottom }),
    transformPoint(transform, { x: bounds.right, y: bounds.bottom }),
  ];
  const xs = points.map(({ x }) => x);
  const ys = points.map(({ y }) => y);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

/**
 * Assign only when the full frame bounds fit inside exactly one page. Partial
 * overlaps, missing geometry, and overlapping page bounds remain ambiguous.
 */
export function resolveContainingPage(frame: Bounds2D | null, pages: PageBounds[]): PageAssignment {
  if (!frame || !finite(frame.top, frame.left, frame.bottom, frame.right)) {
    return { status: 'ambiguous', reason: 'missing-bounds', candidatePageIds: [] };
  }
  const candidates = pages.filter(({ bounds }) => bounds &&
    finite(bounds.top, bounds.left, bounds.bottom, bounds.right) &&
    frame.top >= bounds.top && frame.left >= bounds.left &&
    frame.bottom <= bounds.bottom && frame.right <= bounds.right
  ).map(({ pageId }) => pageId);
  if (candidates.length === 1) return { status: 'resolved', pageId: candidates[0] };
  return {
    status: 'ambiguous',
    reason: candidates.length ? 'multiple-containing-pages' : 'no-containing-page',
    candidatePageIds: candidates,
  };
}
