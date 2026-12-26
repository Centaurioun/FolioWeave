import { z } from 'zod';
import { CompositionProfileRefSchema, ContentSegmentRoleSchema, SCHEMA_VERSION } from './common.ts';

export { SCHEMA_VERSION } from './common.ts';

// ---------------------------------------------------------------------------
// 9. ISSUE COMPOSITION CONTRACTS
// ---------------------------------------------------------------------------

export const IssueCompositionRoleStyleMappingSchema = z.object({
  role: ContentSegmentRoleSchema,
  /** Optional exact source DOCX styleName when multiple source styles share one semantic role. */
  sourceStyleName: z.string().min(1).optional(),
  paragraphStyleId: z.string().min(1).optional(),
  characterStyleId: z.string().min(1).optional(),
}).refine((mapping) => mapping.paragraphStyleId !== undefined || mapping.characterStyleId !== undefined,
  'A role mapping must name at least one target style.');

/**
 * Resolves the target style mapping for a source segment while keeping semantic
 * role separate from source style identity (`styleName`).
 *
 * - Exact `(role, sourceStyleName)` match always takes precedence.
 * - If scoped `sourceStyleName` mappings exist for `segment.role`, a segment
 *   with a non-empty `styleName` must match explicitly and will NOT silently
 *   fall back to an unscoped role default.
 * - Unscoped role defaults (`sourceStyleName === undefined`) apply only when
 *   unambiguous (unnamed source style or legacy role-only mappings).
 */
export function resolveIssueCompositionStyleMapping<
  T extends { role: string; sourceStyleName?: string }
>(
  mappings: readonly T[],
  segment: { role: string; styleName?: string | null }
): T | undefined {
  const styleName =
    typeof segment.styleName === 'string' && segment.styleName.length > 0
      ? segment.styleName
      : undefined;
  if (styleName) {
    const exact = mappings.find(
      (item) => item.role === segment.role && item.sourceStyleName === styleName
    );
    if (exact) return exact;
    const hasScopedMappingsForRole = mappings.some(
      (item) => item.role === segment.role && item.sourceStyleName !== undefined
    );
    if (hasScopedMappingsForRole) {
      return undefined;
    }
  }
  return mappings.find(
    (item) => item.role === segment.role && item.sourceStyleName === undefined
  );
}

export const IssueCompositionBlockSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  role: ContentSegmentRoleSchema,
  preservationStatus: z.enum(['preserved', 'review-required', 'unsupported']),
});


export const IssueCompositionArticleSchema = z.object({
  articleId: z.string().min(1),
  docxFileId: z.string().min(1),
  docxSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  targetStoryId: z.string().min(1),
  roleStyleMappings: z.array(IssueCompositionRoleStyleMappingSchema).min(1)
    .refine(
      (mappings) => new Set(mappings.map((m) => `${m.role}\u0000${m.sourceStyleName ?? ''}`)).size === mappings.length,
      'Role and source style mappings must have unique (role, sourceStyleName) keys.'
    ),
  blocks: z.array(IssueCompositionBlockSchema).min(1)
    .refine((blocks) => new Set(blocks.map((b) => b.sourceBlockId)).size === blocks.length,
      'Source block identifiers must be unique within an article.')
    .refine((blocks) => blocks.every((b, i) => b.orderIndex === i),
      'Blocks must account for the source in contiguous order starting at zero.'),
});

export const IssueCompositionRequestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  projectId: z.string().min(1),
  idmlSourceFileId: z.string().min(1),
  idmlSourceSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  planId: z.string().min(1),
  planVersion: z.number().int().positive(),
  mode: z.enum(['single', 'issue']),
  /** Omitted requests retain the original existing-story producer. */
  producer: z.enum(['existing-story-v1', 'overflow-safe-v1']).optional(),
  profileRef: CompositionProfileRefSchema.optional(),
  articles: z.array(IssueCompositionArticleSchema).min(1),
  proposalDigest: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  idempotencyKey: z.string().min(1),
}).superRefine((request, ctx) => {
  if (request.producer === 'overflow-safe-v1' && !request.profileRef) {
    ctx.addIssue({ code: 'custom', path: ['profileRef'], message: 'OVERFLOW_PROFILE_REFERENCE_REQUIRED' });
  }
  if (request.producer !== 'overflow-safe-v1' && request.profileRef) {
    ctx.addIssue({ code: 'custom', path: ['profileRef'], message: 'PROFILE_REFERENCE_REQUIRES_OVERFLOW_PRODUCER' });
  }
  const unique = (values: string[], label: string) => {
    if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: `${label} must be unique.` });
  };
  if (request.mode === 'issue' && request.articles.length < 2) ctx.addIssue({ code: 'custom', path: ['articles'], message: 'Issue mode requires multiple articles.' });
  if (request.mode === 'single' && request.articles.length !== 1) ctx.addIssue({ code: 'custom', path: ['articles'], message: 'Single mode requires exactly one article.' });
  unique(request.articles.map((a) => a.articleId), 'Article identifiers');
  unique(request.articles.map((a) => a.targetStoryId), 'Target story identifiers');
  // A source document cannot be claimed as two distinct articles in one operation.
  unique(request.articles.map((a) => a.docxFileId), 'DOCX source file identifiers');
}).strict();

export type IssueCompositionRequest = z.infer<typeof IssueCompositionRequestSchema>;

/**
 * Canonical proposal encoding: recursively sort object keys by JavaScript's
 * UTF-16 code-unit ordering; preserve array order; use JSON.stringify scalar
 * encoding (including JSON's number/string escaping); omit no fields. The
 * returned bytes are UTF-8 hashed by digestIssueCompositionProposal.
 */
export function canonicalizeIssueCompositionProposal(proposal: unknown): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value !== null && typeof value === 'object') {
      const source = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(source).sort().map((key) => [key, normalize(source[key])]));
    }
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Proposal numbers must be finite.');
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') throw new TypeError('Proposal contains a non-JSON value.');
    return value;
  };
  return JSON.stringify(normalize(proposal));
}

/** Browser and server helper using Web Crypto; no Node-only dependency. */
export async function digestIssueCompositionProposal(proposal: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeIssueCompositionProposal(proposal));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

