import { createHash } from 'node:crypto';
import {
  SCHEMA_VERSION,
  validateStoryTarget,
  type EditOperation,
  type SemanticDocumentContext,
} from '../../contracts/src/index.ts';
import {
  buildDocxContentLedger,
  parseDocxBuffer,
  type DocxContentLedger,
} from '../../docx-core/src/index.ts';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';
import {
  OverflowLayoutResultSchema,
  type OverflowDiagnostic,
  type OverflowLayoutResult,
} from '../../story-flow/src/index.ts';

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

export interface NativeDocxPlacementRequest {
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
   * source-text fidelity failure is reported.
   */
  readonly overflowLayout?: OverflowLayoutResult;
}

export interface OverflowPlacementValidationOptions {
  readonly expectedStoryId?: string;
  readonly expectedBlockCount?: number;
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
  const structuredArticle = await parseDocxBuffer(request.docxBuffer, {
    articleId: `art-${request.targetStoryId}`,
    sourceFileId: `file-${request.docxSha256.slice(0, 12)}`,
    fileName: 'article.docx',
  });

  const contentLedger: DocxContentLedger = await buildDocxContentLedger(request.docxBuffer, {
    articleId: `art-${request.targetStoryId}`,
    sourceFileId: `file-${request.docxSha256.slice(0, 12)}`,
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

  // Extract placement blocks preserving exact source order and text
  const placementBlocks: DocxPlacementBlock[] = [];
  const expectedTextSegments: string[] = [];

  for (let i = 0; i < contentLedger.blocks.length; i += 1) {
    const block = contentLedger.blocks[i]!;
    if (block.kind === 'paragraph') {
      placementBlocks.push({
        sourceOrder: block.sourceOrder,
        sourceBlockId: block.id,
        text: block.text,
        styleName: block.styleName,
        runs: block.runs.map((r) => ({
          text: r.text,
          bold: r.formatting.bold,
          italic: r.formatting.italic,
          underline: r.formatting.underline,
        })),
      });
      expectedTextSegments.push(block.text);
    }
  }

  if (placementBlocks.length === 0) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains zero text blocks to place.');
  }

  if (placementBlocks.length !== contentLedger.blocks.length) {
    throw new DocxPlacementError(
      'ICERIK_KAYBI',
      `DOCX content loss detected: parsed ${contentLedger.blocks.length} block(s), but only ${placementBlocks.length} could be placed. Silent loss is forbidden.`,
    );
  }

  const expectedCanonicalText = expectedTextSegments.join('\r');
  const sourceTextSha256 = createHash('sha256').update(expectedCanonicalText, 'utf8').digest('hex');

  // 3b. Optional backward-compatible overflow-layout pre-flight guard
  if (request.overflowLayout !== undefined) {
    const preflight = validateOverflowLayoutBeforePlacement(request.overflowLayout, {
      expectedStoryId: request.targetStoryId,
      expectedBlockCount: placementBlocks.length,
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
