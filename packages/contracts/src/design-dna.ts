import { z } from 'zod';
import { EditorialContentRoleSchema, ProvenanceStatusSchema, SCHEMA_VERSION } from './common.ts';

// ---------------------------------------------------------------------------
// 1. ARCHETYPE & DESIGN PROFILE CONTRACTS (Section 2 & 6.1)
// ---------------------------------------------------------------------------


export const ArchetypeSourceEvidenceSchema = z.object({
  issueId: z.string().min(1),
  pageIndex: z.number().int().nonnegative(),
  sourceFileHash: z.string().min(1),
  spreadId: z.string().optional(),
  note: z.string().optional(),
});

export type ArchetypeSourceEvidence = z.infer<typeof ArchetypeSourceEvidenceSchema>;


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
// DESIGN DNA ENGINE CONTRACTS (Package 5: #15, #16, #17, #22)
// ---------------------------------------------------------------------------

export const LayoutProvenanceSchema = z.object({
  issueId: z.string().min(1),
  issueFileName: z.string().min(1),
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/i, 'Must be a 64-char hex SHA-256 hash'),
  spreadId: z.string().min(1),
  pageId: z.string().min(1).optional(),
  pageNumber: z.number().int().positive().optional(),
  storyId: z.string().optional(),
  frameIds: z.array(z.string().min(1)),
  measurementConfidence: z.number().min(0).max(1).optional(),
  extractedAt: z.string(),
  reviewLifecycleStatus: z.enum(['inferred', 'approved', 'rejected', 'sample']),
  reviewedBy: z.string().optional(),
  reviewNote: z.string().optional(),
});
export type LayoutProvenance = z.infer<typeof LayoutProvenanceSchema>;

export const ArchetypeSlotSchema = z.object({
  slotId: z.string().min(1),
  role: z.enum([
    'headline', 'subtitle', 'byline', 'lead-paragraph', 'body-flow',
    'pullquote', 'author-bio', 'footnote-zone', 'hero-image',
    'secondary-image', 'author-portrait', 'thumbnail', 'caption', 'table-zone'
  ]),
  isRequired: z.boolean(),
  relativeBounds: z.object({
    top: z.number().min(0).max(1),
    left: z.number().min(0).max(1),
    bottom: z.number().min(0).max(1),
    right: z.number().min(0).max(1),
  }).nullable(),
  coordinateSpace: z.enum(['page', 'spread']).optional(),
  columnSpan: z.number().int().positive().optional(),
  targetFrameId: z.string().optional(),
  pageId: z.string().min(1).optional(),
});
export type ArchetypeSlot = z.infer<typeof ArchetypeSlotSchema>;

export const ProvenanceRichLayoutArchetypeSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  archetypeId: z.string().min(1),
  designEraId: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  granularity: z.enum(['single-page', 'spread']),
  pageCount: z.union([z.literal(1), z.literal(2)]),
  contentRole: EditorialContentRoleSchema,
  provenance: LayoutProvenanceSchema,
  secondaryEvidence: z.array(LayoutProvenanceSchema).default([]),

  // Spatial & Grid Metrics
  grid: z.object({
    columnCount: z.number().int().min(1).max(6).optional(),
    columnWidthPt: z.number().positive().optional(),
    gutterWidthPt: z.number().nonnegative().optional(),
    baselineGridPt: z.number().positive().nullable(),
    marginsPt: z.object({
      top: z.number().nonnegative(),
      bottom: z.number().nonnegative(),
      inside: z.number().nonnegative(),
      outside: z.number().nonnegative(),
    }).optional(),
  }),

  // Density & Ratios
  metrics: z.object({
    whitespaceRatio: z.number().min(0).max(1).optional(),
    imageOccupancyRatio: z.number().min(0).max(1).optional(),
    liveAreaRatio: z.number().min(0).max(1).optional(),
    characterCapacityEstimate: z.number().int().positive().optional(),
    wordCapacityEstimate: z.number().int().positive().optional(),
  }),

  // Typography Cascade Profile
  typography: z.object({
    bodyFontFamily: z.string().min(1).optional(),
    bodyPointSizePt: z.number().positive().optional(),
    bodyLeadingPt: z.number().positive().optional(),
    headingFontFamily: z.string().min(1).optional(),
    headingPointSizePt: z.number().positive().optional(),
    appliedParagraphStyles: z.array(z.string()),
    appliedCharacterStyles: z.array(z.string()),
  }),

  // Slots & Constraints
  slots: z.array(ArchetypeSlotSchema),
  hardConstraints: z.object({
    minWords: z.number().int().nonnegative().optional(),
    maxWords: z.number().int().positive().optional(),
    minImages: z.number().int().nonnegative(),
    maxImages: z.number().int().nonnegative(),
    requiresOpener: z.boolean().optional(),
    supportsTables: z.boolean().optional(),
    supportsFootnotes: z.boolean().optional(),
  }),
  softConstraints: z.object({
    optimalWords: z.number().int().positive().optional(),
    targetWhitespaceRatio: z.number().min(0).max(1).optional(),
    preferredImageOrientation: z.enum(['landscape', 'portrait', 'square', 'any']),
  }),

  adjustableGeometry: z.boolean().default(true),
  supportCount: z.number().int().nonnegative().optional(),
  measurementAvailability: z.object({
    pageDimensions: z.enum(['measured', 'unknown']),
    margins: z.enum(['measured', 'unknown']),
    grid: z.enum(['measured', 'unknown']),
    imageOccupancy: z.enum(['measured', 'unknown']),
    whitespace: z.enum(['measured', 'unknown']),
    typography: z.enum(['measured', 'partial', 'unknown']),
    wordCapacity: z.enum(['estimated', 'unknown']),
  }).optional(),
  status: ProvenanceStatusSchema,
});
export type ProvenanceRichLayoutArchetype = z.infer<typeof ProvenanceRichLayoutArchetypeSchema>;

export const SynthesizedDesignRuleSchema = z.object({
  ruleId: z.string().min(1),
  designEraId: z.string().min(1),
  category: z.enum(['typography', 'grid', 'margins', 'folio', 'imagery', 'hierarchy']),
  title: z.string().min(1),
  rationale: z.string().min(1),
  enforcement: z.enum(['hard', 'soft']),
  predicate: z.object({
    metricName: z.string().min(1),
    operator: z.enum(['equals', 'range', 'lessThanOrEqual', 'greaterThanOrEqual', 'oneOf']),
    expectedValue: z.union([z.number(), z.string(), z.array(z.string()), z.tuple([z.number(), z.number()])]),
    unit: z.enum(['pt', 'mm', 'ratio', 'count', 'string']),
  }),
  provenance: LayoutProvenanceSchema,
  supportCount: z.number().int().nonnegative(),
  supportingSources: z.array(ArchetypeSourceEvidenceSchema).optional(),
  confidence: z.number().min(0).max(1).optional(),
  confidenceAvailability: z.enum(['measured', 'uncalibrated']).optional(),
  status: ProvenanceStatusSchema.default('inferred-candidate'),
});
export type SynthesizedDesignRule = z.infer<typeof SynthesizedDesignRuleSchema>;

export const ArchetypeLibrarySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  libraryId: z.string().min(1),
  publicationName: z.string().min(1),
  updatedAt: z.string(),
  archetypes: z.array(ProvenanceRichLayoutArchetypeSchema),
  rules: z.array(SynthesizedDesignRuleSchema),
});
export type ArchetypeLibrary = z.infer<typeof ArchetypeLibrarySchema>;

export const DesignEraSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  eraId: z.string().min(1),
  publicationName: z.string().min(1),
  label: z.string().min(1),
  startIssueNumber: z.number().int().positive(),
  endIssueNumber: z.number().int().positive().nullable(), // null indicates ongoing current era
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  issueCount: z.number().int().positive(),
  contributingIssueHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/i)),
  baselineGeometry: z.object({
    trimWidthMm: z.number().positive(),
    trimHeightMm: z.number().positive(),
    defaultColumns: z.number().int().min(1).max(6),
    defaultMarginsMm: z.object({
      top: z.number().nonnegative(),
      bottom: z.number().nonnegative(),
      inside: z.number().nonnegative(),
      outside: z.number().nonnegative(),
    }),
  }),
  baselineTypography: z.object({
    primaryBodyFontFamily: z.string().min(1),
    primaryBodySizePt: z.number().positive(),
    primaryLeadingPt: z.number().positive(),
    primaryHeadlineFontFamily: z.string().min(1),
  }),
  archetypeIds: z.array(z.string().min(1)),
  status: z.enum(['active-current', 'historical-locked', 'proposed-regime']),
});
export type DesignEra = z.infer<typeof DesignEraSchema>;

export const StyleDriftReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  reportId: z.string().min(1),
  fromEraId: z.string().min(1),
  toEraId: z.string().min(1),
  calculatedAt: z.string(),
  classification: z.enum([
    'identical',
    'compatible-evolution',
    'breaking-redesign',
  ]),
  geometricDrift: z.number().min(0).max(1),
  typographicDrift: z.number().min(0).max(1),
  layoutDrift: z.number().min(0).max(1),
  compositeDriftScore: z.number().min(0).max(1),
  geometricShift: z.object({
    pageSizeChanged: z.boolean(),
    widthDeltaMm: z.number(),
    heightDeltaMm: z.number(),
    marginsChanged: z.boolean(),
  }),
  gridShift: z.object({
    columnCountChanged: z.boolean(),
    fromColumns: z.number(),
    toColumns: z.number(),
    gutterDeltaMm: z.number(),
  }),
  typographicShift: z.object({
    bodyFontChanged: z.boolean(),
    fromBodyFont: z.string(),
    toBodyFont: z.string(),
    sizeDeltaPt: z.number(),
    leadingDeltaPt: z.number(),
  }),
  warnings: z.array(z.string()),
});
export type StyleDriftReport = z.infer<typeof StyleDriftReportSchema>;

export const ArchetypeRetrievalRequestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  requestId: z.string().min(1),
  targetDesignEraId: z.string().min(1),
  editorialContentRole: EditorialContentRoleSchema,
  manuscriptMetrics: z.object({
    wordCount: z.number().int().nonnegative(),
    characterCount: z.number().int().nonnegative(),
    paragraphCount: z.number().int().nonnegative(),
    imageCount: z.number().int().nonnegative(),
    tableCount: z.number().int().nonnegative(),
    footnoteCount: z.number().int().nonnegative(),
    hasSubtitle: z.boolean(),
    hasByline: z.boolean(),
    pullquoteCount: z.number().int().nonnegative().default(0),
  }),
  editorialPreferences: z.object({
    targetPageBudget: z.union([
      z.number().int().positive(),
      z.tuple([z.number().int().positive(), z.number().int().positive()]),
    ]),
    allowPageBudgetFlexibility: z.boolean().default(false),
    preferredColumns: z.number().int().min(1).max(6).optional(),
    minimumConfidenceThreshold: z.number().min(0).max(1).default(0.50),
  }),
});
export type ArchetypeRetrievalRequest = z.infer<typeof ArchetypeRetrievalRequestSchema>;

export const ScoredCandidateArchetypeSchema = z.object({
  rank: z.number().int().positive(),
  archetypeId: z.string().min(1),
  label: z.string().min(1),
  overallScore: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  factorBreakdown: z.object({
    roleFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), rationale: z.string() }),
    wordCountFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), optimalWords: z.number().nullable(), manuscriptWords: z.number(), rationale: z.string() }),
    imageFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), slotsAvailable: z.number(), imagesProvided: z.number(), rationale: z.string() }),
    structuralFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), rationale: z.string() }),
    pageBudgetFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), archetypePages: z.number(), budgetPages: z.number(), rationale: z.string() }),
  }),
  provenance: LayoutProvenanceSchema,
  suggestedAdjustments: z.array(z.string()),
});
export type ScoredCandidateArchetype = z.infer<typeof ScoredCandidateArchetypeSchema>;

export const NoMatchDiagnosticReasonSchema = z.object({
  code: z.enum([
    'NO_ARCHETYPES_IN_ERA',
    'HARD_CONSTRAINT_VIOLATION',
    'WORD_OVERSET_EXCESSIVE',
    'WORD_UNDERSET_EXCESSIVE',
    'IMAGE_SLOT_DEFICIT',
    'ROLE_MISMATCH_ALL',
    'SCORE_BELOW_CONFIDENCE_THRESHOLD',
    'TABLES_UNSUPPORTED_IN_ERA',
    'FOOTNOTES_UNSUPPORTED_IN_ERA',
    'PAGE_BUDGET_MISMATCH',
  ]),
  message: z.string().min(1),
  candidateArchetypeId: z.string().optional(),
  disqualificationDetail: z.string().optional(),
});
export type NoMatchDiagnosticReason = z.infer<typeof NoMatchDiagnosticReasonSchema>;

export const ArchetypeRetrievalResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('matched'),
    requestId: z.string().min(1),
    targetDesignEraId: z.string().min(1),
    candidates: z.array(ScoredCandidateArchetypeSchema).min(1),
  }),
  z.object({
    status: z.literal('no-match'),
    requestId: z.string().min(1),
    targetDesignEraId: z.string().min(1),
    diagnosticReasons: z.array(NoMatchDiagnosticReasonSchema).min(1),
    closestDisqualifiedCandidates: z.array(ScoredCandidateArchetypeSchema).max(5),
    recommendedAction: z.string().min(1),
  }),
]);
export type ArchetypeRetrievalResult = z.infer<typeof ArchetypeRetrievalResultSchema>;

