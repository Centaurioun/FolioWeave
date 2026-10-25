import { convertLength, polygonBounds, type Bounds2D, type Point2D } from '../geometry.ts';

export interface GeometryCoordinateFrame {
  /** Stable identifier for the shared origin/reference frame, such as one spread ID. */
  frameId: string;
  coordinateSpace: 'spread' | 'page';
  units: 'pt' | 'mm' | 'in';
  origin: 'top-left' | 'bottom-left';
  xAxisDirection: 'right' | 'left';
  yAxisDirection: 'down' | 'up';
}

export interface GeometryObservation {
  objectId: string;
  pageIds: string[];
  polygon: Point2D[] | null;
  status: 'measured' | 'unknown' | 'unsupported';
}

export interface GeometryObservationSet {
  coordinateFrame: GeometryCoordinateFrame;
  /** Complete canonical page-ID roster for this frame when known. */
  knownPageIds: string[];
  objects: GeometryObservation[];
}

export interface GeometryComparisonRow {
  objectId: string;
  status: 'compared' | 'unresolved';
  reason?: 'missing-idml-object' | 'missing-native-object' | 'unresolved-idml-geometry' | 'unresolved-native-geometry';
  idmlPageIds?: string[];
  nativePageIds?: string[];
  pageAssignmentMatches?: boolean;
  pageAssignmentStatus?: 'matched' | 'mismatched' | 'unresolved';
  boundsDeltaPoints?: Bounds2D;
}

export type GeometryComparison =
  | { status: 'comparable'; verificationStatus: 'not-tested'; coordinateFrameId: string; rows: GeometryComparisonRow[] }
  | { status: 'incompatible'; verificationStatus: 'not-tested'; reason: 'coordinate-frame-mismatch' | 'duplicate-object-id'; rows: [] };

export interface GeometryComparisonOptions {
  /** Maps Goal A page IDs to canonical IDML page IDs; required when namespaces differ. */
  nativePageIdToIdmlPageId?: Record<string, string>;
}

/**
 * Creates a diagnostic comparison from pre-normalized IDML and Goal A geometry.
 * It reports raw deltas only: tolerance selection and native-equivalence claims
 * require authorized observations and a separate acceptance decision.
 */
export function compareGeometryObservations(
  idml: GeometryObservationSet,
  native: GeometryObservationSet,
  options: GeometryComparisonOptions = {}
): GeometryComparison {
  if (!sameCoordinateFrame(idml.coordinateFrame, native.coordinateFrame)) {
    return { status: 'incompatible', verificationStatus: 'not-tested', reason: 'coordinate-frame-mismatch', rows: [] };
  }
  const idmlIndex = uniqueIndex(idml.objects);
  const nativeIndex = uniqueIndex(native.objects);
  if (!idmlIndex || !nativeIndex) {
    return { status: 'incompatible', verificationStatus: 'not-tested', reason: 'duplicate-object-id', rows: [] };
  }
  const ids = Array.from(new Set([...idmlIndex.keys(), ...nativeIndex.keys()])).sort();
  const rows = ids.map((objectId): GeometryComparisonRow => {
    const left = idmlIndex.get(objectId);
    const right = nativeIndex.get(objectId);
    if (!left) return { objectId, status: 'unresolved', reason: 'missing-idml-object', pageAssignmentStatus: 'unresolved' };
    if (!right) return { objectId, status: 'unresolved', reason: 'missing-native-object', pageAssignmentStatus: 'unresolved' };
    if (left.status !== 'measured' || !left.polygon || left.polygon.length < 3) {
      return { objectId, status: 'unresolved', reason: 'unresolved-idml-geometry', pageAssignmentStatus: 'unresolved' };
    }
    if (right.status !== 'measured' || !right.polygon || right.polygon.length < 3) {
      return { objectId, status: 'unresolved', reason: 'unresolved-native-geometry', pageAssignmentStatus: 'unresolved' };
    }
    const idmlBounds = convertBounds(polygonBounds(left.polygon), idml.coordinateFrame.units);
    const nativeBounds = convertBounds(polygonBounds(right.polygon), native.coordinateFrame.units);
    const idmlPageIds = [...new Set(left.pageIds)].sort();
    const nativePageIds = [...new Set(right.pageIds)].sort();
    let pageAssignmentStatus: GeometryComparisonRow['pageAssignmentStatus'] = 'unresolved';
    let pageAssignmentMatches: boolean | undefined;
    if (idmlPageIds.length > 0 && nativePageIds.length > 0) {
      const knownIdmlPageSet = new Set(idml.knownPageIds);
      const knownNativePageSet = new Set(native.knownPageIds);
      const hasInvalidIdmlPageId = idmlPageIds.some((pageId) => !knownIdmlPageSet.has(pageId));
      const hasInvalidNativePageId = nativePageIds.some((pageId) => !knownNativePageSet.has(pageId));
      const normalizedNativePageIds = nativePageIds.map((pageId) => {
        const mappedPageId = options.nativePageIdToIdmlPageId?.[pageId];
        if (mappedPageId !== undefined) return knownIdmlPageSet.has(mappedPageId) ? mappedPageId : undefined;
        return knownIdmlPageSet.has(pageId) ? pageId : undefined;
      });
      if (!hasInvalidIdmlPageId && !hasInvalidNativePageId && normalizedNativePageIds.every((pageId): pageId is string => pageId !== undefined)) {
        const normalizedSorted = normalizedNativePageIds.sort();
        pageAssignmentMatches = idmlPageIds.length === normalizedSorted.length &&
          idmlPageIds.every((pageId, index) => pageId === normalizedSorted[index]);
        pageAssignmentStatus = pageAssignmentMatches ? 'matched' : 'mismatched';
      }
    }
    return {
      objectId,
      status: 'compared',
      idmlPageIds,
      nativePageIds,
      pageAssignmentMatches,
      pageAssignmentStatus,
      boundsDeltaPoints: {
        top: idmlBounds.top - nativeBounds.top,
        left: idmlBounds.left - nativeBounds.left,
        bottom: idmlBounds.bottom - nativeBounds.bottom,
        right: idmlBounds.right - nativeBounds.right,
      },
    };
  });
  return { status: 'comparable', verificationStatus: 'not-tested', coordinateFrameId: idml.coordinateFrame.frameId, rows };
}

function sameCoordinateFrame(a: GeometryCoordinateFrame, b: GeometryCoordinateFrame): boolean {
  return a.frameId === b.frameId && a.coordinateSpace === b.coordinateSpace && a.origin === b.origin &&
    a.xAxisDirection === b.xAxisDirection && a.yAxisDirection === b.yAxisDirection &&
    ['pt', 'mm', 'in'].includes(a.units) && ['pt', 'mm', 'in'].includes(b.units);
}

function uniqueIndex(objects: GeometryObservation[]): Map<string, GeometryObservation> | null {
  const index = new Map<string, GeometryObservation>();
  for (const object of objects) {
    if (!object.objectId || index.has(object.objectId)) return null;
    index.set(object.objectId, object);
  }
  return index;
}

function convertBounds(bounds: Bounds2D, units: GeometryCoordinateFrame['units']): Bounds2D {
  if (units === 'pt') return bounds;
  return {
    top: convertLength(bounds.top, units, 'pt'),
    left: convertLength(bounds.left, units, 'pt'),
    bottom: convertLength(bounds.bottom, units, 'pt'),
    right: convertLength(bounds.right, units, 'pt'),
  };
}
