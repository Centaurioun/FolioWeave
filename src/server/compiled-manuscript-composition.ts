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
  prepareCharacterRunMapping,
  type DocxFidelityBlock,
  type DocxFidelityCompilationResult,
  type DocxFidelityParagraphBlock,
  type DocxFidelityRun,
  type DocxFidelityTableBlock,
  type DocxLossAccountingReport,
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

function resolveEmphasisKey(formatting: DocxFidelityRun['formatting']): keyof Omit<CompositionEmphasisStyleMappings, 'characterStyles'> | null {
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
    const empty=compilation.ir.blocks.every(b=>b.kind==='paragraph' && b.text==='' && !b.runs.length);
    throw new CompositionRefusalError(empty ? 'EMPTY_MANUSCRIPT' : 'WORD_EDITORIAL_REVIEW_REQUIRED');
  }
  const blocks: CompiledManuscriptBlock[] = projectedIrBlocks.map((block, index) => {
    const segment = article.segments[index];
    const role = segment?.role ?? (block.kind === 'table' ? 'table' : block.kind === 'unsupported' ? 'unsupported' : 'body');
    const sourceBlockId = segment?.sourceBlockId ?? block.id;
    return {
      sourceBlockId,
      orderIndex: index,
      kind: block.kind,
      role,
      text: block.text,
      codePointCount: Array.from(block.text).length,
      classification: block.classification,
      runs: block.kind === 'paragraph' ? block.runs : [],
      unsupportedConstructs: [...block.unsupportedConstructs],
    };
  });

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
  return { compilation, contract, lossReport, lossReportDigest, coverage };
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

function assertAttachedContractParity(
  attached: CompiledManuscriptCompositionContract,
  requested: IssueCompositionRequest['articles'][number],
  resolvedCapabilities: CompositionCapabilityFlags,
  contract: CompiledManuscriptCompositionContract,
  ir: DocxFidelityCompilationResult['ir'],
  lossReportDigest: string,
): void {
  if (
    attached.articleId !== requested.articleId ||
    attached.docxFileId !== requested.docxFileId ||
    attached.docxSha256.toLowerCase() !== requested.docxSha256.toLowerCase() ||
    attached.irMetadata.lossReportDigest.toLowerCase() !== lossReportDigest ||
    attached.irMetadata.representationSha256 !== ir.fingerprints.representationSha256 ||
    attached.irMetadata.sourceBytesSha256 !== ir.fingerprints.sourceBytesSha256 ||
    attached.irMetadata.sourceTextSha256 !== ir.fingerprints.sourceTextSha256 ||
    JSON.stringify(attached.capabilities) !== JSON.stringify(resolvedCapabilities) ||
    JSON.stringify(attached.blocks) !== JSON.stringify(contract.blocks)
  ) {
    throw new CompositionRefusalError(`COMPOSITION_COMPILED_CONTRACT_MISMATCH:${requested.articleId}`);
  }
}

function assertIrCapabilitiesAndFidelity(
  ir: DocxFidelityCompilationResult['ir'],
  lossReport: DocxLossAccountingReport,
  articleId: string,
  allowStructured = false,
): void {
  const hasTables = ir.accounting.tableBlocks > 0 || ir.blocks.some((b) => b.kind === 'table');
  if (hasTables && !allowStructured) {
    throw new CompositionRefusalError(`COMPOSITION_CAPABILITY_DISABLED:tables:${articleId}`);
  }
  const hasFootnotes =
    ir.accounting.footnoteCount > 0 ||
    ir.notes.references.some((r) => r.kind === 'footnote') ||
    ir.notes.definitions.some((d) => d.kind === 'footnote') ||
    ir.blocks.some((b) => b.kind === 'paragraph' && b.noteReferences.some((r) => r.kind === 'footnote'));
  const hasEndnotes =
    ir.accounting.endnoteCount > 0 ||
    ir.notes.references.some((r) => r.kind === 'endnote') ||
    ir.notes.definitions.some((d) => d.kind === 'endnote') ||
    ir.blocks.some((b) => b.kind === 'paragraph' && b.noteReferences.some((r) => r.kind === 'endnote'));
  if (hasFootnotes || (hasEndnotes && !allowStructured)) {
    throw new CompositionRefusalError(`COMPOSITION_CAPABILITY_DISABLED:notes:${articleId}`);
  }
  if (
    ir.accounting.mediaAssetCount > 0 ||
    ir.mediaLibrary.assets.length > 0 ||
    ir.blocks.some((b) => b.kind === 'paragraph' && b.media.length > 0)
  ) {
    throw new CompositionRefusalError(`COMPOSITION_CAPABILITY_DISABLED:media:${articleId}`);
  }
  if (
    ir.blocks.some(
      (b) =>
        b.kind === 'paragraph' &&
        (b.hyperlinks.length > 0 || b.fieldReferences.some((f) => f.kind === 'hyperlink')),
    )
  ) {
    throw new CompositionRefusalError(`COMPOSITION_CAPABILITY_DISABLED:hyperlinks:${articleId}`);
  }
  if (
    ir.blocks.some(
      (b) =>
        b.kind === 'paragraph' &&
        (b.revisions.length > 0 || b.runs.some((r) => r.revision !== null && r.revision !== undefined)),
    )
  ) {
    throw new CompositionRefusalError(`COMPOSITION_TRACKED_REVISIONS_UNSUPPORTED:${articleId}`);
  }
  if (
    ir.accounting.unsupportedBlocks > 0 ||
    lossReport.overallDisposition === 'unsupported' ||
    ir.blocks.some(
      (b) =>
        b.classification === 'unsupported' ||
        (b.kind === 'paragraph' && b.fieldReferences.length > 0) ||
        (b.kind !== 'paragraph' && !(allowStructured && b.kind === 'table')),
    )
  ) {
    throw new CompositionRefusalError(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
  }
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
    if (finding.disposition === 'review-required') {
      // The independent Word grammar above checked every finding and the full source text.
      if (hasReviewedTransfer) continue;
      if (
        finding.construct.startsWith('character-style:') ||
        finding.construct.startsWith('character-style-not-representable-in-native-placement:')
      ) {
        continue;
      }
      if (
        allowStructured &&
        (finding.construct.includes('table') || finding.construct.includes('endnote'))
      ) {
        continue;
      }
      throw new CompositionRefusalError(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
    }
  }
}

function resolveCompiledRun(
  run: DocxFidelityRun,
  ctx: {
    articleId: string;
    segment: StructuredArticle['segments'][number];
    roleMapping: RoleStyleMappingEntry;
    emphasisStyleMappings?: CompositionEmphasisStyleMappings;
    hasPartialInlineFormatting: boolean;
    resolveRoleFallback: (roleMapping: RoleStyleMappingEntry, emphasisKey: string, role: string) => string | undefined;
  },
): ComposeIdmlCharacterRun {
  const { articleId, segment, roleMapping, emphasisStyleMappings, hasPartialInlineFormatting, resolveRoleFallback } = ctx;
  if (run.formatting.characterStyle !== null) {
    const mapped = emphasisStyleMappings?.characterStyles?.[run.formatting.characterStyle];
    if (!mapped) {
      throw new CompositionRefusalError(
        `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${articleId}:${segment.role}`,
      );
    }
    const emphasisKey = resolveEmphasisKey(run.formatting);
    if (emphasisKey !== null) {
      const emphasisMapped = emphasisStyleMappings?.[emphasisKey];
      if (!emphasisMapped || emphasisMapped !== mapped) {
        throw new CompositionRefusalError(
          `COMPOSITION_CHARACTER_STYLE_COMPOSITION_MAPPING_REQUIRED:${articleId}:${segment.role}`,
        );
      }
    }
    return { text: run.text, characterStyleId: mapped };
  }

  const emphasisKey = resolveEmphasisKey(run.formatting);
  if (emphasisKey !== null) {
    const mapped = emphasisStyleMappings?.[emphasisKey];
    if (mapped) {
      return { text: run.text, characterStyleId: mapped };
    }
    if (!hasPartialInlineFormatting) {
      const fallback = resolveRoleFallback(roleMapping, emphasisKey, segment.role);
      if (fallback) {
        return { text: run.text, characterStyleId: fallback };
      }
    }
    throw new CompositionRefusalError(
      `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${articleId}:${segment.role}`,
    );
  }

  // Plain run: check paragraph-level default bold/italic if uniform
  const paragraphDefaultKey = !hasPartialInlineFormatting
    ? resolveParagraphDefaultEmphasisKey(segment.paragraphFormatting)
    : null;
  if (paragraphDefaultKey !== null) {
    const mapped =
      emphasisStyleMappings?.[paragraphDefaultKey] ??
      resolveRoleFallback(roleMapping, paragraphDefaultKey, segment.role);
    if (!mapped) {
      throw new CompositionRefusalError(
        `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${articleId}:${segment.role}`,
      );
    }
    return { text: run.text, characterStyleId: mapped };
  }

  // Plain runs inherit the paragraph style cleanly; never apply roleMapping.characterStyleId
  // to an unemphasized block just because a sibling block in the same (role, sourceStyleName)
  // group carries direct whole-paragraph emphasis.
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

async function assertCompiledArticlePrerequisites(input: {
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
  requested: IssueCompositionRequest['articles'][number];
  resolvedCapabilities: CompositionCapabilityFlags;
  compiled: CompiledArticleArtifact;
  reviewedTransfer?: WordTransfer;
  allowStructured: boolean;
}): Promise<WordTransfer | undefined> {
  const { article, sourceDocxBytes, requested, resolvedCapabilities, compiled, allowStructured } = input;
  const { compilation, contract, lossReport, lossReportDigest } = compiled;
  const { ir } = compilation;

  if (!requested.lossReportDigest) {
    throw new CompositionRefusalError(`COMPOSITION_LOSS_REPORT_DIGEST_REQUIRED:${requested.articleId}`);
  }
  if (requested.lossReportDigest.toLowerCase() !== lossReportDigest) {
    throw new CompositionRefusalError(`COMPOSITION_LOSS_REPORT_DIGEST_MISMATCH:${requested.articleId}`);
  }

  if (requested.compiledManuscript) {
    assertAttachedContractParity(
      requested.compiledManuscript,
      requested,
      resolvedCapabilities,
      contract,
      ir,
      lossReportDigest,
    );
  }

  assertIrCapabilitiesAndFidelity(ir, lossReport, requested.articleId, allowStructured);
  if (compiled.coverage.requiresReview && !allowStructured) {
    throw new CompositionRefusalError('WORD_EDITORIAL_REVIEW_REQUIRED:' + requested.articleId);
  }
  const transfer = input.reviewedTransfer
    ? await reviewWordTransfer(article, sourceDocxBytes, compilation, lossReportDigest, input.reviewedTransfer.spacerStyleId)
    : undefined;
  if (transfer && transfer.reviewDigest !== input.reviewedTransfer?.reviewDigest) {
    throw new CompositionRefusalError('WORD_TEMPLATE_DECISION_CHANGED');
  }
  assertLossFindingsAllowed(lossReport, requested.articleId, Boolean(transfer), allowStructured);
  return transfer;
}

type ResolvedRoleStyleMapping = RoleStyleMappingEntry & { paragraphStyleId: string };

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

function resolveParagraphBlock(
  irBlock: DocxFidelityParagraphBlock,
  segment: StructuredArticle['segments'][number],
  roleMapping: ResolvedRoleStyleMapping,
  ctx: {
    articleId: string;
    resolvedCapabilities: CompositionCapabilityFlags;
    emphasisStyleMappings?: CompositionEmphasisStyleMappings;
    resolveRoleFallback: (roleMapping: RoleStyleMappingEntry, emphasisKey: string, role: string) => string | undefined;
  },
): ComposeIdmlParagraph {
  if (irBlock.runs.length > 0 || irBlock.text.length === 0) {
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

  const distinctSignatures = new Set(irBlock.runs.map(runFormattingSignature));
  const hasPartialInlineFormatting = distinctSignatures.size > 1;
  if (hasPartialInlineFormatting && !ctx.resolvedCapabilities.inlineRuns) {
    throw new CompositionRefusalError(`COMPOSITION_CAPABILITY_DISABLED:inlineRuns:${ctx.articleId}`);
  }

  const resolvedRuns = irBlock.runs.map((run) =>
    resolveCompiledRun(run, {
      articleId: ctx.articleId,
      segment,
      roleMapping,
      emphasisStyleMappings: ctx.emphasisStyleMappings,
      hasPartialInlineFormatting,
      resolveRoleFallback: ctx.resolveRoleFallback,
    }),
  );

  if (resolvedRuns.length > 0) {
    const uniqueRunStyles = new Set(resolvedRuns.map((run) => run.characterStyleId ?? ''));
    const uniformStyle = uniqueRunStyles.size === 1 ? resolvedRuns[0]!.characterStyleId : undefined;
    return {
      text: irBlock.text,
      paragraphStyleId: roleMapping.paragraphStyleId,
      ...(uniformStyle ? { characterStyleId: uniformStyle } : {}),
      characterRuns: resolvedRuns,
    };
  }

  const paragraphDefaultKey = resolveParagraphDefaultEmphasisKey(segment.paragraphFormatting);
  const emptyParagraphCharStyle =
    paragraphDefaultKey !== null
      ? (ctx.emphasisStyleMappings?.[paragraphDefaultKey] ??
        ctx.resolveRoleFallback(roleMapping, paragraphDefaultKey, segment.role))
      : undefined;
  return {
    text: irBlock.text,
    paragraphStyleId: roleMapping.paragraphStyleId,
    ...(emptyParagraphCharStyle ? { characterStyleId: emptyParagraphCharStyle } : {}),
  };
}

function createRoleFallbackResolver(articleId: string) {
  const fallbackEmphasisByRoleMapping = new Map<object, string>();
  return (roleMapping: RoleStyleMappingEntry, emphasisKey: string, role: string): string | undefined => {
    if (!roleMapping.characterStyleId) {
      return undefined;
    }
    const previousEmphasis = fallbackEmphasisByRoleMapping.get(roleMapping);
    if (previousEmphasis !== undefined && previousEmphasis !== emphasisKey) {
      throw new CompositionRefusalError(
        `COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${articleId}:${role}`,
      );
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

function resolveCompiledArticleParagraphs(input: {
  article: StructuredArticle;
  requested: IssueCompositionRequest['articles'][number];
  projectedIrBlocks: readonly DocxFidelityBlock[];
  endnoteDefsById: ReadonlyMap<string, DocxFidelityCompilationResult['ir']['notes']['definitions'][number]>;
  resolvedCapabilities: CompositionCapabilityFlags;
  emphasisStyleMappings?: CompositionEmphasisStyleMappings;
  allowStructured: boolean;
}): ComposeIdmlParagraph[] {
  const { article, requested, projectedIrBlocks, endnoteDefsById, resolvedCapabilities, emphasisStyleMappings, allowStructured } = input;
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
      resolveParagraphBlock(rawIrBlock as DocxFidelityParagraphBlock, segment, roleMapping, {
        articleId: requested.articleId,
        resolvedCapabilities,
        emphasisStyleMappings,
        resolveRoleFallback,
      }),
    );
  }

  return paragraphs;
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
    article,
    sourceDocxBytes,
    capabilities: resolvedCapabilities,
    emphasisStyleMappings,
  });
  const transfer = await assertCompiledArticlePrerequisites({
    article,
    sourceDocxBytes,
    requested,
    resolvedCapabilities,
    compiled,
    reviewedTransfer: input.reviewedTransfer,
    allowStructured,
  });

  const { ir } = compiled.compilation;
  const projectedIrBlocks = transfer
    ? ir.blocks.filter((block) => block.text.length > 0)
    : ir.blocks.filter(hasCompiledBlockContent);
  const bodySegments = allowStructured
    ? article.segments.filter((segment) => segment.role !== 'endnote')
    : article.segments;
  if (projectedIrBlocks.length !== bodySegments.length || article.segments.length !== requested.blocks.length) {
    throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${requested.articleId}`);
  }

  const endnoteDefsById = new Map(
    ir.notes.definitions.filter((def) => def.kind === 'endnote').map((def) => [def.id, def]),
  );
  const resolvedParagraphs = resolveCompiledArticleParagraphs({
    article,
    requested,
    projectedIrBlocks,
    endnoteDefsById,
    resolvedCapabilities,
    emphasisStyleMappings,
    allowStructured,
  });
  const paragraphs = transfer?.blankPositions.length
    ? restoreBlankSpacerParagraphs(ir.blocks, resolvedParagraphs, transfer)
    : resolvedParagraphs;

  return {
    ...compiled,
    articleId: requested.articleId,
    targetStoryId: requested.targetStoryId,
    capabilities: resolvedCapabilities,
    paragraphs,
  };
}
