import { z } from 'zod';
import { CompositionProfileRefSchema, type CompositionProfileRef } from './r14/issue-plan.ts';

export { CompositionProfileRefSchema, type CompositionProfileRef };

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
