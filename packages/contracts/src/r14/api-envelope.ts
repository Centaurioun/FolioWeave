import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';

export const ActionableErrorDetailValueSchema = z.union([
  z.string().max(512),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const ActionableErrorPayloadSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
  code: z.string().trim().min(1).max(120),
  message: z.string().trim().min(1).max(1024),
  recoveryHint: z.string().trim().min(1).max(1024),
  retryable: z.boolean(),
  details: z.record(z.string().min(1).max(64), ActionableErrorDetailValueSchema).optional(),
}).strict();

export type ActionableErrorPayload = z.infer<typeof ActionableErrorPayloadSchema>;

export function buildActionableError(
  input: Omit<ActionableErrorPayload, 'schemaVersion'>,
): ActionableErrorPayload {
  return ActionableErrorPayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    ...input,
  });
}

export function createPaginationEnvelopeSchema<TItem extends z.ZodTypeAny>(itemSchema: TItem) {
  return z.object({
    items: z.array(itemSchema),
    nextCursor: z.string().min(1).max(512).nullable(),
    totalCount: z.number().int().nonnegative().nullable(),
    truncated: z.boolean(),
  }).strict();
}

export const GenericPaginationEnvelopeSchema = createPaginationEnvelopeSchema(z.unknown());

export interface PaginationEnvelope<T> {
  items: T[];
  nextCursor: string | null;
  totalCount: number | null;
  truncated: boolean;
}
