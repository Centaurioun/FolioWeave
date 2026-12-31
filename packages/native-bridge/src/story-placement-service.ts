import { createHash } from 'node:crypto';
import {
  SCHEMA_VERSION,
  validateStoryTarget,
  type EditOperation,
  type SemanticDocumentContext,
} from '../../contracts/src/index.ts';
import {
  buildDocxContentLedger,
  buildProjectedOverflowBlocksContract,
  parseDocxBuffer,
  type DocxContentLedger,
  type ProjectedOverflowBlocksContract,
} from '../../docx-core/src/index.ts';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';
import {
  computeOverflowFrameAssignmentsHash,
  computeOverflowTypographyHash,
  computeOverflowSourceTextHash,
  OverflowLayoutResultSchema,
  type OverflowDiagnostic,
  type OverflowLayoutResult,
} from '../../story-flow/src/index.ts';
import type {
  ExhaustivePlacementGuardFields,
  PlacementGuardFields,
} from './placement-guard-builder.ts';

export type {
  DirectDocxPlacementBase,
  ExhaustivePlacementGuardFields,
  PlacementGuardFields,
} from './placement-guard-builder.ts';
export {
  buildDirectDocxPlacementRequest,
  buildPlacementGuardFields,
} from './placement-guard-builder.ts';

export interface DocxPlacementBlock {
  readonly sourceOrder: number;
  readonly sourceBlockId: string;
  readonly text: string;
  readonly styleName: string | null;
  readonly runs?: Array<{
    readonly text: string;
    readonly bold: boolean;
    readonly italic: boolean;
    readonly underline: boolean;
  }>;
}

export interface NativeDocxPlacementRequest extends PlacementGuardFields {
  readonly runDir: string;
  readonly docxBuffer: Buffer;
  readonly docxSha256: string;
  readonly targetDocument: {
    readonly nativeDocumentId: number;
    readonly filePath: string;
  };
  readonly targetStoryId: string;
  readonly semanticContext: SemanticDocumentContext;
  readonly expectedDocumentFingerprint?: string;
  readonly expectedVersion: number;
  readonly currentPlanVersion: number;
  readonly operationId?: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  /**
   * Optional pre-flight structural overflow-layout result from
   * `@folioweave/story-flow`. When supplied, placement fails closed before
   * dispatching if overset, typography mutation, thread invalidation, or
   * source-text fidelity failure is reported, or if binding integrity fails.
   */
  readonly overflowLayout?: OverflowLayoutResult;
  /**
   * Optional expected plan revision for binding verification against
   * `overflowLayout.binding.planRevision`. Defaults to `expectedVersion` when
   * `overflowLayout` is supplied.
   */
  readonly expectedOverflowPlanRevision?: number;
  /**
   * Optional expected frame-assignments geometry hash for binding verification
   * against `overflowLayout.binding.frameAssignmentsHash`.
   */
  readonly expectedOverflowFrameAssignmentsHash?: string;
}

export interface OverflowPlacementValidationOptions {
  readonly expectedStoryId?: string;
  readonly expectedBlockCount?: number;
  readonly expectedSourceDocumentSha256?: string;
  readonly expectedSourceTextHash?: string;
  readonly expectedFrameAssignmentsHash?: string;
  readonly expectedPlanRevision?: number;
  readonly expectedProjectionVersion?: string;
  readonly expectedOmittedEmptyParagraphCount?: number;
  readonly requireZeroOverset?: boolean;
}

export interface OverflowPlacementValidationResult {
  readonly ok: boolean;
  readonly status: 'eligible' | 'refused';
  readonly storyId: string;
  readonly proofLabel: 'approximate-structural-idml';
  readonly nativeLayoutVerified: false;
  readonly hasOverset: boolean;
  readonly reasons: readonly string[];
  readonly diagnostics: readonly OverflowDiagnostic[];
}

/**
 * Read-only, deterministic pre-flight validation of an `OverflowLayoutResult`
 * before native story placement. Never modifies the input, never launches
 * InDesign, and never upgrades offline structural evidence to native-verified.
 */
export function validateOverflowLayoutBeforePlacement(
  overflowLayout: OverflowLayoutResult,
  options?: OverflowPlacementValidationOptions,
): OverflowPlacementValidationResult {
  const parsed = OverflowLayoutResultSchema.safeParse(overflowLayout);
  if (!parsed.success) {
    const rawStoryId =
      typeof (overflowLayout as { storyId?: unknown } | null)?.storyId === 'string'
        ? (overflowLayout as { storyId: string }).storyId
        : '';
    return {
      ok: false,
      status: 'refused',
      storyId: rawStoryId,
      proofLabel: 'approximate-structural-idml',
      nativeLayoutVerified: false,
      hasOverset: true,
      reasons: ['INVALID_OVERFLOW_LAYOUT_SCHEMA'],
      diagnostics: [],
    };
  }

  const layout = parsed.data;
  const reasons: string[] = [];
  const requireZeroOverset = options?.requireZeroOverset ?? true;

  if (options?.expectedStoryId !== undefined && layout.storyId !== options.expectedStoryId) {
    reasons.push(
      `STORY_ID_MISMATCH: expected "${options.expectedStoryId}", got "${layout.storyId}"`,
    );
  }

  if (layout.status !== 'fit') {
    reasons.push(`OVERFLOW_STATUS_REFUSED: status="${layout.status}"`);
  }

  if (requireZeroOverset && layout.hasOverset) {
    reasons.push('OVERSET_DETECTED');
  }

  if (!layout.typographyCheck.unchanged || layout.typographyCheck.mutations.length > 0) {
    reasons.push(
      `TYPOGRAPHY_MUTATION_FORBIDDEN: ${layout.typographyCheck.mutations.join('; ') || 'changed'}`,
    );
  }

  if (layout.threadCheck.status !== 'verified-structural-chain') {
    reasons.push(
      `THREAD_CHECK_INVALID: ${layout.threadCheck.diagnostics.join('; ') || layout.threadCheck.status}`,
    );
  }

  if (!layout.fidelityCheck.exactMatch || layout.fidelityCheck.silentDrops > 0) {
    reasons.push(
      `SOURCE_TEXT_MISMATCH: exactMatch=${layout.fidelityCheck.exactMatch}, silentDrops=${layout.fidelityCheck.silentDrops}`,
    );
  }

  if (layout.remainingBlocks.length > 0 || layout.remainingText.length > 0) {
    reasons.push(
      `REMAINING_UNPLACED_CONTENT: blocks=${layout.remainingBlocks.length}, chars=${layout.remainingText.length}`,
    );
  }

  if (
    options?.expectedBlockCount !== undefined &&
    layout.fidelityCheck.sourceBlockCount !== options.expectedBlockCount
  ) {
    reasons.push(
      `BLOCK_COUNT_MISMATCH: expected ${options.expectedBlockCount}, got ${layout.fidelityCheck.sourceBlockCount}`,
    );
  }

  // Binding integrity verification (R10-04): recompute hashes & verify metadata
  const { binding } = layout;

  if (
    options?.expectedProjectionVersion !== undefined &&
    binding.projectionVersion !== undefined &&
    binding.projectionVersion !== options.expectedProjectionVersion
  ) {
    reasons.push(
      `PROJECTION_VERSION_MISMATCH: expected "${options.expectedProjectionVersion}", got "${binding.projectionVersion}"`,
    );
  }

  if (
    options?.expectedOmittedEmptyParagraphCount !== undefined &&
    binding.omittedEmptyParagraphCount !== undefined &&
    binding.omittedEmptyParagraphCount !== options.expectedOmittedEmptyParagraphCount
  ) {
    reasons.push(
      `PROJECTION_OMITTED_COUNT_MISMATCH: expected ${options.expectedOmittedEmptyParagraphCount}, got ${binding.omittedEmptyParagraphCount}`,
    );
  }

  if (binding.storyId !== layout.storyId) {
    reasons.push(
      `BINDING_HASH_MISMATCH: binding.storyId "${binding.storyId}" !== layout.storyId "${layout.storyId}"`,
    );
  }

  const actualOrderedFrameIds = layout.frameAssignments.map((a) => a.frameId);
  if (
    binding.orderedFrameIds.length !== actualOrderedFrameIds.length ||
    binding.orderedFrameIds.some((id, idx) => id !== actualOrderedFrameIds[idx])
  ) {
    reasons.push('BINDING_HASH_MISMATCH: binding.orderedFrameIds does not match frameAssignments');
  }

  const expectedTypographyHash = computeOverflowTypographyHash(layout.typographySnapshot);
  if (binding.typographyHash !== expectedTypographyHash) {
    reasons.push(
      `BINDING_HASH_MISMATCH: binding.typographyHash "${binding.typographyHash}" !== computed "${expectedTypographyHash}"`,
    );
  }

  const expectedComputedFrameHash = computeOverflowFrameAssignmentsHash(
    layout.frameAssignments,
    layout.typographySnapshot,
    layout.storyId,
  );
  if (binding.frameAssignmentsHash !== expectedComputedFrameHash) {
    reasons.push(
      `BINDING_HASH_MISMATCH: binding.frameAssignmentsHash "${binding.frameAssignmentsHash}" !== computed "${expectedComputedFrameHash}"`,
    );
  }

  if (
    options?.expectedSourceDocumentSha256 !== undefined &&
    binding.sourceDocumentSha256 !== options.expectedSourceDocumentSha256
  ) {
    reasons.push(
      `SOURCE_DOCUMENT_SHA_MISMATCH: expected "${options.expectedSourceDocumentSha256}", got "${String(binding.sourceDocumentSha256)}"`,
    );
  }

  if (
    options?.expectedSourceTextHash !== undefined &&
    binding.sourceTextHash !== options.expectedSourceTextHash
  ) {
    reasons.push(
      `SOURCE_TEXT_HASH_MISMATCH: expected "${options.expectedSourceTextHash}", got "${binding.sourceTextHash}"`,
    );
  }

  if (
    options?.expectedFrameAssignmentsHash !== undefined &&
    binding.frameAssignmentsHash !== options.expectedFrameAssignmentsHash
  ) {
    reasons.push(
      `GEOMETRY_BINDING_MISMATCH: expected "${options.expectedFrameAssignmentsHash}", got "${binding.frameAssignmentsHash}"`,
    );
  }

  if (
    options?.expectedPlanRevision !== undefined &&
    binding.planRevision !== options.expectedPlanRevision
  ) {
    reasons.push(
      `PLAN_REVISION_MISMATCH: expected ${options.expectedPlanRevision}, got ${String(binding.planRevision)}`,
    );
  }

  const ok = reasons.length === 0;
  return {
    ok,
    status: ok ? 'eligible' : 'refused',
    storyId: layout.storyId,
    proofLabel: 'approximate-structural-idml',
    nativeLayoutVerified: false,
    hasOverset: layout.hasOverset,
    reasons,
    diagnostics: layout.diagnostics,
  };
}

export interface NativeDocxPlacementReceipt {
  readonly ok: true;
  readonly targetStoryId: string;
  readonly placedCharacterCount: number;
  readonly placedParagraphCount: number;
  readonly placedBlockCount: number;
  readonly overflows: boolean;
  readonly textMatchVerified: boolean;
  readonly sourceTextSha256: string;
  readonly docxSha256: string;
  readonly durationMs: number;
  readonly capturedAt: string;
}

export class DocxPlacementError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'DocxPlacementError';
    this.code = code;
  }
}

async function extractDocxPlacementBlocks(
  docxBuffer: Buffer,
  docxSha256: string,
  targetStoryId: string,
): Promise<{
  readonly contract: ProjectedOverflowBlocksContract;
  readonly placementBlocks: readonly DocxPlacementBlock[];
  readonly expectedCanonicalText: string;
}> {
  const contentLedger: DocxContentLedger = await buildDocxContentLedger(docxBuffer, {
    articleId: `art-${targetStoryId}`,
    sourceFileId: `file-${docxSha256.slice(0, 12)}`,
  });

  // Verify unsupported blocks: fail closed on unhandled loss
  const unsupportedBlocks = contentLedger.blocks.filter((b) => b.classification === 'unsupported');
  if (
    unsupportedBlocks.length > 0 ||
    contentLedger.accounting.unsupportedBlocks > 0 ||
    contentLedger.accounting.unsupportedConstructCount > 0 ||
    contentLedger.unsupportedConstructs.length > 0
  ) {
    throw new DocxPlacementError(
      'DESTEKLENMEYEN_ICERIK',
      `DOCX contains unsupported block(s) or constructs. Cannot place silently without content loss.`,
    );
  }

  const nonParagraphCount = contentLedger.blocks.filter((b) => b.kind !== 'paragraph').length;
  if (contentLedger.blocks.length === 0) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains zero text blocks to place.');
  }
  if (nonParagraphCount > 0) {
    throw new DocxPlacementError(
      'ICERIK_KAYBI',
      `DOCX content loss detected: parsed ${contentLedger.blocks.length} block(s), but ${nonParagraphCount} non-paragraph block(s) could not be placed. Silent loss is forbidden.`,
    );
  }

  const contract = buildProjectedOverflowBlocksContract(contentLedger.blocks);
  if (contract.blocks.length + contract.omittedEmptyParagraphCount !== contract.rawBlockCount) {
    throw new DocxPlacementError(
      'ICERIK_KAYBI',
      `DOCX projection accounting mismatch: ${contract.blocks.length} projected + ${contract.omittedEmptyParagraphCount} omitted !== ${contract.rawBlockCount} raw block(s).`,
    );
  }

  if (contract.blocks.length === 0) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains zero text blocks to place.');
  }

  // Extract projected placement blocks preserving contiguous order and run formatting
  const placementBlocks: DocxPlacementBlock[] = [];
  const expectedTextSegments: string[] = [];

  for (const projected of contract.blocks) {
    const rawBlock = contentLedger.blocks[projected.ledgerSourceOrder];
    if (!rawBlock || rawBlock.kind !== 'paragraph' || rawBlock.id !== projected.ledgerBlockId) {
      throw new DocxPlacementError(
        'ICERIK_KAYBI',
        `Projected block "${projected.ledgerBlockId}" could not be resolved to its raw ledger paragraph.`,
      );
    }
    placementBlocks.push({
      sourceOrder: projected.orderIndex,
      sourceBlockId: projected.ledgerBlockId,
      text: projected.text,
      styleName: projected.styleName,
      runs: rawBlock.runs.map((r) => ({
        text: r.text,
        bold: r.formatting.bold,
        italic: r.formatting.italic,
        underline: r.formatting.underline,
      })),
    });
    expectedTextSegments.push(projected.text);
  }

  return {
    contract,
    placementBlocks,
    expectedCanonicalText: expectedTextSegments.join('\r'),
  };
}

/**
 * Deterministic pre-dispatch overflow validation for direct DOCX publishing.
 * Runs before `onBeforeDispatch` and InDesign fixture creation when
 * `guards.overflowLayout` is supplied, failing closed with
 * `DocxPlacementError('OVERFLOW_YERLESIM_REDDEDILDI', ...)`.
 */
export async function validateDirectDocxOverflowPreDispatch(input: {
  readonly docxBuffer: Buffer;
  readonly docxSha256: string;
  readonly targetStoryId: string;
  readonly guards: ExhaustivePlacementGuardFields;
}): Promise<OverflowPlacementValidationResult | null> {
  const { docxBuffer, docxSha256, targetStoryId, guards } = input;
  if (guards.overflowLayout === undefined) {
    return null;
  }

  const { contract } = await extractDocxPlacementBlocks(
    docxBuffer,
    docxSha256,
    targetStoryId,
  );

  const expectedSourceTextHash = computeOverflowSourceTextHash(contract.flowBlocks);

  const preflight = validateOverflowLayoutBeforePlacement(guards.overflowLayout, {
    ...(targetStoryId !== 'auto' ? { expectedStoryId: targetStoryId } : {}),
    expectedBlockCount: contract.blocks.length,
    expectedSourceDocumentSha256: docxSha256,
    expectedSourceTextHash,
    expectedPlanRevision: guards.expectedOverflowPlanRevision ?? guards.expectedVersion,
    expectedFrameAssignmentsHash: guards.expectedOverflowFrameAssignmentsHash,
    expectedProjectionVersion: contract.projectionVersion,
    expectedOmittedEmptyParagraphCount: contract.omittedEmptyParagraphCount,
    requireZeroOverset: true,
  });

  if (!preflight.ok) {
    throw new DocxPlacementError(
      'OVERFLOW_YERLESIM_REDDEDILDI',
      `Pre-flight overflow layout validation refused placement: ${preflight.reasons.join(' | ')}`,
    );
  }

  return preflight;
}

export async function placeDocxIntoNativeStory(
  request: NativeDocxPlacementRequest,
): Promise<NativeDocxPlacementReceipt> {
  // 1. Optimistic concurrency check (expectedVersion)
  if (request.expectedVersion !== request.currentPlanVersion) {
    throw new DocxPlacementError(
      'SURUM_CAKISMASI',
      `Plan version conflict (expected: v${request.expectedVersion}, current: v${request.currentPlanVersion})`,
    );
  }

  // 2. Story target authorization (validateStoryTarget)
  // Determine effective operation ID: bind to caller operationId or authentic approved ID
  const effectiveOperationId = request.operationId ?? (
    request.semanticContext.approvedOperationIds.size === 1
      ? Array.from(request.semanticContext.approvedOperationIds)[0]!
      : `op-place-docx-${Date.now()}`
  );

  // Construct EditOperation for validation with authentic approval enforcement
  const op: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: effectiveOperationId,
    documentFingerprint: request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint,
    operation: 'replace_story_content',
    target: {
      storyId: request.targetStoryId,
    },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: true,
  };

  try {
    validateStoryTarget(op, request.semanticContext);
  } catch (err: any) {
    if (err?.message && String(err.message).includes('ONAY_GEREKLI')) {
      throw new DocxPlacementError('ONAY_GEREKLI', String(err.message));
    }
    throw err;
  }

  // 3. Parse DOCX and verify Content Ledger loss-accounting
  await parseDocxBuffer(request.docxBuffer, {
    articleId: `art-${request.targetStoryId}`,
    sourceFileId: `file-${request.docxSha256.slice(0, 12)}`,
    fileName: 'article.docx',
  });

  const { contract, placementBlocks, expectedCanonicalText } = await extractDocxPlacementBlocks(
    request.docxBuffer,
    request.docxSha256,
    request.targetStoryId,
  );

  const sourceTextSha256 = createHash('sha256').update(expectedCanonicalText, 'utf8').digest('hex');

  // 3b. Optional backward-compatible overflow-layout pre-flight guard (R10-04)
  if (request.overflowLayout !== undefined) {
    const expectedSourceTextHash = computeOverflowSourceTextHash(contract.flowBlocks);
    const preflight = validateOverflowLayoutBeforePlacement(request.overflowLayout, {
      expectedStoryId: request.targetStoryId,
      expectedBlockCount: contract.blocks.length,
      expectedSourceDocumentSha256: request.docxSha256,
      expectedSourceTextHash,
      expectedPlanRevision: request.expectedOverflowPlanRevision ?? request.expectedVersion,
      expectedFrameAssignmentsHash: request.expectedOverflowFrameAssignmentsHash,
      expectedProjectionVersion: contract.projectionVersion,
      expectedOmittedEmptyParagraphCount: contract.omittedEmptyParagraphCount,
      requireZeroOverset: true,
    });
    if (!preflight.ok) {
      throw new DocxPlacementError(
        'OVERFLOW_YERLESIM_REDDEDILDI',
        `Pre-flight overflow layout validation refused placement: ${preflight.reasons.join(' | ')}`,
      );
    }
  }

  // 4. Dispatch ExtendScript operation: place-docx-target-story
  const dispatchOutput = await request.runner({
    runDir: request.runDir,
    stepName: 'place-docx-target-story',
    params: {
      operation: 'place-docx-target-story',
      expectedNativeDocumentId: request.targetDocument.nativeDocumentId,
      expectedPath: request.targetDocument.filePath,
      targetStoryId: request.targetStoryId,
      blocks: placementBlocks,
    },
    timeoutMs: request.timeoutMs ?? 15_000,
  });

  const result = dispatchOutput.parsedResult;
  if (!result || !result.ok) {
    throw new DocxPlacementError('NATIVE_PLACEMENT_FAILED', String(result?.error ?? 'Unknown native error'));
  }

  // 5. Post-placement DOM text equality verification
  // ExtendScript returns storyContents read directly from story.contents
  const returnedStoryText = String(result.storyContents ?? '');

  // Normalize InDesign trailing CR if present: InDesign story.contents may have trailing \r
  const normalizedReturned = returnedStoryText.replace(/\r$/, '');
  const normalizedExpected = expectedCanonicalText.replace(/\r$/, '');

  if (normalizedReturned !== normalizedExpected) {
    throw new DocxPlacementError(
      'METIN_UYUSMAZLIGI',
      `Post-placement text verification failed: DOM story text did not match source Content Ledger text (expected ${normalizedExpected.length} chars, got ${normalizedReturned.length} chars)`,
    );
  }

  return {
    ok: true,
    targetStoryId: request.targetStoryId,
    placedCharacterCount: Number(result.characterCount ?? normalizedReturned.length),
    placedParagraphCount: Number(result.paragraphCount ?? placementBlocks.length),
    placedBlockCount: placementBlocks.length,
    overflows: Boolean(result.overflows),
    textMatchVerified: true,
    sourceTextSha256,
    docxSha256: request.docxSha256,
    durationMs: dispatchOutput.durationMs,
    capturedAt: String(result.capturedAt ?? new Date().toISOString()),
  };
}
