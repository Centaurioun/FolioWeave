import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const SafeIdSchema = z.string().trim().min(1).max(160);

export const SUPPORTED_NON_FONT_LINK_EXTENSIONS = [
  'png',
  'jpg',
  'jpeg',
  'pdf',
  'ai',
  'psd',
  'tif',
  'tiff',
  'eps',
] as const;

export const SupportedNonFontLinkExtensionSchema = z.enum(SUPPORTED_NON_FONT_LINK_EXTENSIONS);
export type SupportedNonFontLinkExtension = z.infer<typeof SupportedNonFontLinkExtensionSchema>;

export const NativeStoryTargetCheckSchema = z.object({
  storyId: SafeIdSchema,
  isActiveVisible: z.boolean(),
  storyContext: z.enum([
    'document-active',
    'orphan',
    'master-spread-only',
    'hidden-only',
    'unknown',
  ]),
  visibleFrameCount: z.number().int().nonnegative(),
  frameIds: z.array(SafeIdSchema).max(512),
  checkStatus: z.enum([
    'verified-active',
    'rejected-orphan',
    'rejected-master-only',
    'rejected-hidden',
    'rejected-missing',
  ]),
}).strict();
export type NativeStoryTargetCheck = z.infer<typeof NativeStoryTargetCheckSchema>;

export const NativeStyleBindingMappingSchema = z.object({
  sourceRef: Sha256HexSchema,
  targetStyleRef: Sha256HexSchema,
  targetStyleName: z.string().trim().min(1).max(160).optional(),
}).strict();

export const NativeArticlePlacementSpecSchema = z.object({
  articleId: SafeIdSchema,
  position: z.number().int().positive(),
  docxFileId: SafeIdSchema,
  docxSha256: Sha256HexSchema,
  targetStoryId: SafeIdSchema,
  storyCheck: NativeStoryTargetCheckSchema.optional(),
  archetypeId: SafeIdSchema.optional(),
  expectedStartPage: z.number().int().positive().optional(),
  expectedEndPage: z.number().int().positive().optional(),
  paragraphMappings: z.array(NativeStyleBindingMappingSchema).max(256).default([]),
  characterMappings: z.array(NativeStyleBindingMappingSchema).max(256).default([]),
}).strict();
export type NativeArticlePlacementSpec = z.infer<typeof NativeArticlePlacementSpecSchema>;

export const NativeFontReconciliationEntrySchema = z.object({
  fontFamily: z.string().trim().min(1).max(160),
  fontStyle: z.string().trim().min(1).max(80).optional(),
  fullName: z.string().trim().min(1).max(256),
  inDocumentFontList: z.boolean(),
  inCharacterRangeFonts: z.boolean(),
  documentStatus: z.enum(['installed', 'missing', 'substituted', 'unknown']),
  reconciliationStatus: z.enum([
    'verified-installed',
    'missing-from-system',
    'character-range-mismatch',
    'document-list-only',
    'unknown',
  ]),
  affectedStoryIds: z.array(SafeIdSchema).max(256).default([]),
}).strict();
export type NativeFontReconciliationEntry = z.infer<typeof NativeFontReconciliationEntrySchema>;

export const NativeImageCropBoundsSchema = z.object({
  topPt: z.number().finite(),
  leftPt: z.number().finite(),
  bottomPt: z.number().finite(),
  rightPt: z.number().finite(),
}).strict();

export const NativeImagePlacementSpecSchema = z.object({
  frameRef: Sha256HexSchema,
  assetSha256: Sha256HexSchema,
  extension: SupportedNonFontLinkExtensionSchema,
  fit: z.enum(['contain', 'cover']),
  minimumPpi: z.number().positive().finite().optional(),
  measuredEffectivePpi: z.number().positive().finite().optional(),
  cropBounds: NativeImageCropBoundsSchema.optional(),
  captionText: z.string().max(1024).optional(),
  creditText: z.string().max(512).optional(),
  articleId: SafeIdSchema.optional(),
  pageIndex: z.number().int().nonnegative(),
}).strict();
export type NativeImagePlacementSpec = z.infer<typeof NativeImagePlacementSpecSchema>;

export const NativeReflowAdjustmentRecordSchema = z.object({
  adjustmentId: SafeIdSchema,
  articlePosition: z.number().int().positive(),
  strategy: z.enum([
    'tracking',
    'leading',
    'keep-options',
    'column-balance',
    'image-scale',
    'frame-continuation',
  ]),
  appliedValue: z.string().trim().min(1).max(128),
  attempts: z.number().int().min(1).max(20),
  oversetBefore: z.boolean(),
  oversetAfter: z.boolean(),
  rolledBack: z.boolean(),
  rollbackReason: z.string().trim().min(1).max(256).optional(),
}).strict();
export type NativeReflowAdjustmentRecord = z.infer<typeof NativeReflowAdjustmentRecordSchema>;

export const NativeFolioMismatchSchema = z.object({
  label: z.string().trim().min(1).max(160),
  expectedPage: z.string().trim().min(1).max(64),
  actualPage: z.string().trim().min(1).max(64).nullable(),
}).strict();

export const NativeArticleStartSchema = z.object({
  storyId: SafeIdSchema,
  pageIndex: z.number().int().nonnegative(),
  pageLabel: z.string().min(1).max(64),
}).strict();

export const NativeTocAndFolioConvergenceSchema = z.object({
  converged: z.boolean(),
  articleStarts: z.array(NativeArticleStartSchema).max(500).optional(),
  layoutConverged: z.boolean().optional(),
  tocContentVerified: z.boolean().optional(),
  iterations: z.number().int().nonnegative(),
  maxIterations: z.number().int().positive(),
  tocEntriesCount: z.number().int().nonnegative(),
  mismatchedFolios: z.array(NativeFolioMismatchSchema).max(512).default([]),
  blankUnexpectedPages: z.array(z.number().int().positive()).max(512).default([]),
}).strict();
export type NativeTocAndFolioConvergence = z.infer<typeof NativeTocAndFolioConvergenceSchema>;

export const NativeProofPageImageSchema = z.object({
  pageNumber: z.number().int().positive(),
  pageLabel: z.string().max(64).nullable(),
  pngArtifactId: SafeIdSchema.optional(),
  pngSha256: Sha256HexSchema,
  widthPx: z.number().int().positive(),
  heightPx: z.number().int().positive(),
  dpi: z.number().positive().finite(),
}).strict();
export type NativeProofPageImage = z.infer<typeof NativeProofPageImageSchema>;

export const NativePreflightSummarySchema = z.object({
  passed: z.boolean(),
  oversetStories: z.number().int().nonnegative(),
  missingFonts: z.number().int().nonnegative(),
  brokenLinks: z.number().int().nonnegative(),
  lowResolutionImages: z.number().int().nonnegative(),
  emptyFrames: z.number().int().nonnegative(),
  warnings: z.array(z.string().max(512)).max(512).default([]),
  errors: z.array(z.string().max(512)).max(512).default([]),
}).strict();
export type NativePreflightSummary = z.infer<typeof NativePreflightSummarySchema>;

export const NativeCompositionRequestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: SafeIdSchema,
  jobId: z.string().uuid(),
  projectId: SafeIdSchema,
  planId: SafeIdSchema,
  expectedPlanVersion: z.number().int().positive(),
  sourceLayoutFileId: SafeIdSchema,
  sourceLayoutSha256: Sha256HexSchema,
  sourceLayoutFormat: z.enum(['indd', 'idml']),
  articles: z.array(NativeArticlePlacementSpecSchema).min(1).max(1000),
  images: z.array(NativeImagePlacementSpecSchema).max(4997).default([]),
  allowBoundedReflow: z.boolean().default(true),
  maxReflowAttempts: z.number().int().min(0).max(20).default(6),
  verifyTocConvergence: z.boolean().default(true),
  renderProofPngs: z.boolean().default(true),
  pdfExportPreset: z.string().trim().min(1).max(128).default('[High Quality Print]'),
  publicationApproved: z.literal(false).default(false),
  printReady: z.literal(false).default(false),
}).strict();
export type NativeCompositionRequest = z.infer<typeof NativeCompositionRequestSchema>;

export const NativeCompositionReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: SafeIdSchema,
  jobId: z.string().uuid(),
  projectId: SafeIdSchema,
  planId: SafeIdSchema,
  planVersion: z.number().int().positive(),
  status: z.enum([
    'succeeded',
    'completed-with-warnings',
    'failed',
    'rolled-back',
    'reconciliation-required',
  ]),
  proofClassification: z.enum([
    'native-app-verified',
    'rendered-unverified-origin',
    'unverified-origin',
    'approximate-structural-idml',
    'source-proof-pdf',
  ]),
  derivativeIndd: z.object({
    path: z.string().min(1).max(1024),
    sha256: Sha256HexSchema,
    sizeBytes: z.number().int().positive(),
    reopenVerified: z.boolean(),
  }).strict().optional(),
  pdfProof: z.object({
    path: z.string().min(1).max(1024),
    sha256: Sha256HexSchema,
    sizeBytes: z.number().int().positive(),
    pageCount: z.number().int().positive(),
  }).strict().optional(),
  proofPages: z.array(NativeProofPageImageSchema).max(2000).default([]),
  storyChecks: z.array(NativeStoryTargetCheckSchema).max(2000).default([]),
  fontReconciliation: z.array(NativeFontReconciliationEntrySchema).max(2000).default([]),
  imagePlacements: z.array(NativeImagePlacementSpecSchema).max(4997).default([]),
  reflowAdjustments: z.array(NativeReflowAdjustmentRecordSchema).max(1000).default([]),
  tocAndFolios: NativeTocAndFolioConvergenceSchema,
  preflight: NativePreflightSummarySchema,
  publicationApproved: z.literal(false),
  printReady: z.literal(false),
  completedAt: z.string().datetime(),
}).strict();
export type NativeCompositionReport = z.infer<typeof NativeCompositionReportSchema>;
