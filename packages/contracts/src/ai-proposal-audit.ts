import { z } from 'zod';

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

export function createAIProposalContracts<
  TSchemaVersion extends string,
  TRoleSchema extends z.ZodTypeAny,
>(schemaVersion: TSchemaVersion, editorialContentRoleSchema: TRoleSchema) {
  const AIArticleProposalSchema = z.object({
    schemaVersion: z.literal(schemaVersion),
    articleId: z.string().min(1),
    suggestedEditorialType: editorialContentRoleSchema,
    recommendedArchetypeIds: z.array(z.string().min(1)).min(1),
    rationale: z.string().min(1),
    confidence: z.number().min(0).max(1),
    unknowns: z.array(z.string()),
    reviewRequired: z.literal(true),
  });

  const PersistedAIProposalAuditRecordSchema = z.object({
    schemaVersion: z.literal(schemaVersion),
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

  return {
    AIArticleProposalSchema,
    PersistedAIProposalAuditRecordSchema,
  };
}
