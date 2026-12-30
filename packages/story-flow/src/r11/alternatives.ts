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

/**
 * Deterministically encode a storyId into XML-safe IDML `Self` attribute
 * characters (`[A-Za-z0-9_-]`) using an injective scheme so distinct storyIds
 * can never collide after sanitization.
 */
function sanitizeStoryIdForIdmlSelf(storyId: string): string {
  if (storyId.length === 0) {
    return '_empty_';
  }
  let encoded = '';
  for (const ch of storyId) {
    if (
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '-'
    ) {
      encoded += ch;
    } else {
      const cp = ch.codePointAt(0);
      encoded += `_${(cp ?? 0).toString(16)}_`;
    }
  }
  return encoded;
}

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

function collectSlotAxes(params: {
  safeBox: BoundsPt;
  frameWidthPt: number;
  frameHeightPt: number;
  obstacles: readonly BoundsPt[];
  gapPt: number;
}): { xs: number[]; ys: number[]; maxLeft: number; maxTop: number } {
  const { safeBox, frameWidthPt, frameHeightPt, obstacles, gapPt } = params;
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
  return { xs, ys, maxLeft, maxTop };
}

function collidesHorizontally(
  left: number,
  right: number,
  yBandObstacles: readonly BoundsPt[]
): boolean {
  return yBandObstacles.some(
    (obs) => left < obs.right - GEOMETRY_EPS && right > obs.left + GEOMETRY_EPS
  );
}

function findNonCollidingSlotInRow(row: {
  top: number;
  bottom: number;
  safeBox: BoundsPt;
  frameWidthPt: number;
  maxLeft: number;
  xs: readonly number[];
  yBandObstacles: readonly BoundsPt[];
}): BoundsPt | null {
  const { top, bottom, safeBox, frameWidthPt, maxLeft, xs, yBandObstacles } = row;
  for (const x of xs) {
    const left = Math.max(safeBox.left, Math.min(maxLeft, x));
    const right = left + frameWidthPt;
    const candidate: BoundsPt = { top, left, bottom, right };
    if (!isInsideBounds(candidate, safeBox)) continue;
    if (!collidesHorizontally(left, right, yBandObstacles)) return candidate;
  }
  return null;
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

  const { xs, ys, maxLeft, maxTop } = collectSlotAxes({
    safeBox,
    frameWidthPt,
    frameHeightPt,
    obstacles,
    gapPt,
  });

  for (const y of ys) {
    const top = Math.max(safeBox.top, Math.min(maxTop, y));
    const bottom = top + frameHeightPt;
    if (top < safeBox.top - GEOMETRY_EPS || bottom > safeBox.bottom + GEOMETRY_EPS) {
      continue;
    }
    const yBandObstacles = obstacles.filter(
      (obs) => top < obs.bottom - GEOMETRY_EPS && bottom > obs.top + GEOMETRY_EPS
    );
    const slot = findNonCollidingSlotInRow({
      top,
      bottom,
      safeBox,
      frameWidthPt,
      maxLeft,
      xs,
      yBandObstacles,
    });
    if (slot) return slot;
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
  readonly sanitizedStoryPrefix: string;
  readonly usedFrameIds: Set<string>;
  readonly usedPageIds: Set<string>;
  readonly usedSpreadIds: Set<string>;
  frameCursor: number;
  nextPageIndex: number;
  totalPagesAvailable: number;
  generatedFrameCounter: number;
  generatedPageCounter: number;
  generatedSpreadCounter: number;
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

function hasFinitePosition(geometry: LayoutFrameGeometry): boolean {
  return (
    geometry.topPt !== undefined &&
    geometry.leftPt !== undefined &&
    Number.isFinite(geometry.topPt) &&
    Number.isFinite(geometry.leftPt)
  );
}

export function getFrameBoundsOrFallback(
  workspace: LayoutWorkspaceState,
  f: ActiveFrameState
): BoundsPt {
  if (hasFinitePosition(f.geometry)) {
    return {
      top: f.geometry.topPt!,
      left: f.geometry.leftPt!,
      bottom: f.geometry.topPt! + f.geometry.heightPt,
      right: f.geometry.leftPt! + f.geometry.widthPt,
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

function resolveInitialFrameObstacleBounds(
  frame: ActiveFrameState,
  pageBoundsByPage: ReadonlyMap<number, BoundsPt>,
  defaultPageBounds: BoundsPt,
  margins: TypographyLockSpec['marginsPt']
): BoundsPt {
  const { geometry } = frame;
  const hasTop = geometry.topPt !== undefined && Number.isFinite(geometry.topPt);
  const hasLeft = geometry.leftPt !== undefined && Number.isFinite(geometry.leftPt);
  const pageBounds = pageBoundsByPage.get(geometry.pageIndex) ?? defaultPageBounds;
  const safeBox = getSafeEditorialBox(pageBounds, margins);
  const top = hasTop ? geometry.topPt! : safeBox.top;
  const left = hasLeft ? geometry.leftPt! : safeBox.left;
  return {
    top,
    left,
    bottom: top + geometry.heightPt,
    right: left + geometry.widthPt,
  };
}

function buildInitialObstacleRegistry(params: {
  frames: readonly ActiveFrameState[];
  input: SolveOverflowLayoutInput;
  pageBoundsByPage: ReadonlyMap<number, BoundsPt>;
  defaultPageBounds: BoundsPt;
  margins: TypographyLockSpec['marginsPt'];
}): {
  obstaclesByPage: Map<number, BoundsPt[]>;
  occupiedPageIndices: Set<number>;
} {
  const obstaclesByPage = new Map<number, BoundsPt[]>();
  const occupiedPageIndices = new Set<number>();

  for (const frame of params.frames) {
    const bounds = resolveInitialFrameObstacleBounds(
      frame,
      params.pageBoundsByPage,
      params.defaultPageBounds,
      params.margins
    );
    recordObstacleOnPage(obstaclesByPage, occupiedPageIndices, frame.geometry.pageIndex, bounds);
  }
  for (const occ of params.input.occupiedFrames ?? []) {
    recordObstacleOnPage(obstaclesByPage, occupiedPageIndices, occ.pageIndex, occ.boundsPt);
  }
  for (const region of params.input.reservedRegions ?? []) {
    recordObstacleOnPage(obstaclesByPage, occupiedPageIndices, region.pageIndex, region.boundsPt);
  }

  return { obstaclesByPage, occupiedPageIndices };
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

  const { obstaclesByPage, occupiedPageIndices } = buildInitialObstacleRegistry({
    frames,
    input,
    pageBoundsByPage,
    defaultPageBounds,
    margins: snapshot.marginsPt,
  });

  const initialMaxPageIndex = frames.reduce((max, f) => Math.max(max, f.geometry.pageIndex), 0);
  const baseTotalPages = Math.max(
    input.existingTotalPageCount ?? initialMaxPageIndex + 1,
    initialMaxPageIndex + 1
  );

  const usedFrameIds = new Set<string>(input.reservedFrameIds ?? []);
  const usedPageIds = new Set<string>(input.reservedPageIds ?? []);
  const usedSpreadIds = new Set<string>(input.reservedSpreadIds ?? []);
  for (const f of frames) {
    usedFrameIds.add(f.geometry.frameId);
    usedPageIds.add(f.geometry.pageId);
    usedSpreadIds.add(f.geometry.spreadId);
  }
  for (const occ of input.occupiedFrames ?? []) {
    usedFrameIds.add(occ.frameId);
  }

  return {
    input,
    snapshot,
    diagnostics,
    frames,
    generatedFrames: [],
    generatedPages: [],
    lockedPageSet: new Set(input.policy.lockedPageIndices ?? []),
    lockedFrameSet: new Set(input.policy.lockedFrameIds ?? []),
    templateCapResult,
    templateCapacity,
    continuationFrameGapPt:
      input.continuationFrameGapPt ??
      input.policy.continuationFrameGapPt ??
      DEFAULT_CONTINUATION_FRAME_GAP_PT,
    defaultPageBounds,
    pageBoundsByPage,
    obstaclesByPage,
    occupiedPageIndices,
    sanitizedStoryPrefix: sanitizeStoryIdForIdmlSelf(input.storyId),
    usedFrameIds,
    usedPageIds,
    usedSpreadIds,
    frameCursor: 0,
    nextPageIndex: Math.max(initialMaxPageIndex + 1, input.existingTotalPageCount ?? 0),
    totalPagesAvailable: baseTotalPages,
    generatedFrameCounter: 0,
    generatedPageCounter: 0,
    generatedSpreadCounter: 0,
  };
}

function allocateContinuationFrameId(workspace: LayoutWorkspaceState): string {
  while (true) {
    workspace.generatedFrameCounter += 1;
    const candidate = `cont-${workspace.sanitizedStoryPrefix}-frame-${workspace.generatedFrameCounter}`;
    if (!workspace.usedFrameIds.has(candidate)) {
      workspace.usedFrameIds.add(candidate);
      return candidate;
    }
  }
}

function allocateContinuationPageId(workspace: LayoutWorkspaceState): string {
  while (true) {
    workspace.generatedPageCounter += 1;
    const candidate = `cont-${workspace.sanitizedStoryPrefix}-page-${workspace.generatedPageCounter}`;
    if (!workspace.usedPageIds.has(candidate)) {
      workspace.usedPageIds.add(candidate);
      return candidate;
    }
  }
}

function allocateContinuationSpreadId(workspace: LayoutWorkspaceState): string {
  while (true) {
    workspace.generatedSpreadCounter += 1;
    const candidate = `cont-${workspace.sanitizedStoryPrefix}-spread-${workspace.generatedSpreadCounter}`;
    if (!workspace.usedSpreadIds.has(candidate)) {
      workspace.usedSpreadIds.add(candidate);
      return candidate;
    }
  }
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

interface GeneratedFrameRegistration {
  frameId: string;
  pageIndex: number;
  pageId: string;
  spreadId: string;
  slot: BoundsPt;
  pageBounds: BoundsPt;
  generatedPageEntry?: OverflowLayoutResult['generatedPages'][number];
}

function registerGeneratedFrame(
  workspace: LayoutWorkspaceState,
  registration: GeneratedFrameRegistration
): boolean {
  const { input, snapshot, diagnostics } = workspace;
  const { frameId, pageIndex, pageId, spreadId, slot, pageBounds, generatedPageEntry } =
    registration;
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

  const frameId = allocateContinuationFrameId(workspace);
  const registered = registerGeneratedFrame(workspace, {
    frameId,
    pageIndex,
    pageId,
    spreadId,
    slot,
    pageBounds,
  });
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

  const pageIndex = candidatePageIndex;
  workspace.totalPagesAvailable += 1;
  const pageId = allocateContinuationPageId(workspace);
  const spreadId = allocateContinuationSpreadId(workspace);
  const frameId = allocateContinuationFrameId(workspace);

  return registerGeneratedFrame(workspace, {
    frameId,
    pageIndex,
    pageId,
    spreadId,
    slot,
    pageBounds,
    generatedPageEntry: {
      pageIndex,
      pageId,
      spreadId,
      widthPt: input.policy.templatePageGeometry.pageWidthPt,
      heightPt: input.policy.templatePageGeometry.pageHeightPt,
    },
  });
}

function findNextPageFrameIndex(frames: readonly ActiveFrameState[], cursor: number): number {
  const currentPageIndex = frames[cursor].geometry.pageIndex;
  for (let i = cursor + 1; i < frames.length; i++) {
    if (frames[i].geometry.pageIndex > currentPageIndex) return i;
  }
  return -1;
}

function pushSamePageExhaustedDiagnostic(
  workspace: LayoutWorkspaceState,
  current: ActiveFrameState,
  nextPageIndex: number | null
): void {
  const isWarning = nextPageIndex !== null;
  workspace.diagnostics.push({
    code: 'SAME_PAGE_CAPACITY_EXHAUSTED',
    severity: isWarning ? 'warning' : 'error',
    message: isWarning
      ? `No non-overlapping in-bounds slot remains on page ${current.geometry.pageIndex + 1}; continuing onto generated page ${nextPageIndex + 1}.`
      : `No non-overlapping in-bounds slot remains on page ${current.geometry.pageIndex + 1}, and new-page expansion is disallowed or exhausted.`,
    storyId: workspace.input.storyId,
    frameId: current.geometry.frameId,
    pageIndex: current.geometry.pageIndex,
    suggestedAction: isWarning
      ? 'Review continuation page placement or free space on the originating page if same-page flow is preferred.'
      : 'Enable allowPageExpansion within Design DNA limits or free reserved/occupied space on the page.',
    blockedByConstraint: 'same-page-collision-bounds',
  });
}

export function advanceFrame(workspace: LayoutWorkspaceState, requireNewPage: boolean): boolean {
  const { frames } = workspace;
  const current = frames[workspace.frameCursor];
  if (requireNewPage) {
    const nextPageIdx = findNextPageFrameIndex(frames, workspace.frameCursor);
    if (nextPageIdx !== -1) {
      workspace.frameCursor = nextPageIdx;
      return true;
    }
    if (!tryExpandPage(workspace)) return false;
    workspace.frameCursor = frames.length - 1;
    return true;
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
    const newPageIndex = frames[frames.length - 1].geometry.pageIndex;
    if (frameExpansion.exhaustedOnPage) {
      pushSamePageExhaustedDiagnostic(workspace, current, newPageIndex);
    }
    workspace.frameCursor = frames.length - 1;
    return true;
  }

  if (frameExpansion.exhaustedOnPage) {
    pushSamePageExhaustedDiagnostic(workspace, current, null);
  }
  return false;
}

interface ExpansionDiagnosticSpec {
  code: OverflowDiagnosticCode;
  message: string;
  suggestedAction: string;
  blockedByConstraint: string;
}

interface ExpansionFailureContext {
  currentFrame: ActiveFrameState;
  block: EditorialFlowBlock;
  requiredLines: number;
  remainingChars: number;
  requireNewPage: boolean;
}

function selectExpansionFailureSpec(
  workspace: LayoutWorkspaceState,
  ctx: ExpansionFailureContext
): ExpansionDiagnosticSpec {
  const { input } = workspace;
  const { currentFrame, block, remainingChars, requireNewPage } = ctx;
  const locked = isFrameLocked(workspace, currentFrame);
  const noExpansionAllowed = !input.policy.allowFrameExpansion && !input.policy.allowPageExpansion;

  if (locked && noExpansionAllowed) {
    return {
      code: 'LOCKED_FRAME_OVERFLOW',
      message: `Frame "${currentFrame.geometry.frameId}" on page ${currentFrame.geometry.pageIndex + 1} is locked and cannot accept remaining block "${block.sourceBlockId}".`,
      suggestedAction: 'Unlock the frame/page or provide an unlocked continuation frame.',
      blockedByConstraint: 'locked-frame',
    };
  }

  if (requireNewPage) {
    if (!input.policy.allowPageExpansion) {
      return {
        code: 'PAGE_EXPANSION_DISALLOWED',
        message: `Block "${block.sourceBlockId}" requires a continuation page, but allowPageExpansion is false.`,
        suggestedAction:
          'Enable allowPageExpansion or reduce editorial scope through approved editorial review.',
        blockedByConstraint: 'allowPageExpansion=false',
      };
    }
    return {
      code: 'PAGE_BUDGET_EXHAUSTED',
      message: `Block "${block.sourceBlockId}" requires a continuation page, but page budget/limit is exhausted (pages=${workspace.totalPagesAvailable}, targetPageBudget=${input.policy.targetPageBudget}, generatedPages=${workspace.generatedPages.length}/${input.policy.maxContinuationPages}).`,
      suggestedAction:
        'Increase targetPageBudget / maxContinuationPages within Design DNA limits or seek editorial approval.',
      blockedByConstraint: 'page-budget',
    };
  }

  if (locked) {
    return {
      code: 'LOCKED_FRAME_OVERFLOW',
      message: `Frame "${currentFrame.geometry.frameId}" on locked page ${currentFrame.geometry.pageIndex + 1} overflowed on block "${block.sourceBlockId}".`,
      suggestedAction:
        'Allow page expansion onto an unlocked continuation page or unlock the current page.',
      blockedByConstraint: 'locked-page',
    };
  }

  if (noExpansionAllowed) {
    return {
      code: 'FRAME_EXPANSION_DISALLOWED',
      message: `Frame "${currentFrame.geometry.frameId}" ran out of capacity on block "${block.sourceBlockId}" and expansion is disallowed.`,
      suggestedAction:
        'Enable allowFrameExpansion or allowPageExpansion within template constraints.',
      blockedByConstraint: 'expansion-disallowed',
    };
  }

  if (input.policy.allowPageExpansion) {
    return {
      code: 'PAGE_BUDGET_EXHAUSTED',
      message: `Capacity exhausted on block "${block.sourceBlockId}" after reaching expansion limits (pages=${workspace.totalPagesAvailable}/${input.policy.targetPageBudget}, generatedPages=${workspace.generatedPages.length}/${input.policy.maxContinuationPages}, generatedFrames=${workspace.generatedFrames.length}/${input.policy.maxContinuationFrames}).`,
      suggestedAction: 'Increase targetPageBudget or maxContinuationPages within Design DNA limits.',
      blockedByConstraint: 'page-budget',
    };
  }

  return {
    code: 'OVERSET_CAPACITY_EXHAUSTED',
    message: `Frame capacity exhausted on block "${block.sourceBlockId}" (${remainingChars} chars remaining).`,
    suggestedAction: 'Increase maxContinuationFrames, allow page expansion, or review editorial length.',
    blockedByConstraint: 'frame-capacity',
  };
}

export function emitExpansionFailureDiagnostic(
  workspace: LayoutWorkspaceState,
  currentFrame: ActiveFrameState,
  block: EditorialFlowBlock,
  requiredLines: number,
  remainingChars: number,
  requireNewPage: boolean
): void {
  const spec = selectExpansionFailureSpec(workspace, {
    currentFrame,
    block,
    requiredLines,
    remainingChars,
    requireNewPage,
  });
  workspace.diagnostics.push({
    ...spec,
    severity: 'error',
    storyId: workspace.input.storyId,
    frameId: currentFrame.geometry.frameId,
    pageIndex: currentFrame.geometry.pageIndex,
    blockId: block.sourceBlockId,
    requiredLines,
    capacityLines: currentFrame.capacity.totalLines,
    remainingChars,
  });
}
