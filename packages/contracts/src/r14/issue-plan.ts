import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';
import { validateVersionedIssuePlan } from './issue-plan-validation.ts';
import {
  IssuePlanDesignDnaBindingFields,
  validateIssuePlanDesignDnaFields,
} from '../issue-plan-design-dna.ts';

// ---------------------------------------------------------------------------
// 4. VERSIONED ISSUE PLAN CONTRACTS (Section 6.3 & 7)
// ---------------------------------------------------------------------------

export const EditorialSectionRoleSchema = z.enum([
  'editorial',
  'focus',
  'essay',
  'interview',
  'poetry',
  'review',
  'critique',
  'news',
  'reportage',
  'dossier',
  'arts',
  'colophon',
  'contents',
  'general',
  'other',
]);
export type EditorialSectionRole = z.infer<typeof EditorialSectionRoleSchema>;

export const SectionStartPageParitySchema = z.enum(['recto', 'verso', 'any']);
export type SectionStartPageParity = z.infer<typeof SectionStartPageParitySchema>;

export const IssueSectionConstraintSchema = z.object({
  sectionId: z.string().min(1),
  sectionLabel: z.string().min(1),
  sectionRole: EditorialSectionRoleSchema.optional(),
  orderIndex: z.number().int().nonnegative().optional(),
  locked: z.boolean().optional(),
  lockedStartPage: z.number().int().positive().optional(),
  startPageParity: SectionStartPageParitySchema.optional(),
  fixedPageCount: z.number().int().positive().optional(),
  minPageBudget: z.number().int().positive().optional(),
  maxPageBudget: z.number().int().positive().optional(),
});
export type IssueSectionConstraint = z.infer<typeof IssueSectionConstraintSchema>;

export const PageRangeEstimateSchema = z.object({
  min: z.number().int().positive(),
  max: z.number().int().positive(),
  source: z.literal('heuristic-unmeasured'),
  rationale: z.string().optional(),
});

export type PageRangeEstimate = z.infer<typeof PageRangeEstimateSchema>;

export const IssuePlanArticleItemSchema = z.object({
  articleId: z.string().min(1),
  position: z.number().int().positive(),
  sectionLabel: z.string().min(1),
  sectionId: z.string().min(1).optional(),
  archetypeCandidates: z.array(z.string().min(1)).min(1),
  estimatedPages: PageRangeEstimateSchema,
  targetIssueFileId: z.string().nullable().optional(),
  targetStoryId: z.string().nullable().optional(),
  bindingStatus: z.enum(['unassigned', 'inferred', 'confirmed']).default('unassigned'),
  locked: z.boolean(),
  reviewRequired: z.boolean(),
  notes: z.string().optional(),
});

export type IssuePlanArticleItem = z.infer<typeof IssuePlanArticleItemSchema>;

/** Reference only; producer profile content is resolved from a server-owned immutable catalog. */
export const CompositionProfileRefSchema = z.object({
  profileId: z.string().min(1),
  profileVersion: z.number().int().positive(),
  profileContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type CompositionProfileRef = z.infer<typeof CompositionProfileRefSchema>;

export const SAFE_ISSUE_PLAN_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const SafeIssuePlanIdSchema = z.string().regex(SAFE_ISSUE_PLAN_ID_PATTERN, 'INVALID_ISSUE_PLAN_ID');

// Explicit declarations for one placement. Neither a filename match nor an
// embedded XMP author establishes publication rights.
export const ImageEditorialSchema = z.object({
  rightsStatus: z.enum(['confirmed', 'pending', 'restricted']).optional(),
  captionText: z.string().max(1024).regex(/\S/).optional(),
  creditText: z.string().max(512).regex(/\S/).optional(),
  requireCaption: z.boolean().optional(),
  requireCredit: z.boolean().optional(),
}).strict();

export const PlannedImageSchema = z.object({
  articleId: z.string().min(1), manuscriptSha256: z.string().regex(/^[a-f0-9]{64}$/),
  layoutFileId: z.string().min(1), layoutSha256: z.string().regex(/^[a-f0-9]{64}$/),
  storyId: z.string().min(1), frameRef: z.string().regex(/^[a-f0-9]{64}$/),
  fileId: z.string().min(1), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  fit: z.enum(['contain', 'cover']), placement: z.literal('planned-only'),
  editorial: ImageEditorialSchema.optional(),
}).strict();

export const VersionedIssuePlanSchema = z.object({
  derivedFrom: z.object({
    planId: SafeIssuePlanIdSchema, version: z.number().int().positive(),
    purpose: z.enum(['manuscript-revision', 'continuation', 'profile-template']),
    changes: z.array(z.object({
      position: z.number().int().positive(), originalSha256: z.string().regex(/^[a-f0-9]{64}$/),
      replacementSha256: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict()).max(10),
  }).strict().optional(),
  publicationTemplate: z.object({
    profileDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    eraId: z.string().min(1).max(128), designVersion: z.number().int().positive(),
    layoutFileId: z.string().min(1), layoutSha256: z.string().regex(/^[a-f0-9]{64}$/),
    selectionDigest: z.string().regex(/^[a-f0-9]{64}$/),
    referenceHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(2).max(6),
  }).strict().optional(),
  plannedImages: z.array(PlannedImageSchema).max(100).optional(),
  schemaVersion: z.literal(SCHEMA_VERSION),
  planId: z.string().min(1),
  projectId: z.string().min(1),
  publicationId: z.string().min(1),
  issueTitle: z.string().min(1),
  issueNumber: z.string().min(1),
  version: z.number().int().positive(),
  updatedAt: z.string(),
  status: z.enum(['proposed', 'approved', 'processing', 'structurally-validated', 'native-verified', 'failed']),
  targetPageBudget: z.number().int().positive(),
  articles: z.array(IssuePlanArticleItemSchema),
  sectionConstraints: z.array(IssueSectionConstraintSchema).optional(),
  compositionProfileRef: CompositionProfileRefSchema.optional(),
  ...IssuePlanDesignDnaBindingFields,
  createdBy: z.enum(['user-authored', 'user-or-ai-proposal', 'sample-seed']),
  nativeLayoutVerified: z.literal(false),
  isSampleData: z.boolean(),
}).superRefine((plan, ctx) => {
  validateVersionedIssuePlan(plan, ctx);
  validateIssuePlanDesignDnaFields(plan, ctx);
});

export type VersionedIssuePlan = z.infer<typeof VersionedIssuePlanSchema>;

export const ReviewedSectionTransitionKindSchema = z.enum([
  'remove-section',
  'reassign-membership',
]);
export type ReviewedSectionTransitionKind = z.infer<typeof ReviewedSectionTransitionKindSchema>;

export const ReviewedSectionTransitionSchema = z.object({
  transitionType: ReviewedSectionTransitionKindSchema,
  affectedSectionIds: z.array(z.string().min(1)).min(1),
  reason: z.string().trim().min(1),
  confirmed: z.literal(true),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.affectedSectionIds).size !== value.affectedSectionIds.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['affectedSectionIds'],
      message: 'DUPLICATE_AFFECTED_SECTION_ID',
    });
  }
});
export type ReviewedSectionTransition = z.infer<typeof ReviewedSectionTransitionSchema>;

export const IssuePlanTransitionAuditRecordSchema = z.object({
  transitionId: z.string().min(1),
  planId: z.string().min(1),
  projectId: z.string().min(1),
  priorVersion: z.number().int().positive(),
  nextVersion: z.number().int().positive(),
  transitionType: ReviewedSectionTransitionKindSchema,
  affectedSectionIds: z.array(z.string().min(1)).min(1),
  reason: z.string().min(1),
  recordedAt: z.string().min(1),
}).strict();
export type IssuePlanTransitionAuditRecord = z.infer<typeof IssuePlanTransitionAuditRecordSchema>;
