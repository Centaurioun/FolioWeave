import type { IdmlStoryRecord, IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/idml.ts';
import { collapseStyleName, normalizeStyleName } from '../../../contracts/src/style-normalization.ts';
import { type ExtractedTypographyHierarchy } from './types.ts';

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
    const name = normalizeStyleName(style.name);
    const collapsed = collapseStyleName(style.name);
    const size = typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0 ? style.pointSize : null;
    const parsedLeading = style.leading === null ? null : Number.parseFloat(style.leading);
    const leading = parsedLeading !== null && Number.isFinite(parsedLeading) && parsedLeading > 0 ? parsedLeading : null;
    let role = 'unclassified';
    if (/(?:resim ?alti|alt ?yazi|fotograf ?alti|caption|cutline)/.test(name) || /(?:resimalti|altyazi|fotografalti|caption|cutline)/.test(collapsed)) {
      role = 'caption';
    } else if (/(?:dipnot|footnote)/.test(name)) {
      role = 'footnote';
    } else if (/(?:alinti|quote|pullquote)/.test(collapsed)) {
      role = 'pullquote';
    } else if (/(?:yazar|imza|byline|author)/.test(name)) {
      role = 'byline';
    } else if (/(?:altbaslik|subtitle|subhead|deck|dek)/.test(collapsed) || /\bspot\b/.test(name)) {
      role = 'subtitle';
    } else if (/(?:arabaslik|heading)/.test(collapsed) || /\b(?:ara|h[2-6])\b/.test(name)) {
      role = 'heading';
    } else if (/(?:baslik|headline|title)/.test(collapsed) || /\bhead\b/.test(name)) {
      role = 'headline';
    } else if (/(?:govde|metin|body|normal|paragraf|text)/.test(name)) {
      role = 'body';
    } else if (size !== null && size >= 20) {
      role = 'headline';
    } else if (size !== null && size >= 12 && size < 20) {
      role = 'subtitle';
    } else if (size !== null && size < 8.5) {
      role = 'caption';
    }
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
