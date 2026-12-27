import type {
  ContentSegmentRole,
  EditorialContentRole,
  LayoutArchetype,
  StructuredArticle,
} from './index.ts';

export const AI_STRUCTURAL_SLOT_ALLOWLIST: ReadonlySet<string> = new Set([
  'headline',
  'subtitle',
  'byline',
  'heroImage',
  'lead',
  'heading',
  'body',
  'pullQuote',
  'table',
  'footnote',
  'caption',
]);

export interface MinimizedAISuggestionPayload {
  boundedSummary: {
    deterministicRole: EditorialContentRole;
    totalWords: number;
    segmentCount: number;
    tablesCount: number;
    footnotesCount: number;
    imagesCount: number;
    segmentRoles: ContentSegmentRole[];
  };
  archetypeCatalog: Array<{
    option: number;
    contentRole: EditorialContentRole;
    expectedSlots: string[];
  }>;
}

/**
 * Builds the exact minimized structural payload sent to the opt-in AI provider.
 * Manuscript prose, titles, filenames, IDs, media references, and source hashes are strictly omitted.
 */
export function buildMinimizedAISuggestionPayload(
  article: StructuredArticle,
  availableArchetypes: ReadonlyArray<LayoutArchetype>,
): MinimizedAISuggestionPayload {
  const boundedSummary = {
    deterministicRole: article.editorialType,
    totalWords: article.lossAccounting.totalWordsExtracted,
    segmentCount: article.segments.length,
    tablesCount: article.lossAccounting.tablesDetected,
    footnotesCount: article.lossAccounting.footnotesDetected,
    imagesCount: article.images.length,
    segmentRoles: [...new Set(article.segments.map((s) => s.role))].sort() as ContentSegmentRole[],
  };

  const archetypeCatalog = availableArchetypes.map((archetype, index) => ({
    option: index + 1,
    contentRole: archetype.contentRole,
    expectedSlots: archetype.expectedSlots.filter((slot) => AI_STRUCTURAL_SLOT_ALLOWLIST.has(slot)),
  }));

  return {
    boundedSummary,
    archetypeCatalog,
  };
}
