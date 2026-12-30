import {
  type BoundsPt,
  type EditorialFlowBlock,
  type FrameCapacityEstimate,
  type FrameFlowAssignment,
  type LayoutFrameGeometry,
  type OverflowDiagnostic,
  type OverflowDiagnosticCode,
  type OverflowLayoutResult,
  type PlacedBlockSegment,
  type SolveOverflowLayoutInput,
  type TypographyLockSpec,
} from './contracts.ts';
import {
  estimateFrameCapacity,
  type FrameCapacityResult,
  type ValidatedInitialFrame,
} from './constraints.ts';

/**
 * Spatial geometry helpers, obstacle tracking, locked-section guards,
 * same-page and continuation-page expansion alternatives, expansion-failure
 * diagnostics, and frame-assignment finalization.
 */

export const GEOMETRY_EPS = 1e-6;
export const DEFAULT_CONTINUATION_FRAME_GAP_PT = 12;

export function isInsideBounds(inner: BoundsPt, outer: BoundsPt, eps = GEOMETRY_EPS): boolean {
  return (
    inner.left >= outer.left - eps &&
    inner.top >= outer.top - eps &&
    inner.right <= outer.right + eps &&
    inner.bottom <= outer.bottom + eps
  );
}

export function getSafeEditorialBox(
  pageBounds: BoundsPt,
  margins: TypographyLockSpec['marginsPt']
): BoundsPt {
  return {
    top: pageBounds.top + margins.top,
    left: pageBounds.left + margins.left,
    bottom: pageBounds.bottom - margins.bottom,
    right: pageBounds.right - margins.right,
  };
}

export function dedupeSortedCoords(values: number[], eps = GEOMETRY_EPS): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || Math.abs(v - out[out.length - 1]) > eps) {
      out.push(v);
    }
  }
  return out;
}

/**
 * Deterministic top-to-bottom, left-to-right non-overlapping slot search
 * inside `safeBox`, respecting `obstacles` and `gapPt`.
 */
export function findNonOverlappingSlotOnPage(
  safeBox: BoundsPt,
  frameWidthPt: number,
  frameHeightPt: number,
  obstacles: readonly BoundsPt[],
  gapPt: number
): BoundsPt | null {
  if (
    safeBox.right - safeBox.left < frameWidthPt - GEOMETRY_EPS ||
    safeBox.bottom - safeBox.top < frameHeightPt - GEOMETRY_EPS
  ) {
    return null;
  }

  const maxLeft = safeBox.right - frameWidthPt;
  const maxTop = safeBox.bottom - frameHeightPt;

  const rawXs: number[] = [safeBox.left];
  const rawYs: number[] = [safeBox.top];
  for (const obs of obstacles) {
    rawXs.push(obs.right + gapPt, obs.left - gapPt - frameWidthPt);
    rawYs.push(obs.bottom + gapPt, obs.top - gapPt - frameHeightPt);
  }

  const xs = dedupeSortedCoords(
    rawXs.filter((x) => x >= safeBox.left - GEOMETRY_EPS && x <= maxLeft + GEOMETRY_EPS)
  );
  const ys = dedupeSortedCoords(
    rawYs.filter((y) => y >= safeBox.top - GEOMETRY_EPS && y <= maxTop + GEOMETRY_EPS)
  );

  for (const y of ys) {
    const top = Math.max(safeBox.top, Math.min(maxTop, y));
    const bottom = top + frameHeightPt;
    if (top < safeBox.top - GEOMETRY_EPS || bottom > safeBox.bottom + GEOMETRY_EPS) {
      continue;
    }
    const yBandObstacles: BoundsPt[] = [];
    for (const obs of obstacles) {
      if (top < obs.bottom - GEOMETRY_EPS && bottom > obs.top + GEOMETRY_EPS) {
        yBandObstacles.push(obs);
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
      let collides = false;
      for (const obs of yBandObstacles) {
        if (left < obs.right - GEOMETRY_EPS && right > obs.left + GEOMETRY_EPS) {
          collides = true;
          break;
        }
      }
      if (!collides) return candidate;
    }
  }

  return null;
}

export interface ActiveFrameState {
  readonly geometry: LayoutFrameGeometry;
  readonly isGenerated: boolean;
  readonly capacity: FrameCapacityEstimate;
  usedLines: number;
  segments: PlacedBlockSegment[];
}

export interface LayoutWorkspaceState {
  readonly input: SolveOverflowLayoutInput;
  readonly snapshot: TypographyLockSpec;
  readonly diagnostics: OverflowDiagnostic[];
  readonly frames: ActiveFrameState[];
  readonly generatedFrames: LayoutFrameGeometry[];
  readonly generatedPages: OverflowLayoutResult['generatedPages'];
  readonly lockedPageSet: ReadonlySet<number>;
  readonly lockedFrameSet: ReadonlySet<string>;
  readonly templateCapResult: FrameCapacityResult;
  readonly templateCapacity: FrameCapacityEstimate | null;
  readonly continuationFrameGapPt: number;
  readonly defaultPageBounds: BoundsPt;
  readonly pageBoundsByPage: Map<number, BoundsPt>;
  readonly obstaclesByPage: Map<number, BoundsPt[]>;
  readonly occupiedPageIndices: Set<number>;
  frameCursor: number;
  nextPageIndex: number;
  totalPagesAvailable: number;
  generatedFrameCounter: number;
  generatedPageCounter: number;
}

function recordObstacleOnPage(
  obstaclesByPage: Map<number, BoundsPt[]>,
  occupiedPageIndices: Set<number>,
  pageIndex: number,
  bounds: BoundsPt
): void {
  const list = obstaclesByPage.get(pageIndex);
  if (list) {
    list.push(bounds);
  } else {
    obstaclesByPage.set(pageIndex, [bounds]);
  }
  occupiedPageIndices.add(pageIndex);
}

export function getPageBoundsForPage(workspace: LayoutWorkspaceState, pageIndex: number): BoundsPt {
  return workspace.pageBoundsByPage.get(pageIndex) ?? workspace.defaultPageBounds;
}

export function getFrameBoundsOrFallback(
  workspace: LayoutWorkspaceState,
  f: ActiveFrameState
): BoundsPt {
  if (
    f.geometry.topPt !== undefined &&
    f.geometry.leftPt !== undefined &&
    Number.isFinite(f.geometry.topPt) &&
    Number.isFinite(f.geometry.leftPt)
  ) {
    return {
      top: f.geometry.topPt,
      left: f.geometry.leftPt,
      bottom: f.geometry.topPt + f.geometry.heightPt,
      right: f.geometry.leftPt + f.geometry.widthPt,
    };
  }
  const pageBounds = getPageBoundsForPage(workspace, f.geometry.pageIndex);
  const safeBox = getSafeEditorialBox(pageBounds, workspace.snapshot.marginsPt);
  return {
    top: safeBox.top,
    left: safeBox.left,
    bottom: safeBox.top + f.geometry.heightPt,
    right: safeBox.left + f.geometry.widthPt,
  };
}

export function isFrameLocked(workspace: LayoutWorkspaceState, f: ActiveFrameState): boolean {
  return (
    workspace.lockedFrameSet.has(f.geometry.frameId) ||
    workspace.lockedPageSet.has(f.geometry.pageIndex)
  );
}

/**
 * Initialize solver workspace: validated initial frames, template probe
 * capacity, locked frame/page sets, per-page bounds, obstacle registry, and
 * monotonic continuation counters.
 */
export function createLayoutWorkspace(
  input: SolveOverflowLayoutInput,
  snapshot: TypographyLockSpec,
  validatedInitialFrames: readonly ValidatedInitialFrame[],
  diagnostics: OverflowDiagnostic[]
): LayoutWorkspaceState {
  const frames: ActiveFrameState[] = validatedInitialFrames.map((item) => ({
    geometry: item.geometry,
    isGenerated: false,
    capacity: item.capacity,
    usedLines: 0,
    segments: [],
  }));

  const templateFrameProbe: LayoutFrameGeometry = {
    frameId: '__template_probe__',
    pageIndex: 0,
    pageId: '__template_page__',
    spreadId: '__template_spread__',
    widthPt: input.policy.templatePageGeometry.frameWidthPt,
    heightPt: input.policy.templatePageGeometry.frameHeightPt,
    columnCount: input.policy.templatePageGeometry.columnCount,
    columnGutterPt: input.policy.templatePageGeometry.columnGutterPt,
  };
  const templateCapResult = estimateFrameCapacity(templateFrameProbe, snapshot);
  const templateCapacity: FrameCapacityEstimate | null = templateCapResult.ok
    ? templateCapResult.estimate
    : null;

  const lockedPageSet = new Set(input.policy.lockedPageIndices ?? []);
  const lockedFrameSet = new Set(input.policy.lockedFrameIds ?? []);
  const continuationFrameGapPt =
    input.continuationFrameGapPt ??
    input.policy.continuationFrameGapPt ??
    DEFAULT_CONTINUATION_FRAME_GAP_PT;

  const defaultPageBounds: BoundsPt = input.pageBoundsPt ?? {
    top: 0,
    left: 0,
    bottom: input.policy.templatePageGeometry.pageHeightPt,
    right: input.policy.templatePageGeometry.pageWidthPt,
  };

  const pageBoundsByPage = new Map<number, BoundsPt>();
  for (const f of frames) {
    if (f.geometry.pageBoundsPt && !pageBoundsByPage.has(f.geometry.pageIndex)) {
      pageBoundsByPage.set(f.geometry.pageIndex, f.geometry.pageBoundsPt);
    }
  }

  const obstaclesByPage = new Map<number, BoundsPt[]>();
  const occupiedPageIndices = new Set<number>();

  for (const f of frames) {
    const pageIndex = f.geometry.pageIndex;
    const hasTop = f.geometry.topPt !== undefined && Number.isFinite(f.geometry.topPt);
    const hasLeft = f.geometry.leftPt !== undefined && Number.isFinite(f.geometry.leftPt);
    let top: number;
    let left: number;
    if (hasTop && hasLeft) {
      top = f.geometry.topPt!;
      left = f.geometry.leftPt!;
    } else {
      const pageBounds = pageBoundsByPage.get(pageIndex) ?? defaultPageBounds;
      const safeBox = getSafeEditorialBox(pageBounds, snapshot.marginsPt);
      top = hasTop ? f.geometry.topPt! : safeBox.top;
      left = hasLeft ? f.geometry.leftPt! : safeBox.left;
    }
    recordObstacleOnPage(obstaclesByPage, occupiedPageIndices, pageIndex, {
      top,
      left,
      bottom: top + f.geometry.heightPt,
      right: left + f.geometry.widthPt,
    });
  }
  for (const occ of input.occupiedFrames ?? []) {
    recordObstacleOnPage(obstaclesByPage, occupiedPageIndices, occ.pageIndex, occ.boundsPt);
  }
  for (const region of input.reservedRegions ?? []) {
    recordObstacleOnPage(obstaclesByPage, occupiedPageIndices, region.pageIndex, region.boundsPt);
  }

  const initialMaxPageIndex = frames.reduce((max, f) => Math.max(max, f.geometry.pageIndex), 0);
  const baseTotalPages = Math.max(
    input.existingTotalPageCount ?? initialMaxPageIndex + 1,
    initialMaxPageIndex + 1
  );

  return {
    input,
    snapshot,
    diagnostics,
    frames,
    generatedFrames: [],
    generatedPages: [],
    lockedPageSet,
    lockedFrameSet,
    templateCapResult,
    templateCapacity,
    continuationFrameGapPt,
    defaultPageBounds,
    pageBoundsByPage,
    obstaclesByPage,
    occupiedPageIndices,
    frameCursor: 0,
    nextPageIndex: Math.max(initialMaxPageIndex + 1, input.existingTotalPageCount ?? 0),
    totalPagesAvailable: baseTotalPages,
    generatedFrameCounter: 0,
    generatedPageCounter: 0,
  };
}

export function finalizeFrameAssignments(workspace: LayoutWorkspaceState): FrameFlowAssignment[] {
  const active = workspace.frames.filter((f) => f.segments.length > 0 || !f.isGenerated);
  const counts = new Map<string, number>();
  for (const f of active) {
    for (const seg of f.segments) {
      counts.set(seg.sourceBlockId, (counts.get(seg.sourceBlockId) ?? 0) + 1);
    }
  }

  return active.map((f, idx) => {
    const prev = idx > 0 ? active[idx - 1].geometry.frameId : null;
    const next = idx < active.length - 1 ? active[idx + 1].geometry.frameId : null;
    const segments = f.segments.map((s) => ({
      ...s,
      totalSegments: counts.get(s.sourceBlockId) ?? 1,
    }));
    return {
      frameId: f.geometry.frameId,
      pageIndex: f.geometry.pageIndex,
      pageId: f.geometry.pageId,
      spreadId: f.geometry.spreadId,
      boundsPt: getFrameBoundsOrFallback(workspace, f),
      isGenerated: f.isGenerated,
      previousFrameId: prev,
      nextFrameId: next,
      capacity: f.capacity,
      usedLines: f.usedLines,
      remainingLines: Math.max(0, f.capacity.totalLines - f.usedLines),
      segments,
      assignedText: segments.map((s) => s.text).join(''),
    };
  });
}

function registerGeneratedFrame(
  workspace: LayoutWorkspaceState,
  frameId: string,
  pageIndex: number,
  pageId: string,
  spreadId: string,
  slot: BoundsPt,
  pageBounds: BoundsPt,
  generatedPageEntry?: OverflowLayoutResult['generatedPages'][number]
): boolean {
  const { input, snapshot, diagnostics } = workspace;
  const newGeom: LayoutFrameGeometry = {
    frameId,
    pageIndex,
    pageId,
    spreadId,
    widthPt: input.policy.templatePageGeometry.frameWidthPt,
    heightPt: input.policy.templatePageGeometry.frameHeightPt,
    columnCount: input.policy.templatePageGeometry.columnCount,
    columnGutterPt: input.policy.templatePageGeometry.columnGutterPt,
    topPt: slot.top,
    leftPt: slot.left,
    pageBoundsPt: pageBounds,
  };
  const cap = estimateFrameCapacity(newGeom, snapshot);
  if (!cap.ok) {
    diagnostics.push({ ...cap.diagnostic, storyId: input.storyId });
    return false;
  }

  if (generatedPageEntry) {
    workspace.generatedPages.push(generatedPageEntry);
  }
  workspace.generatedFrames.push(newGeom);
  workspace.frames.push({
    geometry: newGeom,
    isGenerated: true,
    capacity: cap.estimate,
    usedLines: 0,
    segments: [],
  });
  if (!workspace.pageBoundsByPage.has(pageIndex)) {
    workspace.pageBoundsByPage.set(pageIndex, pageBounds);
  }
  recordObstacleOnPage(workspace.obstaclesByPage, workspace.occupiedPageIndices, pageIndex, slot);
  return true;
}

export function tryExpandFrameOnPage(
  workspace: LayoutWorkspaceState,
  pageIndex: number,
  pageId: string,
  spreadId: string
): { expanded: boolean; exhaustedOnPage: boolean } {
  const { input, snapshot, diagnostics } = workspace;
  if (!input.policy.allowFrameExpansion) return { expanded: false, exhaustedOnPage: false };
  if (workspace.generatedFrames.length >= input.policy.maxContinuationFrames) {
    return { expanded: false, exhaustedOnPage: false };
  }
  if (workspace.lockedPageSet.has(pageIndex)) return { expanded: false, exhaustedOnPage: false };
  if (!workspace.templateCapacity) {
    if (!workspace.templateCapResult.ok) {
      diagnostics.push({ ...workspace.templateCapResult.diagnostic, storyId: input.storyId });
    }
    return { expanded: false, exhaustedOnPage: false };
  }

  const pageBounds = getPageBoundsForPage(workspace, pageIndex);
  const safeBox = getSafeEditorialBox(pageBounds, snapshot.marginsPt);
  const obstacles = workspace.obstaclesByPage.get(pageIndex) ?? [];
  const slot = findNonOverlappingSlotOnPage(
    safeBox,
    input.policy.templatePageGeometry.frameWidthPt,
    input.policy.templatePageGeometry.frameHeightPt,
    obstacles,
    workspace.continuationFrameGapPt
  );

  if (!slot) {
    return { expanded: false, exhaustedOnPage: true };
  }

  const idPrefix =
    input.generatedIdPrefix && /^[A-Za-z0-9._-]+$/.test(input.generatedIdPrefix)
      ? input.generatedIdPrefix
      : 'cont';
  workspace.generatedFrameCounter += 1;
  const frameId = `${idPrefix}-frame-${workspace.generatedFrameCounter}`;
  const registered = registerGeneratedFrame(
    workspace,
    frameId,
    pageIndex,
    pageId,
    spreadId,
    slot,
    pageBounds
  );
  return { expanded: registered, exhaustedOnPage: false };
}

export function tryExpandPage(workspace: LayoutWorkspaceState): boolean {
  const { input, snapshot, diagnostics } = workspace;
  if (!input.policy.allowPageExpansion) return false;
  if (workspace.generatedPages.length >= input.policy.maxContinuationPages) return false;
  if (workspace.totalPagesAvailable >= input.policy.targetPageBudget) return false;
  if (!workspace.templateCapacity) {
    if (!workspace.templateCapResult.ok) {
      diagnostics.push({ ...workspace.templateCapResult.diagnostic, storyId: input.storyId });
    }
    return false;
  }

  const pageBounds: BoundsPt = {
    top: 0,
    left: 0,
    bottom: input.policy.templatePageGeometry.pageHeightPt,
    right: input.policy.templatePageGeometry.pageWidthPt,
  };
  const safeBox = getSafeEditorialBox(pageBounds, snapshot.marginsPt);
  const slot = findNonOverlappingSlotOnPage(
    safeBox,
    input.policy.templatePageGeometry.frameWidthPt,
    input.policy.templatePageGeometry.frameHeightPt,
    [],
    workspace.continuationFrameGapPt
  );
  if (!slot) {
    diagnostics.push({
      code: 'INVALID_FRAME_GEOMETRY',
      severity: 'error',
      message: `Template continuation frame (${input.policy.templatePageGeometry.frameWidthPt}x${input.policy.templatePageGeometry.frameHeightPt}pt) does not fit inside safe page margins on generated page.`,
      storyId: input.storyId,
      suggestedAction:
        'Reduce template frame size or adjust page dimensions within Design DNA constraints (do not shrink locked margins).',
      blockedByConstraint: 'page-margin-bounds',
    });
    return false;
  }

  let candidatePageIndex = Math.max(workspace.nextPageIndex, input.existingTotalPageCount ?? 0);
  while (workspace.occupiedPageIndices.has(candidatePageIndex)) {
    candidatePageIndex += 1;
  }
  workspace.nextPageIndex = candidatePageIndex + 1;

  const idPrefix =
    input.generatedIdPrefix && /^[A-Za-z0-9._-]+$/.test(input.generatedIdPrefix)
      ? input.generatedIdPrefix
      : 'cont';
  workspace.generatedPageCounter += 1;
  workspace.generatedFrameCounter += 1;
  const pageIndex = candidatePageIndex;
  workspace.totalPagesAvailable += 1;
  const pageId = `${idPrefix}-page-${workspace.generatedPageCounter}`;
  const spreadId = `${idPrefix}-spread-${workspace.generatedPageCounter}`;
  const frameId = `${idPrefix}-frame-${workspace.generatedFrameCounter}`;

  return registerGeneratedFrame(workspace, frameId, pageIndex, pageId, spreadId, slot, pageBounds, {
    pageIndex,
    pageId,
    spreadId,
    widthPt: input.policy.templatePageGeometry.pageWidthPt,
    heightPt: input.policy.templatePageGeometry.pageHeightPt,
  });
}

export function advanceFrame(workspace: LayoutWorkspaceState, requireNewPage: boolean): boolean {
  const { frames, input, diagnostics } = workspace;
  const current = frames[workspace.frameCursor];
  if (requireNewPage) {
    for (let i = workspace.frameCursor + 1; i < frames.length; i++) {
      if (frames[i].geometry.pageIndex > current.geometry.pageIndex) {
        workspace.frameCursor = i;
        return true;
      }
    }
    if (tryExpandPage(workspace)) {
      workspace.frameCursor = frames.length - 1;
      return true;
    }
    return false;
  }

  if (workspace.frameCursor + 1 < frames.length) {
    workspace.frameCursor += 1;
    return true;
  }
  const frameExpansion = tryExpandFrameOnPage(
    workspace,
    current.geometry.pageIndex,
    current.geometry.pageId,
    current.geometry.spreadId
  );
  if (frameExpansion.expanded) {
    workspace.frameCursor = frames.length - 1;
    return true;
  }
  if (tryExpandPage(workspace)) {
    if (frameExpansion.exhaustedOnPage) {
      diagnostics.push({
        code: 'SAME_PAGE_CAPACITY_EXHAUSTED',
        severity: 'warning',
        message: `No non-overlapping in-bounds slot remains on page ${current.geometry.pageIndex + 1}; continuing onto generated page ${frames[frames.length - 1].geometry.pageIndex + 1}.`,
        storyId: input.storyId,
        frameId: current.geometry.frameId,
        pageIndex: current.geometry.pageIndex,
        suggestedAction:
          'Review continuation page placement or free space on the originating page if same-page flow is preferred.',
        blockedByConstraint: 'same-page-collision-bounds',
      });
    }
    workspace.frameCursor = frames.length - 1;
    return true;
  }
  if (frameExpansion.exhaustedOnPage) {
    diagnostics.push({
      code: 'SAME_PAGE_CAPACITY_EXHAUSTED',
      severity: 'error',
      message: `No non-overlapping in-bounds slot remains on page ${current.geometry.pageIndex + 1}, and new-page expansion is disallowed or exhausted.`,
      storyId: input.storyId,
      frameId: current.geometry.frameId,
      pageIndex: current.geometry.pageIndex,
      suggestedAction:
        'Enable allowPageExpansion within Design DNA limits or free reserved/occupied space on the page.',
      blockedByConstraint: 'same-page-collision-bounds',
    });
  }
  return false;
}

function pushExpansionDiagnostic(
  workspace: LayoutWorkspaceState,
  currentFrame: ActiveFrameState,
  block: EditorialFlowBlock,
  requiredLines: number,
  remainingChars: number,
  code: OverflowDiagnosticCode,
  message: string,
  suggestedAction: string,
  blockedByConstraint: string
): void {
  workspace.diagnostics.push({
    code,
    severity: 'error',
    message,
    storyId: workspace.input.storyId,
    frameId: currentFrame.geometry.frameId,
    pageIndex: currentFrame.geometry.pageIndex,
    blockId: block.sourceBlockId,
    requiredLines,
    capacityLines: currentFrame.capacity.totalLines,
    remainingChars,
    suggestedAction,
    blockedByConstraint,
  });
}

export function emitExpansionFailureDiagnostic(
  workspace: LayoutWorkspaceState,
  currentFrame: ActiveFrameState,
  block: EditorialFlowBlock,
  requiredLines: number,
  remainingChars: number,
  requireNewPage: boolean
): void {
  const { input } = workspace;
  const push = (
    code: OverflowDiagnosticCode,
    message: string,
    suggestedAction: string,
    blockedByConstraint: string
  ) =>
    pushExpansionDiagnostic(
      workspace,
      currentFrame,
      block,
      requiredLines,
      remainingChars,
      code,
      message,
      suggestedAction,
      blockedByConstraint
    );

  if (
    isFrameLocked(workspace, currentFrame) &&
    !input.policy.allowPageExpansion &&
    !input.policy.allowFrameExpansion
  ) {
    push(
      'LOCKED_FRAME_OVERFLOW',
      `Frame "${currentFrame.geometry.frameId}" on page ${currentFrame.geometry.pageIndex + 1} is locked and cannot accept remaining block "${block.sourceBlockId}".`,
      'Unlock the frame/page or provide an unlocked continuation frame.',
      'locked-frame'
    );
    return;
  }

  if (requireNewPage) {
    if (!input.policy.allowPageExpansion) {
      push(
        'PAGE_EXPANSION_DISALLOWED',
        `Block "${block.sourceBlockId}" requires a continuation page, but allowPageExpansion is false.`,
        'Enable allowPageExpansion or reduce editorial scope through approved editorial review.',
        'allowPageExpansion=false'
      );
      return;
    }
    push(
      'PAGE_BUDGET_EXHAUSTED',
      `Block "${block.sourceBlockId}" requires a continuation page, but page budget/limit is exhausted (pages=${workspace.totalPagesAvailable}, targetPageBudget=${input.policy.targetPageBudget}, generatedPages=${workspace.generatedPages.length}/${input.policy.maxContinuationPages}).`,
      'Increase targetPageBudget / maxContinuationPages within Design DNA limits or seek editorial approval.',
      'page-budget'
    );
    return;
  }

  if (isFrameLocked(workspace, currentFrame)) {
    push(
      'LOCKED_FRAME_OVERFLOW',
      `Frame "${currentFrame.geometry.frameId}" on locked page ${currentFrame.geometry.pageIndex + 1} overflowed on block "${block.sourceBlockId}".`,
      'Allow page expansion onto an unlocked continuation page or unlock the current page.',
      'locked-page'
    );
    return;
  }

  if (!input.policy.allowFrameExpansion && !input.policy.allowPageExpansion) {
    push(
      'FRAME_EXPANSION_DISALLOWED',
      `Frame "${currentFrame.geometry.frameId}" ran out of capacity on block "${block.sourceBlockId}" and expansion is disallowed.`,
      'Enable allowFrameExpansion or allowPageExpansion within template constraints.',
      'expansion-disallowed'
    );
    return;
  }

  if (input.policy.allowPageExpansion) {
    push(
      'PAGE_BUDGET_EXHAUSTED',
      `Capacity exhausted on block "${block.sourceBlockId}" after reaching expansion limits (pages=${workspace.totalPagesAvailable}/${input.policy.targetPageBudget}, generatedPages=${workspace.generatedPages.length}/${input.policy.maxContinuationPages}, generatedFrames=${workspace.generatedFrames.length}/${input.policy.maxContinuationFrames}).`,
      'Increase targetPageBudget or maxContinuationPages within Design DNA limits.',
      'page-budget'
    );
    return;
  }

  push(
    'OVERSET_CAPACITY_EXHAUSTED',
    `Frame capacity exhausted on block "${block.sourceBlockId}" (${remainingChars} chars remaining).`,
    'Increase maxContinuationFrames, allow page expansion, or review editorial length.',
    'frame-capacity'
  );
}
