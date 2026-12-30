import {
  UNSUPPORTED_ROLES,
  TypographyLockSpecSchema,
  diffTypographyLock,
  type EditorialFlowBlock,
  type FrameCapacityEstimate,
  type FrameFlowAssignment,
  type LayoutFrameGeometry,
  type OverflowDiagnostic,
  type PlacedBlockSegment,
  type SolveOverflowLayoutInput,
  type SourceTextFidelityCheck,
  type TypographyLockSpec,
} from './contracts.ts';
import {
  checkInitialFramesMatchThreadOrder,
  validateExistingLinks,
} from '../existing-thread-links.ts';

export { validateExistingLinks };

/**
 * Constraint checking, frame capacity estimation, thread-link verification,
 * source-text bijection auditing, and fail-closed solver pre-flight validation.
 */

export type FrameCapacityResult =
  | { ok: true; estimate: FrameCapacityEstimate }
  | { ok: false; diagnostic: OverflowDiagnostic; estimate?: FrameCapacityEstimate };

function hasValidFrameDimensions(frame: LayoutFrameGeometry): boolean {
  if (!Number.isFinite(frame.widthPt) || frame.widthPt <= 0) return false;
  if (!Number.isFinite(frame.heightPt) || frame.heightPt <= 0) return false;
  if (!Number.isInteger(frame.columnCount) || frame.columnCount < 1) return false;
  return Number.isFinite(frame.columnGutterPt) && frame.columnGutterPt >= 0;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function buildInvalidGeometryResult(
  frame: LayoutFrameGeometry,
  detail: {
    message: string;
    suggestedAction: string;
    blockedByConstraint: string;
    estimate?: FrameCapacityEstimate;
  }
): FrameCapacityResult {
  return {
    ok: false,
    ...(detail.estimate ? { estimate: detail.estimate } : {}),
    diagnostic: {
      code: 'INVALID_FRAME_GEOMETRY',
      severity: 'error',
      message: detail.message,
      frameId: frame.frameId,
      pageIndex: frame.pageIndex,
      suggestedAction: detail.suggestedAction,
      blockedByConstraint: detail.blockedByConstraint,
    },
  };
}

function buildZeroCapacityEstimate(
  frame: LayoutFrameGeometry,
  usableWidthPt: number,
  usableHeightPt: number,
  columnWidthPt: number
): FrameCapacityEstimate {
  return {
    frameId: frame.frameId,
    usableWidthPt,
    usableHeightPt,
    columnWidthPt,
    columnCount: frame.columnCount,
    charsPerLine: 0,
    linesPerColumn: 0,
    totalLines: 0,
    approxTotalChars: 0,
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
}

/**
 * Compute deterministic layout-aware per-frame line & character capacity from
 * frame geometry and locked typography. Never fabricates native verification.
 */
export function estimateFrameCapacity(
  frame: LayoutFrameGeometry,
  typography: TypographyLockSpec
): FrameCapacityResult {
  if (!hasValidFrameDimensions(frame)) {
    return buildInvalidGeometryResult(frame, {
      message: `Frame "${frame.frameId}" has invalid geometry (widthPt=${frame.widthPt}, heightPt=${frame.heightPt}, columnCount=${frame.columnCount}, columnGutterPt=${frame.columnGutterPt}).`,
      suggestedAction:
        'Provide positive frame dimensions, integer columnCount >= 1, and non-negative columnGutterPt.',
      blockedByConstraint: 'frame-geometry',
    });
  }

  const usableWidthPt = frame.widthPt - typography.insetPt.left - typography.insetPt.right;
  const colW =
    (usableWidthPt - (frame.columnCount - 1) * frame.columnGutterPt) / frame.columnCount;
  const usableHeightPt = frame.heightPt - typography.insetPt.top - typography.insetPt.bottom;

  if (!isPositiveFinite(colW) || !isPositiveFinite(usableHeightPt)) {
    return buildInvalidGeometryResult(frame, {
      message: `Frame "${frame.frameId}" has non-positive usable area after insets/gutters (colW=${colW.toFixed(2)}pt, usableH=${usableHeightPt.toFixed(2)}pt).`,
      suggestedAction:
        'Increase frame dimensions or adjust template frame bounds (do not shrink locked insets or typography).',
      blockedByConstraint: 'frame-usable-area',
    });
  }

  const baseCharWidthPt = typography.fontSizePt * typography.avgCharWidthRatio;
  const trackingAdjustPt = (typography.tracking / 1000) * typography.fontSizePt;
  const effectiveCharWidthPt = Math.max(
    0.1,
    baseCharWidthPt * typography.horizontalScale + trackingAdjustPt
  );
  const rawCharsPerLine = Math.floor(colW / effectiveCharWidthPt);
  const rawLinesPerColumn = Math.floor(usableHeightPt / typography.leadingPt);

  if (!isPositiveFinite(rawCharsPerLine) || !isPositiveFinite(rawLinesPerColumn)) {
    return buildInvalidGeometryResult(frame, {
      estimate: buildZeroCapacityEstimate(frame, usableWidthPt, usableHeightPt, colW),
      message: `Frame "${frame.frameId}" cannot physically fit a complete line or character under locked typography (charsPerLine=${rawCharsPerLine}, linesPerColumn=${rawLinesPerColumn}, colW=${colW.toFixed(2)}pt, usableH=${usableHeightPt.toFixed(2)}pt).`,
      suggestedAction:
        'Increase frame dimensions or adjust template frame bounds (do not shrink locked insets or typography).',
      blockedByConstraint: 'frame-minimum-capacity',
    });
  }

  const totalLines = rawLinesPerColumn * frame.columnCount;
  return {
    ok: true,
    estimate: {
      frameId: frame.frameId,
      usableWidthPt,
      usableHeightPt,
      columnWidthPt: colW,
      columnCount: frame.columnCount,
      charsPerLine: rawCharsPerLine,
      linesPerColumn: rawLinesPerColumn,
      totalLines,
      approxTotalChars: rawCharsPerLine * totalLines,
      nativeLayoutVerified: false,
      proofLabel: 'approximate-structural-idml',
    },
  };
}

function collectPlacedSegments(frameAssignments: readonly FrameFlowAssignment[]): {
  segmentsByBlock: Map<string, PlacedBlockSegment[]>;
  placedOrder: string[];
  seenBlocks: Set<string>;
} {
  const segmentsByBlock = new Map<string, PlacedBlockSegment[]>();
  const placedOrder: string[] = [];
  const seenBlocks = new Set<string>();

  for (const frame of frameAssignments) {
    for (const seg of frame.segments) {
      const list = segmentsByBlock.get(seg.sourceBlockId) ?? [];
      list.push(seg);
      segmentsByBlock.set(seg.sourceBlockId, list);
      if (!seenBlocks.has(seg.sourceBlockId)) {
        seenBlocks.add(seg.sourceBlockId);
        placedOrder.push(seg.sourceBlockId);
      }
    }
  }
  return { segmentsByBlock, placedOrder, seenBlocks };
}

function hasDiscontinuousSegmentIndices(sortedSegs: readonly PlacedBlockSegment[]): boolean {
  const seenIndices = new Set<number>();
  for (let i = 0; i < sortedSegs.length; i++) {
    const idx = sortedSegs[i].segmentIndex;
    if (seenIndices.has(idx) || idx !== i) return true;
    seenIndices.add(idx);
  }
  return false;
}

function findReorderedBlockIds(
  sourceIds: readonly string[],
  placedOrder: readonly string[],
  seenBlocks: ReadonlySet<string>
): string[] {
  const sourceIdSet = new Set(sourceIds);
  const commonSourceOrder = sourceIds.filter((id) => seenBlocks.has(id));
  const commonPlacedOrder = placedOrder.filter((id) => sourceIdSet.has(id));
  const reordered: string[] = [];
  const limit = Math.min(commonSourceOrder.length, commonPlacedOrder.length);
  for (let i = 0; i < limit; i++) {
    if (commonSourceOrder[i] !== commonPlacedOrder[i]) {
      reordered.push(commonPlacedOrder[i]);
    }
  }
  return reordered;
}

/**
 * Exact 1:1 source-text bijection verifier.
 * Concatenates placed segments verbatim per block (NO `.trim()`, NO whitespace
 * collapsing, NO NFC/NFD normalization) and compares against original source
 * blocks in exact `orderIndex` order.
 */
export function verifySourceTextBijection(
  sourceBlocks: readonly EditorialFlowBlock[],
  frameAssignments: readonly FrameFlowAssignment[]
): SourceTextFidelityCheck {
  const orderedSource = [...sourceBlocks].sort((a, b) => a.orderIndex - b.orderIndex);
  const { segmentsByBlock, placedOrder, seenBlocks } = collectPlacedSegments(frameAssignments);

  const missingBlockIds: string[] = [];
  const duplicatedBlockIds: string[] = [];
  const mismatchedBlockIds: string[] = [];

  for (const src of orderedSource) {
    const segs = segmentsByBlock.get(src.sourceBlockId);
    if (!segs || segs.length === 0) {
      missingBlockIds.push(src.sourceBlockId);
      continue;
    }
    const sortedSegs = [...segs].sort((a, b) => a.segmentIndex - b.segmentIndex);
    if (hasDiscontinuousSegmentIndices(sortedSegs)) {
      duplicatedBlockIds.push(src.sourceBlockId);
    }
    if (sortedSegs.map((s) => s.text).join('') !== src.text) {
      mismatchedBlockIds.push(src.sourceBlockId);
    }
  }

  const sourceIds = orderedSource.map((b) => b.sourceBlockId);
  const sourceIdSet = new Set(sourceIds);
  for (const placedId of placedOrder) {
    if (!sourceIdSet.has(placedId)) {
      duplicatedBlockIds.push(placedId);
    }
  }

  const reorderedBlockIds = findReorderedBlockIds(sourceIds, placedOrder, seenBlocks);
  const sourceCharCount = orderedSource.reduce((acc, b) => acc + b.text.length, 0);
  const placedCharCount = frameAssignments.reduce(
    (acc, f) => acc + f.segments.reduce((sAcc, s) => sAcc + s.text.length, 0),
    0
  );

  const exactMatch =
    missingBlockIds.length === 0 &&
    duplicatedBlockIds.length === 0 &&
    reorderedBlockIds.length === 0 &&
    mismatchedBlockIds.length === 0 &&
    sourceCharCount === placedCharCount;

  return {
    exactMatch,
    sourceBlockCount: orderedSource.length,
    placedBlockCount: placedOrder.length,
    missingBlockIds,
    duplicatedBlockIds,
    reorderedBlockIds,
    mismatchedBlockIds,
    sourceCharCount,
    placedCharCount,
    silentDrops: missingBlockIds.length,
  };
}

export interface ValidatedInitialFrame {
  readonly geometry: LayoutFrameGeometry;
  readonly capacity: FrameCapacityEstimate;
}

export type SolverInputValidationResult =
  | {
      readonly ok: true;
      readonly initialFrames: ValidatedInitialFrame[];
    }
  | {
      readonly ok: false;
      readonly diagnostic: OverflowDiagnostic;
      readonly typographyMutations?: string[];
      readonly threadInvalidDiagnostics?: string[];
    };

function validateTypographyConstraints(
  input: SolveOverflowLayoutInput,
  snapshot: TypographyLockSpec
): SolverInputValidationResult | null {
  if (input.proposedTypography !== undefined) {
    const mutations = diffTypographyLock(snapshot, input.proposedTypography);
    if (mutations.length > 0) {
      return {
        ok: false,
        typographyMutations: mutations,
        diagnostic: {
          code: 'TYPOGRAPHY_MUTATION_FORBIDDEN',
          severity: 'error',
          message: `Proposed typography mutates locked parameters: ${mutations.join('; ')}.`,
          storyId: input.storyId,
          suggestedAction:
            'Remove typography overrides; expand frames/pages within template constraints instead of shrinking text or margins.',
          blockedByConstraint: 'typography-lock',
        },
      };
    }
  }

  const parsedTypography = TypographyLockSpecSchema.safeParse(snapshot);
  if (!parsedTypography.success) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Invalid typography specification: ${parsedTypography.error.message}`,
        storyId: input.storyId,
        suggestedAction:
          'Provide finite positive fontSizePt, leadingPt, horizontalScale, avgCharWidthRatio and non-negative margins/insets.',
        blockedByConstraint: 'typography-spec',
      },
    };
  }
  return null;
}

function validateThreadLinksConstraint(
  input: SolveOverflowLayoutInput
): SolverInputValidationResult | null {
  if (!input.existingLinks || input.existingLinks.length === 0) return null;
  const linkCheck = validateExistingLinks(input.initialFrames, input.existingLinks);
  if (!linkCheck.valid) {
    return {
      ok: false,
      threadInvalidDiagnostics: linkCheck.diagnostics,
      diagnostic: {
        code: 'CYCLIC_OR_AMBIGUOUS_THREAD',
        severity: 'error',
        message: `Existing frame thread is invalid: ${linkCheck.diagnostics.join(' | ')}`,
        storyId: input.storyId,
        suggestedAction:
          'Repair reciprocal PreviousTextFrame / NextTextFrame links and remove cycles or multiple heads before running layout.',
        blockedByConstraint: 'story-thread-integrity',
      },
    };
  }
  const orderCheck = checkInitialFramesMatchThreadOrder(
    input.initialFrames,
    linkCheck.orderedFrameIds
  );
  if (!orderCheck.matches && orderCheck.orderMessage) {
    return {
      ok: false,
      threadInvalidDiagnostics: [orderCheck.orderMessage],
      diagnostic: {
        code: 'CYCLIC_OR_AMBIGUOUS_THREAD',
        severity: 'error',
        message: orderCheck.orderMessage,
        storyId: input.storyId,
        suggestedAction:
          'Sort initialFrames to match the head-to-tail order of existingLinks before running layout.',
        blockedByConstraint: 'story-thread-integrity',
      },
    };
  }
  return null;
}

function validateInputBlocks(
  input: SolveOverflowLayoutInput,
  orderedBlocks: readonly EditorialFlowBlock[]
): SolverInputValidationResult | null {
  const seenBlockIds = new Set<string>();
  for (const block of orderedBlocks) {
    if (seenBlockIds.has(block.sourceBlockId)) {
      return {
        ok: false,
        diagnostic: {
          code: 'MISSING_OR_DUPLICATED_BLOCK',
          severity: 'error',
          message: `Duplicate sourceBlockId "${block.sourceBlockId}" in input blocks.`,
          storyId: input.storyId,
          blockId: block.sourceBlockId,
          suggestedAction: 'Deduplicate or assign unique sourceBlockId values before layout.',
          blockedByConstraint: 'unique-block-ids',
        },
      };
    }
    seenBlockIds.add(block.sourceBlockId);

    if (UNSUPPORTED_ROLES.has(block.role)) {
      return {
        ok: false,
        diagnostic: {
          code: 'UNSUPPORTED_BLOCK_ROLE',
          severity: 'error',
          message: `Block "${block.sourceBlockId}" has unsupported role "${block.role}" and cannot be silently dropped.`,
          storyId: input.storyId,
          blockId: block.sourceBlockId,
          suggestedAction:
            'Handle table/unsupported content via an approved manual layout path or fail closed with loss accounting.',
          blockedByConstraint: 'supported-block-roles',
        },
      };
    }
  }
  return null;
}

function validateInitialFrameList(
  input: SolveOverflowLayoutInput,
  snapshot: TypographyLockSpec
): SolverInputValidationResult {
  if (input.initialFrames.length === 0) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: 'No initial frames provided for story layout.',
        storyId: input.storyId,
        suggestedAction: 'Supply at least one valid LayoutFrameGeometry.',
        blockedByConstraint: 'initial-frames',
      },
    };
  }

  const seenFrameIds = new Set<string>();
  const validatedFrames: ValidatedInitialFrame[] = [];
  for (const frameGeom of input.initialFrames) {
    if (seenFrameIds.has(frameGeom.frameId)) {
      return {
        ok: false,
        diagnostic: {
          code: 'CYCLIC_OR_AMBIGUOUS_THREAD',
          severity: 'error',
          message: `Duplicate frameId "${frameGeom.frameId}" in initialFrames.`,
          storyId: input.storyId,
          frameId: frameGeom.frameId,
          suggestedAction: 'Ensure every frame has a unique frameId.',
          blockedByConstraint: 'unique-frame-ids',
        },
      };
    }
    seenFrameIds.add(frameGeom.frameId);

    const cap = estimateFrameCapacity(frameGeom, snapshot);
    if (!cap.ok) {
      return {
        ok: false,
        diagnostic: { ...cap.diagnostic, storyId: input.storyId },
      };
    }
    validatedFrames.push({ geometry: frameGeom, capacity: cap.estimate });
  }

  return { ok: true, initialFrames: validatedFrames };
}

/**
 * Run all pre-flight solver constraints in strict canonical order:
 * 0. Proposed typography mutation lock & typography schema
 * 1. Existing frame thread links
 * 2. Duplicate block IDs and unsupported block roles
 * 3. Non-empty initial frames, unique frame IDs, and frame capacity estimates
 */
export function validateSolverInputs(
  input: SolveOverflowLayoutInput,
  snapshot: TypographyLockSpec,
  orderedBlocks: readonly EditorialFlowBlock[]
): SolverInputValidationResult {
  return (
    validateTypographyConstraints(input, snapshot) ??
    validateThreadLinksConstraint(input) ??
    validateInputBlocks(input, orderedBlocks) ??
    validateInitialFrameList(input, snapshot)
  );
}
