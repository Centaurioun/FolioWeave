import { z } from 'zod';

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

export const IssueCompositionRoleStyleMappingSchema = z.object({
  role: ContentSegmentRoleSchema,
  /** Optional exact source DOCX styleName when multiple source styles share one semantic role. */
  sourceStyleName: z.string().min(1).optional(),
  paragraphStyleId: z.string().min(1).optional(),
  characterStyleId: z.string().min(1).optional(),
}).refine((mapping) => mapping.paragraphStyleId !== undefined || mapping.characterStyleId !== undefined,
  'A role mapping must name at least one target style.');

const NonBlankStyleIdSchema = z.string().min(1).refine(
  (value) => value.trim().length > 0,
  'Character style ID must not be blank.',
);

export const IssueCompositionEmphasisStyleMappingsSchema = z.object({
  bold: NonBlankStyleIdSchema.optional(),
  italic: NonBlankStyleIdSchema.optional(),
  underline: NonBlankStyleIdSchema.optional(),
  boldItalic: NonBlankStyleIdSchema.optional(),
}).strict();

export type IssueCompositionEmphasisStyleMappings = z.infer<typeof IssueCompositionEmphasisStyleMappingsSchema>;

export const CompositionEmphasisStyleMappingsSchema = z.object({
  bold: NonBlankStyleIdSchema.optional(),
  italic: NonBlankStyleIdSchema.optional(),
  underline: NonBlankStyleIdSchema.optional(),
  boldItalic: NonBlankStyleIdSchema.optional(),
  boldUnderline: NonBlankStyleIdSchema.optional(),
  italicUnderline: NonBlankStyleIdSchema.optional(),
  boldItalicUnderline: NonBlankStyleIdSchema.optional(),
  characterStyles: z.record(NonBlankStyleIdSchema, NonBlankStyleIdSchema).optional(),
}).strict();
export type CompositionEmphasisStyleMappings = z.infer<typeof CompositionEmphasisStyleMappingsSchema>;
