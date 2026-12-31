import { collapseStyleName } from '../../packages/contracts/src/style-normalization.ts';

export type EditorialSlotRole =
  | 'title'
  | 'kicker'
  | 'byline'
  | 'body'
  | 'spot'
  | 'caption'
  | 'credit'
  | 'folio'
  | 'fixed'
  | 'ad';

const PARAGRAPH_STYLE_SLOT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/headline|title|başlık|baslik/, 'headline'],
  [/subtitle|dek|spot|altbaşlık|altbaslik/, 'subtitle'],
  [/byline|author|yazar|imza/, 'byline'],
  [/quote|alıntı|alinti/, 'pullQuote'],
  [/caption|altyazı|altyazi|resimalt/, 'caption'],
  [/heading|arabaşlık|arabaslik/, 'heading'],
  [/body|text|metin|gövde|govde/, 'body'],
];

const EDITORIAL_SLOT_ROLE_PATTERNS: ReadonlyArray<readonly [RegExp, EditorialSlotRole]> = [
  [/ustbaslik|üstbaşlık|kicker|rubric|eyebrow|bolum|bölüm/, 'kicker'],
  [/resimalt|altyazı|altyazi|caption|cutline|legend/, 'caption'],
  [/credit|kredi|fotografci|fotoğrafçı|ceken|çeken|sourcecredit/, 'credit'],
  [/folio|sayfano|pagenumber|runninghead|ustbilgi|üstbilgi|altbilgi/, 'folio'],
  [/kunye|künye|colophon|masthead|icindekiler|içindekiler|fixed|sabit/, 'fixed'],
  [/^ad(?:slot|box|full|page|frame)|^ad$|advert|reklam|ilan|sponsor/, 'ad'],
  [/subtitle|dek|spot|lead|altbaşlık|altbaslik|ozet|özet/, 'spot'],
  [/byline|author|yazar|imza|signature|bio/, 'byline'],
  [/headline|title|başlık|baslik/, 'title'],
  [/body|text|metin|gövde|govde|normal|paragraf|paragraph/, 'body'],
];

export function normalizeSlotName(value: string): string {
  return value.toLocaleLowerCase('tr-TR').replace(/[\s_-]+/g, '');
}

export function inferSlotFromParagraphStyle(styleName: string): string | null {
  const normalized = normalizeSlotName(styleName);
  for (const [pattern, slot] of PARAGRAPH_STYLE_SLOT_PATTERNS) {
    if (pattern.test(normalized)) {
      return slot;
    }
  }
  return null;
}

export function inferEditorialSlotRole(styleName: string): EditorialSlotRole | null {
  const normalized = normalizeSlotName(styleName);
  for (const [pattern, role] of EDITORIAL_SLOT_ROLE_PATTERNS) {
    if (pattern.test(normalized)) {
      return role;
    }
  }
  return null;
}

export interface RoleSlotObservation {
  role: EditorialSlotRole;
  observationCount: number;
  styleNames: string[];
}

export interface BylineSignatureDuplicationFinding {
  detected: boolean;
  marginBylineStyles: string[];
  authorSignatureStyles: string[];
  resolutionRequired: boolean;
  rationale: string;
}

export function countEditorialRoleSlots(styleNames: readonly string[]): RoleSlotObservation[] {
  const counts = new Map<EditorialSlotRole, { count: number; styles: Set<string> }>();
  for (const rawName of styleNames) {
    const role = inferEditorialSlotRole(rawName);
    if (!role) continue;
    const entry = counts.get(role) ?? { count: 0, styles: new Set<string>() };
    entry.count += 1;
    entry.styles.add(rawName);
    counts.set(role, entry);
  }
  return [...counts.entries()]
    .map(([role, info]) => ({
      role,
      observationCount: info.count,
      styleNames: [...info.styles].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => b.observationCount - a.observationCount || a.role.localeCompare(b.role));
}

export function detectBylineSignatureDuplication(
  styleNames: readonly string[],
): BylineSignatureDuplicationFinding {
  const marginBylines: string[] = [];
  const signatures: string[] = [];
  for (const name of styleNames) {
    const norm = collapseStyleName(name);
    if (/ustimza|marjimza|marginbyline|kenarimza/.test(norm)) {
      marginBylines.push(name);
    } else if (/sonimza|endsignature|authorbio|yazarnotu/.test(norm)) {
      signatures.push(name);
    } else if (/imza|signature/.test(norm)) {
      signatures.push(name);
    } else if (/byline|yazar|author|hazirlayan/.test(norm)) {
      marginBylines.push(name);
    }
  }
  const detected = marginBylines.length > 0 && signatures.length > 0;
  return {
    detected,
    marginBylineStyles: [...new Set(marginBylines)].sort((a, b) => a.localeCompare(b)),
    authorSignatureStyles: [...new Set(signatures)].sort((a, b) => a.localeCompare(b)),
    resolutionRequired: detected,
    rationale: detected
      ? 'Hem üst/kenar yazar künyesi (margin byline) hem de yazı sonu yazar imzası (author signature) tespit edildi; editör kararı olmadan ikisi de silinmez.'
      : 'Yazar künyesi / imza çakışması tespit edilmedi.',
  };
}
