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

interface IndexedBlockSegments {
  sourceBlockId: string;
  role: string;
  totalSegments: number;
  segments: Map<number, string>;
}

type FrameAssignment = OverflowLayoutResult['frameAssignments'][number];
type GeneratedPage = OverflowLayoutResult['generatedPages'][number];

function recordAssignmentSegment(
  byOrderIndex: Map<number, IndexedBlockSegments>,
  seg: FrameAssignment['segments'][number],
): void {
  const existing = byOrderIndex.get(seg.orderIndex);
  if (!existing) {
    byOrderIndex.set(seg.orderIndex, {
      sourceBlockId: seg.sourceBlockId,
      role: seg.role,
      totalSegments: seg.totalSegments,
      segments: new Map([[seg.segmentIndex, seg.text]]),
    });
    return;
  }
  if (existing.sourceBlockId !== seg.sourceBlockId || existing.role !== seg.role) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Conflicting block identity at orderIndex ${seg.orderIndex} (${existing.sourceBlockId} vs ${seg.sourceBlockId}).`,
    );
  }
  if (existing.totalSegments !== seg.totalSegments) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Conflicting totalSegments for block "${seg.sourceBlockId}".`,
    );
  }
  if (existing.segments.has(seg.segmentIndex)) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Duplicate segmentIndex ${seg.segmentIndex} for block "${seg.sourceBlockId}".`,
    );
  }
  existing.segments.set(seg.segmentIndex, seg.text);
}

function assembleReconstructedBlock(
  orderIndex: number,
  entry: IndexedBlockSegments,
): ReconstructedOverflowBlock {
  const chunks: string[] = [];
  for (let i = 0; i < entry.totalSegments; i++) {
    const part = entry.segments.get(i);
    if (part === undefined) {
      throw new Error(
        `OVERFLOW_BINDING_INVALID: Missing segment ${i}/${entry.totalSegments} for block "${entry.sourceBlockId}".`,
      );
    }
    chunks.push(part);
  }
  if (entry.segments.size !== entry.totalSegments) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Unexpected extra segments for block "${entry.sourceBlockId}".`,
    );
  }
  return {
    sourceBlockId: entry.sourceBlockId,
    orderIndex,
    role: entry.role,
    text: chunks.join(''),
  };
}

/**
 * Deterministically reconstruct ordered editorial blocks from `frameAssignments`
 * without trimming, whitespace collapsing, or Unicode NFC/NFD normalization.
 * Fails closed on duplicate, missing, or out-of-order segments.
 */
function reconstructOrderedBlocksFromAssignments(
  layout: OverflowLayoutResult,
): ReconstructedOverflowBlock[] {
  const byOrderIndex = new Map<number, IndexedBlockSegments>();
  for (const frame of layout.frameAssignments) {
    for (const seg of frame.segments) {
      recordAssignmentSegment(byOrderIndex, seg);
    }
  }
  const orderedIndices = [...byOrderIndex.keys()].sort((a, b) => a - b);
  return orderedIndices.map((orderIndex) =>
    assembleReconstructedBlock(orderIndex, byOrderIndex.get(orderIndex)!),
  );
}

function assertOverflowStatusAndTypography(layout: OverflowLayoutResult): void {
  if (layout.status !== 'fit') {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Cannot compose IDML from overflowLayout with status "${layout.status}".`,
    );
  }
  if (layout.hasOverset !== false) {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: Cannot compose IDML from overflowLayout with hasOverset !== false.',
    );
  }
  if (layout.nativeLayoutVerified !== false) {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: Offline overflowLayout must carry nativeLayoutVerified: false.',
    );
  }
  if (layout.typographyCheck.unchanged !== true) {
    throw new Error(
      `TYPOGRAPHY_MUTATION_FORBIDDEN: overflowLayout reports typography mutations (${layout.typographyCheck.mutations.join(', ')}).`,
    );
  }
}

function assertOverflowPlacementAndFidelity(layout: OverflowLayoutResult): void {
  if (layout.threadCheck.status !== 'verified-structural-chain') {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: overflowLayout threadCheck status is "${layout.threadCheck.status}", expected "verified-structural-chain".`,
    );
  }
  if (layout.fidelityCheck.exactMatch !== true || layout.fidelityCheck.silentDrops !== 0) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: overflowLayout fidelityCheck failed (exactMatch=${layout.fidelityCheck.exactMatch}, silentDrops=${layout.fidelityCheck.silentDrops}).`,
    );
  }
  if (layout.remainingBlocks.length > 0 || layout.remainingText !== '') {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: overflowLayout still contains unplaced remainingBlocks/remainingText.',
    );
  }
  if (layout.frameAssignments.length === 0) {
    throw new Error('OVERFLOW_BINDING_INVALID: overflowLayout contains zero frameAssignments.');
  }
}

function assertOverflowLayoutInvariants(layout: OverflowLayoutResult): void {
  assertOverflowStatusAndTypography(layout);
  assertOverflowPlacementAndFidelity(layout);
}

function assertFrameOrderMatches(
  label: string,
  actualIds: readonly string[],
  expectedIds: readonly string[],
): void {
  const matches =
    actualIds.length === expectedIds.length &&
    actualIds.every((id, idx) => id === expectedIds[idx]);
  if (!matches) {
    throw new Error(`OVERFLOW_BINDING_MISMATCH: ${label} does not match frameAssignments order.`);
  }
}

function assertDigestMatches(label: string, computed: string, expected: string): void {
  if (computed !== expected) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Recomputed ${label} (${computed}) !== binding.${label} (${expected}).`,
    );
  }
}

function assertOverflowBindingDigests(
  layout: OverflowLayoutResult,
  blocks: readonly ReconstructedOverflowBlock[],
  binding: OverflowLayoutBinding,
): void {
  if (blocks.length !== binding.blockCount) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Reconstructed block count (${blocks.length}) !== binding.blockCount (${binding.blockCount}).`,
    );
  }
  if (blocks.length === 0) {
    throw new Error('OVERFLOW_BINDING_INVALID: Reconstructed block list is empty.');
  }
  assertDigestMatches('sourceTextHash', computeOverflowSourceTextHash(blocks), binding.sourceTextHash);
  assertDigestMatches(
    'typographyHash',
    computeOverflowTypographyHash(layout.typographySnapshot),
    binding.typographyHash,
  );
  assertDigestMatches(
    'frameAssignmentsHash',
    computeOverflowFrameAssignmentsHash(layout.frameAssignments, layout.typographySnapshot, layout.storyId),
    binding.frameAssignmentsHash,
  );
}

function assertExpectedStringField(
  field: string,
  expected: string | undefined,
  actual: string | undefined,
): void {
  if (expected !== undefined && expected !== actual) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected ${field} "${expected}", got "${String(actual)}".`,
    );
  }
}

function assertExpectedPlanRevision(expected: number | undefined, actual: number | undefined): void {
  if (expected !== undefined && expected !== actual) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected planRevision ${expected}, got ${String(actual)}.`,
    );
  }
}

function assertExpectedOverflowBinding(
  binding: OverflowLayoutBinding,
  expected?: OverflowLayoutExpectedBinding,
): void {
  if (!expected) return;
  assertExpectedStringField('storyId', expected.expectedStoryId, binding.storyId);
  assertExpectedStringField('sourceTextHash', expected.expectedSourceTextHash, binding.sourceTextHash);
  assertExpectedPlanRevision(expected.expectedPlanRevision, binding.planRevision);
  assertExpectedStringField(
    'sourceDocumentSha256',
    expected.expectedSourceDocumentSha256,
    binding.sourceDocumentSha256,
  );
  assertExpectedStringField(
    'frameAssignmentsHash',
    expected.expectedFrameAssignmentsHash,
    binding.frameAssignmentsHash,
  );
}

/**
 * Validate an `OverflowLayoutResult` and recompute all binding digests before
 * any IDML XML or ZIP mutation. Fails closed on any schema, invariant, or
 * hash mismatch.
 */
export function validateOverflowLayoutBinding(
  overflowLayout: unknown,
  expected?: OverflowLayoutExpectedBinding,
): {
  layout: OverflowLayoutResult;
  blocks: ReconstructedOverflowBlock[];
  binding: OverflowLayoutBinding;
} {
  const parsedResult = OverflowLayoutResultSchema.safeParse(overflowLayout);
  if (!parsedResult.success) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Supplied overflowLayout failed schema validation: ${parsedResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const layout = parsedResult.data;
  assertOverflowLayoutInvariants(layout);

  const { binding } = layout;
  if (binding.storyId !== layout.storyId) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: binding.storyId "${binding.storyId}" !== layout.storyId "${layout.storyId}".`,
    );
  }
  if (binding.nativeLayoutVerified !== false) {
    throw new Error('OVERFLOW_BINDING_INVALID: binding.nativeLayoutVerified must be false.');
  }

  const assignmentFrameIds = layout.frameAssignments.map((f) => f.frameId);
  assertFrameOrderMatches('binding.orderedFrameIds', binding.orderedFrameIds, assignmentFrameIds);
  assertFrameOrderMatches('threadCheck.orderedFrameIds', layout.threadCheck.orderedFrameIds, assignmentFrameIds);

  const blocks = reconstructOrderedBlocksFromAssignments(layout);
  assertOverflowBindingDigests(layout, blocks, binding);
  assertExpectedOverflowBinding(binding, expected);

  return { layout, blocks, binding };
}

function hasMatchingFrameIdentity(
  assignment: FrameAssignment,
  callerSpec: MultiFrameSlotSpec,
): boolean {
  if (callerSpec.frameId !== assignment.frameId) return false;
  return callerSpec.pageId === assignment.pageId && callerSpec.spreadId === assignment.spreadId;
}

function assertCallerFrameBoundsMatch(
  geomBounds: GeometricBoundsTuple | undefined,
  callerBounds: GeometricBoundsTuple | undefined,
  idx: number,
): void {
  if (!geomBounds || !callerBounds) return;
  const same = geomBounds.every((v, i) => v === callerBounds[i]);
  if (!same) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}].geometricBounds [${callerBounds.join(', ')}] conflicts with solver boundsPt [${geomBounds.join(', ')}].`,
    );
  }
}

function assertCallerFrameSpecMatches(
  assignment: FrameAssignment,
  geomBounds: GeometricBoundsTuple | undefined,
  callerSpec: MultiFrameSlotSpec,
  idx: number,
): void {
  if (!hasMatchingFrameIdentity(assignment, callerSpec)) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}] (${callerSpec.frameId}/${callerSpec.spreadId}/${callerSpec.pageId}) conflicts with solver assignment (${assignment.frameId}/${assignment.spreadId}/${assignment.pageId}).`,
    );
  }
  assertCallerFrameBoundsMatch(geomBounds, callerSpec.geometricBounds, idx);
}

function toGeometricBoundsTuple(
  boundsPt: FrameAssignment['boundsPt'],
): GeometricBoundsTuple | undefined {
  if (!boundsPt) return undefined;
  return [boundsPt.top, boundsPt.left, boundsPt.bottom, boundsPt.right];
}

function resolveGeneratedPageBounds(
  generatedPagesById: ReadonlyMap<string, GeneratedPage>,
  pageId: string,
): GeometricBoundsTuple | undefined {
  const genPage = generatedPagesById.get(pageId);
  return genPage ? [0, 0, genPage.heightPt, genPage.widthPt] : undefined;
}

function buildFrameSlotSpec(
  assignment: FrameAssignment,
  generatedPagesById: ReadonlyMap<string, GeneratedPage>,
  callerSpecs: readonly MultiFrameSlotSpec[] | undefined,
  idx: number,
  allowExistingFrameGeometryRewrite: boolean,
): MultiFrameSlotSpec {
  const geomBounds = toGeometricBoundsTuple(assignment.boundsPt);
  if (assignment.isGenerated && !geomBounds) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Generated frame "${assignment.frameId}" is missing boundsPt.`,
    );
  }
  if (callerSpecs !== undefined) {
    assertCallerFrameSpecMatches(assignment, geomBounds, callerSpecs[idx]!, idx);
  }
  const pageBounds = resolveGeneratedPageBounds(generatedPagesById, assignment.pageId);
  const includeGeometry = assignment.isGenerated || allowExistingFrameGeometryRewrite;

  return {
    frameId: assignment.frameId,
    spreadId: assignment.spreadId,
    pageId: assignment.pageId,
    pageName: String(assignment.pageIndex + 1),
    ...(includeGeometry && geomBounds ? { geometricBounds: geomBounds } : {}),
    ...(pageBounds ? { pageBounds } : {}),
    ...(includeGeometry ? { itemTransform: '1 0 0 1 0 0' } : {}),
    columnCount: assignment.capacity.columnCount,
    name: assignment.isGenerated ? `FW Continuation Frame ${idx + 1}` : assignment.frameId,
  };
}

export function resolveOverflowFrameSpecs(
  layout: OverflowLayoutResult,
  options: ComposeFromOverflowLayoutOptions,
): MultiFrameSlotSpec[] {
  if (
    options.targetFrameSpecs !== undefined &&
    options.targetFrameSpecs.length !== layout.frameAssignments.length
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs length (${options.targetFrameSpecs.length}) conflicts with solver frameAssignments (${layout.frameAssignments.length}).`,
    );
  }
  const generatedPagesById = new Map(layout.generatedPages.map((p) => [p.pageId, p]));
  const allowExistingFrameGeometryRewrite = options.allowExistingFrameGeometryRewrite === true;
  return layout.frameAssignments.map((assignment, idx) =>
    buildFrameSlotSpec(
      assignment,
      generatedPagesById,
      options.targetFrameSpecs,
      idx,
      allowExistingFrameGeometryRewrite,
    ),
  );
}

function assertCallerParagraphTextMatches(
  actualText: string,
  expectedBlock: ReconstructedOverflowBlock,
  idx: number,
): void {
  if (actualText !== expectedBlock.text) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller paragraph[${idx}] text conflicts with solver block "${expectedBlock.sourceBlockId}".`,
    );
  }
}

function resolveStringCallerParagraph(
  text: string,
  expectedBlock: ReconstructedOverflowBlock,
  options: ComposeFromOverflowLayoutOptions,
  idx: number,
): ComposeIdmlParagraph {
  assertCallerParagraphTextMatches(text, expectedBlock, idx);
  if (!options.paragraphStyleId) {
    throw new Error('paragraphStyleId is required when paragraphs are strings.');
  }
  return {
    text: expectedBlock.text,
    paragraphStyleId: options.paragraphStyleId,
    characterStyleId: options.characterStyleId,
  };
}

function resolveCallerParagraphItem(
  item: NonNullable<ComposeFromOverflowLayoutOptions['paragraphs']>[number],
  expectedBlock: ReconstructedOverflowBlock,
  options: ComposeFromOverflowLayoutOptions,
  idx: number,
): ComposeIdmlParagraph {
  if (typeof item === 'string') {
    return resolveStringCallerParagraph(item, expectedBlock, options, idx);
  }
  assertCallerParagraphTextMatches(item.text, expectedBlock, idx);
  return {
    text: expectedBlock.text,
    paragraphStyleId: item.paragraphStyleId,
    characterStyleId: item.characterStyleId ?? options.characterStyleId,
    ...(item.characterRuns ? { characterRuns: item.characterRuns } : {}),
  };
}

function resolveStyledBlockParagraph(
  block: ReconstructedOverflowBlock,
  options: ComposeFromOverflowLayoutOptions,
): ComposeIdmlParagraph {
  const resolved = options.resolveBlockStyle?.(block);
  const paragraphStyleId = resolved?.paragraphStyleId ?? options.paragraphStyleId;
  if (!paragraphStyleId) {
    throw new Error(
      `paragraphStyleId is required for block "${block.sourceBlockId}" (provide options.paragraphStyleId or options.resolveBlockStyle).`,
    );
  }
  return {
    text: block.text,
    paragraphStyleId,
    characterStyleId: resolved?.characterStyleId ?? options.characterStyleId,
    ...(resolved?.characterRuns ? { characterRuns: resolved.characterRuns } : {}),
  };
}

export function resolveOverflowParagraphs(
  blocks: readonly ReconstructedOverflowBlock[],
  options: ComposeFromOverflowLayoutOptions,
): ComposeIdmlParagraph[] {
  if (options.paragraphs !== undefined) {
    if (options.paragraphs.length !== blocks.length) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Caller paragraphs count (${options.paragraphs.length}) conflicts with solver block count (${blocks.length}).`,
      );
    }
    return options.paragraphs.map((item, idx) =>
      resolveCallerParagraphItem(item, blocks[idx]!, options, idx),
    );
  }
  return blocks.map((block) => resolveStyledBlockParagraph(block, options));
}
