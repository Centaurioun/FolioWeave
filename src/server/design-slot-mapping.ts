import { collapseStyleName } from '../../packages/contracts/src/index.ts';

const PARAGRAPH_STYLE_SLOT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/subtitle|subhead|subheading|dek|deck|spot|altbaslik/, 'subtitle'],
  [/heading|arabaslik/, 'heading'],
  [/headline|title|baslik/, 'headline'],
  [/byline|author|yazar|imza/, 'byline'],
  [/quote|alinti/, 'pullQuote'],
  [/caption|altyazi/, 'caption'],
  [/body|text|metin|govde/, 'body'],
];

export function normalizeSlotName(value: string): string {
  return collapseStyleName(value);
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
