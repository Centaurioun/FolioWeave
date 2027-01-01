import { z } from 'zod';

export const ManuscriptIssueSchema = z.enum([
  'source_unavailable', 'identity_mismatch', 'compiler_error', 'empty_manuscript',
  'paragraph_alignment', 'alternate_content', 'table', 'note', 'media', 'hyperlink', 'revision',
  'field', 'paragraph_property', 'run_property', 'unsupported_content',
  'editorial_structure', 'review_required', 'character_style', 'blank_paragraph', 'header_text', 'footer_text', 'other_part_text', 'bookmark',
]);
export type ManuscriptIssue = z.infer<typeof ManuscriptIssueSchema>;

export const ManuscriptReadinessSchema = z.object({
  fileId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  status: z.enum(['unavailable', 'blocked', 'review', 'awaiting_layout']),
  scope: z.literal('docx-source-only'),
  articleBlocks: z.number().int().nonnegative(),
  sourceBlocks: z.number().int().nonnegative().nullable(),
  issues: z.array(z.object({
    code: ManuscriptIssueSchema,
    count: z.number().int().positive(),
    firstSourcePositions: z.array(z.number().int().positive()).max(5),
  }).strict()).max(ManuscriptIssueSchema.options.length),
}).strict();
export type ManuscriptReadiness = z.infer<typeof ManuscriptReadinessSchema>;
