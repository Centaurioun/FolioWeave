import { z } from 'zod';
import { SCHEMA_VERSION } from './r14/schema-version.ts';
import { AIArticleProposalSchema } from './r14/project-files-and-ai.ts';

export const AIProposalDecisionStatusSchema = z.enum(['pending', 'accepted', 'dismissed']);
export type AIProposalDecisionStatus = z.infer<typeof AIProposalDecisionStatusSchema>;

export const AIProposalDecisionRequestSchema = z.object({
  projectId: z.string().min(1),
  decision: z.enum(['accepted', 'dismissed']),
  appliedArchetypeId: z.string().min(1).optional(),
}).strict().refine(
  (value) => value.decision === 'dismissed' || Boolean(value.appliedArchetypeId),
  'An accepted proposal decision must specify appliedArchetypeId.',
);

export type AIProposalDecisionRequest = z.infer<typeof AIProposalDecisionRequestSchema>;

export const PersistedAIProposalAuditRecordSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  proposalId: z.string().min(1),
  projectId: z.string().min(1),
  articleId: z.string().min(1),
  sourceDigest: z.string().regex(/^[0-9a-f]{64}$/i, 'Must be a 64-char hex SHA-256 hash'),
  consentGrantId: z.string().min(1),
  proposal: AIArticleProposalSchema,
  decisionStatus: AIProposalDecisionStatusSchema,
  appliedArchetypeId: z.string().min(1).nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  decidedAt: z.string().datetime().nullable(),
}).strict();

export type PersistedAIProposalAuditRecord = z.infer<typeof PersistedAIProposalAuditRecordSchema>;
