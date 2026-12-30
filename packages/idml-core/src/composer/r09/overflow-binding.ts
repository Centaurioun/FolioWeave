import {
  OverflowLayoutResultSchema,
  computeOverflowFrameAssignmentsHash,
  computeOverflowSourceTextHash,
  computeOverflowTypographyHash,
  type OverflowLayoutBinding,
  type OverflowLayoutResult,
} from '../../../../story-flow/src/overflow-layout.ts';
import type { ComposeIdmlParagraph } from '../index.ts';
import type {
  ComposeFromOverflowLayoutOptions,
  GeometricBoundsTuple,
  MultiFrameSlotSpec,
  OverflowLayoutExpectedBinding,
  ReconstructedOverflowBlock,
} from './types.ts';

/**
 * Deterministically reconstruct ordered editorial blocks from `frameAssignments`
 * without trimming, whitespace collapsing, or Unicode NFC/NFD normalization.
 * Fails closed on duplicate, missing, or out-of-order segments.
 */
function reconstructOrderedBlocksFromAssignments(
  layout: OverflowLayoutResult
): ReconstructedOverflowBlock[] {
  const byOrderIndex = new Map<
    number,
    {
      sourceBlockId: string;
      role: string;
      totalSegments: number;
      segments: Map<number, string>;
    }
  >();

  for (const frame of layout.frameAssignments) {
    for (const seg of frame.segments) {
      let entry = byOrderIndex.get(seg.orderIndex);
      if (!entry) {
        entry = {
          sourceBlockId: seg.sourceBlockId,
          role: seg.role,
          totalSegments: seg.totalSegments,
          segments: new Map(),
        };
        byOrderIndex.set(seg.orderIndex, entry);
      } else {
        if (entry.sourceBlockId !== seg.sourceBlockId || entry.role !== seg.role) {
          throw new Error(
            `OVERFLOW_BINDING_INVALID: Conflicting block identity at orderIndex ${seg.orderIndex} (${entry.sourceBlockId} vs ${seg.sourceBlockId}).`
          );
        }
        if (entry.totalSegments !== seg.totalSegments) {
          throw new Error(
            `OVERFLOW_BINDING_INVALID: Conflicting totalSegments for block "${seg.sourceBlockId}".`
          );
        }
      }
      if (entry.segments.has(seg.segmentIndex)) {
        throw new Error(
          `OVERFLOW_BINDING_INVALID: Duplicate segmentIndex ${seg.segmentIndex} for block "${seg.sourceBlockId}".`
        );
      }
      entry.segments.set(seg.segmentIndex, seg.text);
    }
  }

  const orderedIndices = [...byOrderIndex.keys()].sort((a, b) => a - b);
  const blocks: ReconstructedOverflowBlock[] = [];
  for (const orderIndex of orderedIndices) {
    const entry = byOrderIndex.get(orderIndex)!;
    const chunks: string[] = [];
    for (let i = 0; i < entry.totalSegments; i++) {
      const part = entry.segments.get(i);
      if (part === undefined) {
        throw new Error(
          `OVERFLOW_BINDING_INVALID: Missing segment ${i}/${entry.totalSegments} for block "${entry.sourceBlockId}".`
        );
      }
      chunks.push(part);
    }
    if (entry.segments.size !== entry.totalSegments) {
      throw new Error(
        `OVERFLOW_BINDING_INVALID: Unexpected extra segments for block "${entry.sourceBlockId}".`
      );
    }
    blocks.push({
      sourceBlockId: entry.sourceBlockId,
      orderIndex,
      role: entry.role,
      text: chunks.join(''),
    });
  }
  return blocks;
}

/**
 * Validate an `OverflowLayoutResult` and recompute all binding digests before
 * any IDML XML or ZIP mutation. Fails closed on any schema, invariant, or
 * hash mismatch.
 */
export function validateOverflowLayoutBinding(
  overflowLayout: unknown,
  expected?: OverflowLayoutExpectedBinding
): {
  layout: OverflowLayoutResult;
  blocks: ReconstructedOverflowBlock[];
  binding: OverflowLayoutBinding;
} {
  const parsedResult = OverflowLayoutResultSchema.safeParse(overflowLayout);
  if (!parsedResult.success) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Supplied overflowLayout failed schema validation: ${parsedResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  }
  const layout = parsedResult.data;

  if (layout.status !== 'fit') {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Cannot compose IDML from overflowLayout with status "${layout.status}".`
    );
  }
  if (layout.hasOverset !== false) {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: Cannot compose IDML from overflowLayout with hasOverset !== false.'
    );
  }
  if (layout.nativeLayoutVerified !== false) {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: Offline overflowLayout must carry nativeLayoutVerified: false.'
    );
  }
  if (layout.typographyCheck.unchanged !== true) {
    throw new Error(
      `TYPOGRAPHY_MUTATION_FORBIDDEN: overflowLayout reports typography mutations (${layout.typographyCheck.mutations.join(', ')}).`
    );
  }
  if (layout.threadCheck.status !== 'verified-structural-chain') {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: overflowLayout threadCheck status is "${layout.threadCheck.status}", expected "verified-structural-chain".`
    );
  }
  if (layout.fidelityCheck.exactMatch !== true || layout.fidelityCheck.silentDrops !== 0) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: overflowLayout fidelityCheck failed (exactMatch=${layout.fidelityCheck.exactMatch}, silentDrops=${layout.fidelityCheck.silentDrops}).`
    );
  }
  if (layout.remainingBlocks.length > 0 || layout.remainingText !== '') {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: overflowLayout still contains unplaced remainingBlocks/remainingText.'
    );
  }
  if (layout.frameAssignments.length === 0) {
    throw new Error('OVERFLOW_BINDING_INVALID: overflowLayout contains zero frameAssignments.');
  }

  const { binding } = layout;
  if (binding.storyId !== layout.storyId) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: binding.storyId "${binding.storyId}" !== layout.storyId "${layout.storyId}".`
    );
  }
  if (binding.nativeLayoutVerified !== false) {
    throw new Error('OVERFLOW_BINDING_INVALID: binding.nativeLayoutVerified must be false.');
  }

  const assignmentFrameIds = layout.frameAssignments.map((f) => f.frameId);
  if (
    binding.orderedFrameIds.length !== assignmentFrameIds.length ||
    binding.orderedFrameIds.some((id, idx) => id !== assignmentFrameIds[idx])
  ) {
    throw new Error(
      'OVERFLOW_BINDING_MISMATCH: binding.orderedFrameIds does not match frameAssignments order.'
    );
  }
  if (
    layout.threadCheck.orderedFrameIds.length !== assignmentFrameIds.length ||
    layout.threadCheck.orderedFrameIds.some((id, idx) => id !== assignmentFrameIds[idx])
  ) {
    throw new Error(
      'OVERFLOW_BINDING_MISMATCH: threadCheck.orderedFrameIds does not match frameAssignments order.'
    );
  }

  const blocks = reconstructOrderedBlocksFromAssignments(layout);
  if (blocks.length !== binding.blockCount) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Reconstructed block count (${blocks.length}) !== binding.blockCount (${binding.blockCount}).`
    );
  }
  if (blocks.length === 0) {
    throw new Error('OVERFLOW_BINDING_INVALID: Reconstructed block list is empty.');
  }

  const computedSourceTextHash = computeOverflowSourceTextHash(blocks);
  if (computedSourceTextHash !== binding.sourceTextHash) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Recomputed sourceTextHash (${computedSourceTextHash}) !== binding.sourceTextHash (${binding.sourceTextHash}).`
    );
  }

  const computedTypographyHash = computeOverflowTypographyHash(layout.typographySnapshot);
  if (computedTypographyHash !== binding.typographyHash) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Recomputed typographyHash (${computedTypographyHash}) !== binding.typographyHash (${binding.typographyHash}).`
    );
  }

  const computedFrameAssignmentsHash = computeOverflowFrameAssignmentsHash(
    layout.frameAssignments,
    layout.typographySnapshot,
    layout.storyId
  );
  if (computedFrameAssignmentsHash !== binding.frameAssignmentsHash) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Recomputed frameAssignmentsHash (${computedFrameAssignmentsHash}) !== binding.frameAssignmentsHash (${binding.frameAssignmentsHash}).`
    );
  }

  if (expected?.expectedStoryId !== undefined && expected.expectedStoryId !== binding.storyId) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected storyId "${expected.expectedStoryId}", got "${binding.storyId}".`
    );
  }
  if (
    expected?.expectedSourceTextHash !== undefined &&
    expected.expectedSourceTextHash !== binding.sourceTextHash
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected sourceTextHash "${expected.expectedSourceTextHash}", got "${binding.sourceTextHash}".`
    );
  }
  if (
    expected?.expectedPlanRevision !== undefined &&
    expected.expectedPlanRevision !== binding.planRevision
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected planRevision ${expected.expectedPlanRevision}, got ${String(binding.planRevision)}.`
    );
  }
  if (
    expected?.expectedSourceDocumentSha256 !== undefined &&
    expected.expectedSourceDocumentSha256 !== binding.sourceDocumentSha256
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected sourceDocumentSha256 "${expected.expectedSourceDocumentSha256}", got "${String(binding.sourceDocumentSha256)}".`
    );
  }
  if (
    expected?.expectedFrameAssignmentsHash !== undefined &&
    expected.expectedFrameAssignmentsHash !== binding.frameAssignmentsHash
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected frameAssignmentsHash "${expected.expectedFrameAssignmentsHash}", got "${binding.frameAssignmentsHash}".`
    );
  }

  return { layout, blocks, binding };
}

export function resolveOverflowFrameSpecs(
  layout: OverflowLayoutResult,
  options: ComposeFromOverflowLayoutOptions
): MultiFrameSlotSpec[] {
  const generatedPagesById = new Map(layout.generatedPages.map((p) => [p.pageId, p]));
  return layout.frameAssignments.map((assignment, idx) => {
    const geomBounds: GeometricBoundsTuple | undefined = assignment.boundsPt
      ? [
          assignment.boundsPt.top,
          assignment.boundsPt.left,
          assignment.boundsPt.bottom,
          assignment.boundsPt.right,
        ]
      : undefined;

    if (assignment.isGenerated && !geomBounds) {
      throw new Error(
        `OVERFLOW_BINDING_INVALID: Generated frame "${assignment.frameId}" is missing boundsPt.`
      );
    }

    const genPage = generatedPagesById.get(assignment.pageId);
    const pageBounds: GeometricBoundsTuple | undefined = genPage
      ? [0, 0, genPage.heightPt, genPage.widthPt]
      : undefined;

    if (options.targetFrameSpecs !== undefined) {
      if (options.targetFrameSpecs.length !== layout.frameAssignments.length) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs length (${options.targetFrameSpecs.length}) conflicts with solver frameAssignments (${layout.frameAssignments.length}).`
        );
      }
      const callerSpec = options.targetFrameSpecs[idx]!;
      if (
        callerSpec.frameId !== assignment.frameId ||
        callerSpec.pageId !== assignment.pageId ||
        callerSpec.spreadId !== assignment.spreadId
      ) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}] (${callerSpec.frameId}/${callerSpec.spreadId}/${callerSpec.pageId}) conflicts with solver assignment (${assignment.frameId}/${assignment.spreadId}/${assignment.pageId}).`
        );
      }
      if (geomBounds && callerSpec.geometricBounds) {
        const same = geomBounds.every((v, i) => v === callerSpec.geometricBounds![i]);
        if (!same) {
          throw new Error(
            `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}].geometricBounds [${callerSpec.geometricBounds.join(', ')}] conflicts with solver boundsPt [${geomBounds.join(', ')}].`
          );
        }
      }
    }

    return {
      frameId: assignment.frameId,
      spreadId: assignment.spreadId,
      pageId: assignment.pageId,
      pageName: String(assignment.pageIndex + 1),
      ...(geomBounds ? { geometricBounds: geomBounds } : {}),
      ...(pageBounds ? { pageBounds } : {}),
      itemTransform: '1 0 0 1 0 0',
      columnCount: assignment.capacity.columnCount,
      name: assignment.isGenerated ? `FW Continuation Frame ${idx + 1}` : assignment.frameId,
    };
  });
}

export function resolveOverflowParagraphs(
  blocks: readonly ReconstructedOverflowBlock[],
  options: ComposeFromOverflowLayoutOptions
): ComposeIdmlParagraph[] {
  if (options.paragraphs !== undefined) {
    if (options.paragraphs.length !== blocks.length) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Caller paragraphs count (${options.paragraphs.length}) conflicts with solver block count (${blocks.length}).`
      );
    }
    return options.paragraphs.map((item, idx) => {
      const expectedBlock = blocks[idx]!;
      if (typeof item === 'string') {
        if (item !== expectedBlock.text) {
          throw new Error(
            `OVERFLOW_BINDING_MISMATCH: Caller paragraph[${idx}] text conflicts with solver block "${expectedBlock.sourceBlockId}".`
          );
        }
        if (!options.paragraphStyleId) {
          throw new Error('paragraphStyleId is required when paragraphs are strings.');
        }
        return {
          text: expectedBlock.text,
          paragraphStyleId: options.paragraphStyleId,
          characterStyleId: options.characterStyleId,
        };
      }
      if (item.text !== expectedBlock.text) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller paragraph[${idx}] text conflicts with solver block "${expectedBlock.sourceBlockId}".`
        );
      }
      return {
        text: expectedBlock.text,
        paragraphStyleId: item.paragraphStyleId,
        characterStyleId: item.characterStyleId ?? options.characterStyleId,
        ...(item.characterRuns ? { characterRuns: item.characterRuns } : {}),
      };
    });
  }

  return blocks.map((block) => {
    const resolved = options.resolveBlockStyle?.(block);
    const paragraphStyleId = resolved?.paragraphStyleId ?? options.paragraphStyleId;
    if (!paragraphStyleId) {
      throw new Error(
        `paragraphStyleId is required for block "${block.sourceBlockId}" (provide options.paragraphStyleId or options.resolveBlockStyle).`
      );
    }
    return {
      text: block.text,
      paragraphStyleId,
      characterStyleId: resolved?.characterStyleId ?? options.characterStyleId,
      ...(resolved?.characterRuns ? { characterRuns: resolved.characterRuns } : {}),
    };
  });
}
