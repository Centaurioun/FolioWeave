import { z } from 'zod';

export const AISuggestionSourceSchema = z.enum(['gemini', 'deterministic-offline']);
export type AISuggestionSource = z.infer<typeof AISuggestionSourceSchema>;

export const AISuggestionMatchStatusSchema = z.enum(['matched', 'no-match']);
export type AISuggestionMatchStatus = z.infer<typeof AISuggestionMatchStatusSchema>;

export const AISuggestionJobModeSchema = z.enum(['gemini', 'offline']);
export type AISuggestionJobMode = z.infer<typeof AISuggestionJobModeSchema>;

export const AISuggestionJobStateSchema = z.enum([
  'queued',
  'running',
  'completed',
  'completed-fallback',
  'cancelled',
  'failed',
]);
export type AISuggestionJobState = z.infer<typeof AISuggestionJobStateSchema>;

export const AISuggestionFallbackReasonSchema = z.enum([
  'offline',
  'timeout',
  'provider-error',
  'cancelled',
]);
export type AISuggestionFallbackReason = z.infer<typeof AISuggestionFallbackReasonSchema>;

export function createAISuggestionContracts<
  TVersion extends string,
  TRole extends z.ZodTypeAny,
>(schemaVersion: TVersion, editorialContentRoleSchema: TRole) {
  const AIArticleProposalSchema = z.object({
    schemaVersion: z.literal(schemaVersion),
    articleId: z.string().min(1),
    suggestedEditorialType: editorialContentRoleSchema,
    recommendedArchetypeIds: z.array(z.string().min(1)),
    rationale: z.string().min(1),
    confidence: z.number().min(0).max(1),
    unknowns: z.array(z.string()),
    reviewRequired: z.literal(true),
    source: AISuggestionSourceSchema.optional(),
    matchStatus: AISuggestionMatchStatusSchema.optional(),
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
        message: 'No-match AI abstentions must not include recommended archetype IDs.',
      });
    }
  });

  const AISuggestionJobSchema = z.object({
    schemaVersion: z.literal(schemaVersion),
    jobId: z.string().min(1),
    projectId: z.string().min(1),
    articleId: z.string().min(1),
    mode: AISuggestionJobModeSchema,
    state: AISuggestionJobStateSchema,
    stage: z.string().min(1),
    fallbackReason: AISuggestionFallbackReasonSchema.optional(),
    errorCode: z.string().min(1).optional(),
    proposal: AIArticleProposalSchema.optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    completedAt: z.string().optional(),
    cancellable: z.boolean(),
  });

  return { AIArticleProposalSchema, AISuggestionJobSchema };
}
