import JSZip from 'jszip';
import { rtfHeader, rtfText } from '../production/editable-word.ts';
import { sha256Hex } from './byte-verification.ts';
import {
  MAX_CAPTION_REVIEW_BYTES,
  MAX_EXPORT_IMAGE_BYTES,
  MAX_MANIFEST_BYTES,
  type AssociatedWordMediaPlan,
  type ResolvedMediaOccurrence,
  type VerifiedAssetExport,
} from './types.ts';

const DETERMINISTIC_ZIP_DATE = new Date('2000-01-01T00:00:00Z');

interface ReviewEntry {
  kind: 'caption' | 'caption+credit' | 'credit';
  name: string;
  occurrenceIndex: number;
  index: number;
  text: string;
}

interface InventoryRow {
  name: string;
  sha256: string;
  bytes: number;
  contentType: 'image/png' | 'image/jpeg';
  sourceTargets: string[];
  repeatedAsset: boolean;
  occurrenceCount: number;
  sourcePositions: number[];
  occurrences: ResolvedMediaOccurrence[];
  captionCandidates: string[];
  creditCandidates: string[];
  sourceRights: 'unknown' | 'cleared' | 'restricted';
  rights: VerifiedAssetExport['asset']['rights'];
  placementApproved: false;
  publicationApproved: false;
  placementEvidence: false;
}

interface CaptionReviewMetadata {
  name: string;
  sha256: string;
  validationStatus: 'editor-review-required';
  placementEvidence: false;
  count: number;
  captionCount: number;
  creditCount: number;
}

function buildInventoryRow(verified: VerifiedAssetExport): InventoryRow {
  const { asset, name, imageBytes, verifiedTargets, resolvedOccurrences } = verified;
  const captionCandidates = resolvedOccurrences.flatMap((o) => o.captions.map((c) => c.text));
  const creditCandidates = resolvedOccurrences.flatMap((o) => o.credits.map((c) => c.text));
  const sourcePositions = resolvedOccurrences
    .map((o) => o.sourcePosition)
    .filter((pos): pos is number => pos !== null);

  return {
    name,
    sha256: asset.sha256,
    bytes: imageBytes.length,
    contentType: asset.contentType,
    sourceTargets: verifiedTargets,
    repeatedAsset: asset.repeatedAsset,
    occurrenceCount: asset.occurrenceCount,
    sourcePositions,
    occurrences: resolvedOccurrences,
    captionCandidates,
    creditCandidates,
    sourceRights: asset.rights.status,
    rights: asset.rights,
    placementApproved: false,
    publicationApproved: false,
    placementEvidence: false,
  };
}

function candidateKey(evidencePath: string, text: string): string {
  return `${evidencePath}\0${text}`;
}

function buildOccurrenceReviewEntries(name: string, occ: ResolvedMediaOccurrence): ReviewEntry[] {
  const combinedCreditKeys = new Set<string>();
  const captionItems: ReviewEntry[] = occ.captions.map((candidate, index) => {
    const key = candidateKey(candidate.evidencePath, candidate.text);
    const hasMatchingCredit = occ.credits.some((credit) => candidateKey(credit.evidencePath, credit.text) === key);
    if (hasMatchingCredit) combinedCreditKeys.add(key);
    return {
      kind: hasMatchingCredit ? 'caption+credit' : 'caption',
      name,
      occurrenceIndex: occ.occurrenceIndex,
      index: index + 1,
      text: candidate.text,
    };
  });
  const creditItems: ReviewEntry[] = occ.credits
    .filter((candidate) => !combinedCreditKeys.has(candidateKey(candidate.evidencePath, candidate.text)))
    .map((candidate, index) => ({
      kind: 'credit',
      name,
      occurrenceIndex: occ.occurrenceIndex,
      index: index + 1,
      text: candidate.text,
    }));
  return [...captionItems, ...creditItems];
}

function formatReviewEntryRtf(item: ReviewEntry): string {
  return `${rtfText(item.name)}\\tab ${item.kind}#${item.occurrenceIndex}.${item.index}\\par ${rtfText(item.text)}\\par\\par `;
}

function buildCaptionReviewArtifact(inventory: readonly InventoryRow[]): {
  review: Buffer | null;
  captionReview: CaptionReviewMetadata | null;
} {
  const reviewEntries = inventory.flatMap((row) =>
    row.occurrences.flatMap((occ) => buildOccurrenceReviewEntries(row.name, occ)),
  );
  if (reviewEntries.length === 0) return { review: null, captionReview: null };

  const reviewBody = reviewEntries.map(formatReviewEntryRtf).join('');
  const review = Buffer.from(rtfHeader + reviewBody + '}', 'ascii');
  if (review.length > MAX_CAPTION_REVIEW_BYTES) throw new Error('CAPTION_REVIEW_TOO_LARGE');

  const reviewSha = sha256Hex(review);
  const captionCount = inventory.reduce((sum, row) => sum + row.captionCandidates.length, 0);
  const creditCount = inventory.reduce((sum, row) => sum + row.creditCandidates.length, 0);
  return {
    review,
    captionReview: {
      name: `caption-candidates-${reviewSha.slice(0, 16)}.rtf`,
      sha256: reviewSha,
      validationStatus: 'editor-review-required',
      placementEvidence: false,
      count: reviewEntries.length,
      captionCount,
      creditCount,
    },
  };
}

export async function buildDeterministicExportZip(
  sourceSha256: string,
  plan: AssociatedWordMediaPlan,
  verifiedAssets: readonly VerifiedAssetExport[],
): Promise<{ bytes: Buffer; sha256: string }> {
  const zip = new JSZip();
  const inventory: InventoryRow[] = [];
  let totalExportedImageBytes = 0;

  for (const verified of verifiedAssets) {
    totalExportedImageBytes += verified.imageBytes.length;
    if (totalExportedImageBytes > MAX_EXPORT_IMAGE_BYTES) throw new Error('MEDIA_EXPORT_TOO_LARGE');
    // Store original immutable bytes verbatim without re-encoding.
    zip.file(verified.name, verified.imageBytes, { date: DETERMINISTIC_ZIP_DATE, compression: 'STORE' });
    inventory.push(buildInventoryRow(verified));
  }

  const { review, captionReview } = buildCaptionReviewArtifact(inventory);
  if (review && captionReview) {
    zip.file(captionReview.name, review, { date: DETERMINISTIC_ZIP_DATE, compression: 'DEFLATE' });
  }

  const manifest = Buffer.from(
    JSON.stringify(
      {
        format: 'folioweave-word-images-v1',
        sourceSha256,
        validationStatus: 'editor-review-required',
        placementEvidence: false,
        sourceAssets: plan.sourceAssets,
        captionReview,
        excludedAssets: plan.excludedAssets,
        inventory,
      },
      null,
      2,
    ),
  );
  if (manifest.length > MAX_MANIFEST_BYTES) throw new Error('MEDIA_INVENTORY_TOO_LARGE');
  zip.file('manifest.json', manifest, { date: DETERMINISTIC_ZIP_DATE, compression: 'STORE' });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  return { bytes, sha256: sha256Hex(bytes) };
}
