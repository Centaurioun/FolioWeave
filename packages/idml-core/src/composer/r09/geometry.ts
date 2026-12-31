import {
  composeTransforms,
  parseAffineTransform,
  translation,
} from '../../geometry.ts';
import type {
  GeometricBoundsTuple,
  MultiFrameSlotSpec,
  NativeFrameGeometry,
} from './types.ts';

export function formatBounds(bounds: GeometricBoundsTuple): string {
  const [top, left, bottom, right] = bounds;
  if (
    !bounds.every(Number.isFinite) ||
    bottom <= top ||
    right <= left
  ) {
    throw new Error(`Invalid GeometricBounds: [${bounds.join(', ')}]. Expected finite [top, left, bottom, right] with bottom > top and right > left.`);
  }
  return `${top} ${left} ${bottom} ${right}`;
}

export function buildNativeFrameGeometry(
  slot: MultiFrameSlotSpec,
  pageTransformRaw: unknown
): NativeFrameGeometry {
  if (!slot.geometricBounds) {
    throw new Error(`Frame "${slot.frameId}" requires page-local geometricBounds.`);
  }
  const [top, left, bottom, right] = slot.geometricBounds;
  formatBounds(slot.geometricBounds);
  const pageResolution = parseAffineTransform(pageTransformRaw);
  if (pageResolution.status !== 'resolved') {
    throw new Error(`Page "${slot.pageId}" has no supported ItemTransform (${pageResolution.status}).`);
  }
  const frameResolution = slot.itemTransform === undefined
    ? { status: 'resolved' as const, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }
    : parseAffineTransform(slot.itemTransform);
  if (frameResolution.status !== 'resolved') {
    throw new Error(`Frame "${slot.frameId}" has no supported ItemTransform (${frameResolution.status}).`);
  }
  // Path anchors are frame-local. Place that local rectangle at the solver's
  // page-local origin, then apply the page transform into spread coordinates.
  const placedInPage = composeTransforms(translation(left, top), frameResolution.transform);
  const itemTransform = composeTransforms(pageResolution.transform, placedInPage);
  return {
    geometricBounds: [0, 0, bottom - top, right - left],
    itemTransform: [
      itemTransform.a,
      itemTransform.b,
      itemTransform.c,
      itemTransform.d,
      itemTransform.e,
      itemTransform.f,
    ]
      .map((value) => Number(value.toFixed(8)).toString())
      .join(' '),
    pathBounds: [0, 0, bottom - top, right - left],
    width: right - left,
    height: bottom - top,
  };
}
