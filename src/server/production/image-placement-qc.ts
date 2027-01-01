import {
  NativeImagePlacementSpecSchema,
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
  type NativeImagePlacementSpec,
  type SupportedNonFontLinkExtension,
} from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import type { ImageSuggestionRow } from './image-suggestions.ts';

export type ImageRightsStatus = 'confirmed' | 'pending' | 'restricted';
export type PostReopenLinkStatus = 'normal' | 'missing' | 'modified' | 'embedded' | 'unlinked';

export interface ImageCropBounds {
  readonly topPt: number;
  readonly leftPt: number;
  readonly bottomPt: number;
  readonly rightPt: number;
}

export interface ImagePlacementCandidate {
  readonly frameRef: string;
  readonly assetSha256: string;
  readonly extension: string;
  readonly fit: 'contain' | 'cover';
  readonly pageIndex: number;
  readonly articleId?: string;
  readonly minimumPpi?: number;
  readonly measuredEffectivePpi?: number;
  readonly sourceWidthPx?: number;
  readonly sourceHeightPx?: number;
  readonly frameWidthPt?: number;
  readonly frameHeightPt?: number;
  readonly maxAspectRatioDrift?: number;
  readonly cropBounds?: ImageCropBounds;
  readonly rightsStatus?: ImageRightsStatus;
  readonly captionText?: string;
  readonly creditText?: string;
  readonly requireCredit?: boolean;
  readonly requireCaption?: boolean;
  readonly suggestionStatus?: ImageSuggestionRow['status'];
  readonly filename?: string;
}

export interface PostReopenImageObservation {
  readonly frameRef: string;
  readonly pageIndex: number;
  readonly linkStatus: PostReopenLinkStatus;
  readonly linkedAssetSha256?: string;
  readonly measuredEffectivePpi?: number;
  readonly cropBounds?: ImageCropBounds;
  readonly observedCaptionText?: string;
  readonly observedCreditText?: string;
}

export type ImagePlacementIssueCode =
  | 'IMAGE_PLACEMENT_SPEC_INVALID'
  | 'IMAGE_EXTENSION_UNSUPPORTED'
  | 'IMAGE_DUPLICATE_FRAME_ASSIGNMENT'
  | 'IMAGE_AMBIGUOUS_FILENAME_REFUSED'
  | 'IMAGE_EFFECTIVE_PPI_MISSING'
  | 'IMAGE_EFFECTIVE_PPI_TOO_LOW'
  | 'IMAGE_CROP_BOUNDS_INVALID'
  | 'IMAGE_ASPECT_RATIO_MISMATCH'
  | 'IMAGE_RIGHTS_RESTRICTED'
  | 'IMAGE_RIGHTS_UNCONFIRMED'
  | 'IMAGE_CREDIT_BINDING_MISSING'
  | 'IMAGE_CAPTION_BINDING_MISSING'
  | 'POST_REOPEN_IMAGE_MISSING'
  | 'POST_REOPEN_DUPLICATE_FRAME'
  | 'POST_REOPEN_UNEXPECTED_FRAME'
  | 'POST_REOPEN_PAGE_MISMATCH'
  | 'POST_REOPEN_LINK_BROKEN'
  | 'POST_REOPEN_LINK_SHA_MISMATCH'
  | 'POST_REOPEN_PPI_DROPPED'
  | 'POST_REOPEN_CROP_DRIFT'
  | 'POST_REOPEN_ATTRIBUTION_MISMATCH';

export interface ImagePlacementFinding {
  readonly frameRef: string;
  readonly assetSha256?: string;
  readonly pageIndex: number;
  readonly phase: 'pre-placement' | 'post-reopen';
  readonly severity: 'error' | 'warning';
  readonly code: ImagePlacementIssueCode;
  readonly detail: string;
}

export interface ReusedAssetRecord {
  readonly assetSha256: string;
  readonly frameRefs: readonly string[];
  readonly placementCount: number;
}

export interface ImagePlacementQcResult {
  readonly passed: boolean;
  readonly placements: readonly NativeImagePlacementSpec[];
  readonly reusedAssets: readonly ReusedAssetRecord[];
  readonly findings: readonly ImagePlacementFinding[];
}

export const DEFAULT_MINIMUM_EFFECTIVE_PPI = 300;
export const DEFAULT_MAX_ASPECT_DRIFT = 0.25;
const SUPPORTED_EXT_SET = new Set<string>(SUPPORTED_NON_FONT_LINK_EXTENSIONS);

function pushFinding(
  findings: ImagePlacementFinding[],
  candidate: { frameRef: string; assetSha256?: string; pageIndex: number },
  phase: 'pre-placement' | 'post-reopen',
  code: ImagePlacementIssueCode,
  detail: string,
): void {
  findings.push({
    frameRef: candidate.frameRef,
    assetSha256: candidate.assetSha256,
    pageIndex: candidate.pageIndex,
    phase,
    severity: 'error',
    code,
    detail,
  });
}

function normalizeExtension(ext: string): SupportedNonFontLinkExtension | null {
  const clean = ext.trim().replace(/^\./, '').toLowerCase();
  return SUPPORTED_EXT_SET.has(clean) ? (clean as SupportedNonFontLinkExtension) : null;
}

function checkExtensionAndAmbiguity(
  candidate: ImagePlacementCandidate,
  seenFrames: Set<string>,
  findings: ImagePlacementFinding[],
): SupportedNonFontLinkExtension | null {
  if (seenFrames.has(candidate.frameRef)) {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_DUPLICATE_FRAME_ASSIGNMENT', `Duplicate placement requested for frame ${candidate.frameRef}.`);
  }
  seenFrames.add(candidate.frameRef);
  if (candidate.suggestionStatus === 'ambiguous') {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_AMBIGUOUS_FILENAME_REFUSED', 'Ambiguous image match requires an explicit selection.');
  }
  const normalized = normalizeExtension(candidate.extension);
  if (!normalized) {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_EXTENSION_UNSUPPORTED', `Unsupported link extension "${candidate.extension}".`);
  }
  return normalized;
}

function isCropBoundsValid(bounds: ImageCropBounds | undefined): bounds is ImageCropBounds {
  if (!bounds) return false;
  const coords = [bounds.topPt, bounds.leftPt, bounds.bottomPt, bounds.rightPt];
  if (coords.some((value) => !Number.isFinite(value))) return false;
  return bounds.rightPt > bounds.leftPt && bounds.bottomPt > bounds.topPt;
}

function isMeasuredDimension(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isValidAspectLimit(limit: number) {
  return Number.isFinite(limit) && limit >= 0 && limit <= 1;
}

function checkAspectAndCrop(candidate: ImagePlacementCandidate, findings: ImagePlacementFinding[]): void {
  if (candidate.cropBounds && !isCropBoundsValid(candidate.cropBounds)) {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_CROP_BOUNDS_INVALID', 'Crop bounds must be finite with rightPt > leftPt and bottomPt > topPt.');
  }
  const dimensions = [candidate.sourceWidthPx, candidate.sourceHeightPx, candidate.frameWidthPt, candidate.frameHeightPt];
  if (dimensions.every(n => n === undefined)) return;
  const limit = candidate.maxAspectRatioDrift ?? DEFAULT_MAX_ASPECT_DRIFT;
  if (!dimensions.every(isMeasuredDimension) || !isValidAspectLimit(limit)) {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_ASPECT_RATIO_MISMATCH', 'Complete positive source and frame dimensions are required.');
    return;
  }
  if (candidate.fit === 'cover') return;
  const sourceAspect = candidate.sourceWidthPx! / candidate.sourceHeightPx!;
  const frameAspect = candidate.frameWidthPt! / candidate.frameHeightPt!;
  const relativeDrift = Math.abs(sourceAspect - frameAspect) / Math.max(sourceAspect, frameAspect);
  if (!Number.isFinite(relativeDrift) || relativeDrift > limit) {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_ASPECT_RATIO_MISMATCH', `Aspect ratio drift ${relativeDrift.toFixed(3)} exceeds ${limit}.`);
  }
}

type Attribution = Pick<ImagePlacementCandidate, 'rightsStatus' | 'requireCredit' | 'creditText' | 'requireCaption' | 'captionText'>;

function missingAttribution(text: string | undefined, required: boolean | undefined) {
  if (text === undefined) return required;
  return typeof text !== 'string' || !text.trim();
}

export function imageAttributionIssues(candidate: Attribution, requireRights: boolean) {
  const issues: Array<{ code: ImagePlacementIssueCode; detail: string }> = [];
  const checkRights = requireRights || candidate.rightsStatus !== undefined;
  if (candidate.rightsStatus === 'restricted') {
    issues.push({ code: 'IMAGE_RIGHTS_RESTRICTED', detail: 'Image rights are restricted for editorial publication.' });
  } else if (checkRights && candidate.rightsStatus !== 'confirmed') {
    issues.push({ code: 'IMAGE_RIGHTS_UNCONFIRMED', detail: 'Image rights confirmation is required before placement.' });
  }
  if (missingAttribution(candidate.creditText, candidate.requireCredit)) {
    issues.push({ code: 'IMAGE_CREDIT_BINDING_MISSING', detail: 'Required credit line is missing.' });
  }
  if (missingAttribution(candidate.captionText, candidate.requireCaption)) {
    issues.push({ code: 'IMAGE_CAPTION_BINDING_MISSING', detail: 'Required caption text is missing.' });
  }
  return issues;
}

function checkPpiAndAttribution(candidate: ImagePlacementCandidate, findings: ImagePlacementFinding[]): void {
  const minimumPpi = candidate.minimumPpi ?? DEFAULT_MINIMUM_EFFECTIVE_PPI;
  if (!isMeasuredDimension(candidate.measuredEffectivePpi)) {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_EFFECTIVE_PPI_MISSING', 'Effective PPI measurement is required before placement.');
  } else if (candidate.measuredEffectivePpi < minimumPpi) {
    pushFinding(findings, candidate, 'pre-placement', 'IMAGE_EFFECTIVE_PPI_TOO_LOW', `Effective PPI ${candidate.measuredEffectivePpi} is below ${minimumPpi}.`);
  }
  for (const issue of imageAttributionIssues(candidate, true)) {
    pushFinding(findings, candidate, 'pre-placement', issue.code, issue.detail);
  }
}

function toPlacementSpec(
  candidate: ImagePlacementCandidate,
  extension: SupportedNonFontLinkExtension,
): NativeImagePlacementSpec {
  return {
    frameRef: candidate.frameRef,
    assetSha256: candidate.assetSha256,
    extension,
    fit: candidate.fit,
    minimumPpi: candidate.minimumPpi ?? DEFAULT_MINIMUM_EFFECTIVE_PPI,
    ...(candidate.measuredEffectivePpi !== undefined ? { measuredEffectivePpi: candidate.measuredEffectivePpi } : {}),
    ...(candidate.cropBounds ? { cropBounds: candidate.cropBounds } : {}),
    ...(candidate.captionText !== undefined ? { captionText: candidate.captionText } : {}),
    ...(candidate.creditText !== undefined ? { creditText: candidate.creditText } : {}),
    ...(candidate.articleId !== undefined ? { articleId: candidate.articleId } : {}),
    pageIndex: candidate.pageIndex,
  };
}

function collectAssetReuse(candidates: readonly NativeImagePlacementSpec[]): ReusedAssetRecord[] {
  const framesByAsset = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const existing = framesByAsset.get(candidate.assetSha256) ?? new Set<string>();
    existing.add(candidate.frameRef);
    framesByAsset.set(candidate.assetSha256, existing);
  }
  const reused: ReusedAssetRecord[] = [];
  for (const [assetSha256, frameRefs] of framesByAsset) {
    if (frameRefs.size > 1) {
      reused.push({ assetSha256, frameRefs: [...frameRefs], placementCount: frameRefs.size });
    }
  }
  return reused;
}

export function evaluatePrePlacementImageQc(
  candidates: readonly ImagePlacementCandidate[],
): ImagePlacementQcResult {
  const findings: ImagePlacementFinding[] = [];
  const seenFrames = new Set<string>();
  const placements: NativeImagePlacementSpec[] = [];

  for (const candidate of candidates) {
    const start = findings.length;
    const extension = checkExtensionAndAmbiguity(candidate, seenFrames, findings);
    checkAspectAndCrop(candidate, findings);
    checkPpiAndAttribution(candidate, findings);
    if (!extension || findings.length !== start) continue;
    const parsed = NativeImagePlacementSpecSchema.safeParse(toPlacementSpec(candidate, extension));
    if (parsed.success) placements.push(parsed.data);
    else pushFinding(findings, candidate, 'pre-placement', 'IMAGE_PLACEMENT_SPEC_INVALID', 'Invalid image placement specification.');
  }

  return {
    passed: findings.every((finding) => finding.severity !== 'error'),
    placements,
    reusedAssets: collectAssetReuse(placements),
    findings,
  };
}

function cropBoundsMatch(expected: ImageCropBounds, actual: ImageCropBounds | undefined): boolean {
  if (!isCropBoundsValid(expected) || !isCropBoundsValid(actual)) return false;
  const epsilon = 0.01;
  return (
    Math.abs(expected.topPt - actual.topPt) <= epsilon &&
    Math.abs(expected.leftPt - actual.leftPt) <= epsilon &&
    Math.abs(expected.bottomPt - actual.bottomPt) <= epsilon &&
    Math.abs(expected.rightPt - actual.rightPt) <= epsilon
  );
}

function verifySinglePostReopenPlacement(
  expected: NativeImagePlacementSpec,
  observed: PostReopenImageObservation | undefined,
  findings: ImagePlacementFinding[],
): void {
  if (!observed) {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_IMAGE_MISSING', `Placement missing after reopen for frame ${expected.frameRef}.`);
    return;
  }
  if (observed.pageIndex !== expected.pageIndex) {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_PAGE_MISMATCH', 'Observed image is on a different page.');
  }
  if (observed.linkStatus !== 'normal') {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_LINK_BROKEN', `Post-reopen link status is "${observed.linkStatus}".`);
  }
  if (observed.linkedAssetSha256 !== expected.assetSha256) {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_LINK_SHA_MISMATCH', 'Post-reopen linked asset SHA-256 is missing or changed.');
  }
  const minPpi = expected.minimumPpi ?? DEFAULT_MINIMUM_EFFECTIVE_PPI;
  if (!isMeasuredDimension(observed.measuredEffectivePpi) || observed.measuredEffectivePpi < minPpi) {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_PPI_DROPPED', `Post-reopen effective PPI ${observed.measuredEffectivePpi ?? 'missing'} < ${minPpi}.`);
  }
  if (expected.cropBounds && !cropBoundsMatch(expected.cropBounds, observed.cropBounds)) {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_CROP_DRIFT', 'Post-reopen crop bounds drifted from placement specification.');
  }
  verifyPostReopenAttribution(expected, observed, findings);
}

function verifyPostReopenAttribution(
  expected: NativeImagePlacementSpec,
  observed: PostReopenImageObservation,
  findings: ImagePlacementFinding[],
): void {
  if (expected.captionText !== undefined && observed.observedCaptionText !== expected.captionText) {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_ATTRIBUTION_MISMATCH', 'Post-reopen caption binding does not match.');
  }
  if (expected.creditText !== undefined && observed.observedCreditText !== expected.creditText) {
    pushFinding(findings, expected, 'post-reopen', 'POST_REOPEN_ATTRIBUTION_MISMATCH', 'Post-reopen credit binding does not match.');
  }
}

function indexExpectedPlacements(placements: readonly NativeImagePlacementSpec[], findings: ImagePlacementFinding[]) {
  const expected = new Map<string, NativeImagePlacementSpec>();
  for (const placement of placements) {
    if (expected.has(placement.frameRef)) {
      pushFinding(findings, placement, 'post-reopen', 'POST_REOPEN_DUPLICATE_FRAME', 'Multiple placements target the same frame.');
    } else if (!NativeImagePlacementSpecSchema.safeParse(placement).success) {
      pushFinding(findings, placement, 'post-reopen', 'IMAGE_PLACEMENT_SPEC_INVALID', 'Invalid expected image placement.');
    } else {
      expected.set(placement.frameRef, placement);
    }
  }
  return expected;
}

function indexObservedPlacements(
  observations: readonly PostReopenImageObservation[],
  expected: ReadonlyMap<string, NativeImagePlacementSpec>,
  findings: ImagePlacementFinding[],
) {
  const byFrame = new Map<string, PostReopenImageObservation>();
  for (const observation of observations) {
    const placement = expected.get(observation.frameRef);
    if (!placement) {
      pushFinding(findings, { ...observation, assetSha256: observation.linkedAssetSha256 }, 'post-reopen',
        'POST_REOPEN_UNEXPECTED_FRAME', 'Observation is not a requested image placement.');
    } else if (byFrame.has(observation.frameRef)) {
      pushFinding(findings, placement, 'post-reopen', 'POST_REOPEN_DUPLICATE_FRAME', 'Multiple observations for one frame.');
    } else {
      byFrame.set(observation.frameRef, observation);
    }
  }

  return byFrame;
}

export function verifyPostReopenImagePlacements(
  placements: readonly NativeImagePlacementSpec[],
  observations: readonly PostReopenImageObservation[],
): ImagePlacementQcResult {
  const findings: ImagePlacementFinding[] = [];
  const expected = indexExpectedPlacements(placements, findings);
  const byFrame = indexObservedPlacements(observations, expected, findings);
  for (const placement of expected.values()) {
    verifySinglePostReopenPlacement(placement, byFrame.get(placement.frameRef), findings);
  }
  return {
    passed: findings.every((finding) => finding.severity !== 'error'),
    placements,
    reusedAssets: collectAssetReuse(placements),
    findings,
  };
}

export function assertUnambiguousImageSuggestions(rows: readonly ImageSuggestionRow[]): void {
  const ambiguous = rows.filter((row) => row.status === 'ambiguous');
  if (ambiguous.length > 0) {
    const ids = ambiguous.map((row) => row.imageId).join(', ');
    throw new Error(`IMAGE_AMBIGUOUS_FILENAME_REFUSED:${ids}`);
  }
}
