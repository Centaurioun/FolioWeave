import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const SafeLabelSchema = z.string().trim().min(1).max(256);

export const ReferenceCandidateKindSchema = z.enum([
  'interior',
  'cover',
  'backup',
  'proof-pdf',
  'unknown',
]);
export type ReferenceCandidateKind = z.infer<typeof ReferenceCandidateKindSchema>;

export const ReferenceCandidateFormatSchema = z.enum(['indd', 'idml', 'pdf']);
export type ReferenceCandidateFormat = z.infer<typeof ReferenceCandidateFormatSchema>;

export const ReferenceLinkedAssetSummarySchema = z.object({
  totalLinks: z.number().int().nonnegative(),
  missingLinks: z.number().int().nonnegative(),
  outOfDateLinks: z.number().int().nonnegative(),
  supportedExtensions: z.array(z.string().trim().min(1).max(16)).max(32),
}).strict();
export type ReferenceLinkedAssetSummary = z.infer<typeof ReferenceLinkedAssetSummarySchema>;

export const ReferenceStyleSummarySchema = z.object({
  paragraphStyleCount: z.number().int().nonnegative(),
  characterStyleCount: z.number().int().nonnegative(),
  objectStyleCount: z.number().int().nonnegative(),
  sampleStyleNames: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
}).strict();
export type ReferenceStyleSummary = z.infer<typeof ReferenceStyleSummarySchema>;

export const ReferenceDuplicateLinkSchema = z.object({
  relatedCandidateId: z.string().trim().min(1).max(128),
  relationship: z.enum([
    'exact-sha256',
    'same-content-lineage',
    'backup-of',
    'companion-proof',
  ]),
  sha256: Sha256HexSchema,
}).strict();
export type ReferenceDuplicateLink = z.infer<typeof ReferenceDuplicateLinkSchema>;

export const ReferenceCandidateAssessmentSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  candidateId: z.string().trim().min(1).max(128),
  relativePath: SafeLabelSchema,
  displayName: SafeLabelSchema,
  format: ReferenceCandidateFormatSchema,
  sha256: Sha256HexSchema,
  fileSizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string().datetime().optional(),
  classification: ReferenceCandidateKindSchema,
  pageCount: z.number().int().nonnegative().nullable(),
  linkedAssets: ReferenceLinkedAssetSummarySchema,
  styles: ReferenceStyleSummarySchema,
  duplicateLinks: z.array(ReferenceDuplicateLinkSchema).max(64).default([]),
  confidenceScore: z.number().min(0).max(1).finite(),
  selectionRationale: z.string().trim().min(1).max(1024),
  selectedAsCanonical: z.boolean(),
  disqualificationReasons: z.array(z.string().trim().min(1).max(256)).max(32).default([]),
}).strict();
export type ReferenceCandidateAssessment = z.infer<typeof ReferenceCandidateAssessmentSchema>;

export const ReferenceFolderAssessmentResultSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  assessmentId: z.string().trim().min(1).max(128),
  folderDigest: Sha256HexSchema,
  selectedCandidateId: z.string().trim().min(1).max(128).nullable(),
  requiresHumanTiebreak: z.boolean(),
  tiebreakReason: z.string().trim().min(1).max(512).optional(),
  candidates: z.array(ReferenceCandidateAssessmentSchema).max(256),
  preservedAlternatives: z.array(ReferenceCandidateAssessmentSchema).max(256),
  assessedAt: z.string().datetime(),
}).strict();
export type ReferenceFolderAssessmentResult = z.infer<typeof ReferenceFolderAssessmentResultSchema>;
