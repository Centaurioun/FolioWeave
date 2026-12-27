const TURKISH_CHAR_MAP: Readonly<Record<string, string>> = {
  '\u0130': 'i', // İ
  '\u0131': 'i', // ı
  '\u00c7': 'c', // Ç
  '\u00e7': 'c', // ç
  '\u011e': 'g', // Ğ
  '\u011f': 'g', // ğ
  '\u00d6': 'o', // Ö
  '\u00f6': 'o', // ö
  '\u015e': 's', // Ş
  '\u015f': 's', // ş
  '\u00dc': 'u', // Ü
  '\u00fc': 'u', // ü
};

const TURKISH_CHAR_REGEX = /[\u0130\u0131\u00c7\u00e7\u011e\u011f\u00d6\u00f6\u015e\u015f\u00dc\u00fc]/g;

function foldStyleChars(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFC')
    .replace(TURKISH_CHAR_REGEX, (ch) => TURKISH_CHAR_MAP[ch] ?? ch)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normalize a paragraph/object/slot style name to a deterministic ASCII-folded
 * lowercase form with separators collapsed to single spaces.
 *
 * Preserves ASCII `I` -> `i` while folding Turkish `İ`/`ı`/`ç`/`ğ`/`ö`/`ş`/`ü`.
 */
export function normalizeStyleName(value: string | null | undefined): string {
  return foldStyleChars(value).replace(/[\s_-]+/g, ' ').trim();
}

/**
 * Normalize a style name to a deterministic ASCII-folded lowercase form with
 * all whitespace, underscores, and hyphens removed.
 */
export function collapseStyleName(value: string | null | undefined): string {
  return foldStyleChars(value).replace(/[\s_-]+/g, '');
}

export type EditorialSlotRole =
  | 'caption'
  | 'subtitle'
  | 'heading'
  | 'headline'
  | 'byline'
  | 'pullQuote'
  | 'body';

export interface ClassifyEditorialSlotRoleOptions {
  /** Whether to classify body/text/metin/gövde style names as `'body'`. Defaults to `true`. */
  includeBody?: boolean;
}

/**
 * Classify a paragraph style name into a canonical editorial slot role using
 * deterministic Turkish-safe normalization (`collapseStyleName`) and strict
 * specificity precedence (`caption` -> `subtitle` -> `heading` -> `headline`
 * -> `byline` -> `pullQuote` -> `body`).
 */
export function classifyEditorialSlotRole(
  styleName: string | null | undefined,
  options?: ClassifyEditorialSlotRoleOptions
): EditorialSlotRole | null {
  const normalized = collapseStyleName(styleName);
  if (!normalized) return null;
  if (/caption|altyazi|resimalti|fotografalti|cutline/.test(normalized)) return 'caption';
  if (/subtitle|subhead|dek|deck|spot|altbaslik/.test(normalized)) return 'subtitle';
  if (/heading|arabaslik/.test(normalized)) return 'heading';
  if (/headline|title|baslik/.test(normalized)) return 'headline';
  if (/byline|author|yazar|imza/.test(normalized)) return 'byline';
  if (/quote|alinti/.test(normalized)) return 'pullQuote';
  if (options?.includeBody !== false && /body|text|metin|govde/.test(normalized)) return 'body';
  return null;
}
