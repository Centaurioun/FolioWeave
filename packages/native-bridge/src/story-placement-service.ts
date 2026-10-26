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
  // Construct EditOperation for validation
  const op: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: request.operationId ?? `op-place-docx-${Date.now()}`,
    documentFingerprint: request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint,
    operation: 'replace_story_content',
    target: {
      storyId: request.targetStoryId,
    },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: false,
  };

  validateStoryTarget(op, request.semanticContext);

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
  if (unsupportedBlocks.length > 0) {
    throw new DocxPlacementError(
      'DESTEKLENMEYEN_ICERIK',
      `DOCX contains ${unsupportedBlocks.length} unsupported block(s) (e.g. equations or unknown XML). Cannot place silently.`,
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

  const expectedCanonicalText = expectedTextSegments.join('\r');
  const sourceTextSha256 = createHash('sha256').update(expectedCanonicalText, 'utf8').digest('hex');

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
