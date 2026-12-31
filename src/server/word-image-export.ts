import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { loadAndValidateZipArchive } from '../../packages/idml-core/src/index.ts';
import type { DocxFidelityIR } from '../../packages/docx-core/src/compiler/ir-types.ts';
import { wordReviewMaterial } from './word-review-material.ts';
import type { ProjectRepository } from './repository.ts';
import {
  buildAssociatedOccurrences,
  findAndValidateApprovedAsset,
  indexFidelityBlocks,
  indexGlobalPlacements,
  validateSelectionInputs,
} from './w03-media-review/asset-validation.ts';
import { buildDeterministicExportZip } from './w03-media-review/archive-builder.ts';
import {
  createRelsLookup,
  sha256Hex,
  validateEmbeddedImageBytes,
  verifyAssetBytesAndOccurrences,
} from './w03-media-review/byte-verification.ts';
import {
  bindLedgerCaptions,
  createEvidenceClaimRegistry,
  detectCaptionOrCredit,
  pairParagraphOccurrencesAndSort,
  type PairingContext,
} from './w03-media-review/caption-credit-pairing.ts';
import {
  isExternalTarget,
  isSafeInternalMediaTarget,
  parseSafeRelsRelationships,
  relsPathForSourcePart,
  sourcePartFromPath,
} from './w03-media-review/relationships.ts';
import type {
  AssociatedMediaAssetPlan,
  AssociatedMediaOccurrence,
  AssociatedTextCandidate,
  AssociatedWordMediaPlan,
  ParsedImageRelationship,
} from './w03-media-review/types.ts';

export type {
  AssociatedMediaAssetPlan,
  AssociatedMediaOccurrence,
  AssociatedTextCandidate,
  AssociatedWordMediaPlan,
  ParsedImageRelationship,
};

export {
  detectCaptionOrCredit,
  isExternalTarget,
  isSafeInternalMediaTarget,
  parseSafeRelsRelationships,
  relsPathForSourcePart,
  sourcePartFromPath,
  validateEmbeddedImageBytes,
};

export const WordImageSelection = z.object({
  projectId: ProposalId,
  fileId: ProposalId,
  sourceSha256: ProposalHash,
  approved: z.array(ProposalHash).min(1).max(100),
  localUseConfirmed: z.literal(true),
}).strict();

const DOCX_ZIP_LIMITS = {
  archiveLabel: 'DOCX',
  maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 60 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1000,
  maxCompressionRatio: 120,
} as const;

function compareAssetPlans(a: AssociatedMediaAssetPlan, b: AssociatedMediaAssetPlan): number {
  const orderDiff = a.firstSourceOrder - b.firstSourceOrder;
  if (orderDiff !== 0) return orderDiff;
  return a.sha256.localeCompare(b.sha256);
}

function buildApprovedAssetPlan(
  ir: DocxFidelityIR,
  digest: string,
  pairingCtx: PairingContext,
): AssociatedMediaAssetPlan {
  const asset = findAndValidateApprovedAsset(ir.mediaLibrary.assets, digest);
  const { associatedOccurrences, occurrencesByPath } = buildAssociatedOccurrences(
    asset.occurrences,
    pairingCtx.blockIndex.blocksById,
  );
  bindLedgerCaptions(asset.captions, digest, occurrencesByPath, pairingCtx);
  pairParagraphOccurrencesAndSort(associatedOccurrences, digest, pairingCtx);

  return {
    sha256: digest,
    byteLength: asset.byteLength,
    contentType: asset.contentType,
    sourceTargets: [...asset.sourceTargets].sort(),
    repeatedAsset: associatedOccurrences.length > 1,
    occurrenceCount: associatedOccurrences.length,
    firstSourceOrder: associatedOccurrences[0].sourceOrder,
    occurrences: associatedOccurrences,
    ...(asset.altText ? { altText: asset.altText } : {}),
    ...(asset.objectTitle ? { objectTitle: asset.objectTitle } : {}),
    ...(asset.objectName ? { objectName: asset.objectName } : {}),
    rights: {
      status: asset.rights.status,
      rightsHolder: asset.rights.rightsHolder,
      evidence: asset.rights.evidence,
      provenance: asset.rights.provenance,
    },
  };
}

export function associateWordMediaLibrary(
  ir: DocxFidelityIR,
  approvedDigests: readonly string[],
): AssociatedWordMediaPlan {
  validateSelectionInputs(ir.mediaLibrary.sourceSha256, approvedDigests);
  const pairingCtx: PairingContext = {
    blocks: ir.blocks,
    blockIndex: indexFidelityBlocks(ir.blocks),
    placementIndex: indexGlobalPlacements(ir.mediaLibrary.assets),
    claims: createEvidenceClaimRegistry(),
  };

  const approvedPlans = approvedDigests
    .map((digest) => buildApprovedAssetPlan(ir, digest, pairingCtx))
    .sort(compareAssetPlans);

  return {
    sourceSha256: ir.mediaLibrary.sourceSha256,
    sourceAssets: ir.mediaLibrary.assets.length,
    excludedAssets: ir.mediaLibrary.assets.length - approvedPlans.length,
    assets: approvedPlans,
  };
}

function assertExportSourceUnchanged(
  source: Buffer | null | undefined,
  sourceSha256: string,
  approved: readonly string[],
  ir: DocxFidelityIR,
): asserts source is Buffer {
  if (!source) throw new Error('IMAGE_SELECTION_CHANGED');
  if (sha256Hex(source) !== sourceSha256) throw new Error('IMAGE_SELECTION_CHANGED');
  if (new Set(approved).size !== approved.length) throw new Error('IMAGE_SELECTION_CHANGED');
  if (ir.mediaLibrary.sourceSha256 !== sourceSha256) throw new Error('IMAGE_SELECTION_CHANGED');
  if (ir.fingerprints.sourceBytesSha256 !== sourceSha256) throw new Error('IMAGE_SELECTION_CHANGED');
  if (ir.source.sha256 !== sourceSha256) throw new Error('IMAGE_SELECTION_CHANGED');
}

export async function exportWordImages(repo: ProjectRepository, input: z.infer<typeof WordImageSelection>) {
  const parsedInput = WordImageSelection.parse(input);
  const { projectId, fileId, sourceSha256, approved } = parsedInput;
  const { ir } = await wordReviewMaterial(repo, projectId, fileId, sourceSha256);
  const source = repo.getFileBuffer(fileId);
  assertExportSourceUnchanged(source, sourceSha256, approved, ir);

  const plan = associateWordMediaLibrary(ir, approved);
  const { entries } = await loadAndValidateZipArchive(source, DOCX_ZIP_LIMITS);
  const getRelsForPart = createRelsLookup(entries);
  const verifiedAssets = plan.assets.map((asset) =>
    verifyAssetBytesAndOccurrences(asset, entries, getRelsForPart),
  );

  return buildDeterministicExportZip(sourceSha256, plan, verifiedAssets);
}
