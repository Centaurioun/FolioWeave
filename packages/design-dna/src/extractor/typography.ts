import {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  collapseStyleName,
  normalizeStyleName,
} from '../../../contracts/src/index.ts';
import { ExtractedTypographyHierarchy } from './types.ts';

function classifyParagraphStyleRole(styleName: string, size: number | null): string {
  const name = normalizeStyleName(styleName);
  const collapsed = collapseStyleName(styleName);
  // Specificity-ordered role matchers: compound roles MUST precede generic baslik/head/title
  if (/(?:dipnot|footnote|sonnot|endnote)/.test(collapsed)) return 'footnote';
  if (/(?:resimalti|foto(?:graf)?alti|altyazi|caption|cutline)/.test(collapsed)) return 'caption';
  if (/(?:alinti|pullquote|blockquote|quote)/.test(collapsed)) return 'pullquote';
  if (/(?:yazar|imza|byline|author|muellif)/.test(collapsed)) return 'byline';
  if (/(?:arabaslik|altarabaslik|bolumbaslik|sectionhead|subhead(?:ing)?|heading)/.test(collapsed) || /\b(?:ara|h[2-6])\b/.test(name)) return 'heading';
  if (/(?:altbaslik|subtitle|deck|dek|ustbaslik)/.test(collapsed) || /\b(?:spot|kicker)\b/.test(name)) return 'subtitle';
  if (/(?:anabaslik|baslik|headline|title|manset)/.test(collapsed) || /\b(?:head|h1)\b/.test(name)) return 'headline';
  if (/(?:govde|metin|body|text|paragraf|normal|duzyazi)/.test(collapsed)) return 'body';

  // Point-size fallbacks only when no explicit role name matched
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

  const styleWeight = (style: IdmlStyleRecord): { wordWeight: number; storyCount: number } => {
    let wordWeight = 0;
    let storyCount = 0;
    for (const story of activeStories) {
      if (story.appliedParagraphStyles.includes(style.styleId) || story.appliedParagraphStyles.includes(style.name)) {
        const refCount = Math.max(1, story.appliedParagraphStyles.length);
        const storyMass = Math.max(1, story.wordCount || story.characterCount || 1);
        wordWeight += storyMass / refCount;
        storyCount += 1;
      }
    }
    return { wordWeight, storyCount };
  };

  const weightedRoles = appliedParagraphStyles.map((style) => {
    const size = typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0 ? style.pointSize : null;
    const parsedLeading = style.leading === null ? null : Number.parseFloat(style.leading);
    const leading = parsedLeading !== null && Number.isFinite(parsedLeading) && parsedLeading > 0 ? parsedLeading : null;
    const role = classifyParagraphStyleRole(style.name, size);
    const { wordWeight, storyCount } = styleWeight(style);
    const completeness = (style.fontFamily ? 1 : 0) + (size !== null ? 1 : 0) + (leading !== null ? 1 : 0);
    return {
      entry: { role, styleName: style.name, fontFamily: style.fontFamily, pointSize: size, leading },
      wordWeight,
      storyCount,
      completeness,
    };
  });

  const detectedRoles = weightedRoles.map((w) => w.entry);
  const bodyCandidates = weightedRoles.filter((w) => w.entry.role === 'body');
  const headlineCandidates = weightedRoles.filter((w) => w.entry.role === 'headline');

  // Story-weighted primary style selection (never fabricate from an unrelated role)
  const primary =
    bodyCandidates.length > 0
      ? [...bodyCandidates].sort((a, b) =>
          b.wordWeight - a.wordWeight ||
          b.storyCount - a.storyCount ||
          b.completeness - a.completeness ||
          Number(/(?:govde|metin|body|text)/.test(collapseStyleName(b.entry.styleName))) -
            Number(/(?:govde|metin|body|text)/.test(collapseStyleName(a.entry.styleName))) ||
          a.entry.styleName.localeCompare(b.entry.styleName, 'tr-TR')
        )[0]!.entry
      : null;

  const heading =
    headlineCandidates.length > 0
      ? [...headlineCandidates].sort((a, b) =>
          b.wordWeight - a.wordWeight ||
          (b.entry.pointSize ?? 0) - (a.entry.pointSize ?? 0) ||
          b.storyCount - a.storyCount ||
          b.completeness - a.completeness ||
          a.entry.styleName.localeCompare(b.entry.styleName, 'tr-TR')
        )[0]!.entry
      : null;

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
