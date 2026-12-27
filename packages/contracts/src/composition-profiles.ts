import { z } from 'zod';

/** Reference only; producer profile content is resolved from a server-owned immutable catalog. */
export const CompositionProfileRefSchema = z.object({
  profileId: z.string().min(1),
  profileVersion: z.number().int().positive(),
  profileContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type CompositionProfileRef = z.infer<typeof CompositionProfileRefSchema>;

export const CompositionProfileCatalogItemSchema = z.object({
  profileRef: CompositionProfileRefSchema,
  producer: z.literal('overflow-safe-v1'),
  labelTr: z.string().min(1),
  descriptionTr: z.string().min(1),
  typographySource: z.enum(['fixed-v1', 'idml-derived']),
  supportsMultiFrameSource: z.boolean(),
  supportsMultiArticleIssue: z.boolean(),
  supportedDocxPolicy: z.literal('paragraphs-only-no-tables-or-endnotes'),
}).strict();
export type CompositionProfileCatalogItem = z.infer<typeof CompositionProfileCatalogItemSchema>;
