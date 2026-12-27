import { z } from 'zod';

export const AIArticleProposalSourceSchema = z.enum(['gemini', 'deterministic-offline']);
export type AIArticleProposalSource = z.infer<typeof AIArticleProposalSourceSchema>;

export const AIArticleProposalMatchStatusSchema = z.enum(['matched', 'no-match']);
export type AIArticleProposalMatchStatus = z.infer<typeof AIArticleProposalMatchStatusSchema>;

export function createAIArticleProposalSchema<
  TSchemaVersion extends string,
  TEditorialRoleSchema extends z.ZodTypeAny,
>(schemaVersion: TSchemaVersion, editorialContentRoleSchema: TEditorialRoleSchema) {
  return z.object({
    schemaVersion: z.literal(schemaVersion),
    articleId: z.string().min(1),
    suggestedEditorialType: editorialContentRoleSchema,
    recommendedArchetypeIds: z.array(z.string().min(1)),
    rationale: z.string().min(1),
    confidence: z.number().min(0).max(1),
    unknowns: z.array(z.string()),
    reviewRequired: z.literal(true),
    source: AIArticleProposalSourceSchema,
    matchStatus: AIArticleProposalMatchStatusSchema,
    fallbackReason: z.string().min(1).optional(),
  }).superRefine((proposal, ctx) => {
    if (proposal.matchStatus === 'matched' && proposal.recommendedArchetypeIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recommendedArchetypeIds'],
        message: 'Matched AI proposals must include at least one recommended archetype ID.',
      });
    }
    if (proposal.matchStatus === 'no-match' && proposal.recommendedArchetypeIds.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recommendedArchetypeIds'],
        message: 'No-match AI proposals must not include recommended archetype IDs.',
      });
    }
  });
}
