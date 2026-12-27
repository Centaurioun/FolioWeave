import { z } from 'zod';

export const AIProposalMatchStatusSchema = z.enum(['matched', 'no-match']);
export type AIProposalMatchStatus = z.infer<typeof AIProposalMatchStatusSchema>;

export function createAIArticleProposalSchema<
  TSchemaVersion extends string,
  TRoleSchema extends z.ZodTypeAny,
>(schemaVersion: TSchemaVersion, editorialContentRoleSchema: TRoleSchema) {
  return z.object({
    schemaVersion: z.literal(schemaVersion),
    articleId: z.string().min(1),
    matchStatus: AIProposalMatchStatusSchema.optional(),
    suggestedEditorialType: editorialContentRoleSchema,
    recommendedArchetypeIds: z.array(z.string().min(1)),
    rationale: z.string().min(1),
    confidence: z.number().min(0).max(1),
    unknowns: z.array(z.string()),
    reviewRequired: z.literal(true),
  }).superRefine((proposal, ctx) => {
    const effectiveStatus = proposal.matchStatus ?? 'matched';
    if (effectiveStatus === 'matched' && proposal.recommendedArchetypeIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recommendedArchetypeIds'],
        message: 'recommendedArchetypeIds must contain at least one archetype when matchStatus is matched.',
      });
    }
    if (effectiveStatus === 'no-match' && proposal.recommendedArchetypeIds.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recommendedArchetypeIds'],
        message: 'recommendedArchetypeIds must be empty when matchStatus is no-match.',
      });
    }
  });
}
