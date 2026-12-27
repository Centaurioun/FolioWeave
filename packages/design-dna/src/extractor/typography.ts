import {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  collapseStyleName,
  normalizeStyleName,
} from '../../../contracts/src/index.ts';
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

  const CANONICAL_BODY_NAMES = new Set([
    'body',
    'body text',
    'govde',
    'govde metni',
    'metin',
    'normal',
    'normal paragraph',
    'paragraf',
    'text',
  ]);
  const CANONICAL_HEADLINE_NAMES = new Set([
    'title',
    'headline',
    'main title',
    'main headline',
    'baslik',
    'ana baslik',
    'head',
  ]);
  const BODY_VARIANT_RE = /\b(?:first|ilk|drop|indent|girinti|lead|giris|opener|acilis|bold|italic|kalin|italik|small|kucuk|list|liste|no ?indent)\b/;
  const HEADLINE_VARIANT_RE = /\b(?:small|kucuk|alt|sub|deck|kicker|short|kisa|secondary|ikincil|mini)\b/;

  const usageByStyle = new Map<string, { storyCount: number; wordWeight: number }>();
  for (const style of appliedParagraphStyles) {
    let storyCount = 0;
    let wordWeight = 0;
    for (const story of activeStories) {
      if (story.appliedParagraphStyles.includes(style.styleId) || story.appliedParagraphStyles.includes(style.name)) {
        storyCount += 1;
        wordWeight += Math.max(1, story.wordCount);
      }
    }
    usageByStyle.set(style.name, { storyCount, wordWeight });
  }

  const canonicalTier = (styleName: string, role: 'body' | 'headline'): number => {
    const normalized = normalizeStyleName(styleName);
    if (role === 'body') {
      if (CANONICAL_BODY_NAMES.has(normalized)) return 3;
      return BODY_VARIANT_RE.test(normalized) ? 1 : 2;
    }
    if (CANONICAL_HEADLINE_NAMES.has(normalized)) return 3;
    return HEADLINE_VARIANT_RE.test(normalized) ? 1 : 2;
  };

  const selectPrimary = (
    candidates: typeof detectedRoles,
    role: 'body' | 'headline'
  ): (typeof detectedRoles)[number] | null => {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    return [...candidates].sort((a, b) => {
      const usageA = usageByStyle.get(a.styleName) ?? { storyCount: 0, wordWeight: 0 };
      const usageB = usageByStyle.get(b.styleName) ?? { storyCount: 0, wordWeight: 0 };
      if (usageB.storyCount !== usageA.storyCount) return usageB.storyCount - usageA.storyCount;
      if (usageB.wordWeight !== usageA.wordWeight) return usageB.wordWeight - usageA.wordWeight;

      const tierDiff = canonicalTier(b.styleName, role) - canonicalTier(a.styleName, role);
      if (tierDiff !== 0) return tierDiff;

      const metricsA = Number(a.fontFamily !== null) + Number(a.pointSize !== null) + Number(a.leading !== null);
      const metricsB = Number(b.fontFamily !== null) + Number(b.pointSize !== null) + Number(b.leading !== null);
      if (metricsB !== metricsA) return metricsB - metricsA;

      const normLenDiff = normalizeStyleName(a.styleName).length - normalizeStyleName(b.styleName).length;
      if (normLenDiff !== 0) return normLenDiff;

      if (role === 'headline' && a.pointSize !== null && b.pointSize !== null && b.pointSize !== a.pointSize) {
        return b.pointSize - a.pointSize;
      }

      return a.styleName.localeCompare(b.styleName);
    })[0];
  };

  const body = detectedRoles.filter((r) => r.role === 'body');
  const headline = detectedRoles.filter((r) => r.role === 'headline');
  const primary = selectPrimary(body, 'body');
  const heading = selectPrimary(headline, 'headline');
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
