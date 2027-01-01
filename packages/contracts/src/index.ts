export {
  normalizeStyleName,
  collapseStyleName,
  classifyEditorialSlotRole,
  type EditorialSlotRole,
  type ClassifyEditorialSlotRoleOptions,
} from './style-normalization.ts';
export { CompositionProfileCatalogItemSchema, type CompositionProfileCatalogItem } from './composition-profiles.ts';

export { SCHEMA_VERSION } from './r14/schema-version.ts';

export const PROJECT_NAME_MAX_LENGTH = 256;
export const PUBLICATION_TITLE_MAX_LENGTH = 512;
export const ISSUE_TITLE_MAX_LENGTH = 512;
export const ISSUE_NUMBER_MAX_LENGTH = 32;

function isHighSurrogateCodeUnit(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/**
 * Trim oversized legacy display metadata to a schema bound without splitting
 * UTF-16 surrogate pairs at the boundary.
 */
export function normalizeBoundedDisplayText(value: string, maxLength: number): string {
  if (typeof value !== 'string') {
    return value;
  }
  if (maxLength <= 0) {
    return '';
  }
  if (value.length <= maxLength) {
    return value;
  }
  let end = maxLength;
  if (isHighSurrogateCodeUnit(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

export {
  ProvenanceStatusSchema,
  ArchetypeSourceEvidenceSchema,
  EditorialContentRoleSchema,
  LayoutArchetypeSchema,
  DesignRuleSchema,
  DesignProfileSchema,
  type ProvenanceStatus,
  type ArchetypeSourceEvidence,
  type EditorialContentRole,
  type LayoutArchetype,
  type DesignRule,
  type DesignProfile,
} from './r14/archetype-design-profile.ts';

export {
  ZipManifestEntrySchema,
  IdmlStoryRecordSchema,
  IdmlTextFrameRecordSchema,
  IdmlImageFrameRecordSchema,
  IdmlSpreadRecordSchema,
  IdmlStyleRecordSchema,
  IdmlValidationFindingSchema,
  IdmlInspectionReportSchema,
  StoryFlowStatusSchema,
  StoryFlowDiagnosticSchema,
  StoryFlowAnalysisSchema,
  type ZipManifestEntry,
  type IdmlStoryRecord,
  type IdmlTextFrameRecord,
  type IdmlImageFrameRecord,
  type IdmlSpreadRecord,
  type IdmlStyleRecord,
  type IdmlValidationFinding,
  type IdmlInspectionReport,
  type StoryFlowStatus,
  type StoryFlowDiagnostic,
  type StoryFlowAnalysis,
} from './r14/idml-inspection.ts';

export {
  ContentSegmentRoleSchema,
  DocxTrackedRevisionSchema,
  ContentSegmentSchema,
  DocxLossAccountingSchema,
  StructuredArticleSchema,
  type ContentSegmentRole,
  type DocxTrackedRevision,
  type ContentSegment,
  type DocxLossAccounting,
  type StructuredArticle,
} from './r14/docx-content.ts';

export {
  EditorialSectionRoleSchema,
  SectionStartPageParitySchema,
  IssueSectionConstraintSchema,
  PageRangeEstimateSchema,
  IssuePlanArticleItemSchema,
  CompositionProfileRefSchema,
  SAFE_ISSUE_PLAN_ID_PATTERN,
  SafeIssuePlanIdSchema,
  PlannedImageSchema,
  VersionedIssuePlanSchema,
  ReviewedSectionTransitionKindSchema,
  ReviewedSectionTransitionSchema,
  IssuePlanTransitionAuditRecordSchema,
  type EditorialSectionRole,
  type SectionStartPageParity,
  type IssueSectionConstraint,
  type PageRangeEstimate,
  type IssuePlanArticleItem,
  type CompositionProfileRef,
  type VersionedIssuePlan,
  type ReviewedSectionTransitionKind,
  type ReviewedSectionTransition,
  type IssuePlanTransitionAuditRecord,
} from './r14/issue-plan.ts';

export {
  EditOperationSchema,
  evaluateOperationPreconditions,
  validatePreserveConstraints,
  validateStoryTarget,
  type EditOperation,
  type SemanticDocumentContext,
  type RenderStatus,
  type RenderJobRequest,
  type RenderArtifact,
  type RendererAdapter,
} from './r14/edit-operations.ts';

export {
  CompositionBlockDispositionSchema,
  CompositionBlockAccountingSchema,
  CompositionStyleMappingSchema,
  IssueCompositionRoleStyleMappingSchema,
  resolveIssueCompositionStyleMapping,
  IssueCompositionBlockSchema,
  CompositionCapabilityFlagsSchema,
  DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  CompositionEmphasisStyleMappingsSchema,
  CompiledManuscriptRunFormattingSchema,
  CompiledManuscriptRunSchema,
  CompiledManuscriptBlockSchema,
  CompiledManuscriptIrMetadataSchema,
  CompiledManuscriptCompositionContractSchema,
  CompositionJobMetadataSchema,
  IssueCompositionArticleSchema,
  IssueCompositionRequestSchema,
  canonicalizeIssueCompositionProposal,
  digestIssueCompositionProposal,
  digestDocxLossAccountingReport,
  IssueCompositionLifecycleSchema,
  CompositionProducerBindingSchema,
  IssueCompositionRecordV2Schema,
  LegacyIssueCompositionRecordSchema,
  IssueCompositionRecordSchema,
  isIssueCompositionRecordComplete,
  type CompositionBlockDisposition,
  type CompositionBlockAccounting,
  type CompositionStyleMapping,
  type CompositionCapabilityFlags,
  type CompositionEmphasisStyleMappings,
  type CompiledManuscriptRunFormatting,
  type CompiledManuscriptRun,
  type CompiledManuscriptBlock,
  type CompiledManuscriptIrMetadata,
  type CompiledManuscriptCompositionContract,
  type CompositionJobMetadata,
  type IssueCompositionRequest,
  type CompositionProducerBinding,
  type IssueCompositionRecordV2,
  type IssueCompositionRecord,
} from './r14/issue-composition.ts';

export {
  NativeJobStateSchema,
  NativeHostChannelSessionSchema,
  IdmlInddLineageScopeSchema,
  IdmlInddLineageFileSnapshotSchema,
  IdmlInddLineageApprovalScopeSchema,
  IdmlInddLineageRecordSchema,
  NativeJobRecordSchema,
  NativeJobEventSchema,
  NativeArtifactMetadataSchema,
  isAllowedNativeJobTransition,
  type NativeJobState,
  type NativeHostChannelSession,
  type IdmlInddLineageScope,
  type IdmlInddLineageApprovalScope,
  type IdmlInddLineageRecord,
  type NativeJobRecord,
  type NativeJobEvent,
  type NativeArtifactMetadata,
} from './r14/native-jobs.ts';

export {
  NativeTargetSchema,
  NativeInspectionRequestSchema,
  NativeInspectionLimitsSchema,
  NativeInspectionBoundedRequestSchema,
  NativeFieldValueSchema,
  NativeInspectionProvenanceSchema,
  NativeCoordinateContextSchema,
  NativeSpreadRecordSchema,
  NativePageRecordSchema,
  NativeObjectRecordSchema,
  NativeFrameRecordSchema,
  NativeStoryRecordSchema,
  NativeStyleRecordSchema,
  NativeCollectionSchema,
  NativeInspectionErrorSchema,
  type NativeTarget,
  type NativeInspectionRequest,
  type NativeInspectionLimits,
  type NativeInspectionBoundedRequest,
  type NativeFieldValue,
  type NativeInspectionProvenance,
  type NativeCoordinateContext,
  type NativeSpreadRecord,
  type NativePageRecord,
  type NativeObjectRecord,
  type NativeFrameRecord,
  type NativeStoryRecord,
  type NativeStyleRecord,
  type NativeCollection,
  type NativeInspectionError,
} from './r14/native-inspection-schemas.ts';

export {
  NativeInspectionEnvelopeSchema,
  type NativeInspectionEnvelope,
} from './r14/native-inspection-validation.ts';

export { safeParseNativeInspectionEnvelope } from './r14/native-inspection-safe-parse.ts';

export {
  CanonicalProofKindSchema,
  LegacyUploadedFileProofKindSchema,
  UploadedFileCanonicalProofKindSchema,
  UploadedFileProofKindInputSchema,
  normalizeProofKind,
  normalizeUploadedFileProofKind,
  UploadedFileProofKindSchema,
  UploadedFileKindSchema,
  isConsistentUploadedFileProofKind,
  UploadedFileRecordSchema,
  ProjectRecordSchema,
  AIProposalMatchStatusSchema,
  AIArticleProposalSchema,
  type CanonicalProofKind,
  type LegacyUploadedFileProofKind,
  type UploadedFileCanonicalProofKind,
  type UploadedFileProofKindInput,
  type UploadedFileProofKind,
  type UploadedFileKind,
  type UploadedFileRecord,
  type NormalizedUploadedFileRecord,
  type ProjectRecord,
  type AIProposalMatchStatus,
  type AIArticleProposal,
} from './r14/project-files-and-ai.ts';

export {
  LayoutProvenanceSchema,
  ArchetypeSlotSchema,
  ProvenanceRichLayoutArchetypeSchema,
  SynthesizedDesignRuleSchema,
  ArchetypeLibrarySchema,
  DesignEraSchema,
  StyleDriftReportSchema,
  ArchetypeRetrievalRequestSchema,
  ScoredCandidateArchetypeSchema,
  NoMatchDiagnosticReasonSchema,
  ArchetypeRetrievalResultSchema,
  type LayoutProvenance,
  type ArchetypeSlot,
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
  type ArchetypeLibrary,
  type DesignEra,
  type StyleDriftReport,
  type ArchetypeRetrievalRequest,
  type ScoredCandidateArchetype,
  type NoMatchDiagnosticReason,
  type ArchetypeRetrievalResult,
} from './r14/design-dna.ts';

export {
  ArticleRoleSchema,
  ArticleClassificationStatusSchema,
  ArticleClassificationEvidenceSchema,
  ArticleClassificationFieldSchema,
  ArticleRoleAssignmentSchema,
  ArticleImageClassificationSchema,
  ManuscriptMetricsSchema,
  ArticleClassificationReportSchema,
  type ArticleRole,
  type ArticleClassificationStatus,
  type ArticleClassificationEvidence,
  type ArticleClassificationField,
  type ArticleRoleAssignment,
  type ArticleImageClassification,
  type ManuscriptMetrics,
  type ArticleClassificationReport,
} from './r14/article-classification.ts';

export {
  PageFitEvidenceClassificationSchema,
  OfflinePageFitEvidenceClassificationSchema,
  HeuristicOversetRiskSchema,
  PageFitMeasurementRecordSchema,
  DesignDnaLifecycleStatusSchema,
  DesignDnaRecommendationSchema,
  DesignDnaDiagnosticReasonSchema,
  DesignDnaRetrievalResultSchema,
  LockedArticleConstraintSchema,
  PlannedArticlePlacementSchema,
  PlannedSectionSummarySchema,
  ConstraintViolationCodeSchema,
  ConstraintDiagnosticSchema,
  AlternativeIssuePlanProposalSchema,
  BudgetValidationAndOptimizationReportSchema,
  WholeIssuePlanningResultSchema,
  StoryContinuationAlternativeKindSchema,
  StoryFlowFitEvidenceSchema,
  StoryContinuationAlternativeSchema,
  StoryContinuationDiagnosticSchema,
  StoryContinuationPlanningResultSchema,
  type PageFitEvidenceClassification,
  type OfflinePageFitEvidenceClassification,
  type HeuristicOversetRisk,
  type PageFitMeasurementRecord,
  type DesignDnaLifecycleStatus,
  type DesignDnaRecommendation,
  type DesignDnaDiagnosticReason,
  type DesignDnaRetrievalResult,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  type PlannedSectionSummary,
  type ConstraintViolationCode,
  type ConstraintDiagnostic,
  type AlternativeIssuePlanProposal,
  type BudgetValidationAndOptimizationReport,
  type WholeIssuePlanningResult,
  type StoryContinuationAlternativeKind,
  type StoryFlowFitEvidence,
  type StoryContinuationAlternative,
  type StoryContinuationDiagnostic,
  type StoryContinuationPlanningResult,
} from './r14/whole-issue-planning.ts';

export {
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
  assertNoDuplicateRawJsonKeys,
  sha256Utf8NfcJson,
  parseAndValidateCanonicalJson,
  type CanonicalizationErrorCode,
  type NegativePredicateErrorCode,
  type CanonicalizeOptions,
} from './r14/canonical-json.ts';

export {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  haveMatchingNativeAuthorityContractReferences,
  isValidNativeProducerAuthority,
  isValidNativeProducerAuthorityPair,
  ApprovalClaimStateSchema,
  isAllowedApprovalClaimTransition,
  StrictEditOperationSchema,
  ApprovalScopeContractSchema,
  ApprovalScopeStrictAdmissionSchema,
  TargetSafetyFactsSchema,
  ApprovalAdmissionEnvelopeSchema,
  buildResolvedTargetProjection,
  buildAdmissionRequestDigestPayload,
  buildAdmissionBindingDigestPayload,
  APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR,
  type NativeAuthorityContractReference,
  type NativePublishingProducer,
  type ApprovalClaimState,
  type TargetSafetyFacts,
  type ApprovalAdmissionEnvelope,
} from './r14/approval-admission.ts';

export {
  ActionableErrorDetailValueSchema,
  ActionableErrorPayloadSchema,
  buildActionableError,
  createPaginationEnvelopeSchema,
  GenericPaginationEnvelopeSchema,
  type ActionableErrorPayload,
  type PaginationEnvelope,
} from './r14/api-envelope.ts';

export {
  PORTABLE_PUBLICATION_PROFILE_BUNDLE_FORMAT,
  PublicationEraSummarySchema,
  PublicationSourceDigestSchema,
  PublicationRecurringSectionSchema,
  PublicationFixedPageSchema,
  PublicationAdSlotSchema,
  PublicationExceptionRuleSchema,
  PublicationProfileSchema,
  PortablePublicationProfileBundleSchema,
  type PublicationEraSummary,
  type PublicationSourceDigest,
  type PublicationRecurringSection,
  type PublicationFixedPage,
  type PublicationAdSlot,
  type PublicationExceptionRule,
  type PublicationProfile,
  type PortablePublicationProfileBundle,
} from './r14/publication-profile.ts';

export {
  ReferenceCandidateKindSchema,
  ReferenceCandidateFormatSchema,
  ReferenceLinkedAssetSummarySchema,
  ReferenceStyleSummarySchema,
  ReferenceDuplicateLinkSchema,
  ReferenceCandidateAssessmentSchema,
  ReferenceFolderAssessmentResultSchema,
  type ReferenceCandidateKind,
  type ReferenceCandidateFormat,
  type ReferenceLinkedAssetSummary,
  type ReferenceStyleSummary,
  type ReferenceDuplicateLink,
  type ReferenceCandidateAssessment,
  type ReferenceFolderAssessmentResult,
} from './r14/reference-assessment.ts';

export {
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
  SupportedNonFontLinkExtensionSchema,
  NativeStoryTargetCheckSchema,
  NativeStyleBindingMappingSchema,
  NativeArticlePlacementSpecSchema,
  NativeFontReconciliationEntrySchema,
  NativeImageCropBoundsSchema,
  NativeImagePlacementSpecSchema,
  NativeReflowAdjustmentRecordSchema,
  NativeFolioMismatchSchema,
  NativeTocAndFolioConvergenceSchema,
  NativeProofPageImageSchema,
  NativePreflightSummarySchema,
  NativeCompositionRequestSchema,
  NativeCompositionReportSchema,
  type SupportedNonFontLinkExtension,
  type NativeStoryTargetCheck,
  type NativeArticlePlacementSpec,
  type NativeFontReconciliationEntry,
  type NativeImagePlacementSpec,
  type NativeReflowAdjustmentRecord,
  type NativeTocAndFolioConvergence,
  type NativeProofPageImage,
  type NativePreflightSummary,
  type NativeCompositionRequest,
  type NativeCompositionReport,
} from './r14/native-composition-delivery.ts';
