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

export interface PolygonPage {
  pageId: string;
  polygon: Point2D[] | null;
}

export interface PolygonIntersection {
  status: 'resolved' | 'unsupported';
  reason?: 'non-convex-polygon';
  polygon: Point2D[];
  area: number;
}

export type TransformResolution =
  | { status: 'resolved'; transform: AffineTransform }
  | { status: 'ambiguous'; reason: 'missing-transform' }
  | { status: 'unsupported'; reason: 'malformed-transform' | 'singular-transform' | 'non-finite-transform' };

export type CoordinateSpace = 'item' | 'group' | 'page' | 'spread' | 'document';
export type GeometryBoundsCoordinateSpace = 'raw-object' | 'page-local' | 'spread-world';

export interface TaggedBounds2D<TSpace extends GeometryBoundsCoordinateSpace = GeometryBoundsCoordinateSpace> {
  readonly coordinateSpace: TSpace;
  readonly bounds: Bounds2D;
}

export type RawObjectBounds = TaggedBounds2D<'raw-object'>;
export type SpreadWorldBounds = TaggedBounds2D<'spread-world'>;
export type PageLocalBounds = TaggedBounds2D<'page-local'>;

export type PageLocalBoundsRejectionReason =
  | 'invalid-coordinate-space'
  | 'non-finite-bounds'
  | 'missing-page-transform'
  | 'malformed-page-transform'
  | 'singular-page-transform'
  | 'non-finite-page-transform'
  | 'non-axis-aligned-page-transform'
  | 'missing-frame-transform'
  | 'malformed-frame-transform'
  | 'singular-frame-transform'
  | 'non-finite-frame-transform'
  | 'non-axis-aligned-frame-transform';

export type PageLocalBoundsResolution =
  | { status: 'resolved'; bounds: PageLocalBounds }
  | {
      status: 'unsupported';
      code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM' | 'INVALID_COORDINATE_SPACE' | 'INVALID_BOUNDS';
      reason: PageLocalBoundsRejectionReason;
    };

export type InvertTransformResolution =
  | { status: 'resolved'; transform: AffineTransform }
  | { status: 'unsupported'; reason: 'singular-transform' | 'non-finite-transform' };

export type PageAssignment =
  | { status: 'resolved'; pageId: string }
  | { status: 'ambiguous'; reason: 'missing-bounds' | 'no-containing-page' | 'multiple-containing-pages'; candidatePageIds: string[] };

export type PolygonPageAssignment =
  | { status: 'resolved'; pageId: string; candidatePageIds: string[] }
  | { status: 'ambiguous'; reason: 'missing-polygon' | 'missing-page-geometry' | 'no-page-intersection' | 'crosses-pages' | 'partial-page-overlap' | 'invalid-polygon'; candidatePageIds: string[] };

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

function classifyAffineToken(token: unknown): 'invalid' | 'non-finite' | 'valid' {
  if (typeof token !== 'number' && typeof token !== 'string') return 'invalid';
  if (typeof token === 'number') return Number.isFinite(token) ? 'valid' : 'non-finite';
  const trimmed = token.trim();
  if (/^(?:NaN|[+-]?Infinity)$/i.test(trimmed)) return 'non-finite';
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed) ? 'valid' : 'invalid';
}

function validateTransformTokens(tokens: readonly unknown[]): TransformResolution | number[] {
  if (tokens.length !== 6) return { status: 'unsupported', reason: 'malformed-transform' };
  for (const token of tokens) {
    const kind = classifyAffineToken(token);
    if (kind === 'invalid') return { status: 'unsupported', reason: 'malformed-transform' };
    if (kind === 'non-finite') return { status: 'unsupported', reason: 'non-finite-transform' };
  }
  const values = tokens.map(Number);
  return values.every(Number.isFinite) ? values : { status: 'unsupported', reason: 'non-finite-transform' };
}

/** Parse an IDML six-number ItemTransform (a b c d tx ty); omission is not identity. */
export function parseAffineTransform(raw: unknown): TransformResolution {
  if (raw === undefined || raw === null || raw === '') return { status: 'ambiguous', reason: 'missing-transform' };
  if (typeof raw !== 'string' && !Array.isArray(raw)) return { status: 'unsupported', reason: 'malformed-transform' };
  const tokens = Array.isArray(raw) ? raw : String(raw).trim().split(/\s+/);
  const validated = validateTransformTokens(tokens);
  if (!Array.isArray(validated)) return validated;
  const [a, b, c, d, e, f] = validated as [number, number, number, number, number, number];
  if (!Number.isFinite(a * d - b * c)) return { status: 'unsupported', reason: 'non-finite-transform' };
  if (isSingular(a, b, c, d)) return { status: 'unsupported', reason: 'singular-transform' };
  return { status: 'resolved', transform: affineTransform(a, b, c, d, e, f) };
}

/** Compose inner-to-outer IDML ItemTransforms, failing closed if any member is absent. */
export function resolveTransformChain(chain: Array<AffineTransform | undefined | null>): TransformResolution {
  if (chain.length === 0 || chain.some((transform) => transform == null)) {
    return { status: 'ambiguous', reason: 'missing-transform' };
  }
  let result: AffineTransform = { ...IDENTITY_TRANSFORM };
  for (const transform of chain) {
    if (!transform) return { status: 'ambiguous', reason: 'missing-transform' };
    if (!finite(transform.a, transform.b, transform.c, transform.d, transform.e, transform.f)) {
      return { status: 'unsupported', reason: 'non-finite-transform' };
    }
    if (isSingular(transform.a, transform.b, transform.c, transform.d)) {
      return { status: 'unsupported', reason: 'singular-transform' };
    }
    try {
      result = composeTransforms(transform, result);
    } catch {
      return { status: 'unsupported', reason: 'non-finite-transform' };
    }
    if (isSingular(result.a, result.b, result.c, result.d)) {
      return { status: 'unsupported', reason: 'singular-transform' };
    }
  }
  return { status: 'resolved', transform: result };
}

function isSingular(a: number, b: number, c: number, d: number): boolean {
  const ad = a * d;
  const bc = b * c;
  const magnitude = Math.max(Math.abs(ad), Math.abs(bc));
  return magnitude === 0 || Math.abs(ad - bc) <= Number.EPSILON * magnitude * 8;
}

export function invertTransform(transform: AffineTransform): InvertTransformResolution {
  if (!finite(transform.a, transform.b, transform.c, transform.d, transform.e, transform.f)) {
    return { status: 'unsupported', reason: 'non-finite-transform' };
  }
  if (isSingular(transform.a, transform.b, transform.c, transform.d)) {
    return { status: 'unsupported', reason: 'singular-transform' };
  }
  const determinant = transform.a * transform.d - transform.b * transform.c;
  const a = transform.d / determinant;
  const b = -transform.b / determinant;
  const c = -transform.c / determinant;
  const d = transform.a / determinant;
  const e = -(a * transform.e + c * transform.f);
  const f = -(b * transform.e + d * transform.f);
  if (!finite(a, b, c, d, e, f)) return { status: 'unsupported', reason: 'non-finite-transform' };
  return {
    status: 'resolved',
    transform: affineTransform(a, b, c, d, e, f),
  };
}

const AXIS_ALIGNED_EPSILON = 1e-9;

/** Returns true iff the transform is finite, non-singular, and has zero rotation/skew (axis-aligned). */
export function isAxisAlignedTransform(transform: AffineTransform): boolean {
  if (!finite(transform.a, transform.b, transform.c, transform.d, transform.e, transform.f)) {
    return false;
  }
  if (isSingular(transform.a, transform.b, transform.c, transform.d)) {
    return false;
  }
  const scale = Math.max(1, Math.abs(transform.a), Math.abs(transform.d));
  return (
    Math.abs(transform.b) <= AXIS_ALIGNED_EPSILON * scale &&
    Math.abs(transform.c) <= AXIS_ALIGNED_EPSILON * scale &&
    Math.abs(transform.a) > AXIS_ALIGNED_EPSILON &&
    Math.abs(transform.d) > AXIS_ALIGNED_EPSILON
  );
}

/** Wrap raw numeric bounds with an explicit coordinate-space tag. */
export function tagBounds<TSpace extends GeometryBoundsCoordinateSpace>(
  coordinateSpace: TSpace,
  bounds: Bounds2D
): TaggedBounds2D<TSpace> {
  if (
    coordinateSpace !== 'raw-object' &&
    coordinateSpace !== 'page-local' &&
    coordinateSpace !== 'spread-world'
  ) {
    throw new RangeError(`Unsupported coordinateSpace tag: "${String(coordinateSpace)}"`);
  }
  if (!bounds || !finite(bounds.top, bounds.left, bounds.bottom, bounds.right)) {
    throw new RangeError('Bounds values must be finite');
  }
  return Object.freeze({
    coordinateSpace,
    bounds: Object.freeze({
      top: bounds.top,
      left: bounds.left,
      bottom: bounds.bottom,
      right: bounds.right,
    }),
  });
}

/** Runtime and compile-time guard requiring explicit `page-local` tagged bounds. */
export function assertPageLocalBounds(tagged: PageLocalBounds): PageLocalBounds {
  const candidate = tagged as unknown as Partial<TaggedBounds2D> | null | undefined;
  if (!candidate || candidate.coordinateSpace !== 'page-local') {
    throw new RangeError(
      `Expected page-local coordinateSpace bounds, received "${String(candidate?.coordinateSpace ?? 'unknown')}".`
    );
  }
  if (
    !candidate.bounds ||
    !finite(candidate.bounds.top, candidate.bounds.left, candidate.bounds.bottom, candidate.bounds.right)
  ) {
    throw new RangeError('Page-local bounds values must be finite');
  }
  return tagged;
}

/**
 * Convert frame bounds in `spread-world` coordinates into `page-local` bounds via
 * `invertTransform(pageTransform)`. Rejects non-axis-aligned, singular, malformed,
 * or missing page/frame transforms fail-closed.
 */
export function adaptSpreadBoundsToPageLocal(input: {
  frameSpreadBounds: SpreadWorldBounds;
  pageTransform: unknown;
  frameTransform: unknown;
}): PageLocalBoundsResolution {
  const spreadTagged = input?.frameSpreadBounds as unknown as Partial<TaggedBounds2D> | null | undefined;
  if (!spreadTagged || spreadTagged.coordinateSpace !== 'spread-world') {
    return {
      status: 'unsupported',
      code: 'INVALID_COORDINATE_SPACE',
      reason: 'invalid-coordinate-space',
    };
  }
  const sb = spreadTagged.bounds;
  if (!sb || !finite(sb.top, sb.left, sb.bottom, sb.right)) {
    return {
      status: 'unsupported',
      code: 'INVALID_BOUNDS',
      reason: 'non-finite-bounds',
    };
  }

  const pageResolution = parseAffineTransform(input.pageTransform);
  if (pageResolution.status !== 'resolved') {
    const reason: PageLocalBoundsRejectionReason =
      pageResolution.status === 'ambiguous'
        ? 'missing-page-transform'
        : pageResolution.reason === 'singular-transform'
          ? 'singular-page-transform'
          : pageResolution.reason === 'non-finite-transform'
            ? 'non-finite-page-transform'
            : 'malformed-page-transform';
    return { status: 'unsupported', code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM', reason };
  }
  if (!isAxisAlignedTransform(pageResolution.transform)) {
    return {
      status: 'unsupported',
      code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM',
      reason: 'non-axis-aligned-page-transform',
    };
  }

  const frameResolution = parseAffineTransform(input.frameTransform);
  if (frameResolution.status !== 'resolved') {
    const reason: PageLocalBoundsRejectionReason =
      frameResolution.status === 'ambiguous'
        ? 'missing-frame-transform'
        : frameResolution.reason === 'singular-transform'
          ? 'singular-frame-transform'
          : frameResolution.reason === 'non-finite-transform'
            ? 'non-finite-frame-transform'
            : 'malformed-frame-transform';
    return { status: 'unsupported', code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM', reason };
  }
  if (!isAxisAlignedTransform(frameResolution.transform)) {
    return {
      status: 'unsupported',
      code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM',
      reason: 'non-axis-aligned-frame-transform',
    };
  }

  const invertedPage = invertTransform(pageResolution.transform);
  if (invertedPage.status !== 'resolved') {
    return {
      status: 'unsupported',
      code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM',
      reason: invertedPage.reason === 'singular-transform' ? 'singular-page-transform' : 'non-finite-page-transform',
    };
  }
  if (!isAxisAlignedTransform(invertedPage.transform)) {
    return {
      status: 'unsupported',
      code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM',
      reason: 'non-axis-aligned-page-transform',
    };
  }

  try {
    const pageLocalRaw = transformBounds(invertedPage.transform, sb);
    return {
      status: 'resolved',
      bounds: tagBounds('page-local', pageLocalRaw),
    };
  } catch {
    return {
      status: 'unsupported',
      code: 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM',
      reason: 'non-finite-page-transform',
    };
  }
}

/** Convert a point between named spaces using each space's world transform. */
export function convertPointBetweenSpaces(
  point: Point2D,
  from: CoordinateSpace,
  to: CoordinateSpace,
  worldTransforms: Partial<Record<CoordinateSpace, AffineTransform>>
): { status: 'resolved'; point: Point2D } | { status: 'unsupported'; reason: 'missing-transform' | 'singular-transform' | 'non-finite-transform' } {
  const source = worldTransforms[from];
  const destination = worldTransforms[to];
  if (!source || !destination) return { status: 'unsupported', reason: 'missing-transform' };
  if (!finite(source.a, source.b, source.c, source.d, source.e, source.f, point.x, point.y)) {
    return { status: 'unsupported', reason: 'non-finite-transform' };
  }
  const inverse = invertTransform(destination);
  if (inverse.status !== 'resolved') return { status: 'unsupported', reason: inverse.reason };
  try {
    return { status: 'resolved', point: transformPoint(composeTransforms(inverse.transform, source), point) };
  } catch {
    return { status: 'unsupported', reason: 'non-finite-transform' };
  }
}

export function composeTransformResolutions(chain: TransformResolution[]): TransformResolution {
  if (chain.length === 0) return { status: 'ambiguous', reason: 'missing-transform' };
  const transforms: AffineTransform[] = [];
  for (const resolution of chain) {
    if (resolution.status !== 'resolved') return resolution;
    transforms.push(resolution.transform);
  }
  return resolveTransformChain(transforms);
}

const POINTS_PER_UNIT: Readonly<Record<string, number>> = Object.freeze({
  pt: 1, point: 1, points: 1,
  pc: 12, pica: 12, picas: 12,
  in: 72, inch: 72, inches: 72,
  mm: 72 / 25.4, cm: 72 / 2.54,
});

export function convertLength(value: number, from: string, to: string): number {
  const source = POINTS_PER_UNIT[from.toLowerCase()];
  const target = POINTS_PER_UNIT[to.toLowerCase()];
  if (!Number.isFinite(value)) throw new RangeError('Length must be finite');
  if (!source || !target) throw new RangeError(`Unsupported length unit: ${!source ? from : to}`);
  const converted = value * source / target;
  if (!Number.isFinite(converted)) throw new RangeError('Converted length is non-finite');
  return converted;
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
  if (!finite(transform.a, transform.b, transform.c, transform.d, transform.e, transform.f, point.x, point.y)) {
    throw new RangeError('Transform and point values must be finite');
  }
  const transformed = {
    x: transform.a * point.x + transform.c * point.y + transform.e,
    y: transform.b * point.x + transform.d * point.y + transform.f,
  };
  if (!finite(transformed.x, transformed.y)) throw new RangeError('Transformed point is non-finite');
  return transformed;
}

export function transformPolygon(transform: AffineTransform, polygon: Point2D[]): Point2D[] {
  if (!polygon.every(({ x, y }) => finite(x, y))) throw new RangeError('Polygon coordinates must be finite');
  if (!finite(transform.a, transform.b, transform.c, transform.d, transform.e, transform.f)) {
    throw new RangeError('Affine transform values must be finite');
  }
  return polygon.map((point) => transformPoint(transform, point));
}

export function polygonArea(polygon: Point2D[]): number {
  if (polygon.length < 3 || !polygon.every(({ x, y }) => finite(x, y))) return 0;
  const origin = polygon[0]!;
  let twiceArea = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i]!;
    const q = polygon[(i + 1) % polygon.length]!;
    twiceArea += (p.x - origin.x) * (q.y - origin.y) - (q.x - origin.x) * (p.y - origin.y);
  }
  return Math.abs(twiceArea) / 2;
}

function cross(a: Point2D, b: Point2D, p: Point2D): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function lineIntersection(s: Point2D, e: Point2D, a: Point2D, b: Point2D): Point2D {
  const dx1 = e.x - s.x;
  const dy1 = e.y - s.y;
  const dx2 = b.x - a.x;
  const dy2 = b.y - a.y;
  const denominator = dx1 * dy2 - dy1 * dx2;
  const denominatorTolerance = Number.EPSILON * Math.max(Math.abs(dx1 * dy2), Math.abs(dy1 * dx2)) * 16;
  if (Math.abs(denominator) <= denominatorTolerance) return { ...e };
  const t = ((a.x - s.x) * dy2 - (a.y - s.y) * dx2) / denominator;
  return { x: s.x + t * dx1, y: s.y + t * dy1 };
}

function clipPolygonAgainstEdge(
  input: readonly Point2D[],
  a: Point2D,
  b: Point2D,
  orientation: number,
): Point2D[] {
  const output: Point2D[] = [];
  let start = input[input.length - 1]!;
  for (const end of input) {
    const crossTolerance = Number.EPSILON * coordinateScale([a, b, start, end]) * Math.hypot(b.x - a.x, b.y - a.y) * 16;
    const startInside = orientation * cross(a, b, start) >= -crossTolerance;
    const endInside = orientation * cross(a, b, end) >= -crossTolerance;
    if (endInside) {
      if (!startInside) output.push(lineIntersection(start, end, a, b));
      output.push(end);
    } else if (startInside) {
      output.push(lineIntersection(start, end, a, b));
    }
    start = end;
  }
  return output;
}

function isValidFinitePolygon(polygon: readonly Point2D[]): boolean {
  return polygon.length >= 3 && polygon.every(({ x, y }) => finite(x, y));
}

/** Convex polygon intersection via Sutherland–Hodgman clipping. */
export function intersectConvexPolygons(subject: Point2D[], clip: Point2D[]): PolygonIntersection {
  if (!isValidFinitePolygon(subject) || !isValidFinitePolygon(clip)) {
    return { status: 'resolved', polygon: [], area: 0 };
  }
  if (!isConvexPolygon(subject) || !isConvexPolygon(clip)) {
    return { status: 'unsupported', reason: 'non-convex-polygon', polygon: [], area: 0 };
  }
  let output = subject.map((point) => ({ ...point }));
  const orientation = signedArea(clip) >= 0 ? 1 : -1;
  for (let i = 0; i < clip.length && output.length; i++) {
    output = clipPolygonAgainstEdge(output, clip[i]!, clip[(i + 1) % clip.length]!, orientation);
  }
  return { status: 'resolved', polygon: output, area: polygonArea(output) };
}

function isConvexPolygon(polygon: Point2D[]): boolean {
  if (polygon.length < 3) return false;
  let orientation = 0;
  for (let i = 0; i < polygon.length; i++) {
    const value = cross(polygon[i]!, polygon[(i + 1) % polygon.length]!, polygon[(i + 2) % polygon.length]!);
    const edgeScale = Math.hypot(polygon[(i + 1) % polygon.length]!.x - polygon[i]!.x, polygon[(i + 1) % polygon.length]!.y - polygon[i]!.y);
    const tolerance = Number.EPSILON * coordinateScale(polygon) * edgeScale * 16;
    if (Math.abs(value) <= tolerance) continue;
    const nextOrientation = Math.sign(value);
    if (orientation !== 0 && orientation !== nextOrientation) return false;
    orientation = nextOrientation;
  }
  return orientation !== 0;
}

function signedArea(polygon: Point2D[]): number {
  const origin = polygon[0];
  if (!origin) return 0;
  let twiceArea = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i]!;
    const q = polygon[(i + 1) % polygon.length]!;
    twiceArea += (p.x - origin.x) * (q.y - origin.y) - (q.x - origin.x) * (p.y - origin.y);
  }
  return twiceArea / 2;
}

function coordinateScale(points: Point2D[]): number {
  return points.reduce((largest, point) => Math.max(largest, Math.abs(point.x), Math.abs(point.y)), 0);
}

function areaTolerance(polygon: Point2D[], area: number): number {
  const scale = coordinateScale(polygon);
  const xs = polygon.map(({ x }) => x);
  const ys = polygon.map(({ y }) => y);
  const extent = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  return Math.max(Math.abs(area) * 1e-12, Number.EPSILON * scale * extent * polygon.length * 16);
}

function hasPositiveAreaPolygon(polygon: Point2D[] | null): polygon is Point2D[] {
  return Boolean(polygon && isValidFinitePolygon(polygon) && polygonArea(polygon) > 0);
}

function classifyPolygonPageHits(
  polygon: Point2D[],
  itemArea: number,
  hits: ReadonlyArray<{ pageId: string; area: number }>,
): PolygonPageAssignment {
  const candidatePageIds = hits.map(({ pageId }) => pageId);
  if (!hits.length) return { status: 'ambiguous', reason: 'no-page-intersection', candidatePageIds };
  if (hits.length > 1) return { status: 'ambiguous', reason: 'crosses-pages', candidatePageIds };
  const overlapTol = Math.max(itemArea * 1e-9, areaTolerance(polygon, itemArea));
  if (Math.abs(hits[0]!.area - itemArea) > overlapTol) {
    return { status: 'ambiguous', reason: 'partial-page-overlap', candidatePageIds };
  }
  return { status: 'resolved', pageId: hits[0]!.pageId, candidatePageIds };
}

/** Attribute only when the full polygon lies within exactly one known page. */
export function resolvePolygonPage(polygon: Point2D[] | null, pages: PolygonPage[]): PolygonPageAssignment {
  if (!polygon) return { status: 'ambiguous', reason: 'missing-polygon', candidatePageIds: [] };
  if (!hasPositiveAreaPolygon(polygon) || !isConvexPolygon(polygon)) {
    return { status: 'ambiguous', reason: 'invalid-polygon', candidatePageIds: [] };
  }
  const validPages = pages.filter(({ polygon: page }) => hasPositiveAreaPolygon(page));
  if (validPages.length !== pages.length) {
    return { status: 'ambiguous', reason: 'missing-page-geometry', candidatePageIds: [] };
  }
  const itemArea = polygonArea(polygon);
  const intersections = validPages.map(({ pageId, polygon: page }) => ({
    pageId,
    ...intersectConvexPolygons(polygon, page!),
  }));
  if (intersections.some(({ status }) => status === 'unsupported')) {
    return { status: 'ambiguous', reason: 'invalid-polygon', candidatePageIds: [] };
  }
  const hitTolerance = areaTolerance(polygon, itemArea);
  const hits = intersections.filter(({ area }) => area > hitTolerance).sort((a, b) => a.pageId.localeCompare(b.pageId));
  return classifyPolygonPageHits(polygon, itemArea, hits);
}

export function boundsToPolygon(bounds: Bounds2D): Point2D[] {
  if (!finite(bounds.top, bounds.left, bounds.bottom, bounds.right)) throw new RangeError('Bounds values must be finite');
  return [
    { x: bounds.left, y: bounds.top }, { x: bounds.right, y: bounds.top },
    { x: bounds.right, y: bounds.bottom }, { x: bounds.left, y: bounds.bottom },
  ];
}

export function polygonBounds(polygon: Point2D[]): Bounds2D {
  if (polygon.length < 3 || !polygon.every(({ x, y }) => finite(x, y))) {
    throw new RangeError('A finite polygon with at least three points is required');
  }
  const xs = polygon.map(({ x }) => x);
  const ys = polygon.map(({ y }) => y);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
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

function isFrameInsidePage(frame: Bounds2D, pageBounds: Bounds2D | null): boolean {
  if (!pageBounds || !finite(pageBounds.top, pageBounds.left, pageBounds.bottom, pageBounds.right)) return false;
  return (
    frame.top >= pageBounds.top &&
    frame.left >= pageBounds.left &&
    frame.bottom <= pageBounds.bottom &&
    frame.right <= pageBounds.right
  );
}

/**
 * Assign only when the full frame bounds fit inside exactly one page. Partial
 * overlaps, missing geometry, and overlapping page bounds remain ambiguous.
 */
export function resolveContainingPage(frame: Bounds2D | null, pages: PageBounds[]): PageAssignment {
  if (!frame || !finite(frame.top, frame.left, frame.bottom, frame.right)) {
    return { status: 'ambiguous', reason: 'missing-bounds', candidatePageIds: [] };
  }
  const candidates = pages.filter(({ bounds }) => isFrameInsidePage(frame, bounds)).map(({ pageId }) => pageId);
  if (candidates.length === 1) return { status: 'resolved', pageId: candidates[0]! };
  return {
    status: 'ambiguous',
    reason: candidates.length ? 'multiple-containing-pages' : 'no-containing-page',
    candidatePageIds: candidates,
  };
}
