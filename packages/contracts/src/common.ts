import { z } from 'zod';

export const SCHEMA_VERSION = '1.0.0' as const;


export const ProvenanceStatusSchema = z.enum([
  'sample-only',
  'inferred-candidate',
  'approved',
  'rejected',
  'unverified',
]);

export type ProvenanceStatus = z.infer<typeof ProvenanceStatusSchema>;


export const EditorialContentRoleSchema = z.enum([
  'essay',
  'interview',
  'poetry',
  'review',
  'dossier',
  'photo-essay',
  'column',
  'other',
]);

export type EditorialContentRole = z.infer<typeof EditorialContentRoleSchema>;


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


/** Reference only; producer profile content is resolved from a server-owned immutable catalog. */
export const CompositionProfileRefSchema = z.object({
  profileId: z.string().min(1),
  profileVersion: z.number().int().positive(),
  profileContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type CompositionProfileRef = z.infer<typeof CompositionProfileRefSchema>;

