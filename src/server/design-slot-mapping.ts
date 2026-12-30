const PARAGRAPH_STYLE_SLOT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/headline|title|başlık|baslik/, 'headline'],
  [/subtitle|dek|spot|altbaşlık|altbaslik/, 'subtitle'],
  [/byline|author|yazar/, 'byline'],
  [/quote|alıntı|alinti/, 'pullQuote'],
  [/caption|altyazı|altyazi/, 'caption'],
  [/heading|arabaşlık|arabaslik/, 'heading'],
  [/body|text|metin|gövde|govde/, 'body'],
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
