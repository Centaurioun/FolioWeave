import { z } from 'zod';

export const DesignDnaActiveEraRequestSchema = z.object({
  eraId: z.string().trim().min(1).max(80),
  expectedStateVersion: z.number().int().positive(),
}).strict();
