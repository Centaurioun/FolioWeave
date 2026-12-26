import { z } from 'zod';
import { CanonicalProofKindSchema, SCHEMA_VERSION } from './common.ts';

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

export const VersionedIssuePlanSchema = z.object({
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
  createdBy: z.enum(['user-authored', 'user-or-ai-proposal', 'sample-seed']),
  nativeLayoutVerified: z.literal(false),
  isSampleData: z.boolean(),
}).superRefine((plan, ctx) => {
  const constraints = plan.sectionConstraints;
  if (!constraints) {
    plan.articles.forEach((article, index) => {
      if (article.sectionId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'SECTION_CONSTRAINT_MISSING' });
      }
    });
    return;
  }

  const sectionsById = new Map<string, IssueSectionConstraint>();
  const membership = new Map<string, string[]>();
  const sectionLabels = new Set(constraints.map((section) => section.sectionLabel));
  let minimumCommittedPages = 0;
  const orderIndexes = new Set<number>();

  constraints.forEach((section, index) => {
    if (sectionsById.has(section.sectionId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'sectionId'], message: 'DUPLICATE_SECTION_ID' });
    } else {
      sectionsById.set(section.sectionId, section);
    }
    if (section.orderIndex !== undefined) {
      if (orderIndexes.has(section.orderIndex)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'orderIndex'], message: 'DUPLICATE_SECTION_ORDER' });
      }
      orderIndexes.add(section.orderIndex);
    }
    if (section.minPageBudget !== undefined && section.maxPageBudget !== undefined && section.minPageBudget > section.maxPageBudget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_MIN_EXCEEDS_MAX' });
    }
    if (section.fixedPageCount !== undefined &&
        ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) ||
         (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_FIXED_BUDGET_CONFLICT' });
    }
    const minimum = section.fixedPageCount ?? section.minPageBudget ?? 0;
    minimumCommittedPages += minimum;
    if (minimum > plan.targetPageBudget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_MIN_EXCEEDS_ISSUE_BUDGET' });
    }
    if (section.lockedStartPage !== undefined) {
      if (section.lockedStartPage > plan.targetPageBudget) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'lockedStartPage'], message: 'SECTION_START_EXCEEDS_ISSUE_BUDGET' });
      }
      // FolioWeave's issue planner uses one-based logical pages: odd=recto, even=verso.
      const parity = section.startPageParity;
      if ((parity === 'recto' && section.lockedStartPage % 2 === 0) ||
          (parity === 'verso' && section.lockedStartPage % 2 !== 0)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'lockedStartPage'], message: 'SECTION_START_PARITY_CONFLICT' });
      }
    }
  });

  if (minimumCommittedPages > plan.targetPageBudget) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints'], message: 'SECTION_MINIMUMS_EXCEED_ISSUE_BUDGET' });
  }

  plan.articles.forEach((article, index) => {
    if (article.sectionId) {
      const section = sectionsById.get(article.sectionId);
      if (!section) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'UNKNOWN_SECTION_ID' });
        return;
      }
      if (article.sectionLabel !== section.sectionLabel) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionLabel'], message: 'SECTION_LABEL_IDENTITY_MISMATCH' });
      }
      const members = membership.get(section.sectionId) ?? [];
      members.push(article.articleId);
      membership.set(section.sectionId, members);
    } else if (sectionLabels.has(article.sectionLabel)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'SECTION_ID_REQUIRED_FOR_CONSTRAINED_LABEL' });
    }
  });

  constraints.forEach((section, index) => {
    if (!membership.has(section.sectionId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'sectionId'], message: 'SECTION_WITHOUT_MEMBERS' });
    }
  });

  const orderedSections = constraints
    .map((section, index) => ({ section, stableOrder: section.orderIndex ?? index }))
    .sort((a, b) => a.stableOrder - b.stableOrder);
  for (let index = 1; index < orderedSections.length; index++) {
    const previous = orderedSections[index - 1].section;
    const current = orderedSections[index].section;
    if (previous.lockedStartPage === undefined || current.lockedStartPage === undefined) continue;
    const earliestNextStart = previous.lockedStartPage + (previous.fixedPageCount ?? 1);
    if (current.lockedStartPage < earliestNextStart) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints'], message: 'SECTION_ORDER_START_CONFLICT' });
    }
  }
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

// ---------------------------------------------------------------------------
// 8. ARTICLE CLASSIFICATION CONTRACTS (Roadmap #31)
// ---------------------------------------------------------------------------

export const ArticleRoleSchema = z.enum([
  'headline',
  'subtitle',
  'byline',
  'lead',
  'heading',
  'body',
  'pullQuote',
  'caption',
  'table',
  'footnote',
  'endnote',
  'reference',
  'unsupported',
]);
export type ArticleRole = z.infer<typeof ArticleRoleSchema>;

export const ArticleClassificationStatusSchema = z.enum([
  'classified',
  'uncertain',
  'not-found',
  'unsupported',
  'review-required',
]);
export type ArticleClassificationStatus = z.infer<typeof ArticleClassificationStatusSchema>;

export const ArticleClassificationEvidenceSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  parentSourceBlockId: z.string().optional(),
  ledgerBlockId: z.string().optional(),
  sourcePath: z.string().optional(),
  basis: z.string().min(1),
});
export type ArticleClassificationEvidence = z.infer<typeof ArticleClassificationEvidenceSchema>;

export function ArticleClassificationFieldSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.object({
    value: valueSchema.nullable(),
    status: ArticleClassificationStatusSchema,
    confidence: z.number().min(0).max(1).nullable(),
    evidence: z.array(ArticleClassificationEvidenceSchema),
    rationale: z.string(),
  });
}

export interface ArticleClassificationField<T> {
  value: T | null;
  status: ArticleClassificationStatus;
  confidence: number | null;
  evidence: ArticleClassificationEvidence[];
  rationale: string;
}

export const ArticleRoleAssignmentSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  role: ArticleRoleSchema,
  status: ArticleClassificationStatusSchema,
  confidence: z.number().min(0).max(1).nullable(),
  evidence: z.array(ArticleClassificationEvidenceSchema),
});
export type ArticleRoleAssignment = z.infer<typeof ArticleRoleAssignmentSchema>;

export const ArticleImageClassificationSchema = z.object({
  imageId: z.string().min(1),
  targetPath: z.string().min(1),
  sourceBlockIds: z.array(z.string()),
  relationship: z.enum(['linked', 'ambiguous', 'unlinked']),
  relationshipStatus: z.enum(['linked', 'ambiguous', 'unlinked']).optional(),
});
export type ArticleImageClassification = z.infer<typeof ArticleImageClassificationSchema>;

export const ManuscriptMetricsSchema = z.object({
  wordCount: z.number().int().nonnegative(),
  characterCount: z.number().int().nonnegative(),
  paragraphCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  tableCount: z.number().int().nonnegative(),
  footnoteCount: z.number().int().nonnegative(),
  hasSubtitle: z.boolean(),
  hasByline: z.boolean(),
  pullquoteCount: z.number().int().nonnegative().default(0),
  referenceCount: z.number().int().nonnegative().default(0),
});
export type ManuscriptMetrics = z.infer<typeof ManuscriptMetricsSchema>;

export const ArticleClassificationReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  sourceSha256: z.string().min(1),
  articleType: ArticleClassificationFieldSchema(z.string()),
  sectionRole: ArticleClassificationFieldSchema(z.string()).optional(),
  headline: ArticleClassificationFieldSchema(z.string()),
  subtitleSpot: ArticleClassificationFieldSchema(z.string()).optional(),
  byline: ArticleClassificationFieldSchema(z.string()).optional(),
  body: ArticleClassificationFieldSchema(z.array(z.string())),
  manuscriptMetrics: ManuscriptMetricsSchema,
  images: z.array(ArticleImageClassificationSchema),
  captions: ArticleClassificationFieldSchema(
    z.union([
      z.array(z.string()),
      z.array(z.object({ sourceBlockId: z.string(), text: z.string() })),
    ])
  ),
  editorialRoles: z.array(ArticleRoleAssignmentSchema),
  reviewRequired: z.boolean(),
  refusalReasons: z.array(z.string()).optional(),
  // Additive compatibility fields
  source: z.object({
    fileId: z.string(),
    fileName: z.string(),
    sha256: z.string(),
  }),
  traceability: z.object({
    sourceByteSha256: z.string(),
    sourceTextSha256: z.string().nullable(),
    ledgerFingerprint: z.string().nullable(),
  }),
  fields: z.record(z.string(), z.any()),
  coverage: z.object({
    totalFields: z.number(),
    classifiedFields: z.number(),
    uncertainFields: z.number(),
    notFoundFields: z.number(),
    percent: z.number(),
    totalSourceBlocks: z.number(),
    blocksWithClassifiedRole: z.number(),
    sourceBlockPercent: z.number(),
  }),
  uncertainty: z.array(z.object({
    field: z.string(),
    reason: z.string(),
    sourceBlockIds: z.array(z.string()),
  })),
});
export type ArticleClassificationReport = z.infer<typeof ArticleClassificationReportSchema>;

// ---------------------------------------------------------------------------
// 9. PACKAGE 6 — WHOLE-ISSUE PLANNING, DESIGN DNA ADAPTER, PAGE-FIT & BUDGET
//    OPTIMIZATION CONTRACTS (Roadmap #32, #33 Offline Foundation, #34)
// ---------------------------------------------------------------------------

/**
 * Honest evidence classification for page-fit and layout measurements (#33).
 * Offline engines may ONLY emit 'heuristic-unmeasured' or 'approximate-structural-idml'.
 * 'native-app-verified' requires verified Adobe InDesign host execution evidence.
 */
export const PageFitEvidenceClassificationSchema = z.enum([
  'heuristic-unmeasured',
  ...CanonicalProofKindSchema.options,
]);
export type PageFitEvidenceClassification = z.infer<typeof PageFitEvidenceClassificationSchema>;

export const OfflinePageFitEvidenceClassificationSchema = z.enum([
  'heuristic-unmeasured',
  'approximate-structural-idml',
]);
export type OfflinePageFitEvidenceClassification = z.infer<typeof OfflinePageFitEvidenceClassificationSchema>;

export const HeuristicOversetRiskSchema = z.enum([
  'unknown-unmeasured',
  'low-heuristic',
  'moderate-heuristic',
  'high-heuristic',
]);
export type HeuristicOversetRisk = z.infer<typeof HeuristicOversetRiskSchema>;

export const PageFitMeasurementRecordSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  archetypeId: z.string().min(1).optional(),
  estimatedPages: PageRangeEstimateSchema,
  evidenceClassification: OfflinePageFitEvidenceClassificationSchema,
  oversetRisk: HeuristicOversetRiskSchema,
  wordCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  tableCount: z.number().int().nonnegative(),
  footnoteCount: z.number().int().nonnegative(),
  uncalibratedDesignDnaAffinity: z.number().min(0).max(1).nullable().optional(),
  nativeLayoutVerified: z.literal(false),
  rationale: z.string().min(1),
  warnings: z.array(z.string()).default([]),
});
export type PageFitMeasurementRecord = z.infer<typeof PageFitMeasurementRecordSchema>;

export const DesignDnaLifecycleStatusSchema = z.enum([
  'inferred',
  'approved',
  'rejected',
  'sample',
]);
export type DesignDnaLifecycleStatus = z.infer<typeof DesignDnaLifecycleStatusSchema>;

export const DesignDnaRecommendationSchema = z.object({
  archetypeId: z.string().min(1),
  label: z.string().min(1),
  pageCount: z.number().int().min(1).max(16),
  heuristicAffinityScore: z.number().min(0).max(1),
  sourceIssueId: z.string().min(1),
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  designEraId: z.string().min(1),
  reviewLifecycleStatus: DesignDnaLifecycleStatusSchema,
  supportCount: z.number().int().nonnegative().optional(),
  factorRationales: z.array(z.string()),
});
export type DesignDnaRecommendation = z.infer<typeof DesignDnaRecommendationSchema>;

export const DesignDnaDiagnosticReasonSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  candidateArchetypeId: z.string().optional(),
  disqualificationDetail: z.string().optional(),
});
export type DesignDnaDiagnosticReason = z.infer<typeof DesignDnaDiagnosticReasonSchema>;

export const DesignDnaRetrievalResultSchema = z.object({
  status: z.enum(['matched', 'no-match']),
  targetDesignEraId: z.string().min(1),
  recommendations: z.array(DesignDnaRecommendationSchema),
  diagnosticReasons: z.array(DesignDnaDiagnosticReasonSchema),
  recommendedAction: z.string().optional(),
});
export type DesignDnaRetrievalResult = z.infer<typeof DesignDnaRetrievalResultSchema>;

export const LockedArticleConstraintSchema = z.object({
  articleId: z.string().min(1),
  lockedPosition: z.number().int().positive().optional(),
  lockedStartPage: z.number().int().positive().optional(),
  startPageParity: SectionStartPageParitySchema.optional(),
  lockedSectionLabel: z.string().min(1).optional(),
  lockedArchetypeId: z.string().min(1).optional(),
  fixedPageCount: z.number().int().positive().optional(),
  targetIssueFileId: z.string().min(1).nullable().optional(),
  targetStoryId: z.string().min(1).nullable().optional(),
});
export type LockedArticleConstraint = z.infer<typeof LockedArticleConstraintSchema>;

export const PlannedArticlePlacementSchema = z.object({
  articleId: z.string().min(1),
  position: z.number().int().positive(),
  sectionId: z.string().min(1),
  sectionLabel: z.string().min(1),
  sectionRole: EditorialSectionRoleSchema,
  startPageMin: z.number().int().positive(),
  endPageMin: z.number().int().positive(),
  startPageMax: z.number().int().positive(),
  endPageMax: z.number().int().positive(),
  parityPaddingBeforeMin: z.number().int().nonnegative().default(0),
  estimatedPages: PageRangeEstimateSchema,
  pageFitRecord: PageFitMeasurementRecordSchema,
  archetypeCandidates: z.array(z.string().min(1)).min(1),
  bindingStatus: z.enum(['unassigned', 'inferred', 'confirmed']),
  locked: z.boolean(),
  reviewRequired: z.boolean(),
  noMatchDiagnostics: z.array(DesignDnaDiagnosticReasonSchema).default([]),
  provenanceVerified: z.boolean(),
  notes: z.string().optional(),
});
export type PlannedArticlePlacement = z.infer<typeof PlannedArticlePlacementSchema>;

export const PlannedSectionSummarySchema = z.object({
  sectionId: z.string().min(1),
  sectionLabel: z.string().min(1),
  sectionRole: EditorialSectionRoleSchema,
  orderIndex: z.number().int().nonnegative(),
  articleIds: z.array(z.string().min(1)),
  startPageMin: z.number().int().positive(),
  endPageMin: z.number().int().positive(),
  startPageMax: z.number().int().positive(),
  endPageMax: z.number().int().positive(),
  estimatedMinPages: z.number().int().nonnegative(),
  estimatedMaxPages: z.number().int().nonnegative(),
  parityPaddingPages: z.number().int().nonnegative(),
  locked: z.boolean(),
  lockedStartPage: z.number().int().positive().optional(),
  fixedPageCount: z.number().int().positive().optional(),
  minPageBudget: z.number().int().positive().optional(),
  maxPageBudget: z.number().int().positive().optional(),
  startPageParity: SectionStartPageParitySchema,
});
export type PlannedSectionSummary = z.infer<typeof PlannedSectionSummarySchema>;

export const ConstraintViolationCodeSchema = z.enum([
  'CONFLICTING_LOCKED_SECTIONS',
  'CONFLICTING_LOCKED_ARTICLES',
  'LOCKED_POSITION_OUT_OF_BOUNDS',
  'SECTION_PAGE_BUDGET_VIOLATION',
  'LOCKED_START_PAGE_OUT_OF_BOUNDS',
  'LOCKED_START_PAGE_PARITY_CONFLICT',
  'LOCKED_START_PAGE_PRECEDING_OVERFLOW',
  'FIXED_SECTION_EXCEEDS_CAPACITY',
  'FIXED_SECTION_UNDERFLOW',
  'OVERSUBSCRIBED_PAGE_BUDGET',
  'HEURISTIC_MAX_EXCEEDS_BUDGET',
  'INVALID_PAGE_RANGE',
  'DUPLICATE_ARTICLE_ID',
  'MISSING_KNOWN_ARTICLE',
  'UNKNOWN_ARTICLE_ID',
  'MISSING_OR_UNSUPPORTED_ARCHETYPE',
  'CROSS_ERA_CONTAMINATION_PREVENTED',
  'STALE_PLAN_VERSION',
  'UNSUPPORTED_DOCX_CONTENT',
  'UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED',
  'HUMAN_APPROVAL_REQUIRED_FOR_PLAN',
]);
export type ConstraintViolationCode = z.infer<typeof ConstraintViolationCodeSchema>;

export const ConstraintDiagnosticSchema = z.object({
  code: ConstraintViolationCodeSchema,
  severity: z.enum(['error', 'warning']),
  message: z.string().min(1),
  affectedArticleIds: z.array(z.string()).default([]),
  affectedSectionIds: z.array(z.string()).default([]),
});
export type ConstraintDiagnostic = z.infer<typeof ConstraintDiagnosticSchema>;

export const AlternativeIssuePlanProposalSchema = z.object({
  candidateId: z.string().min(1),
  strategy: z.enum([
    'primary-balanced',
    'compact-minimum-pages',
    'parity-packed',
    'defer-unlocked-overflow',
    'conservative-review-gated',
  ]),
  label: z.string().min(1),
  explanation: z.string().min(1),
  tradeoffs: z.array(z.string()),
  resolvedViolationCodes: z.array(ConstraintViolationCodeSchema),
  deferredArticleIds: z.array(z.string()).default([]),
  totalMinPages: z.number().int().nonnegative(),
  totalMaxPages: z.number().int().nonnegative(),
  fitsTargetBudgetAtMin: z.boolean(),
  fitsTargetBudgetAtMax: z.boolean(),
  plan: VersionedIssuePlanSchema,
  placements: z.array(PlannedArticlePlacementSchema),
  sections: z.array(PlannedSectionSummarySchema),
});
export type AlternativeIssuePlanProposal = z.infer<typeof AlternativeIssuePlanProposalSchema>;

export const BudgetValidationAndOptimizationReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  valid: z.boolean(),
  feasible: z.boolean(),
  targetPageBudget: z.number().int().positive(),
  totalMinPages: z.number().int().nonnegative(),
  totalMaxPages: z.number().int().nonnegative(),
  totalParityPaddingPages: z.number().int().nonnegative(),
  remainingMinBudgetPages: z.number().int(),
  remainingMaxBudgetPages: z.number().int(),
  evidenceClassification: z.literal('heuristic-unmeasured'),
  nativeLayoutVerified: z.literal(false),
  diagnostics: z.array(ConstraintDiagnosticSchema),
  warnings: z.array(z.string()),
  alternativePlans: z.array(AlternativeIssuePlanProposalSchema),
});
export type BudgetValidationAndOptimizationReport = z.infer<typeof BudgetValidationAndOptimizationReportSchema>;

export const WholeIssuePlanningResultSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  plan: VersionedIssuePlanSchema,
  placements: z.array(PlannedArticlePlacementSchema),
  sections: z.array(PlannedSectionSummarySchema),
  classifications: z.array(ArticleClassificationReportSchema),
  budgetReport: BudgetValidationAndOptimizationReportSchema,
  candidatePlans: z.array(AlternativeIssuePlanProposalSchema).min(1),
  humanApprovalRequired: z.literal(true),
  nativeLayoutVerified: z.literal(false),
  targetDesignEraId: z.string().optional(),
});
export type WholeIssuePlanningResult = z.infer<typeof WholeIssuePlanningResultSchema>;

export const StoryContinuationAlternativeKindSchema = z.enum([
  'preserve-existing-threading',
  'review-required-continuation-page',
]);
export const StoryFlowFitEvidenceSchema = z.enum([
  'measured', 'heuristic-unmeasured', 'unknown', 'requires-native-verification',
]);
export const StoryContinuationAlternativeSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  proposalId: z.string().regex(/^[0-9a-f]{64}$/),
  rank: z.number().int().positive().max(2),
  kind: StoryContinuationAlternativeKindSchema,
  articleId: z.string().min(1),
  sourceArticleSha256: z.string().regex(/^[0-9a-f]{64}$/),
  sourcePlanId: z.string().min(1),
  sourcePlanVersion: z.number().int().positive(),
  sourcePlanDigest: z.string().regex(/^[0-9a-f]{64}$/),
  sourceIdmlSha256: z.string().regex(/^[0-9a-f]{64}$/),
  targetStoryId: z.string().min(1),
  observedStructure: z.object({
    frameIds: z.array(z.string().min(1)),
    pageIds: z.array(z.string().min(1)),
    spreadIds: z.array(z.string().min(1)),
    pageAssignmentStatus: z.enum(['resolved', 'ambiguous', 'unsupported', 'unavailable']),
    geometryEvidenceStatus: z.enum(['available', 'approximate', 'ambiguous', 'unsupported', 'unavailable']),
  }),
  proposedStructure: z.object({
    kind: z.enum(['preserve-observed', 'hypothetical-continuation']),
    hypotheticalFrameSlots: z.array(z.string().min(1)),
    hypotheticalPageSlots: z.array(z.string().min(1)),
  }),
  budgetImpact: z.object({
    pageDelta: z.number().int().nonnegative(),
    projectedTotalMaxPages: z.number().int().nonnegative(),
    targetPageBudget: z.number().int().positive(),
    fitsHeuristicMaximum: z.boolean(),
  }),
  fitEvidence: StoryFlowFitEvidenceSchema,
  oversetRisk: HeuristicOversetRiskSchema,
  constraints: z.array(z.string()),
  unknownMeasurements: z.array(z.string().min(1)),
  rationale: z.string().min(1),
  humanReviewRequired: z.literal(true),
  nativeVerificationRequired: z.boolean(),
});
export const StoryContinuationDiagnosticSchema = z.object({
  code: z.enum([
    'stale-plan-version', 'source-hash-mismatch', 'article-not-in-plan', 'unconfirmed-story-binding',
    'article-hash-mismatch', 'story-binding-mismatch', 'plan-digest-mismatch',
    'unsupported-docx-content', 'story-flow-not-verified', 'locked-article', 'locked-section',
    'page-budget-exhausted', 'section-budget-exceeded', 'whole-issue-schedule-required', 'whole-issue-schedule-mismatch', 'section-constraint-conflict', 'optimizer-infeasible',
  ]),
  message: z.string().min(1),
});
export const StoryContinuationPlanningResultSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.enum(['proposed', 'refused']),
  sourcePlanVersion: z.number().int().positive(),
  sourceIdmlSha256: z.string().min(1),
  alternatives: z.array(StoryContinuationAlternativeSchema).max(2),
  diagnostics: z.array(StoryContinuationDiagnosticSchema),
  nativeLayoutVerified: z.literal(false),
});
export type StoryContinuationAlternativeKind = z.infer<typeof StoryContinuationAlternativeKindSchema>;
export type StoryFlowFitEvidence = z.infer<typeof StoryFlowFitEvidenceSchema>;
export type StoryContinuationAlternative = z.infer<typeof StoryContinuationAlternativeSchema>;
export type StoryContinuationDiagnostic = z.infer<typeof StoryContinuationDiagnosticSchema>;
export type StoryContinuationPlanningResult = z.infer<typeof StoryContinuationPlanningResultSchema>;
