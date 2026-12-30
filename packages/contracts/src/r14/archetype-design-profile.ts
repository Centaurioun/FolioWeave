import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';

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
