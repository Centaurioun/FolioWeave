import type { Bounds2D } from '../../packages/idml-core/src/geometry.ts';

export interface AdaptedPageLocalFrameGeometry {
  pageWidthPt: number;
  pageHeightPt: number;
  pageBoundsPt: { top: 0; left: 0; bottom: number; right: number };
  frameWidthPt: number;
  frameHeightPt: number;
  topPt: number;
  leftPt: number;
  marginsPt: { top: number; right: number; bottom: number; left: number };
}

const MARGIN_ROUNDING_TOLERANCE_PT = 1e-4;

function round4(value: number): number {
  const rounded = Number(value.toFixed(4));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isFiniteBounds(bounds: Bounds2D | null | undefined): bounds is Bounds2D {
  return Boolean(
    bounds &&
    Number.isFinite(bounds.top) &&
    Number.isFinite(bounds.left) &&
    Number.isFinite(bounds.bottom) &&
    Number.isFinite(bounds.right)
  );
}

/**
 * Adapts spread-world frame and page bounds from `inspectIdmlBuffer` into
 * page-local coordinates and derives template margins from the inspected
 * initial frame for `overflow-safe-v2`.
 */
export function adaptWorldGeometryToPageLocal(input: {
  frameWorldBounds: Bounds2D | null | undefined;
  pageWorldBounds: Bounds2D | null | undefined;
  onRefusal: (code: string) => Error;
}): AdaptedPageLocalFrameGeometry {
  const { frameWorldBounds, pageWorldBounds, onRefusal } = input;
  if (!isFiniteBounds(frameWorldBounds)) {
    throw onRefusal('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
  }
  if (!isFiniteBounds(pageWorldBounds)) {
    throw onRefusal('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  }

  const pageWidthPt = round4(pageWorldBounds.right - pageWorldBounds.left);
  const pageHeightPt = round4(pageWorldBounds.bottom - pageWorldBounds.top);
  if (pageWidthPt <= 0 || pageHeightPt <= 0) {
    throw onRefusal('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  }

  const rawTopPt = round4(frameWorldBounds.top - pageWorldBounds.top);
  const rawLeftPt = round4(frameWorldBounds.left - pageWorldBounds.left);
  const rawBottomPt = round4(frameWorldBounds.bottom - pageWorldBounds.top);
  const rawRightPt = round4(frameWorldBounds.right - pageWorldBounds.left);

  const frameWidthPt = round4(rawRightPt - rawLeftPt);
  const frameHeightPt = round4(rawBottomPt - rawTopPt);
  if (frameWidthPt <= 0 || frameHeightPt <= 0) {
    throw onRefusal('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
  }

  const rawMarginTop = rawTopPt;
  const rawMarginLeft = rawLeftPt;
  const rawMarginRight = round4(pageWidthPt - rawRightPt);
  const rawMarginBottom = round4(pageHeightPt - rawBottomPt);

  if (
    rawMarginTop < -MARGIN_ROUNDING_TOLERANCE_PT ||
    rawMarginLeft < -MARGIN_ROUNDING_TOLERANCE_PT ||
    rawMarginRight < -MARGIN_ROUNDING_TOLERANCE_PT ||
    rawMarginBottom < -MARGIN_ROUNDING_TOLERANCE_PT
  ) {
    throw onRefusal('OVERFLOW_INITIAL_FRAME_OUT_OF_PAGE_BOUNDS');
  }

  const clampMargin = (value: number) => (value < 0 ? 0 : value);
  const topPt = clampMargin(rawMarginTop);
  const leftPt = clampMargin(rawMarginLeft);
  const rightMargin = clampMargin(rawMarginRight);
  const bottomMargin = clampMargin(rawMarginBottom);

  return {
    pageWidthPt,
    pageHeightPt,
    pageBoundsPt: { top: 0, left: 0, bottom: pageHeightPt, right: pageWidthPt },
    frameWidthPt,
    frameHeightPt,
    topPt,
    leftPt,
    marginsPt: {
      top: topPt,
      right: rightMargin,
      bottom: bottomMargin,
      left: leftPt,
    },
  };
}
