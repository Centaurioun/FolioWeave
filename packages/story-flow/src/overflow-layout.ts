/**
 * Pure, browser-safe (zero node:* imports) layout-aware capacity estimation,
 * typography preservation lock, Turkish-aware wrapping, and overflow-safe
 * multi-frame/multi-page solver.
 *
 * Honesty invariant: offline structural layout NEVER claims native Adobe
 * InDesign verification (`nativeLayoutVerified: false`,
 * `proofLabel: 'approximate-structural-idml'`).
 */

import {
  cloneTypographyLock,
  diffTypographyLock,
  isIndivisibleBlock,
  isKeepWithNext,
  paragraphSpacingLines,
  type EditorialFlowBlock,
  type FrameFlowAssignment,
  type LayoutFrameGeometry,
  type OverflowDiagnostic,
  type OverflowLayoutBinding,
  type OverflowLayoutResult,
  type SolveOverflowLayoutInput,
  type SourceTextFidelityCheck,
} from './r11/contracts.ts';
import {
  computeOverflowFrameAssignmentsHash,
  computeOverflowSourceTextHash,
  computeOverflowTypographyHash,
} from './r11/hashing.ts';
import { validateSolverInputs, verifySourceTextBijection } from './r11/constraints.ts';
import {
  advanceFrame,
  createLayoutWorkspace,
  emitExpansionFailureDiagnostic,
  finalizeFrameAssignments,
} from './r11/alternatives.ts';
import {
  evaluateKeepWithNextGuard,
  measureBlockInFrame,
  placeIndivisiblePullQuote,
  placeSplittableBlock,
} from './r11/ranking.ts';

export {
  BoundsPtSchema,
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  EditorialFlowBlockRoleSchema,
  EditorialFlowBlockSchema,
  FrameCapacityEstimateSchema,
  FrameFlowAssignmentSchema,
  LayoutFrameGeometrySchema,
  OccupiedFrameSchema,
  OverflowDiagnosticCodeSchema,
  OverflowDiagnosticSchema,
  OverflowExpansionPolicySchema,
  OverflowLayoutBindingSchema,
  OverflowLayoutResultSchema,
  PlacedBlockSegmentSchema,
  ReservedRegionSchema,
  SourceTextFidelityCheckSchema,
  TypographyLockSpecSchema,
  TypographyMarginsSchema,
  TypographyMutationError,
  assertTypographyUnchanged,
  diffTypographyLock,
  type BoundsPt,
  type EditorialFlowBlock,
  type EditorialFlowBlockRole,
  type ExistingFrameThreadLink,
  type FrameCapacityEstimate,
  type FrameFlowAssignment,
  type LayoutFrameGeometry,
  type OccupiedFrame,
  type OverflowDiagnostic,
  type OverflowDiagnosticCode,
  type OverflowExpansionPolicy,
  type OverflowFrameAssignmentHashInput,
  type OverflowLayoutBinding,
  type OverflowLayoutResult,
  type PlacedBlockSegment,
  type ReservedRegion,
  type SolveOverflowLayoutInput,
  type SourceTextFidelityCheck,
  type TypographyLockSpec,
  type WrappedLine,
} from './r11/contracts.ts';

export {
  computeOverflowFrameAssignmentsHash,
  computeOverflowSourceTextHash,
  computeOverflowTypographyHash,
} from './r11/hashing.ts';

export {
  countGraphemeClusters,
  segmentGraphemeClusters,
  splitOversizedToken,
  wrapTextPreservingExactCharacters,
} from './r11/text-wrapping.ts';

export { estimateFrameCapacity, verifySourceTextBijection } from './r11/constraints.ts';
import { wrapTextPreservingExactCharacters } from './r11/text-wrapping.ts';
import { estimateStructuredBlockLinesWithWrapper } from './overflow-structured-blocks.ts';
import type { TypographyLockSpec, WrappedLine } from './r11/contracts.ts';

/**
 * Compute deterministic bounded line budgets for editorial blocks including
 * compiled DOCX tables and endnotes while preserving exact wrapped characters.
 */
export function estimateStructuredBlockLines(
  block: EditorialFlowBlock,
  charsPerLine: number,
  typography: TypographyLockSpec
): { lines: WrappedLine[]; totalLines: number } {
  return estimateStructuredBlockLinesWithWrapper(block, charsPerLine, typography, wrapTextPreservingExactCharacters);
}

/**
 * Deterministic, typography-preserving, overflow-safe multi-frame/multi-page
 * layout solver.
 *
 * Strictly forbids silent typography reduction, Unicode normalization,
 * whitespace collapsing, or content dropping.
 */
export function solveOverflowLayout(input: SolveOverflowLayoutInput): OverflowLayoutResult {
  const diagnostics: OverflowDiagnostic[] = [];
  const snapshot = cloneTypographyLock(input.typography);
  const orderedBlocks = [...input.blocks].sort((a, b) => a.orderIndex - b.orderIndex);

  const sourceTextHash = computeOverflowSourceTextHash(orderedBlocks);
  const typographyHash = computeOverflowTypographyHash(snapshot);

  const buildBinding = (frameAssignments: FrameFlowAssignment[]): OverflowLayoutBinding => {
    const orderedFrameIds = frameAssignments.map((f) => f.frameId);
    const frameAssignmentsHash = computeOverflowFrameAssignmentsHash(
      frameAssignments,
      snapshot,
      input.storyId
    );
    return {
      storyId: input.storyId,
      ...(input.sourceDocumentSha256 !== undefined
        ? { sourceDocumentSha256: input.sourceDocumentSha256 }
        : {}),
      sourceTextHash,
      blockCount: orderedBlocks.length,
      ...(input.planRevision !== undefined ? { planRevision: input.planRevision } : {}),
      orderedFrameIds,
      frameAssignmentsHash,
      typographyHash,
      nativeLayoutVerified: false,
    };
  };

  const buildRefused = (
    remainingBlocks: EditorialFlowBlock[],
    frameAssignments: FrameFlowAssignment[],
    generatedFrames: LayoutFrameGeometry[],
    generatedPages: OverflowLayoutResult['generatedPages'],
    typographyMutations: string[] = [],
    threadInvalidDiagnostics: string[] = [],
    overrideFidelity?: SourceTextFidelityCheck
  ): OverflowLayoutResult => {
    const remainingText = remainingBlocks.map((b) => b.text).join('');
    const fidelityCheck =
      overrideFidelity ?? verifySourceTextBijection(orderedBlocks, frameAssignments);
    const orderedFrameIds = frameAssignments.map((f) => f.frameId);
    const pageSet = new Set(frameAssignments.map((f) => f.pageIndex));

    return {
      status: 'overflow-refused',
      hasOverset: true,
      storyId: input.storyId,
      proofLabel: 'approximate-structural-idml',
      nativeLayoutVerified: false,
      typographySnapshot: snapshot,
      typographyCheck: {
        unchanged: typographyMutations.length === 0,
        mutations: typographyMutations,
      },
      threadCheck: {
        status: threadInvalidDiagnostics.length === 0 ? 'verified-structural-chain' : 'invalid',
        orderedFrameIds,
        diagnostics: threadInvalidDiagnostics,
      },
      fidelityCheck,
      frameAssignments,
      generatedFrames,
      generatedPages,
      remainingBlocks,
      remainingText,
      totalPagesUsed: pageSet.size,
      totalFramesUsed: frameAssignments.length,
      binding: buildBinding(frameAssignments),
      diagnostics,
    };
  };

  // Pre-flight constraints (typography lock, schema, existingLinks, blocks, initialFrames)
  const validation = validateSolverInputs(input, snapshot, orderedBlocks);
  if (!validation.ok) {
    diagnostics.push(validation.diagnostic);
    return buildRefused(
      orderedBlocks,
      [],
      [],
      [],
      validation.typographyMutations ?? [],
      validation.threadInvalidDiagnostics ?? []
    );
  }

  const workspace = createLayoutWorkspace(input, snapshot, validation.initialFrames, diagnostics);
  const spacingLines = paragraphSpacingLines(snapshot);

  let blockCursor = 0;

  while (blockCursor < orderedBlocks.length) {
    const block = orderedBlocks[blockCursor];
    let currentFrame = workspace.frames[workspace.frameCursor];

    // 1. Honor explicit pageBreakBefore when current page already has content
    if (block.pageBreakBefore === true && currentFrame.usedLines > 0) {
      if (!advanceFrame(workspace, true)) {
        const measured = measureBlockInFrame(block, currentFrame.capacity.charsPerLine, spacingLines);
        const remaining = orderedBlocks.slice(blockCursor);
        emitExpansionFailureDiagnostic(
          workspace,
          currentFrame,
          block,
          measured.totalLines,
          remaining.reduce((acc, b) => acc + b.text.length, 0),
          true
        );
        return buildRefused(
          remaining,
          finalizeFrameAssignments(workspace),
          workspace.generatedFrames,
          workspace.generatedPages
        );
      }
      currentFrame = workspace.frames[workspace.frameCursor];
    }

    // 2. Indivisible pullQuote ranking & intact placement
    if (isIndivisibleBlock(block)) {
      const outcome = placeIndivisiblePullQuote(workspace, orderedBlocks, blockCursor, spacingLines);
      if (!outcome.ok) {
        return buildRefused(
          outcome.remainingBlocks,
          finalizeFrameAssignments(workspace),
          workspace.generatedFrames,
          workspace.generatedPages
        );
      }
      blockCursor += 1;
      continue;
    }

    // 3. Keep-with-next chain ranking & frame-advance guard
    if (isKeepWithNext(block) && blockCursor + 1 < orderedBlocks.length) {
      const guard = evaluateKeepWithNextGuard(workspace, orderedBlocks, blockCursor, spacingLines);
      if (guard.action === 'refuse') {
        return buildRefused(
          guard.remainingBlocks,
          finalizeFrameAssignments(workspace),
          workspace.generatedFrames,
          workspace.generatedPages
        );
      }
      if (guard.action === 'retry-next-frame') {
        continue;
      }
      // Fits in current frame: fall through to place `block` normally.
    }

    // 4. Standard / splittable block placement with cross-width re-wrapping
    const placement = placeSplittableBlock(workspace, orderedBlocks, blockCursor, spacingLines);
    if (!placement.ok) {
      return buildRefused(
        placement.remainingBlocks,
        finalizeFrameAssignments(workspace),
        workspace.generatedFrames,
        workspace.generatedPages
      );
    }

    blockCursor += 1;
  }

  // Finalize frame assignments and run all mandatory invariants
  const frameAssignments = finalizeFrameAssignments(workspace);
  const fidelityCheck = verifySourceTextBijection(orderedBlocks, frameAssignments);
  const typographyMutations = diffTypographyLock(input.typography, snapshot);

  if (typographyMutations.length > 0) {
    diagnostics.push({
      code: 'TYPOGRAPHY_MUTATION_FORBIDDEN',
      severity: 'error',
      message: `Typography mutated during layout: ${typographyMutations.join('; ')}.`,
      storyId: input.storyId,
      suggestedAction: 'Investigate solver mutation and restore locked typography.',
      blockedByConstraint: 'typography-lock',
    });
  }

  if (!fidelityCheck.exactMatch) {
    diagnostics.push({
      code: 'SOURCE_TEXT_MISMATCH',
      severity: 'error',
      message: `Source text bijection failed (missing=${fidelityCheck.missingBlockIds.length}, duplicated=${fidelityCheck.duplicatedBlockIds.length}, reordered=${fidelityCheck.reorderedBlockIds.length}, mismatched=${fidelityCheck.mismatchedBlockIds.length}).`,
      storyId: input.storyId,
      suggestedAction:
        'Inspect segment splitting/concatenation to ensure exact character and block preservation.',
      blockedByConstraint: 'source-text-bijection',
    });
  }

  const orderedFrameIds = frameAssignments.map((f) => f.frameId);
  const pageSet = new Set(frameAssignments.map((f) => f.pageIndex));
  const threadStatus: 'verified-structural-chain' | 'invalid' = 'verified-structural-chain';

  const hasError = diagnostics.some((d) => d.severity === 'error');
  const fit =
    !hasError &&
    fidelityCheck.exactMatch &&
    typographyMutations.length === 0 &&
    threadStatus === 'verified-structural-chain';

  return {
    status: fit ? 'fit' : 'overflow-refused',
    hasOverset: !fit,
    storyId: input.storyId,
    proofLabel: 'approximate-structural-idml',
    nativeLayoutVerified: false,
    typographySnapshot: snapshot,
    typographyCheck: {
      unchanged: typographyMutations.length === 0,
      mutations: typographyMutations,
    },
    threadCheck: {
      status: threadStatus,
      orderedFrameIds,
      diagnostics: [],
    },
    fidelityCheck,
    frameAssignments,
    generatedFrames: workspace.generatedFrames,
    generatedPages: workspace.generatedPages,
    remainingBlocks: [],
    remainingText: '',
    totalPagesUsed: pageSet.size,
    totalFramesUsed: frameAssignments.length,
    binding: buildBinding(frameAssignments),
    diagnostics,
  };
}
