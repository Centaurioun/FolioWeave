import { z } from 'zod';
import { ImageEditorialSchema } from './r14/issue-plan.ts';

export const ProposalHash = z.string().regex(/^[a-f0-9]{64}$/);
export const ProposalId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const label = z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+$/u);
export const ProjectDraft = z.object({
  name: label, publicationTitle: label,
}).strict();
export const IssueDraft = z.object({
  projectId: ProposalId, issueTitle: label, issueNumber: label.max(32),
  targetPageBudget: z.number().int().min(1).max(2000),
  manuscripts: z.array(z.object({ fileId: ProposalId, sourceSha256: ProposalHash,
    section: label.max(80) }).strict()).min(1).max(100),
}).strict();
export const InboxSelection = z.object({
  projectId: ProposalId,
  files: z.array(z.object({
    reference: ProposalHash, sha256: ProposalHash, name: label.max(120),
    folders: z.array(label.max(255)).min(1).max(7).optional(),
    sizeBytes: z.number().int().positive().max(25 * 1024 * 1024),
  }).strict()).min(1).max(40),
}).strict();
export const LayoutSelection = z.object({
  projectId: ProposalId, planId: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
  expectedVersion: z.number().int().positive(), layoutFileId: ProposalId, layoutSha256: ProposalHash,
}).strict();
export const BindingDraft = LayoutSelection.extend({
  assignments: z.array(z.object({
    fileId: ProposalId, sourceSha256: ProposalHash, storyRef: ProposalHash,
  }).strict()).min(1).max(100),
});
export const CompositionDraft = LayoutSelection.extend({
  templateTypography: z.object({ spacerParagraphRef: ProposalHash.optional() }).strict().optional(),
  styles: z.array(z.object({ sourceRef: ProposalHash, paragraphRef: ProposalHash }).strict()).min(1).max(150),
  emphasis: z.object({
    bold: ProposalHash.optional(), italic: ProposalHash.optional(), underline: ProposalHash.optional(),
    boldItalic: ProposalHash.optional(), boldUnderline: ProposalHash.optional(),
    italicUnderline: ProposalHash.optional(), boldItalicUnderline: ProposalHash.optional(),
  }).strict().optional(),
  characterStyles: z.array(z.object({
    sourceRef: ProposalHash, characterRef: ProposalHash,
  }).strict()).max(80).optional(),
});
export const LayoutReview = z.object({
  continuation: z.object({
    sourcePages: z.number().int().positive(), outputPages: z.number().int().positive(),
    frames: z.number().int().positive(), budget: z.number().int().positive(),
  }).strict().optional(),
  imageInstructions: z.object({
    total: z.number().int().nonnegative(), outdatedBindings: z.number().int().nonnegative(),
    cropRequests: z.number().int().nonnegative(), placementVerified: z.literal(false),
  }).strict().optional(),
  remainders: z.object({
    visibleWithText: z.number().int().nonnegative(), otherWithText: z.number().int().nonnegative(),
    unresolvedFrames: z.number().int().nonnegative(), ambiguousStories: z.number().int().nonnegative(),
    reviewCount: z.number().int().nonnegative(), total: z.number().int().nonnegative(),
    examples: z.array(z.object({
      pages: z.array(z.string().max(64)).max(8), characters: z.number().int().nonnegative(),
    }).strict()).max(8),
  }).strict().optional(),
  issue: z.string().max(160), layout: z.string().max(160),
  targets: z.array(z.object({
    manuscript: z.string().max(160), story: z.string().max(160), pages: z.array(z.string().max(64)).max(12),
    projectedCharacters: z.number().int().nonnegative().optional(),
    pageLabelCount: z.number().int().nonnegative().optional(),
    priorCharacters: z.number().int().nonnegative(), sourceBlocks: z.number().int().nonnegative(),
  }).strict()).max(100),
  mappings: z.array(z.string().max(320)).max(240),
  typography: z.array(z.object({
    manuscript: z.string().max(160), properties: z.array(z.string().max(64)).max(32),
    blankCount: z.number().int().nonnegative(), spacerStyle: z.string().max(160).nullable(),
    reviewDigest: ProposalHash,
  }).strict()).max(100).optional(),
}).strict();
export type LayoutReview = z.infer<typeof LayoutReview>;
export const RevisionDraft = LayoutSelection.pick({ projectId: true, planId: true, expectedVersion: true }).extend({
  replacements: z.array(z.object({
    position: z.number().int().positive(), originalSha256: ProposalHash,
    fileId: ProposalId, sourceSha256: ProposalHash,
  }).strict()).min(1).max(10),
});
const count = z.number().int().nonnegative();
export const RevisionReview = z.object({
  affectedImages: count, issue: z.string().max(160), draftTitle: z.string().max(160), unchanged: count,
  minPages: count, maxPages: count, targetPages: count, warningCount: count,
  changes: z.array(z.object({
    position: count, original: z.string().max(160), revised: z.string().max(160),
    originalBlocks: count, revisedBlocks: count, ranges: count, formatting: count,
    notesChanged: z.boolean(), addedMedia: count, removedMedia: count, inspectObjects: z.boolean(),
    previousTarget: z.boolean(), previousMin: count, previousMax: count, nextMin: count, nextMax: count,
    disposition: z.string().max(120),
  }).strict()).max(10),
}).strict();
export const ImagePlanDraft = LayoutSelection.extend({
  assignments: z.array(z.object({
    position: count.positive(), frameRef: ProposalHash, fileId: ProposalId, sourceSha256: ProposalHash,
    fit: z.enum(['contain', 'cover']),
    editorial: ImageEditorialSchema.optional(),
  }).strict()).max(40),
  remove: z.array(ProposalHash).max(100),
});
const PreviewRectangle = z.object({
  left: z.number().finite(), top: z.number().finite(),
  width: z.number().finite().positive(), height: z.number().finite().positive(),
}).strict();
export const ImageFramePreview = z.object({
  evidence: z.literal('approximate-structural-idml'),
  framePoints: z.object({ width: z.number().finite().positive(), height: z.number().finite().positive() }).strict().optional(),
  pageRatio: z.number().finite().positive(), target: PreviewRectangle,
  story: z.array(PreviewRectangle).max(16), nearby: z.array(PreviewRectangle).max(16),
}).strict();
export type ImageFramePreview = z.infer<typeof ImageFramePreview>;
export const ImagePlanReview = z.object({
  issue: z.string().max(160), layout: z.string().max(160), retained: count,
  changes: z.array(z.object({
    preview: ImageFramePreview.optional(),
    operation: z.enum(['add', 'replace', 'remove']), frameRef: ProposalHash,
    page: z.string().max(64), manuscript: z.string().max(160),
    fileName: z.string().max(160), previousName: z.string().max(160).optional(),
    fileId: ProposalId.optional(), fit: z.enum(['contain', 'cover']),
    hasExistingLink: z.boolean(), sameStoryPage: z.boolean(),
  }).strict()).max(140),
}).strict();
export const ReferenceEraDraft = z.object({
  projectId: ProposalId, expectedStateVersion: count, label,
  references: z.array(z.object({ fileId: ProposalId, sourceSha256: ProposalHash }).strict()).min(2).max(6),
}).strict();
export const ProfileSelection = z.object({
  projectId: ProposalId, planId: LayoutSelection.shape.planId, expectedVersion: z.number().int().positive(),
  eraId: z.string().min(1).max(128), designVersion: z.number().int().positive(),
}).strict();
export const ProfileTemplate = ProfileSelection.extend({ layoutSha256: ProposalHash });
export const RelativeNativeArtifactRef = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/)
  .refine((value) => value !== '.' && value !== '..' && !value.includes('..'), {
    message: 'Relative artifact identifier must not contain path traversal segments.',
  });
export const NativeStageStepName = z.enum([
  'native_compose',
  'native_reflow',
  'native_image_qc',
  'native_toc_convergence',
  'native_proof_render',
  'three_way_revision',
]);
export const NativeStageDraft = z.object({
  projectId: ProposalId,
  runRef: ProposalHash,
  stage: NativeStageStepName,
  expectedDigest: ProposalHash,
  allowLaunch: z.boolean().default(false),
  nativeDocumentId: z.union([z.number().int().positive(), z.string().trim().min(1).max(160)]).optional(),
  nativeDocumentPath: RelativeNativeArtifactRef.nullable().optional(),
  minimumPpi: z.number().int().min(1).max(2400).optional(),
  retouchedLayoutFileId: ProposalId.optional(),
  retouchedLayoutSha256: ProposalHash.optional(),
}).strict();
export const ProposalAction = z.discriminatedUnion('kind', [
  ProfileTemplate.extend({ kind: z.literal('profile_template'), digest: ProposalHash }),
  ReferenceEraDraft.extend({ kind: z.literal('reference_era'), digest: ProposalHash }),
  LayoutSelection.extend({ kind: z.literal('continuation_draft'), digest: ProposalHash }),
  ImagePlanDraft.extend({ kind: z.literal('plan_images'), digest: ProposalHash }),
  RevisionDraft.extend({ kind: z.literal('revise_issue'), digest: ProposalHash }),
  BindingDraft.extend({ kind: z.literal('bind_stories') }),
  CompositionDraft.extend({ kind: z.literal('compose_idml'), digest: ProposalHash }),
  NativeStageDraft.extend({ kind: z.literal('advance_native_stage') }),
  ProjectDraft.extend({ kind: z.literal('create_project') }),
  IssueDraft.extend({ kind: z.literal('create_issue') }),
  InboxSelection.extend({ kind: z.literal('import_files') }),
]);
export type ProposalAction = z.infer<typeof ProposalAction>;
export const AgentProposal = z.object({
  version: z.literal(1), created: z.number().int().positive(), requestKey: z.string().uuid(),
  before: ProposalHash, action: ProposalAction,
  manualOnly: z.literal(true).optional(),
}).strict();
export type AgentProposal = z.infer<typeof AgentProposal>;
export const ProposalReceipt = z.object({
  requestId: ProposalHash, state: z.enum(['declined', 'applied', 'partial', 'uncertain', 'stale']),
  projectId: ProposalId.optional(), planId: LayoutSelection.shape.planId.optional(),
  planVersion: z.number().int().positive().optional(),
  eraId: z.string().max(80).optional(), designVersion: count.optional(),
  compositionId: z.string().min(1).max(160).optional(), derivativeSha256: ProposalHash.optional(),
  stage: NativeStageStepName.optional(),
  executionRunId: z.string().min(1).max(160).optional(),
  jobId: z.string().min(1).max(160).optional(),
  nativeLayoutVerified: z.literal(false).optional(), overset: z.literal('not-measured').optional(),
  stored: z.number().int().nonnegative().optional(), duplicates: z.number().int().nonnegative().optional(),
  needsReview: z.number().int().nonnegative().optional(),
}).strict();
export type ProposalReceipt = z.infer<typeof ProposalReceipt>;
export const ProposalCard = z.object({
  requestId: ProposalHash, expiresAt: z.number().int(), action: ProposalAction,
  projectName: z.string().max(256).optional(), stale: z.boolean(),
  imageReview: ImagePlanReview.optional(),
  revisionReview: RevisionReview.optional(),
  layoutReview: LayoutReview.optional(),
  titles: z.array(z.string().max(160)).max(100),
  profileMatches: count.optional(), profileWarnings: count.optional(),
  profileSuggestions: z.array(z.object({ position: count.positive(), pages: z.array(z.string().max(64)).max(8) }).strict()).max(100).optional(),
  minPages: z.number().int().optional(), maxPages: z.number().int().optional(),
}).strict();
export type ProposalCard = z.infer<typeof ProposalCard>;

export const RevisionPageRequest = z.object({
  requestId: ProposalHash, position: count.positive(), range: count, block: count, part: count,
}).strict();
const RevisionExcerpt = z.object({
  number: count.positive(), kind: z.enum(['paragraph', 'table', 'unsupported']),
  text: z.string().max(4096), style: z.string().max(128).nullable(), parts: count.positive(),
  bold: z.boolean(), italic: z.boolean(), underline: z.boolean(),
}).strict();
export const RevisionPage = z.object({
  ranges: count.positive(), blocks: count.positive(), parts: count.positive(),
  kind: z.enum(['inserted', 'removed', 'changed_range', 'formatting']),
  original: RevisionExcerpt.nullable(), revised: RevisionExcerpt.nullable(),
}).strict();
export type RevisionPage = z.infer<typeof RevisionPage>;

export const SavedImagesRequest = LayoutSelection.pick({ projectId: true, planId: true, expectedVersion: true })
  .extend({ offset: count.max(99) });
const savedImageBase = z.object({ frameRef: ProposalHash, fit: z.enum(['contain', 'cover']) });
export const SavedImagesPage = z.object({
  total: count.max(100), next: count.nullable(), placementVerified: z.literal(false),
  items: z.array(z.union([
    savedImageBase.extend({ issue: z.enum(['article', 'image', 'layout', 'frame']) }).strict(),
    savedImageBase.extend({ issue: z.null(), fileId: ProposalId, name: z.string().max(160),
      position: count.positive(), page: z.string().max(64), preview: ImageFramePreview.optional() }).strict(),
  ])).max(6),
}).strict();
export type SavedImagesPage = z.infer<typeof SavedImagesPage>;

export const ImagePickerRequest = LayoutSelection.extend({
  position: count.positive(), offset: count.max(1000000), samePageOnly: z.boolean(),
});
export const ImagePickerPage = z.object({
  total: count, next: count.nullable(),
  frames: z.array(z.object({
    frameRef: ProposalHash, page: z.string().max(64), samePage: z.boolean(),
    existingLink: z.boolean(), assignedPosition: count.positive().nullable(),
    assignedName: z.string().max(160).optional(), assigned: z.boolean(),
    preview: ImageFramePreview.optional(),
  }).strict()).max(6),
}).strict();
export type ImagePickerPage = z.infer<typeof ImagePickerPage>;
export const EditorImageIntent = ImagePlanDraft.extend({ requestKey: z.string().uuid() });
export const EditorImageConfirmation = z.object({
  requestId: ProposalHash, review: ImagePlanReview, expiresAt: count,
}).strict();
export type EditorImageConfirmation = z.infer<typeof EditorImageConfirmation>;
