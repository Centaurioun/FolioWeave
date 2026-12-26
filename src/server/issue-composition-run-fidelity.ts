import {
  resolveIssueCompositionStyleMapping,
  type IssueCompositionEmphasisStyleMappings,
  type IssueCompositionRequest,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  compileDocxFidelity,
  hasParagraphContent,
  prepareCharacterRunMapping,
  type DocxFidelityCompilationResult,
  type DocxFidelityParagraphBlock,
  type DocxFidelityRunFormatting,
} from '../../packages/docx-core/src/index.ts';

export type EmphasisStyleKey = keyof IssueCompositionEmphasisStyleMappings;

export interface MappedCompositionCharacterRun {
  text: string;
  characterStyleId?: string;
}

export interface MappedCompositionParagraph {
  sourceBlockId: string;
  orderIndex: number;
  role: StructuredArticle['segments'][number]['role'];
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  characterRuns?: MappedCompositionCharacterRun[];
}

export interface CompiledArticleRunMapping {
  compilation: DocxFidelityCompilationResult;
  paragraphs: MappedCompositionParagraph[];
}

type EmphasisClassification =
  | { kind: 'plain' }
  | { kind: 'mapped'; key: EmphasisStyleKey }
  | { kind: 'unsupported-combination'; label: string };

function classifyRunEmphasis(formatting: DocxFidelityRunFormatting): EmphasisClassification {
  const { bold, italic, underline } = formatting;
  if (!bold && !italic && !underline) return { kind: 'plain' };
  if (bold && !italic && !underline) return { kind: 'mapped', key: 'bold' };
  if (!bold && italic && !underline) return { kind: 'mapped', key: 'italic' };
  if (!bold && !italic && underline) return { kind: 'mapped', key: 'underline' };
  if (bold && italic && !underline) return { kind: 'mapped', key: 'boldItalic' };
  const parts: string[] = [];
  if (bold) parts.push('bold');
  if (italic) parts.push('italic');
  if (underline) parts.push('underline');
  return { kind: 'unsupported-combination', label: parts.join('+') };
}

function coalesceRuns(runs: MappedCompositionCharacterRun[]): MappedCompositionCharacterRun[] {
  const coalesced: MappedCompositionCharacterRun[] = [];
  for (const run of runs) {
    const previous = coalesced[coalesced.length - 1];
    if (previous && previous.characterStyleId === run.characterStyleId) {
      previous.text += run.text;
    } else {
      coalesced.push(
        run.characterStyleId !== undefined
          ? { text: run.text, characterStyleId: run.characterStyleId }
          : { text: run.text },
      );
    }
  }
  return coalesced;
}

function assertSupportedCompiledDocument(
  articleId: string,
  compilation: DocxFidelityCompilationResult,
): DocxFidelityParagraphBlock[] {
  const { ir } = compilation;
  if (
    ir.accounting.tableBlocks > 0 ||
    ir.accounting.unsupportedBlocks > 0 ||
    ir.accounting.footnoteCount > 0 ||
    ir.accounting.endnoteCount > 0 ||
    ir.accounting.mediaAssetCount > 0 ||
    ir.accounting.fieldReferenceCount > 0 ||
    ir.notes.references.length > 0 ||
    ir.notes.definitions.length > 0 ||
    ir.notes.unlinkedNotes.length > 0 ||
    ir.mediaLibrary.assets.length > 0 ||
    ir.mediaLibrary.accounting.occurrences > 0
  ) {
    throw new Error(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
  }

  const paragraphs: DocxFidelityParagraphBlock[] = [];
  for (const block of ir.blocks) {
    if (block.kind !== 'paragraph') {
      throw new Error(`COMPOSITION_DOCX_FORMAT_OR_REVISION_UNSUPPORTED:${articleId}:${block.id}`);
    }
    if (
      block.classification !== 'supported-text' ||
      block.unsupportedConstructs.length > 0 ||
      block.hyperlinks.length > 0 ||
      block.fieldReferences.length > 0 ||
      block.noteReferences.length > 0 ||
      block.media.length > 0 ||
      block.revisions.length > 0
    ) {
      throw new Error(`COMPOSITION_DOCX_FORMAT_OR_REVISION_UNSUPPORTED:${articleId}:${block.id}`);
    }
    for (const run of block.runs) {
      if (run.formatting.characterStyle !== null || run.revision) {
        throw new Error(`COMPOSITION_DOCX_FORMAT_OR_REVISION_UNSUPPORTED:${articleId}:${block.id}`);
      }
    }
    if (
      !hasParagraphContent({
        text: block.text,
        revisionCount: block.revisions.length,
        hasMedia: block.media.length > 0,
        hasNoteReferences: block.noteReferences.length > 0,
        unsupportedConstructCount: block.unsupportedConstructs.length,
      })
    ) {
      continue;
    }
    paragraphs.push(block);
  }
  return paragraphs;
}

export async function compileAndMapArticleParagraphRuns(input: {
  requested: IssueCompositionRequest['articles'][number];
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
  validCharacterStyleIds?: ReadonlySet<string>;
}): Promise<CompiledArticleRunMapping> {
  const { requested, article, sourceDocxBytes, validCharacterStyleIds } = input;
  const articleId = requested.articleId;

  // Validate all operator-supplied character style IDs against the target IDML document up front.
  if (validCharacterStyleIds) {
    if (requested.emphasisStyleMappings) {
      for (const [key, styleId] of Object.entries(requested.emphasisStyleMappings)) {
        if (styleId !== undefined && !validCharacterStyleIds.has(styleId)) {
          throw new Error(`COMPOSITION_CHARACTER_STYLE_INVALID:${articleId}:emphasis:${key}:${styleId}`);
        }
      }
    }
    for (const roleMapping of requested.roleStyleMappings) {
      if (roleMapping.characterStyleId !== undefined && !validCharacterStyleIds.has(roleMapping.characterStyleId)) {
        throw new Error(`COMPOSITION_CHARACTER_STYLE_INVALID:${articleId}:role:${roleMapping.role}:${roleMapping.characterStyleId}`);
      }
    }
  }

  // Compile immutable source DOCX bytes through the hardened DOCX Fidelity Compiler.
  const compilation = await compileDocxFidelity(Buffer.from(sourceDocxBytes), {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: `${article.articleId}.docx`,
  });

  const compiledBlocks = assertSupportedCompiledDocument(articleId, compilation);
  if (compiledBlocks.length !== article.segments.length || compiledBlocks.length !== requested.blocks.length) {
    throw new Error(`COMPOSITION_DOCX_FIDELITY_UNSUPPORTED:${articleId}`);
  }

  // Pre-compute role-level emphasis signatures to detect per-role emphasis variation.
  const roleEmphasisSignatures = new Map<string, Set<string>>();
  for (let index = 0; index < article.segments.length; index++) {
    const segment = article.segments[index]!;
    const formatting = segment.inlineFormatting;
    const paragraphFormatting = segment.paragraphFormatting;
    if (
      formatting.hasLinks ||
      formatting.hasFootnoteRefs ||
      segment.revisions.length > 0 ||
      segment.tableMetadata ||
      segment.role === 'table' ||
      segment.role === 'unsupported' ||
      segment.preservationStatus !== 'preserved' ||
      segment.unsupportedFormattingFlags.length > 0 ||
      (segment.referencedFootnoteIds ?? []).length > 0 ||
      segment.footnoteId
    ) {
      throw new Error(`COMPOSITION_DOCX_FORMAT_OR_REVISION_UNSUPPORTED:${articleId}:${segment.sourceBlockId}`);
    }
    const roleMapping = resolveIssueCompositionStyleMapping(requested.roleStyleMappings, segment);
    if (!roleMapping?.paragraphStyleId) {
      throw new Error(`COMPOSITION_STYLE_MAPPING_MISSING:${articleId}:${segment.role}`);
    }
    const formattingKey = roleMapping.sourceStyleName
      ? `${roleMapping.role}\u0000${roleMapping.sourceStyleName}`
      : roleMapping.role;
    const signature = JSON.stringify({
      bold: formatting.hasBold || Boolean(paragraphFormatting?.hasParagraphDefaultBold),
      italic: formatting.hasItalic || Boolean(paragraphFormatting?.hasParagraphDefaultItalic),
      underline: formatting.hasUnderline,
    });
    const set = roleEmphasisSignatures.get(formattingKey) ?? new Set<string>();
    set.add(signature);
    roleEmphasisSignatures.set(formattingKey, set);
  }

  const emphasisMap = requested.emphasisStyleMappings;
  const paragraphs: MappedCompositionParagraph[] = [];

  let previousSourceOrder = -1;
  for (let index = 0; index < compiledBlocks.length; index++) {
    const irBlock = compiledBlocks[index]!;
    const segment = article.segments[index]!;
    if (irBlock.sourceOrder <= previousSourceOrder || irBlock.text !== segment.text) {
      throw new Error(`COMPOSITION_BLOCK_LEDGER_MISMATCH:${articleId}`);
    }
    previousSourceOrder = irBlock.sourceOrder;

    // Explicitly verify contiguous UTF-16 and Unicode code-point run coverage.
    const verifiedRunMap = prepareCharacterRunMapping({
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
        revision: null,
        hyperlinkTarget: null,
      })),
    });

    const roleMapping = resolveIssueCompositionStyleMapping(requested.roleStyleMappings, segment);
    if (!roleMapping?.paragraphStyleId) {
      throw new Error(`COMPOSITION_STYLE_MAPPING_MISSING:${articleId}:${segment.role}`);
    }
    const formattingKey = roleMapping.sourceStyleName
      ? `${roleMapping.role}\u0000${roleMapping.sourceStyleName}`
      : roleMapping.role;

    const hasPerRoleVariation = (roleEmphasisSignatures.get(formattingKey)?.size ?? 0) > 1;
    const isPartial = segment.inlineFormatting.isPartialRunFormatting;
    const allowLegacyUniformRoleCharacterStyle = !isPartial && !hasPerRoleVariation;

    const resolvedRuns: MappedCompositionCharacterRun[] = verifiedRunMap.runs.map((run) => {
      if (run.formatting.characterStyle !== null) {
        throw new Error(`COMPOSITION_DOCX_FORMAT_OR_REVISION_UNSUPPORTED:${articleId}:${segment.sourceBlockId}`);
      }
      const emphasis = classifyRunEmphasis(run.formatting);
      if (emphasis.kind === 'plain') {
        return roleMapping.characterStyleId !== undefined
          ? { text: run.text, characterStyleId: roleMapping.characterStyleId }
          : { text: run.text };
      }
      if (emphasis.kind === 'unsupported-combination') {
        throw new Error(
          `COMPOSITION_EMPHASIS_STYLE_MAPPING_REQUIRED:${articleId}:${segment.sourceBlockId}:${emphasis.label}`,
        );
      }
      const mappedEmphasisStyle = emphasisMap?.[emphasis.key];
      if (mappedEmphasisStyle !== undefined) {
        return { text: run.text, characterStyleId: mappedEmphasisStyle };
      }
      if (allowLegacyUniformRoleCharacterStyle && roleMapping.characterStyleId !== undefined) {
        return { text: run.text, characterStyleId: roleMapping.characterStyleId };
      }
      if (isPartial || hasPerRoleVariation || emphasisMap !== undefined) {
        throw new Error(
          `COMPOSITION_EMPHASIS_STYLE_MAPPING_REQUIRED:${articleId}:${segment.sourceBlockId}:${emphasis.key}`,
        );
      }
      throw new Error(`COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${articleId}:${segment.role}`);
    });

    const coalesced = coalesceRuns(resolvedRuns);
    const matchesSingleRoleStyle =
      coalesced.length === 1 && coalesced[0]!.characterStyleId === roleMapping.characterStyleId;

    paragraphs.push({
      sourceBlockId: segment.sourceBlockId,
      orderIndex: index,
      role: segment.role,
      text: irBlock.text,
      paragraphStyleId: roleMapping.paragraphStyleId,
      ...(roleMapping.characterStyleId !== undefined ? { characterStyleId: roleMapping.characterStyleId } : {}),
      ...(!matchesSingleRoleStyle ? { characterRuns: coalesced } : {}),
    });
  }

  return { compilation, paragraphs };
}
