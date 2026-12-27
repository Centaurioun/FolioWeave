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

export const CompositionCapabilityFlagsSchema = z.object({
  inlineRuns: z.boolean().default(true),
  tables: z.boolean().default(false),
  notes: z.boolean().default(false),
  media: z.boolean().default(false),
  hyperlinks: z.boolean().default(false),
}).strict();
export type CompositionCapabilityFlags = z.infer<typeof CompositionCapabilityFlagsSchema>;

export const DEFAULT_COMPOSITION_CAPABILITY_FLAGS: Readonly<CompositionCapabilityFlags> = Object.freeze({
  inlineRuns: true,
  tables: false,
  notes: false,
  media: false,
  hyperlinks: false,
});

export const CompositionEmphasisStyleMappingsSchema = z.object({
  bold: z.string().min(1).optional(),
  italic: z.string().min(1).optional(),
  underline: z.string().min(1).optional(),
  boldItalic: z.string().min(1).optional(),
  boldUnderline: z.string().min(1).optional(),
  italicUnderline: z.string().min(1).optional(),
  boldItalicUnderline: z.string().min(1).optional(),
  characterStyles: z.record(z.string().min(1), z.string().min(1)).optional(),
}).strict();
export type CompositionEmphasisStyleMappings = z.infer<typeof CompositionEmphasisStyleMappingsSchema>;

export const CompiledManuscriptRunFormattingSchema = z.object({
  bold: z.boolean(),
  italic: z.boolean(),
  underline: z.boolean(),
  characterStyle: z.string().nullable(),
}).strict();
export type CompiledManuscriptRunFormatting = z.infer<typeof CompiledManuscriptRunFormattingSchema>;

export const CompiledManuscriptRunSchema = z.object({
  id: z.string().min(1),
  sourceOrder: z.number().int().nonnegative(),
  text: z.string(),
  startUtf16: z.number().int().nonnegative(),
  endUtf16: z.number().int().nonnegative(),
  startCodePoint: z.number().int().nonnegative(),
  endCodePoint: z.number().int().nonnegative(),
  formatting: CompiledManuscriptRunFormattingSchema,
  revision: z.enum(['accepted-insertion', 'deletion']).nullable().optional(),
}).strict();
export type CompiledManuscriptRun = z.infer<typeof CompiledManuscriptRunSchema>;

export const CompiledManuscriptBlockSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  kind: z.enum(['paragraph', 'table', 'unsupported']),
  role: ContentSegmentRoleSchema,
  text: z.string(),
  codePointCount: z.number().int().nonnegative(),
  classification: z.enum(['supported-text', 'preparation-ready', 'review-required', 'unsupported']),
  runs: z.array(CompiledManuscriptRunSchema),
  unsupportedConstructs: z.array(z.string()),
}).strict();
export type CompiledManuscriptBlock = z.infer<typeof CompiledManuscriptBlockSchema>;

export const CompiledManuscriptIrMetadataSchema = z.object({
  irSchemaVersion: z.literal(SCHEMA_VERSION),
  irFormat: z.literal('folioweave-docx-fidelity-ir'),
  sourceBytesSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  sourceTextSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  representationSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  lossReportDigest: z.string().regex(/^[0-9a-f]{64}$/i),
  lossReportDisposition: z.enum(['supported', 'review-required', 'unsupported']),
}).strict();
export type CompiledManuscriptIrMetadata = z.infer<typeof CompiledManuscriptIrMetadataSchema>;

export const CompiledManuscriptCompositionContractSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal('folioweave-compiled-manuscript-composition-contract'),
  articleId: z.string().min(1),
  docxFileId: z.string().min(1),
  docxSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  irMetadata: CompiledManuscriptIrMetadataSchema,
  blocks: z.array(CompiledManuscriptBlockSchema).min(1)
    .refine((blocks) => new Set(blocks.map((b) => b.sourceBlockId)).size === blocks.length,
      'Compiled block identifiers must be unique within an article.')
    .refine((blocks) => blocks.every((b, i) => b.orderIndex === i),
      'Compiled blocks must account for the source in contiguous order starting at zero.'),
  emphasisStyleMappings: CompositionEmphasisStyleMappingsSchema.optional(),
  capabilities: CompositionCapabilityFlagsSchema,
}).strict();
export type CompiledManuscriptCompositionContract = z.infer<typeof CompiledManuscriptCompositionContractSchema>;

export const IssueCompositionArticleSchema = z.object({
  articleId: z.string().min(1),
  docxFileId: z.string().min(1),
  docxSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  targetStoryId: z.string().min(1),
  lossReportDigest: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  roleStyleMappings: z.array(IssueCompositionRoleStyleMappingSchema).min(1)
    .refine(
      (mappings) => new Set(mappings.map((m) => `${m.role}\u0000${m.sourceStyleName ?? ''}`)).size === mappings.length,
      'Role and source style mappings must have unique (role, sourceStyleName) keys.'
    ),
  emphasisStyleMappings: CompositionEmphasisStyleMappingsSchema.optional(),
  compiledManuscript: CompiledManuscriptCompositionContractSchema.optional(),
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
  capabilities: CompositionCapabilityFlagsSchema.optional(),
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

/** Canonical SHA-256 digest of a DocxLossAccountingReport for pre-composition sign-off. */
export async function digestDocxLossAccountingReport(report: unknown): Promise<string> {
  return digestIssueCompositionProposal(report);
}

