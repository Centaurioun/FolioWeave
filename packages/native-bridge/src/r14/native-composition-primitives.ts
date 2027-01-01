import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  NativeReflowAdjustmentRecordSchema,
  NativeStoryTargetCheckSchema,
  type NativeReflowAdjustmentRecord,
  type NativeStoryTargetCheck,
  type NativeTocAndFolioConvergence,
} from '../../../contracts/src/r14/native-composition-delivery.ts';
import { inspectIdmlBuffer } from '../../../idml-core/src/index.ts';
import { verifyAndHashRegularFile, type AppleEventScriptRunner, type FileDigestAndStat } from '../appleevent-runner.ts';
import { produceEditableInddDerivative, type InddDerivativeReceipt } from '../indd-derivative-service.ts';
import {
  reservedContentsParams, UpdateTocReplySchema, verifyArticleStarts, verifyReservedContents, type ReservedContentsInput,
} from './native-toc-evidence.ts';

export { reconcileTimedOutStepArtifacts, type TimedOutStepReconciliationResult } from './timeout-reconciliation.ts';
export {
  exportNativePdfProof,
  inspectProofFonts,
  renderAllProofPagesToPng,
  type RenderedProofPageArtifact,
} from '../pdf-proof-service.ts';

const NativeIdSchema = z.union([
  z.string().min(1),
  z.number().int().nonnegative().transform((n) => String(n)),
]);

export interface ExportIdmlFromInddInput {
  readonly recovery?: {placements:readonly string[];sourceSha256:string};
  readonly runDir: string;
  readonly sourceInddPath: string;
  readonly destinationIdmlPath: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly stepName?: string;
}

export interface ExportIdmlFromInddReceipt {
  readonly recoveryVerified?: boolean;
  readonly ok: true;
  readonly sourceInddSha256: string;
  readonly exportedIdmlPath: string;
  readonly exportedIdmlSha256: string;
  readonly exportedIdmlSizeBytes: number;
  readonly pageCount: number;
  readonly spreadCount: number;
  readonly storyCount: number;
  readonly missingFonts: readonly string[];
  readonly linkSummary: { readonly total: number; readonly missing: number };
}

const ExportIdmlReplySchema = z.object({
  ok: z.literal(true),
  recoveryVerified: z.literal(true).optional(),
  operation: z.literal('export-idml-from-indd'),
  documentId: NativeIdSchema.nullable().optional(),
  exportedIdmlPath: z.string().min(1),
  pageCount: z.number().int().nonnegative(),
  spreadCount: z.number().int().nonnegative(),
  storyCount: z.number().int().nonnegative(),
  missingFonts: z.array(z.string()).default([]),
  linkSummary: z.object({
    total: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
  }),
});

export async function exportIdmlFromIndd(input: ExportIdmlFromInddInput): Promise<ExportIdmlFromInddReceipt> {
  const sourceBefore = await verifyAndHashRegularFile(input.sourceInddPath);
  if(input.recovery && sourceBefore.sha256 !== input.recovery.sourceSha256) throw Error('RESTORE_ITEM_CHANGED');
  const workingCopyPath = path.join(input.runDir, `export-src-${sourceBefore.sha256.slice(0, 12)}.indd`);
  await copyFile(sourceBefore.canonicalPath, workingCopyPath);
  const workingStat = await verifyAndHashRegularFile(workingCopyPath);
  if (workingStat.sha256 !== sourceBefore.sha256) {
    throw new Error('EXPORT_IDML_WORKING_COPY_MISMATCH');
  }

  const dispatch = await input.runner({
    runDir: input.runDir,
    stepName: input.stepName ?? 'export-idml-from-indd',
    params: {
      operation: 'export-idml-from-indd',
      ...(input.recovery && {recoveryPlacements:input.recovery.placements}),
      sourceInddPath: workingStat.canonicalPath,
      allowedSourceDir: input.runDir,
      expectedOutputDir: input.runDir,
      destinationIdmlPath: input.destinationIdmlPath,
    },
    timeoutMs: input.timeoutMs ?? 45_000,
  });

  const parsed = ExportIdmlReplySchema.parse(dispatch.parsedResult);
  const sourceAfter = await verifyAndHashRegularFile(input.sourceInddPath);
  if (sourceAfter.sha256 !== sourceBefore.sha256) {
    throw new Error('EXPORT_IDML_SOURCE_INDD_MUTATED');
  }

  const idmlStat: FileDigestAndStat = await verifyAndHashRegularFile(input.destinationIdmlPath);
  const { readFile } = await import('node:fs/promises');
  const idmlBytes = await readFile(idmlStat.canonicalPath);
  await inspectIdmlBuffer(idmlBytes, { fileId: 'exported-idml', fileName: path.basename(idmlStat.canonicalPath) });

  return {
    ok: true,
    sourceInddSha256: sourceBefore.sha256,
    ...(parsed.recoveryVerified && {recoveryVerified:true}),
    exportedIdmlPath: idmlStat.canonicalPath,
    exportedIdmlSha256: idmlStat.sha256,
    exportedIdmlSizeBytes: idmlStat.sizeBytes,
    pageCount: parsed.pageCount,
    spreadCount: parsed.spreadCount,
    storyCount: parsed.storyCount,
    missingFonts: parsed.missingFonts,
    linkSummary: parsed.linkSummary,
  };
}

/** UTF-16 offsets refer to the source text before native object markers are inserted. */
export interface NativeWordEmphasis {
  readonly hyperlink?: string;
  readonly style?: string;
  readonly startUtf16: number;
  readonly endUtf16: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly position?: 'superscript' | 'subscript';
}

export interface ComposeMultiArticleBlockInput {
  readonly emphasis?: readonly NativeWordEmphasis[];
  readonly headerRows?: number;
  readonly merges?: ReadonlyArray<{row:number; column:number; width:number; height:number}>;
  readonly nested?: ReadonlyArray<{
    readonly row: number;
    readonly column: number;
    readonly anchorUtf16: number;
    readonly table: ComposeMultiArticleBlockInput;
  }>;
  readonly cellEmphasis?: ReadonlyArray<{
    readonly row: number;
    readonly column: number;
    readonly emphasis: readonly NativeWordEmphasis[];
  }>;
  readonly kind?: 'paragraph' | 'table';
  readonly text?: string;
  readonly styleRole?: 'heading' | 'kicker' | 'byline' | 'body' | 'spot' | 'poetry' | 'caption' | 'credit';
  readonly styleName?: string;
  readonly inlineRuns?: ReadonlyArray<{
    readonly text: string;
    readonly role?: string;
    readonly styleName?: string;
  }>;
  readonly rows?: ReadonlyArray<readonly string[]>;
  readonly textBoxes?: ReadonlyArray<{
    readonly emphasis?: readonly NativeWordEmphasis[];
    readonly anchorUtf16: number;
    readonly widthPt: number;
    readonly heightPt: number;
    readonly paragraphs: readonly string[];
    readonly decoration?: {
      readonly insetPt: readonly [number, number, number, number];
      readonly fillRgb: string;
      readonly strokeRgb: string;
      readonly strokeWidthPt: number;
    };
    readonly placement?: {
      readonly kind: 'column-leading-offset';
      readonly xPt: number;
      readonly yPt: number;
    };
  }>;
  readonly footnotes?: ReadonlyArray<{
    readonly startAt?: number;
    readonly kind?: 'endnote';
    readonly emphasis?: readonly NativeWordEmphasis[];
    readonly text: string;
    readonly anchorUtf16: number;
  }>;
}

export interface ComposeMultiArticleInput {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly allowUnsaved?: boolean;
  readonly preserveMatchingStoryFormatting?: boolean;
  readonly allowContinuationPages?: boolean;
  readonly maxContinuationPages?: number;
  readonly articles: ReadonlyArray<{
    readonly articleId: string;
    readonly targetStoryId: string;
    readonly targetStoryAnchor?: string;
    readonly requireExactParagraphStyles?: boolean;
    readonly paragraphStyleMap?: Readonly<Record<string, string>>;
    readonly characterStyleMap?: Readonly<Record<string, string>>;
    readonly blocks: readonly ComposeMultiArticleBlockInput[];
  }>;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly stepName?: string;
}

export async function verifyReopenedArticleStories(input: {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath: string };
  readonly articles: ComposeMultiArticleInput['articles'];
  readonly runner: AppleEventScriptRunner;
}): Promise<void> {
  const reply = await input.runner({
    runDir: input.runDir,
    stepName: 'verify-reopened-article-stories',
    params: {
      operation: 'verify-reopened-article-stories',
      expectedNativeDocumentId: input.targetDocument.nativeDocumentId,
      expectedPath: input.targetDocument.filePath,
      allowUnsaved: false,
      articles: input.articles,
    },
    timeoutMs: 60_000,
  });
  const result = z.object({
    ok: z.literal(true),
    operation: z.literal('verify-reopened-article-stories'),
    documentId: NativeIdSchema,
    verified: z.number().int().positive(),
  }).parse(reply.parsedResult);
  if (result.documentId !== String(input.targetDocument.nativeDocumentId) || result.verified !== input.articles.length) {
    throw new Error('NATIVE_REOPENED_ARTICLE_RECEIPT_MISMATCH');
  }
}

const ComposeMultiArticleReplySchema = z.object({
  ok: z.literal(true),
  operation: z.literal('compose-multi-article'),
  documentId: NativeIdSchema,
  storyChecks: z.array(NativeStoryTargetCheckSchema),
  composedArticles: z.array(z.object({
    articleId: z.string(),
    storyId: NativeIdSchema.nullable(),
    placedBlockCount: z.number().int().nonnegative(),
    paragraphCount: z.number().int().nonnegative(),
    characterCount: z.number().int().nonnegative(),
    overflows: z.boolean(),
  })),
  pageCount: z.number().int().nonnegative(),
  spreadCount: z.number().int().nonnegative(),
  createdPageCount: z.number().int().nonnegative(),
  createdFrameCount: z.number().int().nonnegative(),
  oversetStoryIds: z.array(NativeIdSchema),
});

export interface ComposeMultiArticleReceipt {
  readonly ok: true;
  readonly documentId: string;
  readonly storyChecks: readonly NativeStoryTargetCheck[];
  readonly pageCount: number;
  readonly spreadCount: number;
  readonly createdPageCount: number;
  readonly createdFrameCount: number;
  readonly oversetStoryIds: readonly string[];
}

export async function composeMultiArticle(input: ComposeMultiArticleInput): Promise<ComposeMultiArticleReceipt> {
  const dispatch = await input.runner({
    runDir: input.runDir,
    stepName: input.stepName ?? 'compose-multi-article',
    params: {
      operation: 'compose-multi-article',
      expectedNativeDocumentId: input.targetDocument.nativeDocumentId,
      ...(input.targetDocument.filePath !== undefined ? { expectedPath: input.targetDocument.filePath } : {}),
      allowUnsaved: input.allowUnsaved ?? true,
      allowContinuationPages: input.allowContinuationPages ?? true,
      ...(input.preserveMatchingStoryFormatting ? { preserveMatchingStoryFormatting: true } : {}),
      maxContinuationPages: input.maxContinuationPages ?? 8,
      articles: input.articles,
    },
    timeoutMs: input.timeoutMs ?? 60_000,
  });
  const parsed = ComposeMultiArticleReplySchema.parse(dispatch.parsedResult);
  if (parsed.documentId !== String(input.targetDocument.nativeDocumentId)) {
    throw new Error('COMPOSE_MULTI_ARTICLE_DOCUMENT_MISMATCH');
  }
  return {
    ok: true,
    documentId: parsed.documentId,
    storyChecks: parsed.storyChecks,
    pageCount: parsed.pageCount,
    spreadCount: parsed.spreadCount,
    createdPageCount: parsed.createdPageCount,
    createdFrameCount: parsed.createdFrameCount,
    oversetStoryIds: parsed.oversetStoryIds,
  };
}

// Match the R14 host's single undo scope. Splitting one issue across calls
// would leave earlier stories modified when a later fit fails.
export const MAX_NATIVE_FIT_TARGETS = 100;
const FitTargetsSchema = z.array(z.object({
  storyId: z.string().min(1).max(256).regex(/^\S+$/),
  position: z.number().int().nonnegative().optional(),
}).strict()).min(1).max(MAX_NATIVE_FIT_TARGETS);
const FitLimitsSchema = z.object({
  maxTrackingReduction: z.number().int().nonnegative().optional(),
  maxLeadingReductionPt: z.number().finite().nonnegative().optional(),
  maxFrameHeightIncreasePt: z.number().finite().nonnegative().optional(),
});

const AdjustStoryFitReplySchema = z.object({
  ok: z.literal(true),
  operation: z.literal('adjust-story-fit'),
  documentId: NativeIdSchema,
  rolledBack: z.boolean(),
  rollbackReason: z.string().optional(),
  adjustments: z.array(NativeReflowAdjustmentRecordSchema).max(MAX_NATIVE_FIT_TARGETS),
});

export async function adjustStoryFit(input: {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly targets: ReadonlyArray<{ readonly storyId: string; readonly position?: number }>;
  readonly maxTrackingReduction?: number;
  readonly maxLeadingReductionPt?: number;
  readonly maxFrameHeightIncreasePt?: number;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly stepName?: string;
}): Promise<{
  readonly documentId: string;
  readonly rolledBack: boolean;
  readonly rollbackReason?: string;
  readonly adjustments: readonly NativeReflowAdjustmentRecord[];
}> {
  const nativeDocumentId = Number(input.targetDocument.nativeDocumentId);
  if (!Number.isSafeInteger(nativeDocumentId) || nativeDocumentId < 1) throw new Error('ADJUST_STORY_FIT_DOCUMENT_ID_INVALID');
  const scope = FitTargetsSchema.safeParse(input.targets);
  if (!scope.success) throw new Error('ADJUST_STORY_FIT_SCOPE_INVALID');
  if (!FitLimitsSchema.safeParse(input).success) throw new Error('ADJUST_STORY_FIT_LIMIT_INVALID');
  const targets = scope.data;
  const positions = new Set(targets.map((target, index) => target.position ?? index + 1));
  if (new Set(targets.map(target => target.storyId)).size !== targets.length || positions.size !== targets.length) {
    throw new Error('ADJUST_STORY_FIT_SCOPE_INVALID');
  }
  const dispatch = await input.runner({
    runDir: input.runDir,
    stepName: input.stepName ?? 'adjust-story-fit',
    params: {
      operation: 'adjust-story-fit',
      expectedNativeDocumentId: nativeDocumentId,
      ...(input.targetDocument.filePath !== undefined ? { expectedPath: input.targetDocument.filePath } : {}),
      targets,
      ...(input.maxTrackingReduction !== undefined ? { maxTrackingReduction: input.maxTrackingReduction } : {}),
      ...(input.maxLeadingReductionPt !== undefined ? { maxLeadingReductionPt: input.maxLeadingReductionPt } : {}),
      ...(input.maxFrameHeightIncreasePt !== undefined ? { maxFrameHeightIncreasePt: input.maxFrameHeightIncreasePt } : {}),
    },
    timeoutMs: input.timeoutMs ?? 60_000,
  });
  const parsed = AdjustStoryFitReplySchema.parse(dispatch.parsedResult);
  if (parsed.documentId !== String(nativeDocumentId)) throw new Error('ADJUST_STORY_FIT_DOCUMENT_MISMATCH');
  if (parsed.adjustments.some(record => record.rolledBack !== parsed.rolledBack) ||
      (!parsed.rolledBack && parsed.adjustments.some(record => !positions.has(record.articlePosition) || record.oversetAfter))) {
    throw new Error('ADJUST_STORY_FIT_RESULT_MISMATCH');
  }
  return {
    documentId: parsed.documentId,
    rolledBack: parsed.rolledBack,
    ...(parsed.rollbackReason ? { rollbackReason: parsed.rollbackReason } : {}),
    adjustments: parsed.adjustments,
  };
}

export async function updateTocAndFolios(input: ReservedContentsInput & {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly allowUnsaved?: boolean;
  readonly maxIterations?: number;
  readonly tocStyleName?: string;
  readonly tocStoryId?: string;
  readonly articleStoryIds?: readonly string[];
  readonly expectedEntries?: ReadonlyArray<{ readonly label: string; readonly expectedPage?: string; readonly pageIndex?: number }>;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly stepName?: string;
}): Promise<{
  readonly documentId: string;
  readonly convergence: NativeTocAndFolioConvergence;
  readonly tocPageIndex?: number;
  readonly tocEntries: readonly string[];
  readonly pages: ReadonlyArray<{ readonly pageIndex: number; readonly pageNumber: number; readonly pageLabel: string; readonly itemCount: number }>;
}> {
  const reserved = reservedContentsParams(input);
  const dispatch = await input.runner({
    runDir: input.runDir,
    stepName: input.stepName ?? 'update-toc-and-folios',
    params: {
      operation: 'update-toc-and-folios',
      expectedNativeDocumentId: input.targetDocument.nativeDocumentId,
      ...(input.targetDocument.filePath !== undefined ? { expectedPath: input.targetDocument.filePath } : {}),
      allowUnsaved: input.allowUnsaved ?? true,
      maxIterations: input.maxIterations ?? 3,
      ...(input.tocStyleName ? { tocStyleName: input.tocStyleName } : {}),
      ...(input.tocStoryId ? { tocStoryId: input.tocStoryId } : {}),
      ...(input.articleStoryIds ? { articleStoryIds: input.articleStoryIds } : {}),
      ...(input.expectedEntries ? { expectedEntries: input.expectedEntries } : {}),
      ...reserved,
    },
    timeoutMs: input.timeoutMs ?? 45_000,
  });
  const parsed = UpdateTocReplySchema.parse(dispatch.parsedResult);
  if (parsed.documentId !== String(input.targetDocument.nativeDocumentId)) throw new Error('TOC_DOCUMENT_MISMATCH');
  verifyArticleStarts(reserved?.articleStoryIds ?? input.articleStoryIds ?? [], parsed);
  if (parsed.tocEntriesCount !== parsed.tocEntries.length) throw new Error('TOC_ENTRY_COUNT_MISMATCH');
  const expected = input.expectedEntries ?? [];
  const requiresContent = reserved || expected.some(entry => entry.expectedPage !== undefined || entry.pageIndex !== undefined);
  if (reserved) verifyReservedContents(reserved, parsed);
  else if (parsed.tocContentVerified && (!input.tocStoryId || !expected.length || expected.some(entry => !entry.expectedPage)
    || parsed.tocEntries.length !== expected.length || parsed.mismatchedFolios.length)) {
    throw new Error('TOC_CONTENT_EVIDENCE_MISMATCH');
  }
  return {
    documentId: parsed.documentId,
    convergence: {
      converged: parsed.converged && parsed.layoutConverged !== false && !parsed.mismatchedFolios.length
        && (!requiresContent || parsed.tocContentVerified === true),
      ...(parsed.layoutConverged !== undefined ? { layoutConverged: parsed.layoutConverged } : {}),
      ...(input.articleStoryIds && { articleStarts: parsed.articleStarts }),
      ...(parsed.tocContentVerified !== undefined ? { tocContentVerified: parsed.tocContentVerified } : {}),
      iterations: parsed.iterations,
      maxIterations: parsed.maxIterations,
      tocEntriesCount: parsed.tocEntriesCount,
      mismatchedFolios: parsed.mismatchedFolios,
      blankUnexpectedPages: parsed.blankUnexpectedPages,
    },
    ...(reserved && parsed.tocPageIndex !== undefined ? { tocPageIndex: parsed.tocPageIndex } : {}),
    tocEntries: parsed.tocEntries,
    pages: parsed.pages,
  };
}

const SelectiveRevisionReplySchema = z.object({
  ok: z.literal(true),
  operation: z.literal('apply-selective-story-revision'),
  documentId: NativeIdSchema,
  targetStoryId: NativeIdSchema,
  updatedParagraphIndices: z.array(z.number().int().nonnegative()),
  preservedParagraphCount: z.number().int().nonnegative(),
  paragraphCountAfter: z.number().int().nonnegative(),
  overflows: z.boolean(),
});

export async function applySelectiveStoryRevision(input: {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly allowUnsaved?: boolean;
  readonly targetStoryId: string;
  readonly expectedParagraphCount: number;
  readonly edits: ReadonlyArray<{
    readonly paragraphIndex: number;
    readonly expectedCurrentText: string;
    readonly replacementText: string;
    readonly styleName?: string;
  }>;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly stepName?: string;
}) {
  const dispatch = await input.runner({
    runDir: input.runDir,
    stepName: input.stepName ?? 'apply-selective-story-revision',
    params: {
      operation: 'apply-selective-story-revision',
      expectedNativeDocumentId: input.targetDocument.nativeDocumentId,
      ...(input.targetDocument.filePath !== undefined ? { expectedPath: input.targetDocument.filePath } : {}),
      allowUnsaved: input.allowUnsaved ?? true,
      targetStoryId: input.targetStoryId,
      expectedParagraphCount: input.expectedParagraphCount,
      edits: input.edits,
    },
    timeoutMs: input.timeoutMs ?? 30_000,
  });
  return SelectiveRevisionReplySchema.parse(dispatch.parsedResult);
}

export async function saveAndVerifyReopenInddDerivative(input: {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number; readonly filePath: string | null };
  readonly allowUnsavedTarget?: boolean;
  readonly destinationInddPath: string;
  readonly sourceFilesToProtect: readonly string[];
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
}): Promise<InddDerivativeReceipt> {
  return produceEditableInddDerivative({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    allowUnsavedTarget: input.allowUnsavedTarget,
    destinationInddPath: input.destinationInddPath,
    allowedFolder: input.runDir,
    sourceFilesToProtect: input.sourceFilesToProtect,
    runner: input.runner,
    verifyReopen: true,
    timeoutMs: input.timeoutMs,
  });
}
