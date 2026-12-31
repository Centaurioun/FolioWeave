import { z } from 'zod';
export type ImageSuggestionStatus = 'suggested' | 'ambiguous' | 'unmatched' | 'already-assigned';

export type ImageSuggestionEvidence =
  | 'already-assigned'
  | 'empty-stem'
  | 'no-stem-match'
  | 'exact-normalized-stem'
  | 'same-folder-match'
  | 'cross-folder-match'
  | 'same-folder-ranked-first'
  | 'tied-candidates'
  | 'duplicate-content-hash'
  | 'competing-images-for-article';

export interface ArticleImageSuggestionInput {
  readonly position: number;
  readonly stem: string;
  readonly folderRef?: string | null | undefined;
}

export interface ImageCandidateInput {
  readonly id: string;
  readonly stem: string;
  readonly folderRef?: string | null | undefined;
  readonly sha256: string;
  readonly assigned: boolean;
}

export interface ImageSuggestionRow {
  readonly imageId: string;
  readonly status: ImageSuggestionStatus;
  readonly suggestedPosition: number | null;
  readonly candidatePositions: readonly number[];
  readonly evidence: readonly ImageSuggestionEvidence[];
}

export const MAX_ARTICLES = 100;
export const MAX_IMAGES = 2000;
export const MAX_ID_LENGTH = 256;
export const MAX_STEM_LENGTH = 512;
export const MAX_FOLDER_REF_LENGTH = 256;

const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const OPAQUE_CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const STEM_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000E-\u001F\u007F]/;

interface NormalizedArticle {
  readonly position: number;
  readonly normalizedStem: string;
  readonly folderRef: string | null;
}

interface NormalizedImage {
  readonly id: string;
  readonly normalizedStem: string;
  readonly folderRef: string | null;
  readonly normalizedSha256: string;
  readonly assigned: boolean;
}

interface PendingMatch {
  readonly image: NormalizedImage;
  readonly sameFolderPositions: readonly number[];
  readonly otherFolderPositions: readonly number[];
  readonly topTierPositions: readonly number[];
  readonly candidatePositions: readonly number[];
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStem(raw: string): string {
  return raw.normalize('NFC').toLocaleLowerCase('tr-TR').normalize('NFC').trim().replace(/\s+/g, ' ');
}

function validateStem(raw: unknown, errorCode: string): string {
  if (typeof raw !== 'string' || !stemText.safeParse(raw).success) {
    throw new Error(errorCode);
  }
  return normalizeStem(raw);
}

function normalizeOpaqueFolderRef(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !folderText.safeParse(raw).success) {
    throw new Error('INVALID_FOLDER_REF');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed !== raw) {
    throw new Error('INVALID_FOLDER_REF');
  }
  return raw;
}

function freezeRow(row: ImageSuggestionRow): ImageSuggestionRow {
  return Object.freeze({
    imageId: row.imageId,
    status: row.status,
    suggestedPosition: row.suggestedPosition,
    candidatePositions: Object.freeze([...row.candidatePositions]),
    evidence: Object.freeze([...row.evidence]),
  });
}

function validateArticles(articles: readonly ArticleImageSuggestionInput[]): NormalizedArticle[] {
  if (!Array.isArray(articles)) {
    throw new Error('INVALID_ARTICLES_INPUT');
  }
  if (articles.length > MAX_ARTICLES) {
    throw new Error('TOO_MANY_ARTICLES');
  }

  const seenPositions = new Set<number>();
  const normalized: NormalizedArticle[] = [];

  for (const entry of articles) {
    if (!isRecord(entry)) {
      throw new Error('INVALID_ARTICLE_ENTRY');
    }
    const { position, stem, folderRef } = entry;
    if (!validPosition(position)) {
      throw new Error('INVALID_ARTICLE_POSITION');
    }
    if (seenPositions.has(position)) {
      throw new Error('DUPLICATE_ARTICLE_POSITION');
    }
    const normalizedStem = validateStem(stem, 'INVALID_ARTICLE_STEM');
    const normalizedFolderRef = normalizeOpaqueFolderRef(folderRef);
    seenPositions.add(position);
    normalized.push({
      position,
      normalizedStem,
      folderRef: normalizedFolderRef,
    });
  }

  return normalized;
}

function validateImages(images: readonly ImageCandidateInput[]): NormalizedImage[] {
  if (!Array.isArray(images)) {
    throw new Error('INVALID_IMAGES_INPUT');
  }
  if (images.length > MAX_IMAGES) {
    throw new Error('TOO_MANY_IMAGES');
  }

  const seenIds = new Set<string>();
  const normalized: NormalizedImage[] = [];

  for (const entry of images) {
    if (!isRecord(entry)) {
      throw new Error('INVALID_IMAGE_ENTRY');
    }
    const { id, stem, folderRef, sha256, assigned } = entry;
    if (typeof id !== 'string' || !imageId.safeParse(id).success) throw new Error('INVALID_IMAGE_ID');
    if (seenIds.has(id)) {
      throw new Error('DUPLICATE_IMAGE_ID');
    }
    const normalizedStem = validateStem(stem, 'INVALID_IMAGE_STEM');
    const normalizedFolderRef = normalizeOpaqueFolderRef(folderRef);
    if (typeof sha256 !== 'string' || !SHA256_HEX_PATTERN.test(sha256)) {
      throw new Error('INVALID_IMAGE_SHA256');
    }
    if (typeof assigned !== 'boolean') {
      throw new Error('INVALID_IMAGE_ASSIGNED');
    }
    seenIds.add(id);
    normalized.push({
      id,
      normalizedStem,
      folderRef: normalizedFolderRef,
      normalizedSha256: sha256.toLowerCase(),
      assigned,
    });
  }

  return normalized;
}

export function suggestArticleImages(
  articles: readonly ArticleImageSuggestionInput[],
  images: readonly ImageCandidateInput[],
): readonly ImageSuggestionRow[] {
  const normalizedArticles = validateArticles(articles);
  const normalizedImages = validateImages(images);

  const articlesByStem = indexArticles(normalizedArticles);
  const sha256Counts = new Map<string, number>();
  for (const image of normalizedImages) {
    sha256Counts.set(image.normalizedSha256, (sha256Counts.get(image.normalizedSha256) ?? 0) + 1);
  }

  const topTierArticleCounts = new Map<number, number>();
  const resolvedRows: ImageSuggestionRow[] = [];
  const pendingMatches: PendingMatch[] = [];

  for (const image of normalizedImages) {
    const hasDuplicateContent = (sha256Counts.get(image.normalizedSha256) ?? 0) > 1;

    const matched = articlesByStem.get(image.normalizedStem);
    const reason = noMatchReason(image, matched);
    if (reason || !matched) {
      resolvedRows.push(unmatched(image, reason, hasDuplicateContent));
      continue;
    }
    const match = rankCandidates(image, matched);
    for (const pos of match.topTierPositions)
      topTierArticleCounts.set(pos, (topTierArticleCounts.get(pos) ?? 0) + 1);
    pendingMatches.push(match);
  }
  for (const match of pendingMatches)
    resolvedRows.push(resolveMatch(match, sha256Counts, topTierArticleCounts));
  resolvedRows.sort((a, b) => compareCodeUnits(a.imageId, b.imageId));
  return Object.freeze(resolvedRows);
}

function noMatchReason(
  image: NormalizedImage,
  matched: NormalizedArticle[] | undefined,
): ImageSuggestionEvidence | null {
  if (image.assigned) return 'already-assigned';
  if (!image.normalizedStem) return 'empty-stem';
  return matched?.length ? null : 'no-stem-match';
}
function rankCandidates(image: NormalizedImage, matched: NormalizedArticle[]): PendingMatch {
  const sameFolderPositions: number[] = [];
  const otherFolderPositions: number[] = [];

  for (const article of matched) {
    if (image.folderRef !== null && article.folderRef === image.folderRef) {
      sameFolderPositions.push(article.position);
    } else {
      otherFolderPositions.push(article.position);
    }
  }

  const topTierPositions = sameFolderPositions.length > 0 ? sameFolderPositions : otherFolderPositions;
  const candidatePositions = [...sameFolderPositions, ...otherFolderPositions];

  return { image, sameFolderPositions, otherFolderPositions, topTierPositions, candidatePositions };
}
function resolveMatch(
  match: PendingMatch,
  sha256Counts: Map<string, number>,
  topTierArticleCounts: Map<number, number>,
) {
  const hasDuplicateContent = (sha256Counts.get(match.image.normalizedSha256) ?? 0) > 1;
  const isTie = match.topTierPositions.length > 1;
  const hasCompetingImages = match.topTierPositions.some((pos) => (topTierArticleCounts.get(pos) ?? 0) > 1);
  const needsReview = isTie || hasDuplicateContent || hasCompetingImages;

  const evidence = matchEvidence(match, isTie, hasDuplicateContent, hasCompetingImages);
  const topPosition = match.topTierPositions[0] ?? null;

  return freezeRow({
    imageId: match.image.id,
    status: needsReview ? 'ambiguous' : 'suggested',
    suggestedPosition: needsReview ? null : topPosition,
    candidatePositions: match.candidatePositions,
    evidence,
  });
}

function indexArticles(normalizedArticles: NormalizedArticle[]) {
  const articlesByStem = new Map<string, NormalizedArticle[]>();
  for (const article of normalizedArticles) {
    if (article.normalizedStem.length === 0) continue;
    const bucket = articlesByStem.get(article.normalizedStem);
    if (bucket) {
      bucket.push(article);
    } else {
      articlesByStem.set(article.normalizedStem, [article]);
    }
  }
  for (const bucket of articlesByStem.values()) {
    bucket.sort((a, b) => a.position - b.position);
  }

  return articlesByStem;
}

function matchEvidence(
  match: PendingMatch,
  isTie: boolean,
  hasDuplicateContent: boolean,
  hasCompetingImages: boolean,
) {
  const evidence: ImageSuggestionEvidence[] = ['exact-normalized-stem'];
  if (match.sameFolderPositions.length > 0) {
    evidence.push('same-folder-match');
  }
  if (match.otherFolderPositions.length > 0) {
    evidence.push('cross-folder-match');
  }
  if (match.sameFolderPositions.length > 0 && match.otherFolderPositions.length > 0) {
    evidence.push('same-folder-ranked-first');
  }
  if (isTie) {
    evidence.push('tied-candidates');
  }
  if (hasDuplicateContent) {
    evidence.push('duplicate-content-hash');
  }
  if (hasCompetingImages) {
    evidence.push('competing-images-for-article');
  }

  return evidence;
}

function unmatched(
  image: NormalizedImage,
  reason: ImageSuggestionEvidence | null,
  hasDuplicateContent: boolean,
) {
  const evidence: ImageSuggestionEvidence[] = [reason ?? 'no-stem-match'];
  if (hasDuplicateContent) evidence.push('duplicate-content-hash');
  return freezeRow({
    imageId: image.id,
    status: image.assigned ? 'already-assigned' : 'unmatched',
    suggestedPosition: null,
    candidatePositions: [],
    evidence,
  });
}

const imageId = z
  .string()
  .min(1)
  .max(MAX_ID_LENGTH)
  .refine((v) => v.trim() === v && !OPAQUE_CONTROL_CHAR_PATTERN.test(v));
const stemText = z
  .string()
  .max(MAX_STEM_LENGTH)
  .refine((v) => !STEM_CONTROL_CHAR_PATTERN.test(v));
const folderText = z
  .string()
  .max(MAX_FOLDER_REF_LENGTH)
  .refine((v) => !OPAQUE_CONTROL_CHAR_PATTERN.test(v));

function validPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
