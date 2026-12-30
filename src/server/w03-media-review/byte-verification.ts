import { createHash } from 'node:crypto';
import {
  isSafeInternalMediaTarget,
  parseSafeRelsRelationships,
  relsPathForSourcePart,
} from './relationships.ts';
import {
  IMAGE_RELATIONSHIP_TYPE,
  type AssociatedMediaAssetPlan,
  type AssociatedMediaOccurrence,
  type ParsedImageRelationship,
  type ResolvedMediaOccurrence,
  type VerifiedAssetExport,
} from './types.ts';

export type ZipEntryLookup = ReadonlyMap<string, { buffer: Buffer }>;
export type RelsLookup = (sourcePart: string) => Map<string, ParsedImageRelationship>;

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isValidPngBytes(image: Buffer): boolean {
  if (image.length < 45) return false;
  if (image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return false;
  if (image.subarray(12, 16).toString('ascii') !== 'IHDR') return false;
  return image.subarray(-12).toString('hex') === '0000000049454e44ae426082';
}

function isValidJpegBytes(image: Buffer): boolean {
  if (image.length < 5) return false;
  if (image.readUIntBE(0, 3) !== 0xffd8ff) return false;
  return image.readUInt16BE(image.length - 2) === 0xffd9;
}

export function validateEmbeddedImageBytes(
  image: Buffer,
  contentType: 'image/png' | 'image/jpeg',
): 'png' | 'jpg' {
  if (contentType === 'image/png' && isValidPngBytes(image)) return 'png';
  if (contentType === 'image/jpeg' && isValidJpegBytes(image)) return 'jpg';
  throw new Error('UNSUPPORTED_WORD_IMAGE');
}

export function createRelsLookup(entries: ZipEntryLookup): RelsLookup {
  const relsCache = new Map<string, Map<string, ParsedImageRelationship>>();
  return (sourcePart: string): Map<string, ParsedImageRelationship> => {
    const cached = relsCache.get(sourcePart);
    if (cached) return cached;
    const relsEntry = entries.get(relsPathForSourcePart(sourcePart));
    if (!relsEntry) throw new Error('MEDIA_NOT_AVAILABLE');
    const parsed = parseSafeRelsRelationships(relsEntry.buffer, sourcePart);
    relsCache.set(sourcePart, parsed);
    return parsed;
  };
}

function assertRelationshipUsable(rel: ParsedImageRelationship | undefined): asserts rel is ParsedImageRelationship {
  if (!rel) throw new Error('MEDIA_NOT_AVAILABLE');
  if (rel.ambiguous) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  if (rel.external) throw new Error('EXTERNAL_MEDIA_TARGET');
  if (rel.type !== IMAGE_RELATIONSHIP_TYPE) throw new Error('MEDIA_NOT_AVAILABLE');
}

function verifyOccurrenceRelationship(
  rel: ParsedImageRelationship | undefined,
  sourceTargets: readonly string[],
): string {
  assertRelationshipUsable(rel);
  if (!rel.resolvedTarget || !isSafeInternalMediaTarget(rel.resolvedTarget)) {
    throw new Error('EXTERNAL_MEDIA_TARGET');
  }
  if (!sourceTargets.includes(rel.resolvedTarget)) throw new Error('MEDIA_NOT_AVAILABLE');
  return rel.resolvedTarget;
}

function verifyZipImageEntry(
  entries: ZipEntryLookup,
  target: string,
  expectedByteLength: number,
  expectedSha256: string,
  previousImage: Buffer | null,
): Buffer {
  const entry = entries.get(target);
  if (!entry) throw new Error('MEDIA_NOT_AVAILABLE');
  if (entry.buffer.length !== expectedByteLength) throw new Error('MEDIA_NOT_AVAILABLE');
  if (sha256Hex(entry.buffer) !== expectedSha256) throw new Error('MEDIA_NOT_AVAILABLE');
  if (previousImage && Buffer.compare(previousImage, entry.buffer) !== 0) {
    throw new Error('MEDIA_NOT_AVAILABLE');
  }
  return entry.buffer;
}

function toResolvedOccurrence(occ: AssociatedMediaOccurrence, target: string): ResolvedMediaOccurrence {
  return {
    occurrenceIndex: occ.occurrenceIndex,
    sourceBlockId: occ.sourceBlockId,
    sourceOrder: occ.sourceOrder,
    sourcePosition: occ.sourcePosition,
    scope: occ.scope,
    sourcePath: occ.sourcePath,
    relationshipId: occ.relationshipId,
    target,
    captions: occ.captions,
    credits: occ.credits,
  };
}

export function verifyAssetBytesAndOccurrences(
  asset: AssociatedMediaAssetPlan,
  entries: ZipEntryLookup,
  getRelsForPart: RelsLookup,
): VerifiedAssetExport {
  let verifiedImage: Buffer | null = null;
  const verifiedTargets = new Set<string>();
  const resolvedOccurrences: ResolvedMediaOccurrence[] = [];

  for (const occ of asset.occurrences) {
    const rel = getRelsForPart(occ.sourcePart).get(occ.relationshipId);
    const target = verifyOccurrenceRelationship(rel, asset.sourceTargets);
    verifiedImage = verifyZipImageEntry(entries, target, asset.byteLength, asset.sha256, verifiedImage);
    verifiedTargets.add(target);
    resolvedOccurrences.push(toResolvedOccurrence(occ, target));
  }

  for (const target of asset.sourceTargets) {
    if (!isSafeInternalMediaTarget(target)) throw new Error('EXTERNAL_MEDIA_TARGET');
    verifiedImage = verifyZipImageEntry(entries, target, asset.byteLength, asset.sha256, verifiedImage);
    verifiedTargets.add(target);
  }

  if (!verifiedImage) throw new Error('MEDIA_NOT_AVAILABLE');
  const ext = validateEmbeddedImageBytes(verifiedImage, asset.contentType);
  return {
    asset,
    ext,
    name: `fw-${asset.sha256}.${ext}`,
    imageBytes: verifiedImage,
    verifiedTargets: [...verifiedTargets].sort(),
    resolvedOccurrences,
  };
}
