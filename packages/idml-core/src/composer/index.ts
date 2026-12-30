export type {
  ComposeIdmlCharacterRun,
  ComposeIdmlParagraph,
  ComposeIdmlStoriesRequest,
  ComposeIdmlStoriesResult,
  ComposeIdmlStoriesWithSessionsResult,
  ComposeIdmlStoryRequest,
  ComposeIdmlStoryResult,
  ComposerGuardReasonCode,
  IdmlRichObjectGuardEntry,
  IdmlRichObjectGuardReport,
  OrderedStoryAnalysis,
} from './r10/types.ts';

export {
  classifyUnsupportedStoryTag,
  ComposerRichObjectGuardError,
  decodeXmlEntities,
  inspectStoryRichObjectGuards,
  STORY_METADATA_LOCAL_TAGS,
} from './r10/story-xml-guards.ts';

export { analyzeStoryXml } from './r10/story-xml-analysis.ts';

export { rewriteStoryXml } from './r10/story-xml-rewrite.ts';

import type {
  ComposeIdmlStoriesRequest,
  ComposeIdmlStoriesResult,
  ComposeIdmlStoriesWithSessionsResult,
  ComposeIdmlStoryRequest,
  ComposeIdmlStoryResult,
} from './r10/types.ts';
import { rewriteStoryEntryBuffer } from './r10/story-xml-rewrite.ts';
import {
  normalizeParagraphs,
  resolveSourceArchiveSession,
  validateComposeStoriesRequest,
  validateStoryReplacementTarget,
} from './r10/session-checks.ts';
import { emitAndVerifyComposedIdmlArchive } from './r10/archive-emitter.ts';

/**
 * Validate and compose a set of active Stories from the same immutable source archive,
 * returning both the composition result and the validated source/output archive sessions
 * so downstream structural QC can reuse them without re-decompressing either ZIP.
 */
export async function composeIdmlStoriesWithSessions(
  request: ComposeIdmlStoriesRequest,
): Promise<ComposeIdmlStoriesWithSessionsResult> {
  const ids = validateComposeStoriesRequest(request);
  // Read and validate the source exactly once. All replacement XML is derived from
  // these original entry bytes; the archive is rebuilt only after every target passes.
  const sourceSession = await resolveSourceArchiveSession(request);
  const targetXml = new Map<string, Buffer>();
  for (const replacement of request.replacements) {
    const validated = validateStoryReplacementTarget(replacement, sourceSession, targetXml);
    targetXml.set(
      validated.filePath,
      rewriteStoryEntryBuffer(validated.sourceBuffer, validated.filePath, validated.paragraphs),
    );
  }
  return emitAndVerifyComposedIdmlArchive(request, sourceSession, targetXml, ids);
}

/** Validate and compose a set of active Stories from the same immutable source archive. */
export async function composeIdmlStories(
  request: ComposeIdmlStoriesRequest,
): Promise<ComposeIdmlStoriesResult> {
  const { result } = await composeIdmlStoriesWithSessions(request);
  return result;
}

export async function composeIdmlStory(
  request: ComposeIdmlStoryRequest,
): Promise<ComposeIdmlStoryResult> {
  if (request.text !== undefined && request.paragraphs !== undefined) {
    throw new Error('Provide either text or paragraphs, not both.');
  }
  if (request.text === undefined && request.paragraphs === undefined) {
    throw new Error('Missing required Story composition input.');
  }
  const result = await composeIdmlStories({
    source: request.source,
    replacements: [{ storyId: request.storyId, paragraphs: normalizeParagraphs(request) }],
  });
  return { ...result, changedStoryId: request.storyId };
}

export type {
  ComposeIdmlEndnote,
  ComposeIdmlTable,
  ComposeIdmlTableCell,
  ComposeIdmlTableRow,
} from './story-xml-structured.ts';

export {
  allocateMultiFrameSlots,
  composeMultiArticleOverflowIdmlPackage,
  composeMultiFrameIdmlFromOverflowLayout,
  composeMultiFrameIdmlPackage,
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
  type AllocateMultiFrameSlotsInput,
  type ComposeFromOverflowLayoutOptions,
  type ComposeMultiArticleOverflowIdmlRequest,
  type ComposeMultiArticleOverflowIdmlResult,
  type ComposeMultiArticleStoryInput,
  type ComposeMultiArticleStoryResult,
  type ComposeMultiFrameFromOverflowLayoutResult,
  type ComposeMultiFrameIdmlRequest,
  type ComposeMultiFrameIdmlResult,
  type GeometricBoundsTuple,
  type MultiFrameSlotSpec,
  type OverflowLayoutExpectedBinding,
  type ReconstructedOverflowBlock,
} from './multi-frame.ts';
