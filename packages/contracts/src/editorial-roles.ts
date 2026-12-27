import { z } from 'zod';
import { collapseStyleName, normalizeStyleName } from './style-normalization.ts';

export const ArchetypeSlotSchema = z.object({
  slotId: z.string().min(1),
  role: z.enum([
    'headline', 'subtitle', 'byline', 'lead-paragraph', 'body-flow',
    'pullquote', 'author-bio', 'footnote-zone', 'hero-image',
    'secondary-image', 'author-portrait', 'thumbnail', 'caption', 'table-zone'
  ]),
  isRequired: z.boolean(),
  relativeBounds: z.object({
    top: z.number().min(0).max(1),
    left: z.number().min(0).max(1),
    bottom: z.number().min(0).max(1),
    right: z.number().min(0).max(1),
  }).nullable(),
  coordinateSpace: z.enum(['page', 'spread']).optional(),
  columnSpan: z.number().int().positive().optional(),
  targetFrameId: z.string().optional(),
  pageId: z.string().min(1).optional(),
});
export type ArchetypeSlot = z.infer<typeof ArchetypeSlotSchema>;

export const MarginsSourceSchema = z.enum([
  'native-guide',
  'frame-envelope-inferred',
  'unknown',
]);
export type MarginsSource = z.infer<typeof MarginsSourceSchema>;

export type EditorialStyleRole =
  | 'headline'
  | 'subtitle'
  | 'heading'
  | 'byline'
  | 'body'
  | 'pullquote'
  | 'caption'
  | 'footnote'
  | 'table'
  | 'unclassified';

export type ArchetypeSlotRole =
  | 'headline'
  | 'subtitle'
  | 'byline'
  | 'lead-paragraph'
  | 'body-flow'
  | 'pullquote'
  | 'author-bio'
  | 'footnote-zone'
  | 'hero-image'
  | 'secondary-image'
  | 'author-portrait'
  | 'thumbnail'
  | 'caption'
  | 'table-zone';

export type EditorialContentRoleValue =
  | 'essay'
  | 'interview'
  | 'poetry'
  | 'review'
  | 'dossier'
  | 'photo-essay'
  | 'column'
  | 'other';

export interface ClassifyStyleRoleOptions {
  pointSize?: number | null;
}

/**
 * Deterministic, shared style-name-to-editorial-role classifier used across
 * `design-dna` and `issue-planner`. Reuses `normalizeStyleName` and
 * `collapseStyleName` unchanged for Turkish/Unicode folding.
 */
export function classifyStyleRole(
  styleName: string | null | undefined,
  options?: ClassifyStyleRoleOptions
): EditorialStyleRole {
  const name = normalizeStyleName(styleName);
  const collapsed = collapseStyleName(styleName);
  const size =
    typeof options?.pointSize === 'number' &&
    Number.isFinite(options.pointSize) &&
    options.pointSize > 0
      ? options.pointSize
      : null;

  if (
    /(?:resim ?alti|alt ?yazi|fotograf ?alti|caption|cutline)/.test(name) ||
    /(?:resimalti|altyazi|fotografalti|caption|cutline)/.test(collapsed)
  ) {
    return 'caption';
  }
  if (/(?:dipnot|footnote)/.test(name) || /(?:dipnot|footnote)/.test(collapsed)) {
    return 'footnote';
  }
  if (/(?:^|[^a-z])(?:tablo|table)/.test(name) || /tablo/.test(collapsed)) {
    return 'table';
  }
  if (/(?:alinti|quote|pullquote)/.test(collapsed)) {
    return 'pullquote';
  }
  if (/(?:yazar|imza|byline|author)/.test(name) || /(?:yazar|imza|byline|author)/.test(collapsed)) {
    return 'byline';
  }
  if (/(?:altbaslik|subtitle|subhead|deck|dek)/.test(collapsed) || /\bspot\b/.test(name)) {
    return 'subtitle';
  }
  if (/(?:arabaslik|heading)/.test(collapsed) || /\b(?:ara|h[2-6])\b/.test(name)) {
    return 'heading';
  }
  if (/(?:baslik|headline|title)/.test(collapsed) || /\bhead\b/.test(name)) {
    return 'headline';
  }
  if (/(?:govde|metin|body|normal|paragraf|text)/.test(name)) {
    return 'body';
  }

  if (size !== null) {
    if (size >= 20) return 'headline';
    if (size >= 12 && size < 20) return 'subtitle';
    if (size < 8.5) return 'caption';
  }

  return 'unclassified';
}

export function mapStyleRoleToArchetypeSlotRole(role: EditorialStyleRole): ArchetypeSlotRole | null {
  switch (role) {
    case 'headline':
      return 'headline';
    case 'subtitle':
      return 'subtitle';
    case 'byline':
      return 'byline';
    case 'body':
      return 'body-flow';
    case 'pullquote':
      return 'pullquote';
    case 'caption':
      return 'caption';
    case 'footnote':
      return 'footnote-zone';
    case 'table':
      return 'table-zone';
    case 'heading':
    case 'unclassified':
    default:
      return null;
  }
}

export function mapStyleRoleToPlannerSlot(role: EditorialStyleRole): string | null {
  switch (role) {
    case 'headline':
      return 'headline';
    case 'subtitle':
      return 'subtitle';
    case 'heading':
      return 'heading';
    case 'byline':
      return 'byline';
    case 'body':
      return 'body';
    case 'pullquote':
      return 'pullQuote';
    case 'caption':
      return 'caption';
    case 'footnote':
      return 'footnote';
    case 'table':
      return 'table';
    case 'unclassified':
    default:
      return null;
  }
}

export interface SpreadContentRoleSignals {
  pageCount: number;
  textFrameCount: number;
  imageFrameCount: number;
  imageOccupancyRatio?: number | null;
  hasHeroImage?: boolean;
  threadCount?: number;
  maxThreadWordCapacity?: number | null;
  totalWordCapacity?: number | null;
  observedWordCount?: number | null;
  detectedRoles: readonly EditorialStyleRole[];
  styleNames?: readonly string[];
}

/**
 * Deterministic spread content-role classifier shared between `design-dna` and
 * `issue-planner`. Avoids misclassifying ordinary multi-thread hero spreads as
 * `'interview'` unless explicit interview/Q&A editorial cues exist.
 */
export function inferSpreadContentRole(
  signals: SpreadContentRoleSignals
): EditorialContentRoleValue {
  const normalizedStyles = (signals.styleNames ?? []).map((s) => normalizeStyleName(s));
  const collapsedStyles = (signals.styleNames ?? []).map((s) => collapseStyleName(s));

  const matchesStyle = (namePattern: RegExp, collapsedPattern?: RegExp): boolean =>
    normalizedStyles.some((s) => namePattern.test(s)) ||
    (collapsedPattern ? collapsedStyles.some((s) => collapsedPattern.test(s)) : false);

  if (
    matchesStyle(
      /(?:soylesi|roportaj|konusmaci|interview|qanda|\bsoru\b|\bcevap\b|\bquestion\b|\banswer\b)/,
      /(?:soylesi|roportaj|konusmaci|interview|qanda)/
    )
  ) {
    return 'interview';
  }

  if (matchesStyle(/(?:siir|poetry|poem|verse|dize|misra)/, /(?:siir|poetry|poem|verse)/)) {
    return 'poetry';
  }

  if (
    matchesStyle(
      /(?:elestiri|inceleme|kitap ?tanitimi|review|critique)/,
      /(?:elestiri|inceleme|kitaptanitimi|review|critique)/
    )
  ) {
    return 'review';
  }

  if (matchesStyle(/(?:dosya|dossier|sorusturma)/, /(?:dosya|dossier|sorusturma)/)) {
    return 'dossier';
  }

  const hasBodyRole = signals.detectedRoles.includes('body');
  if (
    (typeof signals.imageOccupancyRatio === 'number' &&
      Number.isFinite(signals.imageOccupancyRatio) &&
      signals.imageOccupancyRatio >= 0.45) ||
    (signals.imageFrameCount >= 2 &&
      (signals.textFrameCount === 0 ||
        (signals.imageFrameCount >= signals.textFrameCount * 2 && !hasBodyRole)))
  ) {
    return 'photo-essay';
  }

  const maxCapacity = signals.maxThreadWordCapacity ?? 0;
  const observedWords = signals.observedWordCount ?? 0;
  if (maxCapacity > 1500 || observedWords > 1500) {
    return 'dossier';
  }

  if (signals.pageCount === 1) {
    return 'column';
  }

  if (
    signals.pageCount >= 2 &&
    (signals.textFrameCount > 0 ||
      hasBodyRole ||
      signals.detectedRoles.includes('headline') ||
      signals.detectedRoles.includes('subtitle'))
  ) {
    return 'essay';
  }

  return 'other';
}
