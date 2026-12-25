import { IdmlStoryRecord, IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedTypographyHierarchy } from './types.ts';

function normalizeStyleName(value: string): { ascii: string; turkish: string } {
  const raw = value.trim();
  const ascii = raw
    .replace(/[\u0130\u0131I]/g, 'i')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
  const turkish = raw
    .toLocaleLowerCase('tr-TR')
    .normalize('NFC')
    .replace(/[\s_-]+/gu, ' ');
  return { ascii, turkish };
}

function classifyTypographyRole(styleName: string, size: number | null): string {
  const { ascii, turkish } = normalizeStyleName(styleName);
  const matches = (asciiPattern: RegExp, turkishPattern?: RegExp): boolean =>
    asciiPattern.test(ascii) || (turkishPattern ? turkishPattern.test(turkish) : false);

  if (matches(/\b(?:resim\s*alti|alt\s*yazi|fotograf\s*alti|caption|cutline)\b|resimalti|altyazi/, /\b(?:resim\s*altı|alt\s*yazı|fotoğraf\s*altı)\b|resimaltı|altyazı/u)) {
    return 'caption';
  }
  if (matches(/\b(?:alt\s*baslik|subhead(?:ing)?|subtitle|spot|deck|dek)\b|altbaslik/, /\b(?:alt\s*başlık)\b|altbaşlık/u)) {
    return 'subtitle';
  }
  if (matches(/\b(?:ara\s*baslik|h[2-6]|heading(?:\s*[1-6])?)\b|arabaslik/, /\b(?:ara\s*başlık)\b|arabaşlık/u)) {
    return 'heading';
  }
  if (matches(/baslik|headline|title|\bhead\b/, /başlık/u)) {
    return 'headline';
  }
  if (matches(/yazar|imza|byline|author|hazirlayan/, /hazırlayan/u)) {
    return 'byline';
  }
  if (matches(/alinti|quote|pullquote/, /alıntı/u)) {
    return 'pullquote';
  }
  if (matches(/dipnot|footnote/)) {
    return 'footnote';
  }
  if (matches(/\b(?:body|normal|govde|metin|text|paragraf|duz\s*metin)\b|govde|metin/, /\b(?:gövde|düz\s*metin)\b|gövde/u)) {
    return 'body';
  }

  if (size !== null && size >= 20) return 'headline';
  if (size !== null && size >= 12 && size < 20) return 'subtitle';
  if (size !== null && size < 8.5) return 'caption';
  return 'unclassified';
}

export function extractTypographyHierarchy(
  stories: IdmlStoryRecord[],
  styles: IdmlStyleRecord[],
  textFrames: IdmlTextFrameRecord[]
): ExtractedTypographyHierarchy {
  const activeStoryIds = new Set(stories
    .filter((s) => s.isActive && s.storyContext === 'document-active')
    .map((s) => s.storyId));
  const activeFrameStoryIds = new Set(textFrames
    .filter((f) => f.isVisible && f.spreadType === 'document-spread' && f.parentStoryId && activeStoryIds.has(f.parentStoryId))
    .map((f) => f.parentStoryId!));
  const activeStories = stories.filter((s) => activeFrameStoryIds.has(s.storyId));
  const appliedParagraphIds = new Set(activeStories.flatMap((s) => s.appliedParagraphStyles));
  const appliedCharacterIds = new Set(activeStories.flatMap((s) => s.appliedCharacterStyles));
  const appliedParagraphStyles = styles.filter((s) => s.kind === 'paragraph' && (appliedParagraphIds.has(s.styleId) || appliedParagraphIds.has(s.name)));
  const appliedCharacterStyles = styles.filter((s) => s.kind === 'character' && (appliedCharacterIds.has(s.styleId) || appliedCharacterIds.has(s.name)));

  const detectedRoles = appliedParagraphStyles.map((style) => {
    const size = typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0 ? style.pointSize : null;
    const parsedLeading = style.leading === null ? null : Number.parseFloat(style.leading);
    const leading = parsedLeading !== null && Number.isFinite(parsedLeading) && parsedLeading > 0 ? parsedLeading : null;
    const role = classifyTypographyRole(style.name, size);
    return { role, styleName: style.name, fontFamily: style.fontFamily, pointSize: size, leading };
  });

  const body = detectedRoles.filter((r) => r.role === 'body');
  const headline = detectedRoles.filter((r) => r.role === 'headline');
  // Do not infer a publication-wide token from a lone unrelated style or a missing value.
  const primary = body.length === 1 ? body[0] : null;
  const heading = headline.length === 1 ? headline[0] : null;
  const ratio = heading?.pointSize && primary?.pointSize ? Number((heading.pointSize / primary.pointSize).toFixed(2)) : null;
  const leadingRatio = primary?.leading && primary.pointSize ? Number((primary.leading / primary.pointSize).toFixed(2)) : null;

  return {
    primaryBodyFontFamily: primary?.fontFamily ?? null,
    primaryBodyPointSizePt: primary?.pointSize ?? null,
    primaryBodyLeadingPt: primary?.leading ?? null,
    primaryHeadingFontFamily: heading?.fontFamily ?? null,
    primaryHeadingPointSizePt: heading?.pointSize ?? null,
    headlineToBodyRatio: ratio,
    bodyLeadingRatio: leadingRatio,
    detectedRoles,
    appliedParagraphStyles: appliedParagraphStyles.map((s) => s.name),
    appliedCharacterStyles: appliedCharacterStyles.map((s) => s.name),
  };
}
