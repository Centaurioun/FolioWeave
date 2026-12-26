import { IdmlStoryRecord, IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedTypographyHierarchy } from './types.ts';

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
    const normalized = style.name.normalize('NFC').toLocaleLowerCase('tr-TR');
    const compact = normalized.replace(/[\s_-]+/g, '');
    const size = typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0 ? style.pointSize : null;
    const parsedLeading = style.leading === null ? null : Number.parseFloat(style.leading);
    const leading = parsedLeading !== null && Number.isFinite(parsedLeading) && parsedLeading > 0 ? parsedLeading : null;
    let role: string | null = null;
    if (/res[iı]malt[iı]|foto[gğ]rafalt[iı]|altyaz[iı]|capt[iı]on|cutl[iı]ne/.test(compact)) role = 'caption';
    else if (/d[iı]pnot|footnote/.test(compact)) role = 'footnote';
    else if (/pullquote|al[iı]nt[iı]|quote/.test(compact)) role = 'pullquote';
    else if (/byl[iı]ne|yazar|[iı]mza|author/.test(compact)) role = 'byline';
    else if (/araba[şs]l[iı]k|sect[iı]onhead[iı]ng|subhead[iı]ng|head[iı]ng/.test(compact) || /(?:^|[\s_-])h[2-6](?:$|[\s_-])/.test(normalized)) role = 'heading';
    else if (/subt[iı]tle|subhead|altba[şs]l[iı]k|spot|deck|dek/.test(compact)) role = 'subtitle';
    else if (/headl[iı]ne|t[iı]tle|ba[şs]l[iı]k/.test(compact) || /(?:^|[\s_-])head(?:$|[\s_-])/.test(normalized)) role = 'headline';
    else if (/g[öo]vde|met[iı]n|body|normal|paragraph/.test(compact)) role = 'body';
    else if (size !== null && size >= 20) role = 'headline';
    else if (size !== null && size >= 12 && size < 20) role = 'subtitle';
    else if (size !== null && size < 8.5) role = 'caption';
    else role = 'body';
    return { role, styleName: style.name, styleId: style.styleId, fontFamily: style.fontFamily, pointSize: size, leading };
  });

  const coverageFor = (styleId: string, styleName: string) => {
    let words = 0;
    let chars = 0;
    let storyCount = 0;
    for (const story of activeStories) {
      if (story.appliedParagraphStyles.includes(styleId) || story.appliedParagraphStyles.includes(styleName)) {
        words += story.wordCount;
        chars += story.characterCount;
        storyCount += 1;
      }
    }
    return { words, chars, storyCount };
  };

  const selectPrimaryRole = (candidates: typeof detectedRoles, kind: 'body' | 'headline') => {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const first = candidates[0];
    const hasConsensus = candidates.every(
      (c) => c.fontFamily === first.fontFamily && c.pointSize === first.pointSize && c.leading === first.leading
    );
    if (hasConsensus) return first;

    const ranked = candidates
      .map((candidate) => {
        const cov = coverageFor(candidate.styleId, candidate.styleName);
        const completeness = Number(candidate.fontFamily !== null) + Number(candidate.pointSize !== null) + Number(candidate.leading !== null);
        return { candidate, ...cov, completeness };
      })
      .sort((a, b) => {
        if (b.words !== a.words) return b.words - a.words;
        if (b.chars !== a.chars) return b.chars - a.chars;
        if (b.storyCount !== a.storyCount) return b.storyCount - a.storyCount;
        if (b.completeness !== a.completeness) return b.completeness - a.completeness;
        if (kind === 'headline') {
          const sizeA = a.candidate.pointSize ?? -1;
          const sizeB = b.candidate.pointSize ?? -1;
          if (sizeB !== sizeA) return sizeB - sizeA;
        }
        return a.candidate.styleName.localeCompare(b.candidate.styleName);
      });
    return ranked[0]?.candidate ?? null;
  };

  const body = detectedRoles.filter((r) => r.role === 'body');
  const headline = detectedRoles.filter((r) => r.role === 'headline');
  const primary = selectPrimaryRole(body, 'body');
  const heading = selectPrimaryRole(headline, 'headline');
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
    detectedRoles: detectedRoles.map(({ role, styleName, fontFamily, pointSize, leading }) => ({
      role,
      styleName,
      fontFamily,
      pointSize,
      leading,
    })),
    appliedParagraphStyles: appliedParagraphStyles.map((s) => s.name),
    appliedCharacterStyles: appliedCharacterStyles.map((s) => s.name),
  };
}
