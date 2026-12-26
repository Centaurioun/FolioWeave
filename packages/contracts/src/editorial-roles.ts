import type { EditorialContentRole } from './index.ts';

export type EditorialStyleRole =
  | 'headline'
  | 'subtitle'
  | 'heading'
  | 'byline'
  | 'pullquote'
  | 'caption'
  | 'footnote'
  | 'table'
  | 'body'
  | 'unclassified';

export interface ClassifyEditorialStyleRoleOptions {
  pointSize?: number | null;
}

/**
 * Normalize an editorial style name with UTF-8 NFC and Turkish locale casing (`tr-TR`)
 * while preserving token boundaries across punctuation and path separators.
 */
export function normalizeEditorialStyleName(styleName: string): string {
  const nfc = styleName.normalize('NFC');
  // Strip IDML style-group prefixes like "ParagraphStyle/" or "CharacterStyle/" while
  // keeping group leaf names intact.
  const withoutPrefix = nfc.replace(/^(?:ParagraphStyle|CharacterStyle|ObjectStyle)\//i, '');
  let decoded = withoutPrefix;
  if (/%[0-9a-fA-F]{2}/.test(decoded)) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep original string if percent-encoding is malformed.
    }
  }
  return decoded
    .normalize('NFC')
    .toLocaleLowerCase('tr-TR')
    .replace(/[_\-/:.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministic, specificity-ordered editorial role classifier shared across
 * Design DNA extraction and Issue Planner heuristics.
 *
 * Compound and specific roles (footnote, table, caption, pullquote, byline,
 * heading/section heading/ara başlık, subtitle/altbaşlık/spot) are always tested
 * before generic headline/başlık or body rules.
 */
export function classifyEditorialStyleRole(
  styleName: string,
  options: ClassifyEditorialStyleRoleOptions = {}
): EditorialStyleRole {
  const normalized = normalizeEditorialStyleName(styleName);
  const compact = normalized.replace(/\s+/g, '');

  // 1. Footnote / Dipnot
  if (
    /(?:d[iı]p\s*not|footnote|endnote|son\s*not)/.test(normalized) ||
    /(?:d[iı]pnot|footnote|endnote|sonnot)/.test(compact)
  ) {
    return 'footnote';
  }

  // 2. Table / Tablo
  if (/(?:^|\s)(?:tablo|table)(?:$|\s|\d)/.test(normalized)) {
    return 'table';
  }

  // 3. Caption / Resim Altı / Altyazı
  if (
    /(?:res[iı]m\s*alt[iı]|foto(?:[gğ]raf)?\s*alt[iı]|g[oö]rsel\s*alt[iı]|alt\s*yaz[iı]|capt[iı]on|cutl[iı]ne|k[uü]nye)/.test(normalized) ||
    /(?:res[iı]malt[iı]|foto(?:[gğ]raf)?alt[iı]|g[oö]rselalt[iı]|altyaz[iı])/.test(compact)
  ) {
    return 'caption';
  }

  // 4. Pullquote / Alıntı
  if (
    /(?:pull\s*quote|al[iı]nt[iı]|quote|ep[iı]graf|ep[iı]graph)/.test(normalized) ||
    /(?:pullquote|al[iı]nt[iı])/.test(compact)
  ) {
    return 'pullquote';
  }

  // 5. Byline / Yazar / İmza
  if (/(?:byl[iı]ne|yazar|[iı]mza|author)/.test(normalized)) {
    return 'byline';
  }

  // 6. Section Heading / Ara Başlık (tested strictly before subtitle & headline)
  if (
    /(?:ara\s*ba[sş]l[iı]k|b[oö]l[uü]m\s*ba[sş]l[iı]k|sect[iı]on\s*head|sub\s*head[iı]ng|head[iı]ng|(?:^|\s)h[2-6](?:$|\s))/.test(normalized) ||
    /(?:araba[sş]l[iı]k|b[oö]l[uü]mba[sş]l[iı]k|sect[iı]onhead|subhead[iı]ng)/.test(compact)
  ) {
    return 'heading';
  }

  // 7. Subtitle / Altbaşlık / Subhead / Spot / Deck (tested strictly before headline)
  if (
    /(?:sub\s*t[iı]tle|sub\s*head|alt\s*ba[sş]l[iı]k|[uü]st\s*ba[sş]l[iı]k|(?:^|\s)(?:deck|dek|spot|k[iı]cker)(?:$|\s))/.test(normalized) ||
    /(?:subt[iı]tle|subhead|altba[sş]l[iı]k|[uü]stba[sş]l[iı]k)/.test(compact)
  ) {
    return 'subtitle';
  }

  // 8. Generic Headline / Başlık / Title
  if (
    /(?:headl[iı]ne|ba[sş]l[iı]k|t[iı]tle|man[sş]et|(?:^|\s)(?:h1|head)(?:$|\s))/.test(normalized) ||
    /(?:headl[iı]ne|ba[sş]l[iı]k|t[iı]tle)/.test(compact)
  ) {
    return 'headline';
  }

  // 9. Explicit Body / Gövde / Metin styles (must not be overridden by point size)
  if (
    /(?:body|g[oö]vde|met[iı]n|normal|paragraf|paragraph|text|yaz[iı]|s[uü]tun)/.test(normalized)
  ) {
    return 'body';
  }

  // 10. Point-size fallback only when no style name rule matched
  const size = options.pointSize;
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
    if (size >= 20) return 'headline';
    if (size >= 13 && size < 20) return 'subtitle';
    if (size < 8.5) return 'caption';
  }

  return 'unclassified';
}

/**
 * Inspect normalized style names for explicit editorial content-role hints
 * (interview, poetry, review). Returns null when no explicit hint is present.
 */
export function inferEditorialContentRoleHint(
  styleNames: readonly string[]
): EditorialContentRole | null {
  for (const raw of styleNames) {
    const normalized = normalizeEditorialStyleName(raw);
    if (
      /(?:s[oö]yle[sş][iı]|r[oö]portaj|[iı]nterv[iı]ew|(?:^|\s)(?:soru|cevap|q\s*a)(?:$|\s))/.test(
        normalized
      )
    ) {
      return 'interview';
    }
    if (/(?:[sş][iı][iı]r|poetry|poem|d[iı]ze|m[iı]sra)/.test(normalized)) {
      return 'poetry';
    }
    if (/(?:ele[sş]t[iı]r[iı]|rev[iı]ew|k[iı]tap\s*tan[iı]t[iı]m)/.test(normalized)) {
      return 'review';
    }
  }
  return null;
}
