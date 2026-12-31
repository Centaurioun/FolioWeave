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
  type DocxFidelityTableBlock,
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
  return (
    hasParagraphContent({
      text: block.text,
      revisionCount: block.revisions.length,
      hasMedia: block.media.length > 0,
      hasNoteReferences: block.noteReferences.length > 0,
      unsupportedConstructCount: block.unsupportedConstructs.length,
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

function assertStagedCapabilitiesUnimplemented(
  capabilities: CompositionCapabilityFlags,
  allowStructured = false,
): void {
  // Staged capabilities for tables, notes, media, and hyperlinks remain fail-closed
  // unless explicitly opted into by the verified overflow-safe-dna-v3 profile.
  if (capabilities.tables && !allowStructured) throw new CompositionRefusalError('COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:tables');
  if (capabilities.notes && !allowStructured) throw new CompositionRefusalError('COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:notes');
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

function hasIrNotesByKind(ir: DocxFidelityCompilationResult['ir'], kind: 'footnote' | 'endnote'): boolean {
  const count = kind === 'footnote' ? ir.accounting.footnoteCount : ir.accounting.endnoteCount;
  return (
    count > 0 ||
    ir.notes.references.some((r) => r.kind === kind) ||
    ir.notes.definitions.some((d) => d.kind === kind) ||
    ir.blocks.some((b) => b.kind === 'paragraph' && b.noteReferences.some((r) => r.kind === kind))
  );
}

function hasIrBlockedNotes(ir: DocxFidelityCompilationResult['ir'], allowStructured: boolean): boolean {
  if (hasIrNotesByKind(ir, 'footnote')) return true;
  return !allowStructured && hasIrNotesByKind(ir, 'endnote');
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
  allowStructured = false,
): boolean {
  if (ir.accounting.unsupportedBlocks > 0 || lossReport.overallDisposition === 'unsupported') return true;
  return ir.blocks.some(
    (b) =>
      b.classification === 'unsupported' ||
      (b.kind === 'paragraph' && b.fieldReferences.length > 0) ||
      (b.kind !== 'paragraph' && !(allowStructured && b.kind === 'table')),
  );
}

function assertIrCapabilitiesAndFidelity(
  ir: DocxFidelityCompilationResult['ir'],
  lossReport: DocxLossAccountingReport,
  articleId: string,
  allowStructured = false,
): void {
  const hasTables = ir.accounting.tableBlocks > 0 || ir.blocks.some((b) => b.kind === 'table');
  const guards: ReadonlyArray<[boolean, string]> = [
    [hasTables && !allowStructured, `COMPOSITION_CAPABILITY_DISABLED:tables:${articleId}`],
    [hasIrBlockedNotes(ir, allowStructured), `COMPOSITION_CAPABILITY_DISABLED:notes:${articleId}`],
    [hasIrMedia(ir), `COMPOSITION_CAPABILITY_DISABLED:media:${articleId}`],
    [hasIrHyperlinks(ir), `COMPOSITION_CAPABILITY_DISABLED:hyperlinks:${articleId}`],
    [hasIrRevisions(ir), `COMPOSITION_TRACKED_REVISIONS_UNSUPPORTED:${articleId}`],
    [hasIrUnsupportedContent(ir, lossReport, allowStructured), `COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`],
  ];
  const failed = guards.find(([blocked]) => blocked);
  if (failed) throw new CompositionRefusalError(failed[1]);
}

function assertLossFindingsAllowed(
  lossReport: DocxLossAccountingReport,
  articleId: string,
  hasReviewedTransfer: boolean,
  allowStructured = false,
): void {
  for (const finding of lossReport.findings) {
    if (finding.disposition === 'unsupported') {
      throw new CompositionRefusalError(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
    }
    if (finding.disposition !== 'review-required' || hasReviewedTransfer) continue;
    const isCharStyle =
      finding.construct.startsWith('character-style:') ||
      finding.construct.startsWith('character-style-not-representable-in-native-placement:');
    const isAllowedStructured =
      allowStructured &&
      (finding.construct.includes('table') || finding.construct.includes('endnote'));
    if (!isCharStyle && !isAllowedStructured) {
      throw new CompositionRefusalError(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
    }
  }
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
  const defaultKey = !ctx.hasPartialInlineFormatting
    ? resolveParagraphDefaultEmphasisKey(ctx.segment.paragraphFormatting)
    : null;
  if (defaultKey !== null) {
    return {
      text: run.text,
      characterStyleId: resolveRequestedEmphasisStyle(defaultKey, ctx, true),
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

type ResolvedRoleStyleMapping = RoleStyleMappingEntry & { paragraphStyleId: string };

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

function resolveEndnoteSegmentParagraph(
  segment: StructuredArticle['segments'][number],
  roleMapping: ResolvedRoleStyleMapping,
  endnoteDefsById: ReadonlyMap<string, DocxFidelityCompilationResult['ir']['notes']['definitions'][number]>,
  articleId: string,
): ComposeIdmlParagraph {
  const endnoteDef = segment.endnoteId ? endnoteDefsById.get(segment.endnoteId) : undefined;
  if (!endnoteDef || endnoteDef.text !== segment.text) {
    throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${articleId}`);
  }
  return {
    text: segment.text,
    paragraphStyleId: roleMapping.paragraphStyleId,
    ...(roleMapping.characterStyleId ? { characterStyleId: roleMapping.characterStyleId } : {}),
    endnote: { endnoteId: segment.endnoteId! },
  };
}

function resolveTableBlockParagraph(
  tableBlock: DocxFidelityTableBlock,
  segment: StructuredArticle['segments'][number],
  roleMapping: ResolvedRoleStyleMapping,
  articleId: string,
): ComposeIdmlParagraph {
  const canonicalTableText = tableBlock.table.rows
    .map((row) => row.cells.map((cell) => cell.text).join(' | '))
    .join('\n');
  if (canonicalTableText !== segment.text && tableBlock.text !== segment.text) {
    throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${articleId}`);
  }
  if (tableBlock.table.rows.length === 0) {
    throw new CompositionRefusalError(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
  }
  return {
    text: segment.text,
    paragraphStyleId: roleMapping.paragraphStyleId,
    ...(roleMapping.characterStyleId ? { characterStyleId: roleMapping.characterStyleId } : {}),
    table: {
      rows: tableBlock.table.rows.map((row) => ({
        cells: row.cells.map((cell) => ({
          text: cell.text,
          colSpan: cell.gridSpan,
          rowSpan: 1,
        })),
      })),
    },
  };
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

function createRoleFallbackResolver(articleId: string) {
  const fallbackEmphasisByRoleMapping = new Map<object, string>();
  return (roleMapping: RoleStyleMappingEntry, emphasisKey: string, role: string): string | undefined => {
    if (!roleMapping.characterStyleId) return undefined;
    const prev = fallbackEmphasisByRoleMapping.get(roleMapping);
    if (prev !== undefined && prev !== emphasisKey) {
      throw new CompositionRefusalError(`COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${articleId}:${role}`);
    }
    fallbackEmphasisByRoleMapping.set(roleMapping, emphasisKey);
    return roleMapping.characterStyleId;
  };
}

function assertSegmentMatchesRequestedBlock(
  segment: StructuredArticle['segments'][number],
  reqBlock: IssueCompositionRequest['articles'][number]['blocks'][number],
  index: number,
  articleId: string,
): void {
  if (
    reqBlock.orderIndex !== index ||
    reqBlock.sourceBlockId !== segment.sourceBlockId ||
    reqBlock.role !== segment.role ||
    reqBlock.preservationStatus !== segment.preservationStatus
  ) {
    throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${articleId}`);
  }
}

function resolveAllCompiledParagraphs(params: {
  projectedIrBlocks: readonly DocxFidelityBlock[];
  article: StructuredArticle;
  requested: IssueCompositionRequest['articles'][number];
  endnoteDefsById: ReadonlyMap<string, DocxFidelityCompilationResult['ir']['notes']['definitions'][number]>;
  resolvedCapabilities: CompositionCapabilityFlags;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
  allowStructured: boolean;
}): ComposeIdmlParagraph[] {
  const { projectedIrBlocks, article, requested, endnoteDefsById, resolvedCapabilities, emphasisStyleMappings, allowStructured } = params;
  const bodySegments = allowStructured
    ? article.segments.filter((segment) => segment.role !== 'endnote')
    : article.segments;
  if (projectedIrBlocks.length !== bodySegments.length || article.segments.length !== requested.blocks.length) {
    throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${requested.articleId}`);
  }

  const resolveRoleFallback = createRoleFallbackResolver(requested.articleId);
  const paragraphs: ComposeIdmlParagraph[] = [];
  let irBodyCursor = 0;

  for (let index = 0; index < article.segments.length; index++) {
    const segment = article.segments[index]!;
    assertSegmentMatchesRequestedBlock(segment, requested.blocks[index]!, index, requested.articleId);

    const rawRoleMapping = resolveIssueCompositionStyleMapping(requested.roleStyleMappings, segment);
    if (!rawRoleMapping?.paragraphStyleId) {
      throw new Error(`COMPOSITION_STYLE_MAPPING_MISSING:${requested.articleId}:${segment.role}`);
    }
    const roleMapping = rawRoleMapping as ResolvedRoleStyleMapping;

    if (allowStructured && segment.role === 'endnote' && segment.noteKind === 'endnote') {
      paragraphs.push(resolveEndnoteSegmentParagraph(segment, roleMapping, endnoteDefsById, requested.articleId));
      continue;
    }

    const rawIrBlock = projectedIrBlocks[irBodyCursor++];
    if (!rawIrBlock) {
      throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${requested.articleId}`);
    }

    if (allowStructured && rawIrBlock.kind === 'table') {
      paragraphs.push(resolveTableBlockParagraph(rawIrBlock as DocxFidelityTableBlock, segment, roleMapping, requested.articleId));
      continue;
    }

    if (rawIrBlock.text !== segment.text) {
      throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${requested.articleId}`);
    }

    paragraphs.push(
      buildResolvedParagraph({
        irBlock: rawIrBlock as DocxFidelityParagraphBlock,
        segment,
        roleMapping,
        paragraphStyleId: roleMapping.paragraphStyleId,
        requested,
        resolvedCapabilities,
        emphasisStyleMappings,
        resolveRoleFallback,
      }),
    );
  }

  return paragraphs;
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
  allowStructured: boolean;
}): Promise<WordTransfer | undefined> {
  const { compiled, article, sourceDocxBytes, requested, resolvedCapabilities, reviewedTransfer, allowStructured } = params;
  const { compilation, lossReport, lossReportDigest, coverage } = compiled;
  verifyRequestedDigestAndContract({ compiled, requested, resolvedCapabilities });
  assertIrCapabilitiesAndFidelity(compilation.ir, lossReport, requested.articleId, allowStructured);
  if (coverage.requiresReview && !allowStructured) {
    throw new CompositionRefusalError('WORD_EDITORIAL_REVIEW_REQUIRED:' + requested.articleId);
  }
  if (!reviewedTransfer) {
    assertLossFindingsAllowed(lossReport, requested.articleId, false, allowStructured);
    return undefined;
  }
  const transfer = await reviewWordTransfer(
    article, sourceDocxBytes, compilation, lossReportDigest, reviewedTransfer.spacerStyleId,
  );
  if (transfer.reviewDigest !== reviewedTransfer.reviewDigest) {
    throw new CompositionRefusalError('WORD_TEMPLATE_DECISION_CHANGED');
  }
  assertLossFindingsAllowed(lossReport, requested.articleId, true, allowStructured);
  return transfer;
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
  /** Internal opt-in enabled exclusively by overflow-safe-dna-v3 profile. */
  allowStructuredTablesAndEndnotes?: boolean;
}): Promise<ValidatedCompiledArticle> {
  const { article, sourceDocxBytes, requested } = input;
  const allowStructured = Boolean(input.allowStructuredTablesAndEndnotes);
  const resolvedCapabilities = CompositionCapabilityFlagsSchema.parse(
    input.capabilities ?? DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  );
  assertStagedCapabilitiesUnimplemented(resolvedCapabilities, allowStructured);

  const emphasisStyleMappings = requested.emphasisStyleMappings ?? requested.compiledManuscript?.emphasisStyleMappings;
  const compiled = await compileArticleForComposition({
    article, sourceDocxBytes, capabilities: resolvedCapabilities, emphasisStyleMappings,
  });
  const transfer = await verifyPreResolutionGuards({
    compiled, article, sourceDocxBytes, requested, resolvedCapabilities, reviewedTransfer: input.reviewedTransfer, allowStructured,
  });

  const { ir } = compiled.compilation;
  const projectedIrBlocks = transfer ? ir.blocks.filter((b) => b.text.length > 0) : ir.blocks.filter(hasCompiledBlockContent);
  const endnoteDefsById = new Map(
    ir.notes.definitions.filter((def) => def.kind === 'endnote').map((def) => [def.id, def]),
  );
  const rawParagraphs = resolveAllCompiledParagraphs({
    projectedIrBlocks, article, requested, endnoteDefsById, resolvedCapabilities, emphasisStyleMappings, allowStructured,
  });
  const finalParagraphs = transfer?.blankPositions.length
    ? restoreBlankSpacerParagraphs(ir.blocks, rawParagraphs, transfer)
    : rawParagraphs;

  const reconciliationParagraphs = allowStructured
    ? (transfer ? rawParagraphs : finalParagraphs).filter((p) => !p.endnote)
    : (transfer ? rawParagraphs : finalParagraphs);
  const outputReconciliation = reconcileDocxCompilation({
    sourceSha256: article.sourceSha256,
    article,
    compilation: compiled.compilation,
    coverage: compiled.coverage,
    compiledParagraphs: reconciliationParagraphs,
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
  };
}
