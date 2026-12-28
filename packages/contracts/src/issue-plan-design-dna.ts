import { z } from 'zod';

export const DESIGN_DNA_BUNDLE_SHA256_REGEX = /^[0-9a-f]{64}$/i;

export const IssuePlanDesignDnaPolicySchema = z.enum([
  'strict-approved-only',
  'allow-inferred-review',
]);
export type IssuePlanDesignDnaPolicy = z.infer<typeof IssuePlanDesignDnaPolicySchema>;

export const IssuePlanDesignDnaBindingFields = {
  targetDesignEraId: z.string().trim().min(1).max(80).optional(),
  designDnaBundleSha256: z
    .string()
    .regex(DESIGN_DNA_BUNDLE_SHA256_REGEX, 'INVALID_DESIGN_DNA_BUNDLE_SHA256')
    .optional(),
  designDnaPolicy: IssuePlanDesignDnaPolicySchema.optional(),
};

export const IssuePlanDesignDnaRebindSchema = z.object({
  targetDesignEraId: z.string().trim().min(1).max(80),
  designDnaBundleSha256: z
    .string()
    .regex(DESIGN_DNA_BUNDLE_SHA256_REGEX, 'INVALID_DESIGN_DNA_BUNDLE_SHA256'),
  designDnaPolicy: IssuePlanDesignDnaPolicySchema.optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  confirmed: z.literal(true),
}).strict();
export type IssuePlanDesignDnaRebind = z.infer<typeof IssuePlanDesignDnaRebindSchema>;

export function validateIssuePlanDesignDnaFields(
  plan: {
    targetDesignEraId?: string;
    designDnaBundleSha256?: string;
  },
  ctx: z.RefinementCtx
): void {
  if (plan.designDnaBundleSha256 && !plan.targetDesignEraId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['targetDesignEraId'],
      message: 'DESIGN_DNA_ERA_REQUIRED_WITH_BUNDLE_SHA256',
    });
  }
}
