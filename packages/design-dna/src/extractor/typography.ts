import { IdmlStoryRecord, IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedTypographyHierarchy } from './types.ts';

function normalizeTurkish(value: string): string {
  return value.normalize('NFC').toLocaleLowerCase('tr-TR');
}

function classifyParagraphStyleRole(styleName: string, size: number | null): string {
  const name = normalizeTurkish(styleName);
  // Specificity-ordered role matchers: compound roles MUST precede generic başlık/head/title
  // Note: under tr-TR toLocaleLowerCase, ASCII 'I' becomes 'ı', so English patterns accept [iı].
  if (/(?:d[iı]pnot|footnote|sonnot|endnote)/.test(name)) return 'footnote';
  if (/(?:res[iı]m[\s_-]*alt[ıi]|foto(?:ğraf|graf)?[\s_-]*alt[ıi]|alt[\s_-]*yaz[ıi]|altyaz[ıi]|capt[iı]on|cutl[iı]ne)/.test(name)) return 'caption';
  if (/(?:al[ıi]nt[ıi]|pull[\s_-]*quote|pullquote|blockquote|quote)/.test(name)) return 'pullquote';
  if (/(?:yazar|[iı]mza|byl[iı]ne|author|m[üu]ell[iı]f)/.test(name)) return 'byline';
  if (/(?:ara[\s_-]*ba[şs]l[ıi]k|alt[\s_-]*ara[\s_-]*ba[şs]l[ıi]k|b[öo]l[üu]m[\s_-]*ba[şs]l[ıi]k|sect[iı]on[\s_-]*head|sub[\s_-]*head(?:[iı]ng)?|subhead(?:[iı]ng)?|head[iı]ng|\bh[2-6]\b)/.test(name)) return 'heading';
  if (/(?:alt[\s_-]*ba[şs]l[ıi]k|altba[şs]l[ıi]k|subt[iı]tle|sub[\s_-]*t[iı]tle|deck|dek|spot|k[iı]cker|[üu]st[\s_-]*ba[şs]l[ıi]k)/.test(name)) return 'subtitle';
  if (/(?:ana[\s_-]*ba[şs]l[ıi]k|ba[şs]l[ıi]k|headl[iı]ne|t[iı]tle|\bh1\b|man[şs]et)/.test(name)) return 'headline';
  if (/(?:g[öo]vde|met[iı]n|body|text|paragraf|normal|d[üu]z[\s_-]*yaz[ıi])/.test(name)) return 'body';

  // Point-size fallbacks only when no explicit role name matched
  if (size !== null && size >= 20) return 'headline';
  if (size !== null && size >= 12 && size < 20) return 'subtitle';
  if (size !== null && size < 8.5) return 'caption';
  return 'body';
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
          Number(/(?:g[öo]vde|met[iı]n|body|text)/.test(normalizeTurkish(b.entry.styleName))) -
            Number(/(?:g[öo]vde|met[iı]n|body|text)/.test(normalizeTurkish(a.entry.styleName))) ||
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
