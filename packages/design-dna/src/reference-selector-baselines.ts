import type { IdmlInspectionReport } from '../../contracts/src/r14/idml-inspection.ts';
import type {
  ReferenceCandidateFormat,
  ReferenceCandidateKind,
  ReferenceLinkedAssetSummary,
  ReferenceStyleSummary,
} from '../../contracts/src/r14/reference-assessment.ts';

export interface ReferenceCandidateInput {
  candidateId?: string;
  relativePath: string;
  displayName?: string;
  format: ReferenceCandidateFormat;
  sha256: string;
  fileSizeBytes: number;
  modifiedAt?: string;
  pageCount?: number | null;
  linkedAssets?: Partial<ReferenceLinkedAssetSummary>;
  styles?: Partial<ReferenceStyleSummary>;
  articleOrSectionCount?: number | null;
  idmlReport?: IdmlInspectionReport;
  nativeMetadataNote?: string;
}

export interface NeighborIssueBaseline {
  issueLabel: string;
  canonicalSha256?: string;
  canonicalFileSizeBytes?: number;
  pageCount?: number | null;
  paragraphStyleCount?: number | null;
  preferredTrimWidthMm?: number | null;
  preferredTrimHeightMm?: number | null;
}

export interface FolderBaselineStats {
  maxEditableSizeBytes: number;
  maxEditableSizeByFormat: Partial<Record<ReferenceCandidateFormat, number>>;
  maxEditablePages: number;
  medianEditableSizeBytes: number | null;
  neighborMedianSizeBytes: number | null;
  neighborMedianPages: number | null;
  neighborMedianParagraphStyles: number | null;
  proofPdfPageCounts: number[];
  latestEditableMtimeMs: number | null;
  earliestEditableMtimeMs: number | null;
}

export const BACKUP_OR_DRAFT_TOKEN_RE =
  /(?:^|[\s._-])(backup|yedek|old|eski|tmp|temp|deneme|test|draft|taslak|copy|kopya|experimental|trial|ai|claude|gpt|v\d+)(?:$|[\s._-])/i;
const COVER_TOKEN_RE = /(?:^|[\s._-])(cover|kapak|on[\s._-]?arka|spine|sirt)(?:$|[\s._-])/i;
export const AD_OR_ASSET_DIR_RE =
  /(?:^|\/)(?:00[\s_-]*ilan|ilan|ads?|reklam|gorsel|images?|links?|scans?|ekler?)(?:\/|$)/i;

export function normalizeMatchText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ıİ]/g, 'i')
    .replace(/[şŞ]/g, 's')
    .replace(/[çÇ]/g, 'c')
    .replace(/[ğĞ]/g, 'g')
    .replace(/[üÜ]/g, 'u')
    .replace(/[öÖ]/g, 'o')
    .toLowerCase();
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

const positiveNumbers = (vals: Array<number | null | undefined>): number[] =>
  vals.filter((n): n is number => typeof n === 'number' && n > 0);

export function deriveLinkedAssets(input: ReferenceCandidateInput): ReferenceLinkedAssetSummary {
  if (!input.idmlReport) {
    const src = input.linkedAssets;
    return {
      totalLinks: src?.totalLinks ?? 0,
      missingLinks: src?.missingLinks ?? 0,
      outOfDateLinks: src?.outOfDateLinks ?? 0,
      supportedExtensions: [...(src?.supportedExtensions ?? [])].slice(0, 32),
    };
  }
  const exts = input.idmlReport.imageFrames
    .map((f) => f.linkedResourceUri?.split('.').pop()?.toLowerCase() ?? '')
    .filter((ext) => ext.length > 0 && ext.length <= 16);
  return {
    totalLinks: input.idmlReport.imageFrames.length,
    missingLinks: 0,
    outOfDateLinks: 0,
    supportedExtensions: [...new Set(exts)].sort(),
  };
}

export function deriveStyleSummary(input: ReferenceCandidateInput): ReferenceStyleSummary {
  if (!input.idmlReport) {
    const src = input.styles;
    return {
      paragraphStyleCount: src?.paragraphStyleCount ?? 0,
      characterStyleCount: src?.characterStyleCount ?? 0,
      objectStyleCount: src?.objectStyleCount ?? 0,
      sampleStyleNames: [...(src?.sampleStyleNames ?? [])].slice(0, 64),
    };
  }
  const pStyles = input.idmlReport.styles.filter((s) => s.kind === 'paragraph');
  const cStyles = input.idmlReport.styles.filter((s) => s.kind === 'character');
  return {
    paragraphStyleCount: pStyles.length,
    characterStyleCount: cStyles.length,
    objectStyleCount: 0,
    sampleStyleNames: pStyles.slice(0, 12).map((s) => s.name.slice(0, 128)),
  };
}

function computeMaxEditableSizeByFormat(
  editable: readonly ReferenceCandidateInput[],
): Partial<Record<ReferenceCandidateFormat, number>> {
  const result: Partial<Record<ReferenceCandidateFormat, number>> = {};
  for (const item of editable) {
    const rawName = normalizeMatchText(item.displayName ?? item.relativePath.split('/').at(-1) ?? '');
    if (COVER_TOKEN_RE.test(rawName) || BACKUP_OR_DRAFT_TOKEN_RE.test(rawName)) continue;
    const prev = result[item.format] ?? 0;
    if (item.fileSizeBytes > prev) result[item.format] = item.fileSizeBytes;
  }
  return result;
}

export function computeFolderBaselines(
  inputs: readonly ReferenceCandidateInput[],
  neighbors: readonly NeighborIssueBaseline[],
): FolderBaselineStats {
  const editable = inputs.filter((c) => c.format === 'indd' || c.format === 'idml');
  const sizes = editable.map((c) => c.fileSizeBytes).filter((n) => n > 0);
  const mtimes = editable
    .map((c) => (c.modifiedAt ? Date.parse(c.modifiedAt) : Number.NaN))
    .filter((ms) => Number.isFinite(ms));

  const editablePages = positiveNumbers(
    editable.map((c) => (c.idmlReport ? c.idmlReport.counts.pages : c.pageCount)),
  );

  return {
    maxEditableSizeBytes: sizes.length > 0 ? Math.max(...sizes) : 0,
    maxEditableSizeByFormat: computeMaxEditableSizeByFormat(editable),
    maxEditablePages: editablePages.length > 0 ? Math.max(...editablePages) : 0,
    medianEditableSizeBytes: computeMedian(sizes),
    neighborMedianSizeBytes: computeMedian(positiveNumbers(neighbors.map((n) => n.canonicalFileSizeBytes))),
    neighborMedianPages: computeMedian(positiveNumbers(neighbors.map((n) => n.pageCount))),
    neighborMedianParagraphStyles: computeMedian(positiveNumbers(neighbors.map((n) => n.paragraphStyleCount))),
    proofPdfPageCounts: positiveNumbers(
      inputs
        .filter((c) => c.format === 'pdf' && !AD_OR_ASSET_DIR_RE.test(normalizeMatchText(c.relativePath)))
        .map((c) => c.pageCount),
    ),
    latestEditableMtimeMs: mtimes.length > 0 ? Math.max(...mtimes) : null,
    earliestEditableMtimeMs: mtimes.length > 0 ? Math.min(...mtimes) : null,
  };
}

function isCoverCandidate(
  baseName: string,
  pageCount: number | null,
  baselines: FolderBaselineStats,
): boolean {
  const hasFewPages = pageCount !== null && pageCount <= 4;
  if (COVER_TOKEN_RE.test(baseName)) {
    return pageCount === null || hasFewPages;
  }
  const peerPages = baselines.neighborMedianPages ?? baselines.maxEditablePages;
  return hasFewPages && peerPages >= 12;
}

function isBackupPathOrName(normPath: string, baseName: string): boolean {
  if (BACKUP_OR_DRAFT_TOKEN_RE.test(baseName)) return true;
  if (normPath.includes('backup') || normPath.includes('yedek')) return true;
  return normPath.split('/').some((segment) => BACKUP_OR_DRAFT_TOKEN_RE.test(segment));
}

function isUndersizedForInterior(
  input: ReferenceCandidateInput,
  baselines: FolderBaselineStats,
): boolean {
  const refSize = baselines.neighborMedianSizeBytes ?? baselines.maxEditableSizeByFormat[input.format] ?? 0;
  return refSize > 0 && input.fileSizeBytes > 0 && input.fileSizeBytes < refSize * 0.45;
}

export function classifyCandidateKind(
  input: ReferenceCandidateInput,
  pageCount: number | null,
  baselines: FolderBaselineStats,
  isExactDuplicateSecondary: boolean,
): ReferenceCandidateKind {
  const normPath = normalizeMatchText(input.relativePath);
  if (AD_OR_ASSET_DIR_RE.test(normPath)) return 'unknown';
  if (input.format === 'pdf') return 'proof-pdf';
  if (isExactDuplicateSecondary) return 'backup';

  const rawBase = input.displayName ?? input.relativePath.split('/').at(-1) ?? input.relativePath;
  const baseName = normalizeMatchText(rawBase);

  if (isBackupPathOrName(normPath, baseName)) return 'backup';
  if (isCoverCandidate(baseName, pageCount, baselines)) return 'cover';
  if (isUndersizedForInterior(input, baselines)) return 'backup';
  return 'interior';
}

const CLASSIFICATION_PRIORITY: Readonly<Record<ReferenceCandidateKind, number>> = {
  interior: 0,
  cover: 1,
  'proof-pdf': 2,
  backup: 3,
  unknown: 4,
};

const FORMAT_PRIORITY: Readonly<Record<ReferenceCandidateFormat, number>> = {
  idml: 0,
  indd: 1,
  pdf: 2,
};

interface DuplicateCandidateRank {
  id: string;
  classRank: number;
  depth: number;
  formatRank: number;
  relativePath: string;
}

function compareDuplicateRank(a: DuplicateCandidateRank, b: DuplicateCandidateRank): number {
  return (
    a.classRank - b.classRank ||
    a.depth - b.depth ||
    a.formatRank - b.formatRank ||
    a.relativePath.localeCompare(b.relativePath)
  );
}

export function selectPrimaryCandidateIdsBySha(
  entries: ReadonlyArray<{
    id: string;
    input: ReferenceCandidateInput;
    pageCount: number | null;
  }>,
  baselines: FolderBaselineStats,
): Map<string, string> {
  const bestBySha = new Map<string, DuplicateCandidateRank>();

  for (const entry of entries) {
    const shaLower = entry.input.sha256.toLowerCase();
    const intrinsicKind = classifyCandidateKind(entry.input, entry.pageCount, baselines, false);
    const rank: DuplicateCandidateRank = {
      id: entry.id,
      classRank: CLASSIFICATION_PRIORITY[intrinsicKind],
      depth: entry.input.relativePath.split('/').filter(Boolean).length,
      formatRank: FORMAT_PRIORITY[entry.input.format],
      relativePath: entry.input.relativePath,
    };
    const existing = bestBySha.get(shaLower);
    if (!existing || compareDuplicateRank(rank, existing) < 0) {
      bestBySha.set(shaLower, rank);
    }
  }

  return new Map([...bestBySha.entries()].map(([sha, winner]) => [sha, winner.id]));
}
