import type { DocxFidelityBlock, DocxFidelityIR } from '../../../packages/docx-core/src/compiler/ir-types.ts';

export const IMAGE_RELATIONSHIP_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const MAX_RELS_BYTES = 2 * 1024 * 1024;
export const MAX_RELS_ENTRIES = 5000;
export const MAX_EXPORT_IMAGE_BYTES = 60 * 1024 * 1024;
export const MAX_CAPTION_REVIEW_BYTES = 8 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_ASSETS = 1000;
export const MAX_TOTAL_OCCURRENCES = 2000;
export const MAX_CANDIDATES_PER_OCCURRENCE = 10;

export interface ParsedImageRelationship {
  id: string;
  type: string;
  rawTarget: string;
  resolvedTarget: string | null;
  external: boolean;
  ambiguous: boolean;
}

export interface AssociatedTextCandidate {
  text: string;
  evidencePath: string;
  sourceBlockId: string;
  sourceOrder: number;
  relation: 'same-block' | 'following-block' | 'preceding-block' | 'after-caption-block';
  status: 'candidate';
}

export interface AssociatedMediaOccurrence {
  occurrenceIndex: number;
  sourceBlockId: string;
  sourceOrder: number;
  sourcePosition: number | null;
  scope: 'paragraph' | 'table' | 'note';
  sourcePath: string;
  sourcePart: string;
  relationshipId: string;
  captions: AssociatedTextCandidate[];
  credits: AssociatedTextCandidate[];
}

export interface AssociatedMediaAssetPlan {
  sha256: string;
  byteLength: number;
  contentType: 'image/png' | 'image/jpeg';
  sourceTargets: string[];
  repeatedAsset: boolean;
  occurrenceCount: number;
  firstSourceOrder: number;
  occurrences: AssociatedMediaOccurrence[];
  altText?: string;
  objectTitle?: string;
  objectName?: string;
  rights: {
    status: 'unknown' | 'cleared' | 'restricted';
    rightsHolder: string | null;
    evidence: string | null;
    provenance: 'not-present-in-source-ledger' | 'explicit-preparation-input';
  };
}

export interface AssociatedWordMediaPlan {
  sourceSha256: string;
  sourceAssets: number;
  excludedAssets: number;
  assets: AssociatedMediaAssetPlan[];
}

export type DocxMediaLibraryAsset = DocxFidelityIR['mediaLibrary']['assets'][number];

export interface ValidatedMediaAsset extends DocxMediaLibraryAsset {
  sha256: string;
  byteLength: number;
  contentType: 'image/png' | 'image/jpeg';
}

export interface BlockIndex {
  blocksById: Map<string, DocxFidelityBlock>;
  blockIndexById: Map<string, number>;
}

export interface PlacementIndex {
  mediaBlockIds: Set<string>;
  occurrencesPerBlock: Map<string, number>;
  occurrencesPerPath: Map<string, number>;
}

export interface ResolvedMediaOccurrence {
  occurrenceIndex: number;
  sourceBlockId: string;
  sourceOrder: number;
  sourcePosition: number | null;
  scope: 'paragraph' | 'table' | 'note';
  sourcePath: string;
  relationshipId: string;
  target: string;
  captions: AssociatedTextCandidate[];
  credits: AssociatedTextCandidate[];
}

export interface VerifiedAssetExport {
  asset: AssociatedMediaAssetPlan;
  ext: 'png' | 'jpg';
  name: string;
  imageBytes: Buffer;
  verifiedTargets: string[];
  resolvedOccurrences: ResolvedMediaOccurrence[];
}
