import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';
import { EditorialContentRoleSchema } from './archetype-design-profile.ts';

// ---------------------------------------------------------------------------
// 3. DOCX CONTENT MODEL CONTRACTS (Section 5.3 & 6.2)
// ---------------------------------------------------------------------------

export const ContentSegmentRoleSchema = z.enum([
  'headline',
  'subtitle',
  'byline',
  'lead',
  'heading',
  'body',
  'pullQuote',
  'caption',
  'table',
  'footnote',
  'endnote',
  'unsupported',
]);

export type ContentSegmentRole = z.infer<typeof ContentSegmentRoleSchema>;

export const DocxTrackedRevisionSchema = z.object({
  type: z.enum(['insertion', 'deletion']),
  author: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  text: z.string(),
});

export type DocxTrackedRevision = z.infer<typeof DocxTrackedRevisionSchema>;

export const ContentSegmentSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  role: ContentSegmentRoleSchema,
  styleName: z.string().nullable(),
  headingLevel: z.number().int().min(1).max(6).nullable(),
  text: z.string(),
  charCount: z.number().int().nonnegative(),
  wordCount: z.number().int().nonnegative(),
  inlineFormatting: z.object({
    hasBold: z.boolean(),
    hasItalic: z.boolean(),
    hasUnderline: z.boolean(),
    hasLinks: z.boolean(),
    hasFootnoteRefs: z.boolean(),
    hasEndnoteRefs: z.boolean().optional(),
    isPartialRunFormatting: z.boolean().default(false),
  }),
  paragraphFormatting: z
    .object({
      alignment: z.string().nullable().optional(),
      hasParagraphDefaultBold: z.boolean().default(false),
      hasParagraphDefaultItalic: z.boolean().default(false),
    })
    .optional(),
  unsupportedFormattingFlags: z.array(z.string()).default([]),
  revisions: z.array(DocxTrackedRevisionSchema).default([]),
  referencedFootnoteIds: z.array(z.string()).default([]),
  referencedEndnoteIds: z.array(z.string()).optional(),
  footnoteId: z.string().nullable().optional(),
  endnoteId: z.string().nullable().optional(),
  noteKind: z.enum(['footnote', 'endnote']).nullable().optional(),
  parentBlockId: z.string().nullable().optional(),
  tableMetadata: z
    .object({
      rows: z.number().int().nonnegative(),
      cols: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  preservationStatus: z.enum(['preserved', 'review-required', 'unsupported']),
  notes: z.array(z.string()),
});

export type ContentSegment = z.infer<typeof ContentSegmentSchema>;

export const DocxLossAccountingSchema = z.object({
  totalSourceBlocks: z.number().int().nonnegative(),
  preservedBlocks: z.number().int().nonnegative(),
  reviewRequiredBlocks: z.number().int().nonnegative(),
  unsupportedBlocks: z.number().int().nonnegative(),
  totalCharactersExtracted: z.number().int().nonnegative(),
  totalWordsExtracted: z.number().int().nonnegative(),
  footnotesDetected: z.number().int().nonnegative(),
  unlinkedFootnotesCount: z.number().int().nonnegative().default(0),
  endnotesDetected: z.number().int().nonnegative().optional(),
  unlinkedEndnotesCount: z.number().int().nonnegative().optional(),
  trackedInsertionsCount: z.number().int().nonnegative().default(0),
  trackedDeletionsCount: z.number().int().nonnegative().default(0),
  tablesDetected: z.number().int().nonnegative(),
  embeddedMediaCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

export type DocxLossAccounting = z.infer<typeof DocxLossAccountingSchema>;

export const StructuredArticleSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  sourceFileId: z.string().min(1),
  sourceFileName: z.string().min(1),
  sourceSha256: z.string().min(1),
  importedAt: z.string(),
  editorialType: EditorialContentRoleSchema,
  title: z.string().min(1),
  bylineCandidate: z.string().nullable(),
  subtitleCandidate: z.string().nullable(),
  segments: z.array(ContentSegmentSchema),
  images: z.array(
    z.object({
      imageId: z.string(),
      targetPath: z.string(),
      contentType: z.string().optional(),
      captionCandidate: z.string().nullable(),
      status: z.enum(['embedded-reference', 'linked-upload']),
      external: z.boolean().optional(),
      relationshipType: z.string().nullable().optional(),
      ambiguous: z.boolean().optional(),
    })
  ),
  lossAccounting: DocxLossAccountingSchema,
  classificationMethod: z.enum(['deterministic-heuristic', 'ai-suggested', 'user-confirmed']),
  classificationReviewRequired: z.boolean(),
  isSampleData: z.boolean(),
});

export type StructuredArticle = z.infer<typeof StructuredArticleSchema>;
