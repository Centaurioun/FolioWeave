import { editorialCoverage } from '../../packages/docx-core/src/editorial-coverage.ts';
import { reviewWordTransfer, type WordTransfer } from './word-template-transfer.ts';
import crypto from 'node:crypto';
import {
  canonicalizeIssueCompositionProposal,
  CompiledManuscriptCompositionContractSchema,
  CompositionCapabilityFlagsSchema,
  DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  resolveIssueCompositionStyleMapping,
  SCHEMA_VERSION,
  type CompiledManuscriptBlock,
  type CompiledManuscriptCompositionContract,
  type CompositionCapabilityFlags,
  type CompositionEmphasisStyleMappings,
  type IssueCompositionRequest,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  compileDocxFidelity,
  hasParagraphContent,
  isMetadataOnlySpacerBlock,
  prepareCharacterRunMapping,
  reconcileDocxCompilation,
  type DocxFidelityBlock,
  type DocxFidelityCompilationResult,
  type DocxFidelityParagraphBlock,
  type DocxFidelityRun,
  type DocxLossAccountingReport,
  type ManuscriptReconciliationReport,
} from '../../packages/docx-core/src/index.ts';
import type {
  ComposeIdmlCharacterRun,
  ComposeIdmlParagraph,
} from '../../packages/idml-core/src/composer/index.ts';

export class CompositionRefusalError extends Error {
  readonly refusalCode: string;
  constructor(refusalCode: string) {
    super(refusalCode);
    this.name = 'CompositionRefusalError';
    this.refusalCode = refusalCode;
  }
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Deterministic SHA-256 digest of a canonical DocxLossAccountingReport. */
export function computeDocxLossReportDigest(lossReport: DocxLossAccountingReport): string {
  return sha256Hex(canonicalizeIssueCompositionProposal(lossReport));
}

/**
 * Explicit composition-layer allowlist of non-blocking Word presentation
 * properties that IDML paragraph/character styles intentionally override.
 *
 * Raw `DocxContentLedger` and `DocxLossAccountingReport` remain strictly
 * exhaustive (their `overallDisposition` and `DocxNativePlacementPlan.placementEligibility`
 * remain `review-required` for standard Word files); this policy applies ONLY at
 * the server IDML composition gate and records every permitted construct as a
 * deterministic provenance warning.
 */
export const NON_BLOCKING_WORD_PRESENTATION_CONSTRUCTS: ReadonlySet<string> = new Set([
  'paragraph-property:w:spacing',
  'paragraph-property:w:jc',
  'paragraph-property:w:ind',
  'paragraph-property:w:keepNext',
  'paragraph-property:w:keepLines',
  'paragraph-property:w:widowControl',
  'paragraph-property:w:pageBreakBefore',
  'paragraph-property:w:contextualSpacing',
  'paragraph-property:w:bidi',
  'paragraph-property:w:tabs',
  'paragraph-property:w:rPr',
  'run-property:w:lang',
  'run-property:w:rFonts',
  'run-property:w:sz',
  'run-property:w:szCs',
  'run-property:w:color',
  'run-property:w:kern',
  'run-property:w:noProof',
  'run-property:w:rtl',
  'run-property:w:cs',
  'run-property:w:spacing',
  'run-property:w:w',
  'run-property:w:position',
]);

export interface CompositionNonBlockingMetadataWarning {
  code: 'COMPOSITION_WORD_PRESENTATION_OVERRIDDEN';
  articleId: string;
  construct: string;
  count: number;
  sourcePaths: string[];
  message: string;
}

export function hasBlockingParagraphRPrFlags(
  article: Pick<StructuredArticle, 'segments'>,
  sourcePath?: string,
  segmentBySourcePath?: ReadonlyMap<string, StructuredArticle['segments'][number]>,
): boolean {
  if (sourcePath && segmentBySourcePath) {
    const matched = segmentBySourcePath.get(sourcePath);
    if (matched) {
      return (matched.unsupportedFormattingFlags?.length ?? 0) > 0;
    }
  }
  return article.segments.some((segment) => (segment.unsupportedFormattingFlags?.length ?? 0) > 0);
}

export function isPermittedNonBlockingWordProperty(
  construct: string,
  disposition: 'review-required' | 'unsupported',
  context: {
    article: Pick<StructuredArticle, 'segments'>;
    sourcePath?: string;
    segmentBySourcePath?: ReadonlyMap<string, StructuredArticle['segments'][number]>;
  },
): boolean {
  if (disposition !== 'review-required') {
    return false;
  }
  if (!NON_BLOCKING_WORD_PRESENTATION_CONSTRUCTS.has(construct)) {
    return false;
  }
  if (construct === 'paragraph-property:w:rPr') {
    return !hasBlockingParagraphRPrFlags(context.article, context.sourcePath, context.segmentBySourcePath);
  }
  return true;
}

export interface CompiledArticleArtifact {
  coverage: Awaited<ReturnType<typeof editorialCoverage>>;
  compilation: DocxFidelityCompilationResult;
  contract: CompiledManuscriptCompositionContract;
  lossReport: DocxLossAccountingReport;
  lossReportDigest: string;
  reconciliation: ManuscriptReconciliationReport;
}

export interface ValidatedCompiledArticle extends CompiledArticleArtifact {
  articleId: string;
  targetStoryId: string;
  capabilities: CompositionCapabilityFlags;
  paragraphs: ComposeIdmlParagraph[];
  metadataWarnings: CompositionNonBlockingMetadataWarning[];
  warnings: string[];
}

function runFormattingSignature(run: DocxFidelityRun): string {
  return `${run.formatting.bold ? 1 : 0}:${run.formatting.italic ? 1 : 0}:${run.formatting.underline ? 1 : 0}:${run.formatting.characterStyle ?? ''}`;
}

function resolveEmphasisKey(
  formatting: DocxFidelityRun['formatting'],
): keyof Omit<CompositionEmphasisStyleMappings, 'characterStyles'> | null {
  const { bold, italic, underline } = formatting;
  if (bold && italic && underline) return 'boldItalicUnderline';
  if (bold && italic) return 'boldItalic';
  if (bold && underline) return 'boldUnderline';
  if (italic && underline) return 'italicUnderline';
  if (bold) return 'bold';
  if (italic) return 'italic';
  if (underline) return 'underline';
  return null;
}

export function hasCompiledBlockContent(block: DocxFidelityBlock): boolean {
  if (block.kind !== 'paragraph') {
    return true;
  }
  if (isMetadataOnlySpacerBlock(block)) {
    return false;
  }
  const blockingUnsupportedCount = block.unsupportedConstructs.filter(
    (construct) => !NON_BLOCKING_WORD_PRESENTATION_CONSTRUCTS.has(construct),
  ).length;
  return (
    hasParagraphContent({
      text: block.text,
      revisionCount: block.revisions.length,
      hasMedia: block.media.length > 0,
      hasNoteReferences: block.noteReferences.length > 0,
      unsupportedConstructCount: blockingUnsupportedCount,
    }) ||
    block.hyperlinks.length > 0 ||
    block.fieldReferences.length > 0
  );
}

function buildContractBlocks(
  article: StructuredArticle,
  compilation: DocxFidelityCompilationResult,
  projectedIrBlocks: readonly DocxFidelityBlock[],
): CompiledManuscriptBlock[] {
  const bodySegments = article.segments.filter((s) => s.role !== 'footnote' && s.role !== 'endnote');
  const noteSegments = article.segments.filter(
    (s): s is StructuredArticle['segments'][number] & { role: 'footnote' | 'endnote' } =>
      s.role === 'footnote' || s.role === 'endnote',
  );
  const noteDefsByKey = new Map(
    compilation.ir.notes.definitions.map((d) => [`${d.kind}:${d.id}`, d] as const),
  );
  let bodySegmentCursor = 0;

  const blocks: CompiledManuscriptBlock[] = projectedIrBlocks.map((block, index) => {
    const isBodyDoc = block.sourcePart === 'word/document.xml';
    const segment = isBodyDoc ? bodySegments[bodySegmentCursor++] : undefined;
    const fallbackRole = !isBodyDoc
      ? 'unsupported'
      : block.kind === 'table'
        ? 'table'
        : block.kind === 'unsupported'
          ? 'unsupported'
          : 'body';
    const role = segment?.role ?? fallbackRole;
    const sourceBlockId = segment?.sourceBlockId ?? block.id;
    return {
      sourceBlockId,
      orderIndex: index,
      kind: block.kind,
      role,
      text: block.text,
      codePointCount: Array.from(block.text).length,
      classification: block.classification,
      runs:
        block.kind === 'paragraph'
          ? block.runs.map(({ formattingHints: _hints, ...contractRun }) => contractRun)
          : [],
      unsupportedConstructs: [...block.unsupportedConstructs],
    };
  });

  for (const noteSeg of noteSegments) {
    const noteId = noteSeg.footnoteId ?? noteSeg.endnoteId ?? '';
    const noteDef = noteId ? noteDefsByKey.get(`${noteSeg.role}:${noteId}`) : undefined;
    const text = noteDef?.text ?? noteSeg.text;
    blocks.push({
      sourceBlockId: noteSeg.sourceBlockId,
      orderIndex: blocks.length,
      kind: noteSeg.preservationStatus === 'unsupported' ? 'unsupported' : 'paragraph',
      role: noteSeg.role,
      text,
      codePointCount: Array.from(text).length,
      classification: noteSeg.preservationStatus === 'unsupported' ? 'unsupported' : 'review-required',
      runs: [],
      unsupportedConstructs: [...noteSeg.unsupportedFormattingFlags],
    });
  }
  return blocks;
}

/**
 * Compile a DOCX manuscript buffer into the authoritative versioned
 * CompiledManuscriptCompositionContract and canonical DocxLossAccountingReport digest.
 */
export async function compileArticleForComposition(input: {
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
  capabilities?: CompositionCapabilityFlags;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
}): Promise<CompiledArticleArtifact> {
  const { article, sourceDocxBytes, emphasisStyleMappings } = input;
  const resolvedCapabilities = CompositionCapabilityFlagsSchema.parse(
    input.capabilities ?? DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  );
  const compilation = await compileDocxFidelity(sourceDocxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: 'composition-source.docx',
  });
  const lossReport = compilation.lossReport;
  const lossReportDigest = computeDocxLossReportDigest(lossReport);

  const projectedIrBlocks = compilation.ir.blocks.filter(hasCompiledBlockContent);
  if (!projectedIrBlocks.length) {
    if (compilation.ir.fingerprints.sourceBytesSha256 !== article.sourceSha256) {
      throw new CompositionRefusalError('SOURCE_BYTES_CHANGED');
    }
    const empty = compilation.ir.blocks.every((b) => b.kind === 'paragraph' && b.text === '' && !b.runs.length);
    throw new CompositionRefusalError(empty ? 'EMPTY_MANUSCRIPT' : 'WORD_EDITORIAL_REVIEW_REQUIRED');
  }
  const blocks = buildContractBlocks(article, compilation, projectedIrBlocks);

  const contract = CompiledManuscriptCompositionContractSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    format: 'folioweave-compiled-manuscript-composition-contract',
    articleId: article.articleId,
    docxFileId: article.sourceFileId,
    docxSha256: article.sourceSha256,
    irMetadata: {
      irSchemaVersion: compilation.ir.schemaVersion,
      irFormat: compilation.ir.format,
      sourceBytesSha256: compilation.ir.fingerprints.sourceBytesSha256,
      sourceTextSha256: compilation.ir.fingerprints.sourceTextSha256,
      representationSha256: compilation.ir.fingerprints.representationSha256,
      lossReportDigest,
      lossReportDisposition: lossReport.overallDisposition,
    },
    blocks,
    ...(emphasisStyleMappings ? { emphasisStyleMappings } : {}),
    capabilities: resolvedCapabilities,
  });

  const coverage = await editorialCoverage(sourceDocxBytes, compilation.ir.blocks);
  if (coverage.sourceSha256 !== article.sourceSha256 || coverage.sourceSha256 !== compilation.ir.fingerprints.sourceBytesSha256) {
    throw new CompositionRefusalError('SOURCE_BYTES_CHANGED');
  }
  const reconciliation = reconcileDocxCompilation({
    sourceSha256: article.sourceSha256,
    article,
    compilation,
    coverage,
  });
  return { compilation, contract, lossReport, lossReportDigest, coverage, reconciliation };
}

type RoleStyleMappingEntry = IssueCompositionRequest['articles'][number]['roleStyleMappings'][number];
type ParagraphDefaultEmphasisKey = 'boldItalic' | 'bold' | 'italic';

function resolveParagraphDefaultEmphasisKey(
  paragraphFormatting: StructuredArticle['segments'][number]['paragraphFormatting'],
): ParagraphDefaultEmphasisKey | null {
  const pBold = Boolean(paragraphFormatting?.hasParagraphDefaultBold);
  const pItalic = Boolean(paragraphFormatting?.hasParagraphDefaultItalic);
  if (pBold && pItalic) return 'boldItalic';
  if (pBold) return 'bold';
  if (pItalic) return 'italic';
  return null;
}

function assertStagedCapabilitiesUnimplemented(capabilities: CompositionCapabilityFlags): void {
  if (capabilities.tables) throw new CompositionRefusalError('COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:tables');
  if (capabilities.notes) throw new CompositionRefusalError('COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:notes');
  if (capabilities.media) throw new CompositionRefusalError('COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:media');
  if (capabilities.hyperlinks) throw new CompositionRefusalError('COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:hyperlinks');
}

function assertAttachedContractParity(params: {
  attached: CompiledManuscriptCompositionContract;
  requested: IssueCompositionRequest['articles'][number];
  resolvedCapabilities: CompositionCapabilityFlags;
  contract: CompiledManuscriptCompositionContract;
  ir: DocxFidelityCompilationResult['ir'];
  lossReportDigest: string;
}): void {
  const { attached, requested, resolvedCapabilities, contract, ir, lossReportDigest } = params;
  const pairs: ReadonlyArray<[unknown, unknown]> = [
    [attached.articleId, requested.articleId],
    [attached.docxFileId, requested.docxFileId],
    [attached.docxSha256.toLowerCase(), requested.docxSha256.toLowerCase()],
    [attached.irMetadata.lossReportDigest.toLowerCase(), lossReportDigest],
    [attached.irMetadata.representationSha256, ir.fingerprints.representationSha256],
    [attached.irMetadata.sourceBytesSha256, ir.fingerprints.sourceBytesSha256],
    [attached.irMetadata.sourceTextSha256, ir.fingerprints.sourceTextSha256],
    [JSON.stringify(attached.capabilities), JSON.stringify(resolvedCapabilities)],
    [JSON.stringify(attached.blocks), JSON.stringify(contract.blocks)],
  ];
  if (pairs.some(([left, right]) => left !== right)) {
    throw new CompositionRefusalError(`COMPOSITION_COMPILED_CONTRACT_MISMATCH:${requested.articleId}`);
  }
}

function hasIrNotes(ir: DocxFidelityCompilationResult['ir']): boolean {
  return (
    ir.accounting.footnoteCount > 0 ||
    ir.accounting.endnoteCount > 0 ||
    ir.notes.references.length > 0 ||
    ir.notes.definitions.length > 0 ||
    ir.blocks.some((b) => b.kind === 'paragraph' && b.noteReferences.length > 0)
  );
}

function hasIrMedia(ir: DocxFidelityCompilationResult['ir']): boolean {
  return (
    ir.accounting.mediaAssetCount > 0 ||
    ir.mediaLibrary.assets.length > 0 ||
    ir.blocks.some((b) => b.kind === 'paragraph' && b.media.length > 0)
  );
}

function hasIrHyperlinks(ir: DocxFidelityCompilationResult['ir']): boolean {
  return ir.blocks.some(
    (b) => b.kind === 'paragraph' && (b.hyperlinks.length > 0 || b.fieldReferences.some((f) => f.kind === 'hyperlink')),
  );
}

function hasIrRevisions(ir: DocxFidelityCompilationResult['ir']): boolean {
  return ir.blocks.some(
    (b) => b.kind === 'paragraph' && (b.revisions.length > 0 || b.runs.some((r) => r.revision != null)),
  );
}

function hasIrUnsupportedContent(
  ir: DocxFidelityCompilationResult['ir'],
  lossReport: DocxLossAccountingReport,
): boolean {
  if (ir.accounting.unsupportedBlocks > 0 || lossReport.overallDisposition === 'unsupported') return true;
  return ir.blocks.some((b) => b.kind !== 'paragraph' || b.classification === 'unsupported' || b.fieldReferences.length > 0);
}

function assertIrCapabilitiesAndFidelity(
  ir: DocxFidelityCompilationResult['ir'],
  lossReport: DocxLossAccountingReport,
  articleId: string,
): void {
  const guards: ReadonlyArray<[boolean, string]> = [
    [ir.accounting.tableBlocks > 0 || ir.blocks.some((b) => b.kind === 'table'), `COMPOSITION_CAPABILITY_DISABLED:tables:${articleId}`],
    [hasIrNotes(ir), `COMPOSITION_CAPABILITY_DISABLED:notes:${articleId}`],
    [hasIrMedia(ir), `COMPOSITION_CAPABILITY_DISABLED:media:${articleId}`],
    [hasIrHyperlinks(ir), `COMPOSITION_CAPABILITY_DISABLED:hyperlinks:${articleId}`],
    [hasIrRevisions(ir), `COMPOSITION_TRACKED_REVISIONS_UNSUPPORTED:${articleId}`],
    [hasIrUnsupportedContent(ir, lossReport), `COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`],
  ];
  const failed = guards.find(([blocked]) => blocked);
  if (failed) throw new CompositionRefusalError(failed[1]);
}

function assertLossFindingsAllowed(
  lossReport: DocxLossAccountingReport,
  articleId: string,
  hasReviewedTransfer: boolean,
  context: {
    article: Pick<StructuredArticle, 'segments'>;
    segmentBySourcePath: ReadonlyMap<string, StructuredArticle['segments'][number]>;
  },
): CompositionNonBlockingMetadataWarning[] {
  const permittedWordConstructPaths = new Map<string, Set<string>>();
  for (const finding of lossReport.findings) {
    if (finding.disposition === 'unsupported') {
      throw new CompositionRefusalError(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
    }
    if (finding.disposition !== 'review-required' || hasReviewedTransfer) continue;
    if (
      finding.construct.startsWith('character-style:') ||
      finding.construct.startsWith('character-style-not-representable-in-native-placement:')
    ) {
      continue;
    }
    if (
      isPermittedNonBlockingWordProperty(finding.construct, finding.disposition, {
        article: context.article,
        sourcePath: finding.sourcePath,
        segmentBySourcePath: context.segmentBySourcePath,
      })
    ) {
      let paths = permittedWordConstructPaths.get(finding.construct);
      if (!paths) {
        paths = new Set<string>();
        permittedWordConstructPaths.set(finding.construct, paths);
      }
      paths.add(finding.sourcePath);
      continue;
    }
    throw new CompositionRefusalError(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
  }
  return [...permittedWordConstructPaths.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([construct, paths]) => {
      const sourcePaths = [...paths].sort((left, right) => left.localeCompare(right));
      const count = sourcePaths.length;
      return {
        code: 'COMPOSITION_WORD_PRESENTATION_OVERRIDDEN',
        articleId,
        construct,
        count,
        sourcePaths,
        message: `COMPOSITION_WORD_PRESENTATION_OVERRIDDEN:${articleId}:${construct} (IDML styles overrode non-blocking Word presentation property ${construct} in ${count} location${count === 1 ? '' : 's'})`,
      };
    });
}

interface ResolveRunContext {
  articleId: string;
  segment: StructuredArticle['segments'][number];
  roleMapping: RoleStyleMappingEntry;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
  hasPartialInlineFormatting: boolean;
  resolveRoleFallback: (roleMapping: RoleStyleMappingEntry, emphasisKey: string, role: string) => string | undefined;
}

function resolveNamedCharacterStyleRun(run: DocxFidelityRun, ctx: ResolveRunContext): ComposeIdmlCharacterRun {
  const { articleId, segment, emphasisStyleMappings } = ctx;
  const charStyle = run.formatting.characterStyle!;
  const mapped = emphasisStyleMappings?.characterStyles?.[charStyle];
  if (!mapped) throw new CompositionRefusalError(`COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${articleId}:${segment.role}`);
  const emphasisKey = resolveEmphasisKey(run.formatting);
  if (emphasisKey !== null) {
    const emphasisMapped = emphasisStyleMappings?.[emphasisKey];
    if (!emphasisMapped || emphasisMapped !== mapped) {
      throw new CompositionRefusalError(`COMPOSITION_CHARACTER_STYLE_COMPOSITION_MAPPING_REQUIRED:${articleId}:${segment.role}`);
    }
  }
  return { text: run.text, characterStyleId: mapped };
}

function resolveRequestedEmphasisStyle(
  key: string,
  ctx: Pick<ResolveRunContext, 'articleId' | 'segment' | 'roleMapping' | 'emphasisStyleMappings' | 'resolveRoleFallback'>,
  allowRoleFallback: boolean,
): string {
  const mapped = ctx.emphasisStyleMappings?.[key as keyof Omit<CompositionEmphasisStyleMappings, 'characterStyles'>] ??
    (allowRoleFallback ? ctx.resolveRoleFallback(ctx.roleMapping, key, ctx.segment.role) : undefined);
  if (!mapped) {
    throw new CompositionRefusalError(`COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${ctx.articleId}:${ctx.segment.role}`);
  }
  return mapped;
}

function resolveCompiledRun(run: DocxFidelityRun, ctx: ResolveRunContext): ComposeIdmlCharacterRun {
  if (run.formatting.characterStyle !== null) return resolveNamedCharacterStyleRun(run, ctx);
  const emphasisKey = resolveEmphasisKey(run.formatting);
  if (emphasisKey !== null) {
    return {
      text: run.text,
      characterStyleId: resolveRequestedEmphasisStyle(emphasisKey, ctx, !ctx.hasPartialInlineFormatting),
    };
  }
  // Plain run: inherit paragraph-level default bold/italic (including inside mixed-run paragraphs)
  const defaultKey = resolveParagraphDefaultEmphasisKey(ctx.segment.paragraphFormatting);
  if (defaultKey !== null) {
    return {
      text: run.text,
      characterStyleId: resolveRequestedEmphasisStyle(defaultKey, ctx, !ctx.hasPartialInlineFormatting),
    };
  }
  return { text: run.text };
}

function restoreBlankSpacerParagraphs(
  irBlocks: readonly DocxFidelityBlock[],
  paragraphs: readonly ComposeIdmlParagraph[],
  transfer: WordTransfer,
): ComposeIdmlParagraph[] {
  const restored: ComposeIdmlParagraph[] = [];
  let next = 0;
  for (const block of irBlocks) {
    if (block.text.length) {
      const output = paragraphs[next++];
      if (!output || output.text !== block.text) throw new CompositionRefusalError('WORD_TRANSFER_TEXT_CHANGED');
      restored.push(output);
    } else {
      if (!transfer.spacerStyleId) throw new CompositionRefusalError('WORD_SPACER_STYLE_REQUIRED');
      restored.push({ text: '', paragraphStyleId: transfer.spacerStyleId });
    }
  }
  if (next !== paragraphs.length) throw new CompositionRefusalError('WORD_TRANSFER_COUNT_CHANGED');
  return restored;
}

function verifyBlockRunContiguity(irBlock: DocxFidelityParagraphBlock): void {
  if (irBlock.runs.length === 0 && irBlock.text.length !== 0) return;
  prepareCharacterRunMapping({
    id: irBlock.id,
    text: irBlock.text,
    runs: irBlock.runs.map((run) => ({
      id: run.id,
      sourceOrder: run.sourceOrder,
      text: run.text,
      startUtf16: run.startUtf16,
      endUtf16: run.endUtf16,
      startCodePoint: run.startCodePoint,
      endCodePoint: run.endCodePoint,
      formatting: { ...run.formatting },
      hyperlinkTarget: null,
      revision: null,
    })),
  });
}

function resolveEmptyParagraphStyle(params: {
  segment: StructuredArticle['segments'][number];
  roleMapping: RoleStyleMappingEntry;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
  resolveRoleFallback: ResolveRunContext['resolveRoleFallback'];
}): string | undefined {
  const { segment, roleMapping, emphasisStyleMappings, resolveRoleFallback } = params;
  const key = resolveParagraphDefaultEmphasisKey(segment.paragraphFormatting);
  if (key === null) return undefined;
  return emphasisStyleMappings?.[key] ?? resolveRoleFallback(roleMapping, key, segment.role);
}

function buildResolvedParagraph(params: {
  irBlock: DocxFidelityParagraphBlock;
  segment: StructuredArticle['segments'][number];
  roleMapping: RoleStyleMappingEntry;
  paragraphStyleId: string;
  requested: IssueCompositionRequest['articles'][number];
  resolvedCapabilities: CompositionCapabilityFlags;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
  resolveRoleFallback: ResolveRunContext['resolveRoleFallback'];
}): ComposeIdmlParagraph {
  const { irBlock, segment, roleMapping, paragraphStyleId, requested, resolvedCapabilities, emphasisStyleMappings, resolveRoleFallback } = params;
  verifyBlockRunContiguity(irBlock);
  const hasPartialInlineFormatting = new Set(irBlock.runs.map(runFormattingSignature)).size > 1;
  if (hasPartialInlineFormatting && !resolvedCapabilities.inlineRuns) {
    throw new CompositionRefusalError(`COMPOSITION_CAPABILITY_DISABLED:inlineRuns:${requested.articleId}`);
  }
  const resolvedRuns = irBlock.runs.map((run) =>
    resolveCompiledRun(run, {
      articleId: requested.articleId, segment, roleMapping, emphasisStyleMappings,
      hasPartialInlineFormatting, resolveRoleFallback,
    }),
  );
  if (resolvedRuns.length > 0) {
    const uniqueRunStyles = new Set(resolvedRuns.map((run) => run.characterStyleId ?? ''));
    const uniformStyle = uniqueRunStyles.size === 1 ? resolvedRuns[0]!.characterStyleId : undefined;
    return {
      text: irBlock.text,
      paragraphStyleId,
      ...(uniformStyle ? { characterStyleId: uniformStyle } : {}),
      characterRuns: resolvedRuns,
    };
  }
  const emptyCharStyle = resolveEmptyParagraphStyle({ segment, roleMapping, emphasisStyleMappings, resolveRoleFallback });
  return {
    text: irBlock.text,
    paragraphStyleId,
    ...(emptyCharStyle ? { characterStyleId: emptyCharStyle } : {}),
  };
}

function assertRequestedBlockMatchesSegment(params: {
  index: number;
  articleId: string;
  irBlock: DocxFidelityParagraphBlock;
  segment: StructuredArticle['segments'][number];
  reqBlock: IssueCompositionRequest['articles'][number]['blocks'][number];
}): void {
  const { index, articleId, irBlock, segment, reqBlock } = params;
  const matches =
    reqBlock.orderIndex === index &&
    reqBlock.sourceBlockId === segment.sourceBlockId &&
    reqBlock.role === segment.role &&
    reqBlock.preservationStatus === segment.preservationStatus &&
    irBlock.text === segment.text;
  if (!matches) throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${articleId}`);
}

function resolveAllCompiledParagraphs(params: {
  projectedIrBlocks: readonly DocxFidelityBlock[];
  article: StructuredArticle;
  requested: IssueCompositionRequest['articles'][number];
  resolvedCapabilities: CompositionCapabilityFlags;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
}): ComposeIdmlParagraph[] {
  const { projectedIrBlocks, article, requested, resolvedCapabilities, emphasisStyleMappings } = params;
  if (projectedIrBlocks.length !== article.segments.length || projectedIrBlocks.length !== requested.blocks.length) {
    throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${requested.articleId}`);
  }

  const fallbackEmphasisByRoleMapping = new Map<object, string>();
  const resolveRoleFallback = (roleMapping: RoleStyleMappingEntry, emphasisKey: string, role: string): string | undefined => {
    if (!roleMapping.characterStyleId) return undefined;
    const prev = fallbackEmphasisByRoleMapping.get(roleMapping);
    if (prev !== undefined && prev !== emphasisKey) {
      throw new CompositionRefusalError(`COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${requested.articleId}:${role}`);
    }
    fallbackEmphasisByRoleMapping.set(roleMapping, emphasisKey);
    return roleMapping.characterStyleId;
  };

  return projectedIrBlocks.map((rawBlock, index) => {
    const irBlock = rawBlock as DocxFidelityParagraphBlock;
    const segment = article.segments[index]!;
    assertRequestedBlockMatchesSegment({
      index,
      articleId: requested.articleId,
      irBlock,
      segment,
      reqBlock: requested.blocks[index]!,
    });
    const roleMapping = resolveIssueCompositionStyleMapping(requested.roleStyleMappings, segment);
    const paragraphStyleId = roleMapping?.paragraphStyleId;
    if (!roleMapping || !paragraphStyleId) {
      throw new Error(`COMPOSITION_STYLE_MAPPING_MISSING:${requested.articleId}:${segment.role}`);
    }
    return buildResolvedParagraph({
      irBlock, segment, roleMapping, paragraphStyleId, requested, resolvedCapabilities, emphasisStyleMappings, resolveRoleFallback,
    });
  });
}

function verifyRequestedDigestAndContract(params: {
  compiled: CompiledArticleArtifact;
  requested: IssueCompositionRequest['articles'][number];
  resolvedCapabilities: CompositionCapabilityFlags;
}): void {
  const { compiled, requested, resolvedCapabilities } = params;
  const { compilation, contract, lossReportDigest } = compiled;
  if (!requested.lossReportDigest) {
    throw new CompositionRefusalError(`COMPOSITION_LOSS_REPORT_DIGEST_REQUIRED:${requested.articleId}`);
  }
  if (requested.lossReportDigest.toLowerCase() !== lossReportDigest) {
    throw new CompositionRefusalError(`COMPOSITION_LOSS_REPORT_DIGEST_MISMATCH:${requested.articleId}`);
  }
  if (requested.compiledManuscript) {
    assertAttachedContractParity({
      attached: requested.compiledManuscript,
      requested,
      resolvedCapabilities,
      contract,
      ir: compilation.ir,
      lossReportDigest,
    });
  }
}

async function verifyPreResolutionGuards(params: {
  compiled: CompiledArticleArtifact;
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
  requested: IssueCompositionRequest['articles'][number];
  resolvedCapabilities: CompositionCapabilityFlags;
  reviewedTransfer?: WordTransfer;
}): Promise<{
  transfer: WordTransfer | undefined;
  projectedIrBlocks: DocxFidelityBlock[];
  metadataWarnings: CompositionNonBlockingMetadataWarning[];
  warnings: string[];
}> {
  const { compiled, article, sourceDocxBytes, requested, resolvedCapabilities, reviewedTransfer } = params;
  const { compilation, lossReport, lossReportDigest, coverage } = compiled;
  verifyRequestedDigestAndContract({ compiled, requested, resolvedCapabilities });
  assertIrCapabilitiesAndFidelity(compilation.ir, lossReport, requested.articleId);
  if (coverage.requiresReview) throw new CompositionRefusalError('WORD_EDITORIAL_REVIEW_REQUIRED:' + requested.articleId);
  const transfer = reviewedTransfer
    ? await reviewWordTransfer(article, sourceDocxBytes, compilation, lossReportDigest, reviewedTransfer.spacerStyleId)
    : undefined;
  if (transfer && transfer.reviewDigest !== reviewedTransfer?.reviewDigest) {
    throw new CompositionRefusalError('WORD_TEMPLATE_DECISION_CHANGED');
  }
  const projectedIrBlocks = transfer
    ? compilation.ir.blocks.filter((b) => b.text.length > 0)
    : compilation.ir.blocks.filter(hasCompiledBlockContent);
  const segmentBySourcePath = new Map<string, StructuredArticle['segments'][number]>();
  if (projectedIrBlocks.length === article.segments.length) {
    for (let index = 0; index < projectedIrBlocks.length; index++) {
      segmentBySourcePath.set(projectedIrBlocks[index]!.sourcePath, article.segments[index]!);
    }
  }
  const metadataWarnings = assertLossFindingsAllowed(lossReport, requested.articleId, Boolean(transfer), {
    article,
    segmentBySourcePath,
  });
  const warnings = metadataWarnings.map((warning) => warning.message);
  return { transfer, projectedIrBlocks, metadataWarnings, warnings };
}

/**
 * Compile, verify loss-accounting sign-off digest, enforce staged capability flags,
 * and resolve ordered per-run IDML paragraphs for a requested composition article.
 */
export async function validateAndResolveCompiledArticle(input: {
  reviewedTransfer?: WordTransfer;
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
  requested: IssueCompositionRequest['articles'][number];
  capabilities?: CompositionCapabilityFlags;
}): Promise<ValidatedCompiledArticle> {
  const { article, sourceDocxBytes, requested } = input;
  const resolvedCapabilities = CompositionCapabilityFlagsSchema.parse(
    input.capabilities ?? DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  );
  assertStagedCapabilitiesUnimplemented(resolvedCapabilities);

  const emphasisStyleMappings = requested.emphasisStyleMappings ?? requested.compiledManuscript?.emphasisStyleMappings;
  const compiled = await compileArticleForComposition({
    article, sourceDocxBytes, capabilities: resolvedCapabilities, emphasisStyleMappings,
  });
  const { transfer, projectedIrBlocks, metadataWarnings, warnings } = await verifyPreResolutionGuards({
    compiled, article, sourceDocxBytes, requested, resolvedCapabilities, reviewedTransfer: input.reviewedTransfer,
  });

  const { ir } = compiled.compilation;
  const rawParagraphs = resolveAllCompiledParagraphs({
    projectedIrBlocks, article, requested, resolvedCapabilities, emphasisStyleMappings,
  });
  const finalParagraphs = transfer?.blankPositions.length
    ? restoreBlankSpacerParagraphs(ir.blocks, rawParagraphs, transfer)
    : rawParagraphs;

  const outputReconciliation = reconcileDocxCompilation({
    sourceSha256: article.sourceSha256,
    article,
    compilation: compiled.compilation,
    coverage: compiled.coverage,
    compiledParagraphs: transfer ? rawParagraphs : finalParagraphs,
  });
  if (outputReconciliation.unexplainedBlockCount > 0) {
    throw new CompositionRefusalError(`COMPOSITION_UNEXPLAINED_SOURCE_CONTENT:${requested.articleId}`);
  }

  return {
    ...compiled,
    reconciliation: outputReconciliation,
    articleId: requested.articleId,
    targetStoryId: requested.targetStoryId,
    capabilities: resolvedCapabilities,
    paragraphs: finalParagraphs,
    metadataWarnings,
    warnings,
  };
}
