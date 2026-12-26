import { z } from 'zod';

export const SCHEMA_VERSION = '1.0.0' as const;

// ---------------------------------------------------------------------------
// 1. ARCHETYPE & DESIGN PROFILE CONTRACTS (Section 2 & 6.1)
// ---------------------------------------------------------------------------

export const ProvenanceStatusSchema = z.enum([
  'sample-only',
  'inferred-candidate',
  'approved',
  'rejected',
  'unverified',
]);

export type ProvenanceStatus = z.infer<typeof ProvenanceStatusSchema>;

export const ArchetypeSourceEvidenceSchema = z.object({
  issueId: z.string().min(1),
  pageIndex: z.number().int().nonnegative(),
  sourceFileHash: z.string().min(1),
  spreadId: z.string().optional(),
  note: z.string().optional(),
});

export type ArchetypeSourceEvidence = z.infer<typeof ArchetypeSourceEvidenceSchema>;

export const EditorialContentRoleSchema = z.enum([
  'essay',
  'interview',
  'poetry',
  'review',
  'dossier',
  'photo-essay',
  'column',
  'other',
]);

export type EditorialContentRole = z.infer<typeof EditorialContentRoleSchema>;

export const LayoutArchetypeSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  archetypeId: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  sourceEvidence: z.array(ArchetypeSourceEvidenceSchema).min(1),
  contentRole: EditorialContentRoleSchema,
  expectedSlots: z.array(z.string().min(1)),
  hardConstraints: z.array(z.string().min(1)),
  softConstraints: z.array(z.string().min(1)),
  recommendedColumns: z.number().int().min(1).max(6).optional(),
  adjustableGeometry: z.boolean().default(true),
  confidence: z.number().min(0).max(1).nullable(),
  status: ProvenanceStatusSchema,
});

export type LayoutArchetype = z.infer<typeof LayoutArchetypeSchema>;

export const DesignRuleSchema = z.object({
  ruleId: z.string().min(1),
  category: z.enum(['typography', 'grid', 'margins', 'folio', 'imagery', 'hierarchy']),
  title: z.string().min(1),
  rationale: z.string().min(1),
  enforcement: z.enum(['hard', 'soft']),
  supportCount: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1).nullable(),
  sourceReferences: z.array(z.string()),
  status: ProvenanceStatusSchema.default('unverified'),
});

export type DesignRule = z.infer<typeof DesignRuleSchema>;

export const DesignProfileSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  profileId: z.string().min(1),
  version: z.string().min(1),
  publicationName: z.string().min(1),
  issueLineageCount: z.number().int().nonnegative(),
  pageDimensionsMm: z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .nullable(),
  globalTokens: z.object({
    fontFamilies: z.array(z.string()),
    primaryBodySizePt: z.number().positive().nullable(),
    primaryLeadingPt: z.number().positive().nullable(),
    swatches: z.array(z.string()),
    columnGrid: z.string(),
  }),
  rules: z.array(DesignRuleSchema),
  archetypes: z.array(LayoutArchetypeSchema),
  isSampleData: z.boolean(),
});

export type DesignProfile = z.infer<typeof DesignProfileSchema>;

// ---------------------------------------------------------------------------
// 7. PROJECT & FILE METADATA CONTRACTS
// ---------------------------------------------------------------------------

export const CanonicalProofKindSchema = z.enum([
  'approximate-structural-idml',
  'source-proof-pdf',
  'native-produced-unreviewed',
  'native-app-verified',
]);

export type CanonicalProofKind = z.infer<typeof CanonicalProofKindSchema>;

export const LegacyUploadedFileProofKindSchema = z.literal('approximate-idml-preview');
export type LegacyUploadedFileProofKind = z.infer<typeof LegacyUploadedFileProofKindSchema>;

export const UploadedFileCanonicalProofKindSchema = CanonicalProofKindSchema.extract([
  'source-proof-pdf',
  'approximate-structural-idml',
]);
export type UploadedFileCanonicalProofKind = z.infer<typeof UploadedFileCanonicalProofKindSchema>;

export const UploadedFileProofKindInputSchema = z.union([
  UploadedFileCanonicalProofKindSchema,
  z.literal('none'),
  LegacyUploadedFileProofKindSchema,
]);
export type UploadedFileProofKindInput = z.infer<typeof UploadedFileProofKindInputSchema>;

export type UploadedFileProofKind = UploadedFileCanonicalProofKind | 'none';

export function normalizeProofKind(
  value:
    | CanonicalProofKind
    | LegacyUploadedFileProofKind
    | 'source-proof'
    | 'structural-approximation',
): CanonicalProofKind {
  if (value === 'approximate-idml-preview' || value === 'structural-approximation') {
    return 'approximate-structural-idml';
  }
  if (value === 'source-proof') {
    return 'source-proof-pdf';
  }
  return value;
}

export function normalizeUploadedFileProofKind(
  value: UploadedFileProofKindInput | 'source-proof' | 'structural-approximation',
): UploadedFileProofKind {
  if (value === 'none') return 'none';
  if (value === 'source-proof' || value === 'source-proof-pdf') return 'source-proof-pdf';
  return 'approximate-structural-idml';
}

export const UploadedFileProofKindSchema = UploadedFileProofKindInputSchema.transform((value) =>
  normalizeUploadedFileProofKind(value),
);

export const UploadedFileKindSchema = z.enum(['idml', 'docx', 'pdf', 'image', 'unsupported']);
export type UploadedFileKind = z.infer<typeof UploadedFileKindSchema>;

export function isConsistentUploadedFileProofKind(
  kind: UploadedFileKind,
  proofKind: UploadedFileProofKind,
): boolean {
  if (proofKind === 'none') return true;
  if (kind === 'idml') return proofKind === 'approximate-structural-idml';
  if (kind === 'pdf') return proofKind === 'source-proof-pdf';
  return false;
}

export const UploadedFileRecordSchema = z
  .object({
    fileId: z.string().min(1),
    projectId: z.string().min(1),
    originalName: z.string().min(1),
    sanitizedName: z.string().min(1),
    kind: UploadedFileKindSchema,
    mimeType: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    sha256: z.string().min(1),
    uploadedAt: z.string(),
    status: z.enum(['importing', 'parsed', 'partially-parsed', 'unsupported', 'rejected']),
    proofKind: UploadedFileProofKindSchema,
    statusMessage: z.string().optional(),
    isSampleData: z.boolean(),
  })
  .superRefine((record, ctx) => {
    if (!isConsistentUploadedFileProofKind(record.kind, record.proofKind)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proofKind'],
        message: `UploadedFileRecord proofKind "${record.proofKind}" is inconsistent with file kind "${record.kind}"`,
      });
    }
  });

export type UploadedFileRecord = z.input<typeof UploadedFileRecordSchema>;
export type NormalizedUploadedFileRecord = z.output<typeof UploadedFileRecordSchema>;

export const ProjectRecordSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  publicationTitle: z.string().min(1),
  issnOrCode: z.string().optional(),
  createdAt: z.string(),
  isSampleData: z.boolean(),
});

export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

// ---------------------------------------------------------------------------
// 8. AI PROPOSAL CONTRACTS (Section 6.6 & 16)
// ---------------------------------------------------------------------------

export const AIArticleProposalSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  suggestedEditorialType: EditorialContentRoleSchema,
  recommendedArchetypeIds: z.array(z.string().min(1)).min(1),
  rationale: z.string().min(1),
  confidence: z.number().min(0).max(1),
  unknowns: z.array(z.string()),
  reviewRequired: z.literal(true),
});

export type AIArticleProposal = z.infer<typeof AIArticleProposalSchema>;
