import {
  isIndivisibleBlock,
  isKeepWithNext,
  type EditorialFlowBlock,
  type WrappedLine,
} from './contracts.ts';
import { wrapTextPreservingExactCharacters } from './text-wrapping.ts';
import {
  advanceFrame,
  emitExpansionFailureDiagnostic,
  type LayoutWorkspaceState,
} from './alternatives.ts';

/**
 * Cohesive single-frame capacity ranking, deterministic tie-breaking,
 * keep-with-next chain evaluation, and block placement routines.
 */

export interface CandidateFrameCapacity {
  readonly charsPerLine: number;
  readonly totalLines: number;
}

export interface BlockMeasurement {
  readonly lines: readonly WrappedLine[];
  readonly totalLines: number;
}

export interface SingleFrameFitEvaluation {
  readonly canFit: boolean;
  readonly bestRequiredLines: number;
  readonly bestCapacityLines: number;
}

export function measureBlockInFrame(
  block: EditorialFlowBlock,
  charsPerLine: number,
  spacingLines: number
): BlockMeasurement {
  const lines = wrapTextPreservingExactCharacters(block.text, charsPerLine);
  return { lines, totalLines: lines.length + spacingLines };
}

export function measureBlockInFrameCached(
  workspace: LayoutWorkspaceState,
  blockIndex: number,
  block: EditorialFlowBlock,
  charsPerLine: number,
  spacingLines: number
): BlockMeasurement {
  const roundedWidthLimit = Math.max(1, Math.floor(charsPerLine));
  const cacheKey = `${blockIndex}:${roundedWidthLimit}:${workspace.typographySignature}`;
  const cached = workspace.measurementCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const lines = wrapTextPreservingExactCharacters(block.text, roundedWidthLimit);
  const entry: BlockMeasurement = { lines, totalLines: lines.length + spacingLines };
  workspace.measurementCache.set(cacheKey, entry);
  return entry;
}

/**
 * Candidate single frames evaluated as cohesive (charsPerLine, totalLines) pairs.
 * Prevents falsely combining max(charsPerLine) from a wide-short frame with
 * max(totalLines) from a narrow-tall frame.
 */
export function collectCandidateSingleFrameCapacities(
  workspace: LayoutWorkspaceState
): CandidateFrameCapacity[] {
  const candidates: CandidateFrameCapacity[] = [];
  for (let i = workspace.frameCursor; i < workspace.frames.length; i++) {
    candidates.push({
      charsPerLine: workspace.frames[i].capacity.charsPerLine,
      totalLines: workspace.frames[i].capacity.totalLines,
    });
  }
  if (
    (workspace.input.policy.allowFrameExpansion || workspace.input.policy.allowPageExpansion) &&
    workspace.templateCapacity
  ) {
    candidates.push({
      charsPerLine: workspace.templateCapacity.charsPerLine,
      totalLines: workspace.templateCapacity.totalLines,
    });
  }
  return candidates;
}

/**
 * Deterministically ranks candidate single frames by minimum line deficit
 * (`requiredLines - capacityLines`). Strict `<` preserves first-candidate
 * tie-breaking order.
 */
export function evaluateBestSingleFrameFit(
  candidates: readonly CandidateFrameCapacity[],
  computeRequiredLines: (charsPerLine: number) => number
): SingleFrameFitEvaluation {
  let bestRequiredLines = Infinity;
  let bestCapacityLines = 0;

  for (const candidate of candidates) {
    const requiredLines = computeRequiredLines(candidate.charsPerLine);
    if (requiredLines <= candidate.totalLines) {
      return {
        canFit: true,
        bestRequiredLines: requiredLines,
        bestCapacityLines: candidate.totalLines,
      };
    }
    if (requiredLines - candidate.totalLines < bestRequiredLines - bestCapacityLines) {
      bestRequiredLines = requiredLines;
      bestCapacityLines = candidate.totalLines;
    }
  }

  return {
    canFit: false,
    bestRequiredLines,
    bestCapacityLines,
  };
}

export function buildKeepWithNextGroup(
  orderedBlocks: readonly EditorialFlowBlock[],
  startIndex: number
): EditorialFlowBlock[] {
  const group: EditorialFlowBlock[] = [orderedBlocks[startIndex]];
  let gIdx = startIndex + 1;
  while (gIdx < orderedBlocks.length) {
    const nextB = orderedBlocks[gIdx];
    if (nextB.pageBreakBefore) break;
    group.push(nextB);
    if (!isKeepWithNext(nextB)) break;
    gIdx += 1;
  }
  return group;
}

/**
 * If the trailing block of the keepWithNext group is splittable (not pullQuote),
 * the indivisible minimum required together is all leading keepWithNext blocks
 * plus at least 1 line of the trailing block. If the trailing block is an
 * indivisible pullQuote, the full pullQuote is required with the heading.
 */
export function calcKeepWithNextGroupMinLines(
  group: readonly EditorialFlowBlock[],
  charsPerLine: number,
  spacingLines: number,
  workspace?: LayoutWorkspaceState,
  startBlockIndex?: number
): number {
  let total = 0;
  for (let i = 0; i < group.length; i++) {
    const b = group[i];
    const isLast = i === group.length - 1;
    if (!isLast || isIndivisibleBlock(b) || isKeepWithNext(b)) {
      total +=
        workspace !== undefined && startBlockIndex !== undefined
          ? measureBlockInFrameCached(workspace, startBlockIndex + i, b, charsPerLine, spacingLines)
              .totalLines
          : measureBlockInFrame(b, charsPerLine, spacingLines).totalLines;
    } else {
      // Trailing splittable block: require at least 1 content line
      total += 1;
    }
  }
  return total;
}

export type PlacementStepOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly remainingBlocks: EditorialFlowBlock[] };

export function placeIndivisiblePullQuote(
  workspace: LayoutWorkspaceState,
  orderedBlocks: readonly EditorialFlowBlock[],
  blockCursor: number,
  spacingLines: number
): PlacementStepOutcome {
  const block = orderedBlocks[blockCursor];
  let currentFrame = workspace.frames[workspace.frameCursor];

  const candidates = collectCandidateSingleFrameCapacities(workspace);
  const fitEval = evaluateBestSingleFrameFit(
    candidates,
    (charsPerLine) =>
      measureBlockInFrameCached(workspace, blockCursor, block, charsPerLine, spacingLines).totalLines
  );

  if (!fitEval.canFit) {
    const remaining = orderedBlocks.slice(blockCursor);
    workspace.diagnostics.push({
      code: 'OVERSET_CAPACITY_EXHAUSTED',
      severity: 'error',
      message: `Indivisible pullQuote "${block.sourceBlockId}" requires ${fitEval.bestRequiredLines} lines, exceeding the capacity (${fitEval.bestCapacityLines} lines) of every available single frame.`,
      storyId: workspace.input.storyId,
      frameId: currentFrame.geometry.frameId,
      pageIndex: currentFrame.geometry.pageIndex,
      blockId: block.sourceBlockId,
      requiredLines: fitEval.bestRequiredLines,
      capacityLines: fitEval.bestCapacityLines,
      remainingChars: block.text.length,
      suggestedAction:
        'Use a taller/wider pull-quote frame template without shrinking locked typography, or request editorial approval to shorten the quote.',
      blockedByConstraint: 'indivisible-pull-quote',
    });
    return { ok: false, remainingBlocks: remaining };
  }

  let placed = false;
  while (!placed) {
    currentFrame = workspace.frames[workspace.frameCursor];
    const rem = currentFrame.capacity.totalLines - currentFrame.usedLines;
    const measured = measureBlockInFrameCached(
      workspace,
      blockCursor,
      block,
      currentFrame.capacity.charsPerLine,
      spacingLines
    );
    if (measured.totalLines <= rem) {
      currentFrame.segments.push({
        sourceBlockId: block.sourceBlockId,
        orderIndex: block.orderIndex,
        role: block.role,
        segmentIndex: 0,
        totalSegments: 1,
        text: block.text,
        lineCount: measured.lines.length,
        isPartial: false,
      });
      currentFrame.usedLines += measured.totalLines;
      placed = true;
    } else if (!advanceFrame(workspace, false)) {
      const remaining = orderedBlocks.slice(blockCursor);
      emitExpansionFailureDiagnostic(
        workspace,
        currentFrame,
        block,
        measured.totalLines,
        remaining.reduce((acc, b) => acc + b.text.length, 0),
        false
      );
      return { ok: false, remainingBlocks: remaining };
    }
  }

  return { ok: true };
}

export type KeepWithNextGuardOutcome =
  | { readonly action: 'proceed' }
  | { readonly action: 'retry-next-frame' }
  | { readonly action: 'refuse'; readonly remainingBlocks: EditorialFlowBlock[] };

export function evaluateKeepWithNextGuard(
  workspace: LayoutWorkspaceState,
  orderedBlocks: readonly EditorialFlowBlock[],
  blockCursor: number,
  spacingLines: number
): KeepWithNextGuardOutcome {
  const block = orderedBlocks[blockCursor];
  const currentFrame = workspace.frames[workspace.frameCursor];
  const group = buildKeepWithNextGroup(orderedBlocks, blockCursor);

  const candidates = collectCandidateSingleFrameCapacities(workspace);
  const fitEval = evaluateBestSingleFrameFit(candidates, (charsPerLine) =>
    calcKeepWithNextGroupMinLines(group, charsPerLine, spacingLines, workspace, blockCursor)
  );

  if (!fitEval.canFit) {
    const remaining = orderedBlocks.slice(blockCursor);
    workspace.diagnostics.push({
      code: 'OVERSET_CAPACITY_EXHAUSTED',
      severity: 'error',
      message: `Indivisible keepWithNext group starting at "${block.sourceBlockId}" requires at least ${fitEval.bestRequiredLines} lines, exceeding the capacity (${fitEval.bestCapacityLines} lines) of every available single frame.`,
      storyId: workspace.input.storyId,
      frameId: currentFrame.geometry.frameId,
      pageIndex: currentFrame.geometry.pageIndex,
      blockId: block.sourceBlockId,
      requiredLines: fitEval.bestRequiredLines,
      capacityLines: fitEval.bestCapacityLines,
      remainingChars: group.reduce((acc, b) => acc + b.text.length, 0),
      suggestedAction:
        'Use a larger frame template without shrinking locked typography, or disable keepWithNext through editorial review.',
      blockedByConstraint: 'indivisible-keep-with-next',
    });
    return { action: 'refuse', remainingBlocks: remaining };
  }

  const rem = currentFrame.capacity.totalLines - currentFrame.usedLines;
  const minGroupHere = calcKeepWithNextGroupMinLines(
    group,
    currentFrame.capacity.charsPerLine,
    spacingLines,
    workspace,
    blockCursor
  );
  if (minGroupHere > rem) {
    if (!advanceFrame(workspace, false)) {
      const remaining = orderedBlocks.slice(blockCursor);
      emitExpansionFailureDiagnostic(
        workspace,
        currentFrame,
        block,
        minGroupHere,
        remaining.reduce((acc, b) => acc + b.text.length, 0),
        false
      );
      return { action: 'refuse', remainingBlocks: remaining };
    }
    return { action: 'retry-next-frame' };
  }

  return { action: 'proceed' };
}

/**
 * Standard / splittable block placement (headline/heading/byline/lead/subtitle/
 * body/caption/footnote). Re-wraps remaining exact text whenever transitioning
 * to a frame with a different `charsPerLine`.
 */
export function placeSplittableBlock(
  workspace: LayoutWorkspaceState,
  orderedBlocks: readonly EditorialFlowBlock[],
  blockCursor: number,
  spacingLines: number
): PlacementStepOutcome {
  const block = orderedBlocks[blockCursor];
  let currentFrame = workspace.frames[workspace.frameCursor];
  let wrappedCharsPerLine = currentFrame.capacity.charsPerLine;
  let remainingLines: readonly WrappedLine[] = measureBlockInFrameCached(
    workspace,
    blockCursor,
    block,
    wrappedCharsPerLine,
    spacingLines
  ).lines;
  let segmentIndex = 0;

  while (remainingLines.length > 0) {
    currentFrame = workspace.frames[workspace.frameCursor];
    const rem = currentFrame.capacity.totalLines - currentFrame.usedLines;

    if (rem <= 0) {
      if (!advanceFrame(workspace, false)) {
        const remainingLinesText = remainingLines.map((l) => l.text).join('');
        const remainingBlocks: EditorialFlowBlock[] = [
          { ...block, text: remainingLinesText },
          ...orderedBlocks.slice(blockCursor + 1),
        ];
        emitExpansionFailureDiagnostic(
          workspace,
          currentFrame,
          block,
          remainingLines.length,
          remainingBlocks.reduce((acc, b) => acc + b.text.length, 0),
          false
        );
        return { ok: false, remainingBlocks };
      }
      continue;
    }

    if (currentFrame.capacity.charsPerLine !== wrappedCharsPerLine) {
      wrappedCharsPerLine = currentFrame.capacity.charsPerLine;
      if (segmentIndex === 0) {
        remainingLines = measureBlockInFrameCached(
          workspace,
          blockCursor,
          block,
          wrappedCharsPerLine,
          spacingLines
        ).lines;
      } else {
        const remainingExactText = remainingLines.map((l) => l.text).join('');
        remainingLines = wrapTextPreservingExactCharacters(remainingExactText, wrappedCharsPerLine);
      }
    }

    const takeContentLines = Math.min(rem, remainingLines.length);
    const isFinalChunk = takeContentLines >= remainingLines.length;
    const chunkLines = remainingLines.slice(0, takeContentLines);
    const chunkText = chunkLines.map((l) => l.text).join('');
    const consumedSpacing = isFinalChunk ? Math.min(spacingLines, rem - takeContentLines) : 0;

    currentFrame.segments.push({
      sourceBlockId: block.sourceBlockId,
      orderIndex: block.orderIndex,
      role: block.role,
      segmentIndex,
      totalSegments: 1, // updated in finalizeFrameAssignments
      text: chunkText,
      lineCount: takeContentLines,
      isPartial: !isFinalChunk || segmentIndex > 0,
    });
    currentFrame.usedLines += takeContentLines + consumedSpacing;
    remainingLines = remainingLines.slice(takeContentLines);
    segmentIndex += 1;
  }

  return { ok: true };
}
