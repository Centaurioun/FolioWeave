import { z } from 'zod';
import { EditorialContentRoleSchema, SCHEMA_VERSION } from './common.ts';

// ---------------------------------------------------------------------------
// 7. PROJECT & FILE METADATA CONTRACTS
// ---------------------------------------------------------------------------

export const UploadedFileRecordSchema = z.object({
  fileId: z.string().min(1),
  projectId: z.string().min(1),
  originalName: z.string().min(1),
  sanitizedName: z.string().min(1),
  kind: z.enum(['idml', 'docx', 'pdf', 'image', 'unsupported']),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  uploadedAt: z.string(),
  status: z.enum(['importing', 'parsed', 'partially-parsed', 'unsupported', 'rejected']),
  proofKind: z.enum(['source-proof-pdf', 'approximate-idml-preview', 'none']),
  statusMessage: z.string().optional(),
  isSampleData: z.boolean(),
});

export type UploadedFileRecord = z.infer<typeof UploadedFileRecordSchema>;

export const ProjectRecordSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  publicationTitle: z.string().min(1),
  issnOrCode: z.string().optional(),
  createdAt: z.string(),
  isSampleData: z.boolean(),
});

export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

// ---------------------------------------------------------------------------
// 8. AI PROPOSAL CONTRACTS (Section 6.6 & 16)
// ---------------------------------------------------------------------------

export const AIArticleProposalSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  suggestedEditorialType: EditorialContentRoleSchema,
  recommendedArchetypeIds: z.array(z.string().min(1)).min(1),
  rationale: z.string().min(1),
  confidence: z.number().min(0).max(1),
  unknowns: z.array(z.string()),
  reviewRequired: z.literal(true),
});

export type AIArticleProposal = z.infer<typeof AIArticleProposalSchema>;

