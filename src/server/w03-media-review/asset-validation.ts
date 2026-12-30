import type { DocxFidelityBlock, DocxFidelityIR } from '../../../packages/docx-core/src/compiler/ir-types.ts';
import { isExternalTarget, isSafeInternalMediaTarget, sourcePartFromPath } from './relationships.ts';
import {
  MAX_TOTAL_ASSETS,
  MAX_TOTAL_OCCURRENCES,
  SHA256_RE,
  type AssociatedMediaOccurrence,
  type BlockIndex,
  type DocxMediaLibraryAsset,
  type PlacementIndex,
  type ValidatedMediaAsset,
} from './types.ts';

const ALLOWED_REVIEW_BLOCKED_REASONS = new Set(['rights-unverified']);

function placementTupleKey(occ: {
  sourceBlockId: string;
  sourceOrder: number;
  sourcePath: string;
  relationshipId: string;
}): string {
  return `${occ.sourceBlockId}\0${occ.sourceOrder}\0${occ.sourcePath}\0${occ.relationshipId}`;
}

export function validateSelectionInputs(sourceSha256: string, approvedDigests: readonly string[]): void {
  if (!SHA256_RE.test(sourceSha256)) throw new Error('IMAGE_SELECTION_CHANGED');
  if (approvedDigests.length === 0 || approvedDigests.length > 100) throw new Error('IMAGE_SELECTION_CHANGED');
  if (new Set(approvedDigests).size !== approvedDigests.length) throw new Error('IMAGE_SELECTION_CHANGED');
  if (approvedDigests.some((digest) => !SHA256_RE.test(digest))) throw new Error('IMAGE_SELECTION_CHANGED');
}

export function indexFidelityBlocks(blocks: readonly DocxFidelityBlock[]): BlockIndex {
  const blocksById = new Map<string, DocxFidelityBlock>();
  const blockIndexById = new Map<string, number>();

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (blocksById.has(block.id)) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
    if (i > 0 && block.sourceOrder <= blocks[i - 1].sourceOrder) throw new Error('IMAGE_SELECTION_CHANGED');
    blocksById.set(block.id, block);
    blockIndexById.set(block.id, i);
  }
  return { blocksById, blockIndexById };
}

function recordPlacementOccurrence(
  occ: DocxMediaLibraryAsset['occurrences'][number],
  assetId: string,
  globalPlacements: Map<string, string>,
  index: PlacementIndex,
): void {
  const key = placementTupleKey(occ);
  if (globalPlacements.has(key)) throw new Error('DUPLICATE_MEDIA_PLACEMENT');
  globalPlacements.set(key, assetId);
  index.occurrencesPerPath.set(occ.sourcePath, (index.occurrencesPerPath.get(occ.sourcePath) ?? 0) + 1);
  if (occ.sourceBlockId.startsWith('note:')) return;
  index.mediaBlockIds.add(occ.sourceBlockId);
  index.occurrencesPerBlock.set(occ.sourceBlockId, (index.occurrencesPerBlock.get(occ.sourceBlockId) ?? 0) + 1);
}

export function indexGlobalPlacements(assets: DocxFidelityIR['mediaLibrary']['assets']): PlacementIndex {
  if (assets.length > MAX_TOTAL_ASSETS) throw new Error('MEDIA_EXPORT_TOO_LARGE');
  const globalPlacements = new Map<string, string>();
  const index: PlacementIndex = {
    mediaBlockIds: new Set<string>(),
    occurrencesPerBlock: new Map<string, number>(),
    occurrencesPerPath: new Map<string, number>(),
  };
  let totalOccurrences = 0;

  for (const asset of assets) {
    for (const occ of asset.occurrences) {
      totalOccurrences += 1;
      if (totalOccurrences > MAX_TOTAL_OCCURRENCES) throw new Error('MEDIA_EXPORT_TOO_LARGE');
      recordPlacementOccurrence(occ, asset.id, globalPlacements, index);
    }
  }
  return index;
}

function hasUnsafeTarget(target: string): boolean {
  if (isExternalTarget(target)) return true;
  return !isSafeInternalMediaTarget(target);
}

function assertAssetRightsAndReasonsAllowed(asset: DocxMediaLibraryAsset): void {
  if (asset.rights.status === 'restricted') throw new Error('MEDIA_NOT_AVAILABLE');
  if (asset.blockedReasons.includes('rights-restricted')) throw new Error('MEDIA_NOT_AVAILABLE');
  const hasDisallowedReason = asset.blockedReasons.some((reason) => !ALLOWED_REVIEW_BLOCKED_REASONS.has(reason));
  if (hasDisallowedReason) throw new Error('MEDIA_NOT_AVAILABLE');
}

function assertAssetMetadataValid(asset: DocxMediaLibraryAsset): void {
  if (asset.sourceTargets.length === 0) throw new Error('MEDIA_NOT_AVAILABLE');
  if (asset.occurrences.length === 0) throw new Error('MEDIA_NOT_AVAILABLE');
  if (!Number.isSafeInteger(asset.byteLength)) throw new Error('MEDIA_NOT_AVAILABLE');
  if ((asset.byteLength ?? 0) <= 0) throw new Error('MEDIA_NOT_AVAILABLE');
}

export function findAndValidateApprovedAsset(
  assets: DocxFidelityIR['mediaLibrary']['assets'],
  digest: string,
): ValidatedMediaAsset {
  const matches = assets.filter((candidate) => candidate.sha256 === digest);
  if (matches.length !== 1) throw new Error('MEDIA_NOT_AVAILABLE');
  const asset = matches[0];

  // Check external or unsafe targets before generic blocked reasons so external targets fail explicitly.
  if (asset.sourceTargets.some(hasUnsafeTarget)) throw new Error('EXTERNAL_MEDIA_TARGET');
  assertAssetRightsAndReasonsAllowed(asset);
  assertAssetMetadataValid(asset);
  if (asset.contentType !== 'image/png' && asset.contentType !== 'image/jpeg') {
    throw new Error('UNSUPPORTED_WORD_IMAGE');
  }
  return { ...asset, sha256: digest, byteLength: asset.byteLength!, contentType: asset.contentType };
}

function classifyNoteOccurrence(sourcePart: string): {
  scope: 'note';
  sourcePosition: null;
  sourcePart: string;
} {
  if (sourcePart !== 'word/footnotes.xml' && sourcePart !== 'word/endnotes.xml') {
    throw new Error('MEDIA_NOT_AVAILABLE');
  }
  return { scope: 'note', sourcePosition: null, sourcePart };
}

function isMatchingBlockOrder(block: DocxFidelityBlock | undefined, sourceOrder: number): block is DocxFidelityBlock {
  if (!block) return false;
  if (!Number.isSafeInteger(sourceOrder)) return false;
  if (sourceOrder < 0) return false;
  return block.sourceOrder === sourceOrder;
}

export function classifyOccurrenceScope(
  occ: { sourceBlockId: string; sourceOrder: number; sourcePath: string },
  blocksById: ReadonlyMap<string, DocxFidelityBlock>,
): { scope: 'paragraph' | 'table' | 'note'; sourcePosition: number | null; sourcePart: string } {
  const sourcePart = sourcePartFromPath(occ.sourcePath);
  if (!sourcePart) throw new Error('MEDIA_NOT_AVAILABLE');
  if (occ.sourceBlockId.startsWith('note:')) return classifyNoteOccurrence(sourcePart);
  const block = blocksById.get(occ.sourceBlockId);
  if (!isMatchingBlockOrder(block, occ.sourceOrder)) throw new Error('MEDIA_NOT_AVAILABLE');
  if (block.kind === 'paragraph' || block.kind === 'table') {
    return { scope: block.kind, sourcePosition: occ.sourceOrder + 1, sourcePart };
  }
  throw new Error('MEDIA_NOT_AVAILABLE');
}

function compareRawOccurrences(
  a: DocxMediaLibraryAsset['occurrences'][number],
  b: DocxMediaLibraryAsset['occurrences'][number],
): number {
  const orderDiff = a.sourceOrder - b.sourceOrder;
  if (orderDiff !== 0) return orderDiff;
  const pathDiff = a.sourcePath.localeCompare(b.sourcePath);
  if (pathDiff !== 0) return pathDiff;
  return a.relationshipId.localeCompare(b.relationshipId);
}

function assertOccurrenceFieldsPresent(occ: DocxMediaLibraryAsset['occurrences'][number]): void {
  if (!occ.sourceBlockId) throw new Error('MEDIA_NOT_AVAILABLE');
  if (!occ.sourcePath) throw new Error('MEDIA_NOT_AVAILABLE');
  if (!occ.relationshipId) throw new Error('MEDIA_NOT_AVAILABLE');
}

export function buildAssociatedOccurrences(
  assetOccurrences: DocxMediaLibraryAsset['occurrences'],
  blocksById: ReadonlyMap<string, DocxFidelityBlock>,
): {
  associatedOccurrences: AssociatedMediaOccurrence[];
  occurrencesByPath: Map<string, AssociatedMediaOccurrence[]>;
} {
  const sortedOccurrences = [...assetOccurrences].sort(compareRawOccurrences);
  const associatedOccurrences: AssociatedMediaOccurrence[] = [];
  const occurrencesByPath = new Map<string, AssociatedMediaOccurrence[]>();

  for (let idx = 0; idx < sortedOccurrences.length; idx++) {
    const occ = sortedOccurrences[idx];
    assertOccurrenceFieldsPresent(occ);
    const { scope, sourcePosition, sourcePart } = classifyOccurrenceScope(occ, blocksById);
    const entry: AssociatedMediaOccurrence = {
      occurrenceIndex: idx + 1,
      sourceBlockId: occ.sourceBlockId,
      sourceOrder: occ.sourceOrder,
      sourcePosition,
      scope,
      sourcePath: occ.sourcePath,
      sourcePart,
      relationshipId: occ.relationshipId,
      captions: [],
      credits: [],
    };
    associatedOccurrences.push(entry);
    const list = occurrencesByPath.get(occ.sourcePath) ?? [];
    list.push(entry);
    occurrencesByPath.set(occ.sourcePath, list);
  }
  return { associatedOccurrences, occurrencesByPath };
}
