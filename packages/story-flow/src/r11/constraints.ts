import {
  UNSUPPORTED_ROLES,
  TypographyLockSpecSchema,
  diffTypographyLock,
  type EditorialFlowBlock,
  type ExistingFrameThreadLink,
  type FrameCapacityEstimate,
  type FrameFlowAssignment,
  type LayoutFrameGeometry,
  type OverflowDiagnostic,
  type PlacedBlockSegment,
  type SolveOverflowLayoutInput,
  type SourceTextFidelityCheck,
  type TypographyLockSpec,
} from './contracts.ts';

/**
 * Constraint checking, frame capacity estimation, thread-link verification,
 * source-text bijection auditing, and fail-closed solver pre-flight validation.
 */

export type FrameCapacityResult =
  | { ok: true; estimate: FrameCapacityEstimate }
  | { ok: false; diagnostic: OverflowDiagnostic; estimate?: FrameCapacityEstimate };

/**
 * Compute deterministic layout-aware per-frame line & character capacity from
 * frame geometry and locked typography. Never fabricates native verification.
 */
export function estimateFrameCapacity(
  frame: LayoutFrameGeometry,
  typography: TypographyLockSpec
): FrameCapacityResult {
  if (
    !Number.isFinite(frame.widthPt) ||
    !Number.isFinite(frame.heightPt) ||
    frame.widthPt <= 0 ||
    frame.heightPt <= 0 ||
    !Number.isInteger(frame.columnCount) ||
    frame.columnCount < 1 ||
    !Number.isFinite(frame.columnGutterPt) ||
    frame.columnGutterPt < 0
  ) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Frame "${frame.frameId}" has invalid geometry (widthPt=${frame.widthPt}, heightPt=${frame.heightPt}, columnCount=${frame.columnCount}, columnGutterPt=${frame.columnGutterPt}).`,
        frameId: frame.frameId,
        pageIndex: frame.pageIndex,
        suggestedAction:
          'Provide positive frame dimensions, integer columnCount >= 1, and non-negative columnGutterPt.',
        blockedByConstraint: 'frame-geometry',
      },
    };
  }

  const usableWidthPt = frame.widthPt - typography.insetPt.left - typography.insetPt.right;
  const colW =
    (usableWidthPt - (frame.columnCount - 1) * frame.columnGutterPt) / frame.columnCount;
  const usableHeightPt = frame.heightPt - typography.insetPt.top - typography.insetPt.bottom;

  if (!Number.isFinite(colW) || colW <= 0 || !Number.isFinite(usableHeightPt) || usableHeightPt <= 0) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Frame "${frame.frameId}" has non-positive usable area after insets/gutters (colW=${colW.toFixed(2)}pt, usableH=${usableHeightPt.toFixed(2)}pt).`,
        frameId: frame.frameId,
        pageIndex: frame.pageIndex,
        suggestedAction:
          'Increase frame dimensions or adjust template frame bounds (do not shrink locked insets or typography).',
        blockedByConstraint: 'frame-usable-area',
      },
    };
  }

  const baseCharWidthPt = typography.fontSizePt * typography.avgCharWidthRatio;
  const trackingAdjustPt = (typography.tracking / 1000) * typography.fontSizePt;
  const effectiveCharWidthPt = Math.max(
    0.1,
    baseCharWidthPt * typography.horizontalScale + trackingAdjustPt
  );

  const rawCharsPerLine = Math.floor(colW / effectiveCharWidthPt);
  const rawLinesPerColumn = Math.floor(usableHeightPt / typography.leadingPt);

  if (
    !Number.isFinite(rawCharsPerLine) ||
    !Number.isFinite(rawLinesPerColumn) ||
    rawCharsPerLine < 1 ||
    rawLinesPerColumn < 1
  ) {
    return {
      ok: false,
      estimate: {
        frameId: frame.frameId,
        usableWidthPt,
        usableHeightPt,
        columnWidthPt: colW,
        columnCount: frame.columnCount,
        charsPerLine: 0,
        linesPerColumn: 0,
        totalLines: 0,
        approxTotalChars: 0,
        nativeLayoutVerified: false,
        proofLabel: 'approximate-structural-idml',
      },
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Frame "${frame.frameId}" cannot physically fit a complete line or character under locked typography (charsPerLine=${rawCharsPerLine}, linesPerColumn=${rawLinesPerColumn}, colW=${colW.toFixed(2)}pt, usableH=${usableHeightPt.toFixed(2)}pt).`,
        frameId: frame.frameId,
        pageIndex: frame.pageIndex,
        suggestedAction:
          'Increase frame dimensions or adjust template frame bounds (do not shrink locked insets or typography).',
        blockedByConstraint: 'frame-minimum-capacity',
      },
    };
  }

  const charsPerLine = rawCharsPerLine;
  const linesPerColumn = rawLinesPerColumn;
  const totalLines = linesPerColumn * frame.columnCount;
  const approxTotalChars = charsPerLine * totalLines;

  return {
    ok: true,
    estimate: {
      frameId: frame.frameId,
      usableWidthPt,
      usableHeightPt,
      columnWidthPt: colW,
      columnCount: frame.columnCount,
      charsPerLine,
      linesPerColumn,
      totalLines,
      approxTotalChars,
      nativeLayoutVerified: false,
      proofLabel: 'approximate-structural-idml',
    },
  };
}

/**
 * Validate reciprocal PreviousTextFrame / NextTextFrame links, unique entries,
 * single head frame, acyclicity, and full reachability.
 */
export function validateExistingLinks(
  initialFrames: readonly LayoutFrameGeometry[],
  existingLinks: readonly ExistingFrameThreadLink[]
): { valid: boolean; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const frameIds = new Set(initialFrames.map((f) => f.frameId));
  const linkById = new Map<string, ExistingFrameThreadLink>();

  for (const link of existingLinks) {
    if (!frameIds.has(link.frameId)) {
      diagnostics.push(`Link references unknown frame "${link.frameId}".`);
      continue;
    }
    if (linkById.has(link.frameId)) {
      diagnostics.push(`Duplicate thread link entry for frame "${link.frameId}".`);
      continue;
    }
    linkById.set(link.frameId, link);
  }

  for (const link of linkById.values()) {
    if (link.previousFrameId !== null) {
      const prev = linkById.get(link.previousFrameId);
      if (!prev) {
        diagnostics.push(
          frameIds.has(link.previousFrameId)
            ? `Frame "${link.frameId}" PreviousTextFrame "${link.previousFrameId}" has no link entry in existingLinks.`
            : `Frame "${link.frameId}" PreviousTextFrame references unknown frame "${link.previousFrameId}".`
        );
      } else if (prev.nextFrameId !== link.frameId) {
        diagnostics.push(
          `Non-reciprocal link: "${link.frameId}" -> prev "${link.previousFrameId}", but "${link.previousFrameId}" next is "${String(prev.nextFrameId)}".`
        );
      }
    }
    if (link.nextFrameId !== null) {
      const next = linkById.get(link.nextFrameId);
      if (!next) {
        diagnostics.push(
          frameIds.has(link.nextFrameId)
            ? `Frame "${link.frameId}" NextTextFrame "${link.nextFrameId}" has no link entry in existingLinks.`
            : `Frame "${link.frameId}" NextTextFrame references unknown frame "${link.nextFrameId}".`
        );
      } else if (next.previousFrameId !== link.frameId) {
        diagnostics.push(
          `Non-reciprocal link: "${link.frameId}" -> next "${link.nextFrameId}", but "${link.nextFrameId}" prev is "${String(next.previousFrameId)}".`
        );
      }
    }
  }

  // Detect cycles and multiple heads
  const heads = [...linkById.values()].filter((l) => l.previousFrameId === null);
  if (linkById.size > 0 && heads.length === 0) {
    diagnostics.push('Thread cycle detected: no head frame (previousFrameId === null).');
  } else if (heads.length > 1) {
    diagnostics.push(
      `Ambiguous thread: multiple head frames (${heads.map((h) => h.frameId).join(', ')}).`
    );
  }

  for (const head of heads) {
    const visited = new Set<string>();
    let current: string | null = head.frameId;
    let hitUnknownFrame = false;
    while (current !== null) {
      if (visited.has(current)) {
        diagnostics.push(`Thread cycle detected revisiting frame "${current}".`);
        break;
      }
      const node = linkById.get(current);
      if (!node) {
        hitUnknownFrame = true;
        break;
      }
      visited.add(current);
      current = node.nextFrameId;
    }
    if (!hitUnknownFrame && heads.length === 1 && visited.size !== linkById.size) {
      diagnostics.push(
        `Disconnected or cyclic thread: reached ${visited.size} of ${linkById.size} linked frames.`
      );
    }
  }

  return { valid: diagnostics.length === 0, diagnostics };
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

  const missingBlockIds: string[] = [];
  const duplicatedBlockIds: string[] = [];
  const mismatchedBlockIds: string[] = [];
  const reorderedBlockIds: string[] = [];

  for (const src of orderedSource) {
    const segs = segmentsByBlock.get(src.sourceBlockId);
    if (!segs || segs.length === 0) {
      missingBlockIds.push(src.sourceBlockId);
      continue;
    }

    // Check segment index continuity (0, 1, ..., n-1) with no duplicates
    const sortedSegs = [...segs].sort((a, b) => a.segmentIndex - b.segmentIndex);
    const seenSegIndices = new Set<number>();
    let hasDuplicate = false;
    for (let i = 0; i < sortedSegs.length; i++) {
      if (seenSegIndices.has(sortedSegs[i].segmentIndex) || sortedSegs[i].segmentIndex !== i) {
        hasDuplicate = true;
      }
      seenSegIndices.add(sortedSegs[i].segmentIndex);
    }
    if (hasDuplicate) {
      duplicatedBlockIds.push(src.sourceBlockId);
    }

    const reconstructed = sortedSegs.map((s) => s.text).join('');
    if (reconstructed !== src.text) {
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

  const commonSourceOrder = sourceIds.filter((id) => seenBlocks.has(id));
  const commonPlacedOrder = placedOrder.filter((id) => sourceIdSet.has(id));
  for (let i = 0; i < Math.min(commonSourceOrder.length, commonPlacedOrder.length); i++) {
    if (commonSourceOrder[i] !== commonPlacedOrder[i]) {
      reorderedBlockIds.push(commonPlacedOrder[i]);
    }
  }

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
  // 0. Validate typography lock schema & reject proposed mutations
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

  // 1. Validate existing frame links (if provided)
  if (input.existingLinks && input.existingLinks.length > 0) {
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
  }

  // 2. Check blocks for duplicate IDs or unsupported roles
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

  // 3. Validate initial frames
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
    validatedFrames.push({
      geometry: frameGeom,
      capacity: cap.estimate,
    });
  }

  return { ok: true, initialFrames: validatedFrames };
}
