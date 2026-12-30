import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';
import { EditorialContentRoleSchema } from './archetype-design-profile.ts';
import {
  AISuggestionSourceSchema,
  AISuggestionMatchStatusSchema,
  AISuggestionJobModeSchema,
  AISuggestionJobStateSchema,
  AISuggestionFallbackReasonSchema,
  createAISuggestionContracts,
  type AISuggestionSource,
  type AISuggestionMatchStatus,
  type AISuggestionJobMode,
  type AISuggestionJobState,
  type AISuggestionFallbackReason,
} from '../ai-suggestion-jobs.ts';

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

export {
  AISuggestionSourceSchema,
  AISuggestionMatchStatusSchema,
  AISuggestionJobModeSchema,
  AISuggestionJobStateSchema,
  AISuggestionFallbackReasonSchema,
  type AISuggestionSource,
  type AISuggestionMatchStatus,
  type AISuggestionJobMode,
  type AISuggestionJobState,
  type AISuggestionFallbackReason,
};

const { AIArticleProposalSchema, AISuggestionJobSchema } = createAISuggestionContracts(
  SCHEMA_VERSION,
  EditorialContentRoleSchema,
);

export { AIArticleProposalSchema, AISuggestionJobSchema };
export type AIArticleProposal = z.infer<typeof AIArticleProposalSchema>;
export type AISuggestionJob = z.infer<typeof AISuggestionJobSchema>;
