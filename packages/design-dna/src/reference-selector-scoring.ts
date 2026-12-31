import type {
  ReferenceCandidateKind,
  ReferenceLinkedAssetSummary,
  ReferenceStyleSummary,
} from '../../contracts/src/r14/reference-assessment.ts';
import {
  BACKUP_OR_DRAFT_TOKEN_RE,
  type FolderBaselineStats,
  normalizeMatchText,
  type ReferenceCandidateInput,
} from './reference-selector-baselines.ts';

const INTERIOR_QUALIFIER_RE =
  /(?:^|[\s._-])(ic[\s._-]?sayfalar|icsayfalar|interior|inside|body|metin)(?:$|[\s._-])/i;

interface WeightedSignal {
  value: number;
  weight: number;
}

function scoreFormatAndLocation(
  input: ReferenceCandidateInput,
  classification: ReferenceCandidateKind,
  issueIdentifier?: string,
) {
  const notes: string[] = [];
  const formatScore = input.format === 'idml' ? 1.0 : input.format === 'indd' ? 0.92 : 0.15;
  const depth = input.relativePath.split('/').filter(Boolean).length;
  const normStem = normalizeMatchText(input.displayName ?? input.relativePath.split('/').at(-1) ?? '')
    .replace(/\.(indd|idml|pdf)$/i, '');

  let locationAndStemScore = depth === 1 ? 0.8 : 0.45;
  const cleanIssue = issueIdentifier ? normalizeMatchText(issueIdentifier).replace(/[^a-z0-9]/g, '') : '';
  const hasIssueToken = Boolean(cleanIssue && normStem.includes(cleanIssue));

  if (classification === 'interior') {
    if (INTERIOR_QUALIFIER_RE.test(normStem)) {
      locationAndStemScore = hasIssueToken ? 0.78 : 0.72;
      notes.push('contains explicit interior qualifier');
    } else if (!BACKUP_OR_DRAFT_TOKEN_RE.test(normStem) && depth === 1) {
      locationAndStemScore = hasIssueToken ? 1.0 : 0.9;
      notes.push('clean root-level issue candidate');
    }
  } else if (hasIssueToken) {
    locationAndStemScore = Math.min(1.0, locationAndStemScore + 0.08);
  }
  return { formatScore, locationAndStemScore, notes };
}

function scoreObservedPageRichness(
  pageCount: number | null,
  styles: ReferenceStyleSummary,
  linked: ReferenceLinkedAssetSummary,
  baselines: FolderBaselineStats,
): { signals: WeightedSignal[]; notes: string[] } {
  const signals: WeightedSignal[] = [];
  const notes: string[] = [];

  if (pageCount !== null) {
    const refPages = baselines.neighborMedianPages ?? (baselines.maxEditablePages > 0 ? baselines.maxEditablePages : null);
    const score =
      refPages && refPages > 0
        ? Number((Math.min(pageCount, refPages) / Math.max(pageCount, refPages)).toFixed(3))
        : pageCount >= 16
          ? 1.0
          : pageCount >= 8
            ? 0.75
            : 0.5;
    signals.push({ value: score, weight: 0.2 });
    notes.push(baselines.neighborMedianPages ? `pages=${pageCount} vs neighbor median=${baselines.neighborMedianPages}` : `pages=${pageCount}`);
  }

  const totalStyles = styles.paragraphStyleCount + styles.characterStyleCount + styles.objectStyleCount;
  if (totalStyles > 0) {
    const styleDenom = baselines.neighborMedianParagraphStyles ?? Math.max(1, totalStyles);
    signals.push({ value: Math.min(1.0, totalStyles / styleDenom), weight: 0.14 });
    notes.push(`styles(p=${styles.paragraphStyleCount},c=${styles.characterStyleCount})`);
  }

  if (linked.totalLinks > 0) {
    const healthy = linked.totalLinks - linked.missingLinks - linked.outOfDateLinks * 0.5;
    const score = Number((Math.max(0, healthy) / linked.totalLinks).toFixed(3));
    signals.push({ value: score, weight: 0.14 });
    notes.push(`links=${linked.totalLinks} (missing=${linked.missingLinks}, outOfDate=${linked.outOfDateLinks})`);
  }

  if (pageCount !== null && baselines.proofPdfPageCounts.length > 0) {
    const exactMatch = baselines.proofPdfPageCounts.some((p) => Math.abs(p - pageCount) <= 2);
    signals.push({ value: exactMatch ? 1.0 : 0.35, weight: 0.08 });
    if (exactMatch) notes.push('matches companion proof PDF page count');
  }

  return { signals, notes };
}

function computeRecencySignal(modifiedAt: string | undefined, baselines: FolderBaselineStats): number | null {
  const ms = modifiedAt ? Date.parse(modifiedAt) : Number.NaN;
  const { latestEditableMtimeMs, earliestEditableMtimeMs } = baselines;
  if (!Number.isFinite(ms) || latestEditableMtimeMs === null || earliestEditableMtimeMs === null) {
    return null;
  }
  const span = latestEditableMtimeMs - earliestEditableMtimeMs;
  return span > 0 ? Number(((ms - earliestEditableMtimeMs) / span).toFixed(3)) : 1.0;
}

function scoreObservedSizeAndNeighbors(
  input: ReferenceCandidateInput,
  baselines: FolderBaselineStats,
): { signals: WeightedSignal[]; notes: string[] } {
  const signals: WeightedSignal[] = [];
  const notes: string[] = [];

  const maxBytes = baselines.maxEditableSizeByFormat[input.format] ?? baselines.maxEditableSizeBytes;
  if (maxBytes > 0 && input.fileSizeBytes > 0) {
    signals.push({
      value: Number(Math.min(1.0, input.fileSizeBytes / maxBytes).toFixed(3)),
      weight: 0.18,
    });
  }

  const neighborBytes = baselines.neighborMedianSizeBytes;
  if (neighborBytes && neighborBytes > 0 && input.fileSizeBytes > 0) {
    const ratio = Number(
      (Math.min(input.fileSizeBytes, neighborBytes) / Math.max(input.fileSizeBytes, neighborBytes)).toFixed(3),
    );
    signals.push({ value: ratio, weight: 0.12 });
    notes.push(`size ratio vs neighbor median=${ratio}`);
  }

  const recency = computeRecencySignal(input.modifiedAt, baselines);
  if (recency !== null) {
    signals.push({ value: recency, weight: 0.06 });
  }
  return { signals, notes };
}

function collectDisqualificationReasons(
  classification: ReferenceCandidateKind,
  linked: ReferenceLinkedAssetSummary,
  isExactDuplicateSecondary: boolean,
): string[] {
  const reasons: string[] = [];
  if (classification === 'proof-pdf') reasons.push('Non-editable proof/attachment PDF');
  if (classification === 'cover') reasons.push('Classified as cover/wrap rather than interior layout');
  if (classification === 'backup') {
    reasons.push(
      isExactDuplicateSecondary
        ? 'Exact SHA-256 duplicate of higher-ranked candidate'
        : 'Classified as backup, partial placement, or experimental draft',
    );
  }
  if (classification === 'unknown') reasons.push('Located in asset/ad/auxiliary subfolder');
  if (linked.totalLinks > 0 && linked.missingLinks > linked.totalLinks * 0.5) {
    reasons.push(`High missing link rate (${linked.missingLinks}/${linked.totalLinks})`);
  }
  return reasons;
}

export function computeCandidateSignals(params: {
  input: ReferenceCandidateInput;
  classification: ReferenceCandidateKind;
  pageCount: number | null;
  linked: ReferenceLinkedAssetSummary;
  styles: ReferenceStyleSummary;
  baselines: FolderBaselineStats;
  isExactDuplicateSecondary: boolean;
  issueIdentifier?: string;
}) {
  const { input, classification, pageCount, linked, styles, baselines, isExactDuplicateSecondary, issueIdentifier } = params;
  const disqualificationReasons = collectDisqualificationReasons(classification, linked, isExactDuplicateSecondary);
  const fmtLoc = scoreFormatAndLocation(input, classification, issueIdentifier);
  const pageRich = scoreObservedPageRichness(pageCount, styles, linked, baselines);
  const sizeNeigh = scoreObservedSizeAndNeighbors(input, baselines);

  const weightedSignals: WeightedSignal[] = [
    { value: fmtLoc.formatScore, weight: 0.16 },
    { value: fmtLoc.locationAndStemScore, weight: 0.24 },
    ...pageRich.signals,
    ...sizeNeigh.signals,
  ];

  const weightSum = weightedSignals.reduce((s, item) => s + item.weight, 0);
  const normalizedScore =
    weightSum > 0
      ? weightedSignals.reduce((s, item) => s + item.value * item.weight, 0) / weightSum
      : 0;

  const classPenalty =
    classification === 'interior'
      ? 1.0
      : classification === 'cover' || classification === 'backup'
        ? 0.45
        : classification === 'proof-pdf'
          ? 0.2
          : 0.25;

  const totalScore = Number(Math.max(0, Math.min(1, normalizedScore * classPenalty)).toFixed(4));
  return {
    totalScore,
    disqualificationReasons,
    rationaleParts: [...fmtLoc.notes, ...pageRich.notes, ...sizeNeigh.notes],
  };
}
