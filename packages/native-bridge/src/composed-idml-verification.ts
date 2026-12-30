export {
  ComposedIdmlVerificationError,
  NativeComposedFontSchema,
  NativeComposedInspectionReportSchema,
  NativeComposedPageSchema,
  NativeComposedParagraphSchema,
  NativeComposedSpreadSchema,
  NativeComposedStorySchema,
  NativeComposedTextFrameSchema,
  convertNativeBoundsToPoints,
  normalizeNativeFrameBoundsToPageLocalPt,
  resolveMeasurementUnitToPointsFactor,
  type ComposedIdmlVerificationErrorCode,
  type NativeComposedInspectionReport,
  type NativeComposedPage,
  type NativeComposedStory,
  type NativeComposedTextFrame,
  type NormalizedBoundsPt,
} from './r12/native-verification-contracts.ts';

export {
  buildAndVerifyIdmlToNativeIdentityMapping,
  buildIdmlPageIndexAndOriginLookup,
  normalizeNativeStoryContentsToParagraphs,
  normalizeStoryTextParagraphs,
  verifyNativeStoryTextFidelity,
  type BuildIdmlToNativeIdentityMappingOptions,
  type IdmlToNativeFrameMapping,
  type IdmlToNativeIdentityMapping,
  type NativeStoryTextFidelityResult,
} from './r12/story-identity-verification.ts';

export {
  verifyComposedNativeTypographyAndFonts,
  type ComposedNativeTypographyVerificationResult,
  type ExpectedStyleMetric,
  type VerifyComposedNativeTypographyOptions,
} from './r12/typography-font-observation.ts';

export {
  inspectComposedNativeDocument,
  measureIssueContinuity,
  reconcileNativeIssue,
  type InspectComposedNativeDocumentOptions,
} from './r12/document-lineage-observation.ts';
