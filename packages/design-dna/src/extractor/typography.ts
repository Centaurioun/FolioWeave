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

  const storyFrequencyByStyleKey = new Map<string, number>();
  for (const style of appliedParagraphStyles) {
    let freq = 0;
    for (const story of activeStories) {
      if (
        story.appliedParagraphStyles.includes(style.styleId) ||
        story.appliedParagraphStyles.includes(style.name)
      ) {
        freq++;
      }
    }
    storyFrequencyByStyleKey.set(style.styleId, freq);
  }

  const detectedRoleEntries = appliedParagraphStyles.map((style) => {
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
    return {
      detected: { role, styleName: style.name, fontFamily: style.fontFamily, pointSize: size, leading },
      styleId: style.styleId,
      basedOn: style.basedOn,
      normalizedName: name,
      collapsedName: collapsed,
      storyFrequency: storyFrequencyByStyleKey.get(style.styleId) ?? 0,
    };
  });

  const detectedRoles = detectedRoleEntries.map((entry) => entry.detected);

  const selectPrimary = (
    targetRole: 'body' | 'headline',
    canonicalBasePattern: RegExp
  ) => {
    const candidates = detectedRoleEntries.filter((entry) => entry.detected.role === targetRole);
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0].detected;

    const candidateKeys = new Set<string>();
    for (const c of candidates) {
      candidateKeys.add(c.styleId);
      candidateKeys.add(c.detected.styleName);
      candidateKeys.add(c.normalizedName);
    }

    const isBaseStyle = (entry: (typeof candidates)[number]): number => {
      if (!entry.basedOn) return 1;
      const normalizedBasedOn = normalizeStyleName(entry.basedOn);
      return candidateKeys.has(entry.basedOn) || candidateKeys.has(normalizedBasedOn) ? 0 : 1;
    };

    const metricCompleteness = (entry: (typeof candidates)[number]): number => {
      const d = entry.detected;
      if (targetRole === 'body') {
        return Number(d.fontFamily !== null) + Number(d.pointSize !== null) + Number(d.leading !== null);
      }
      return Number(d.fontFamily !== null) + Number(d.pointSize !== null);
    };

    const sorted = [...candidates].sort((a, b) => {
      if (b.storyFrequency !== a.storyFrequency) return b.storyFrequency - a.storyFrequency;
      const baseDiff = isBaseStyle(b) - isBaseStyle(a);
      if (baseDiff !== 0) return baseDiff;
      const canonicalDiff =
        Number(canonicalBasePattern.test(b.collapsedName)) -
        Number(canonicalBasePattern.test(a.collapsedName));
      if (canonicalDiff !== 0) return canonicalDiff;
      const completenessDiff = metricCompleteness(b) - metricCompleteness(a);
      if (completenessDiff !== 0) return completenessDiff;
      if (targetRole === 'headline') {
        const sizeA = a.detected.pointSize ?? -1;
        const sizeB = b.detected.pointSize ?? -1;
        if (sizeB !== sizeA) return sizeB - sizeA;
      }
      if (a.normalizedName.length !== b.normalizedName.length) {
        return a.normalizedName.length - b.normalizedName.length;
      }
      const nameCmp = a.detected.styleName.localeCompare(b.detected.styleName, 'en');
      if (nameCmp !== 0) return nameCmp;
      return a.styleId.localeCompare(b.styleId, 'en');
    });

    return sorted[0].detected;
  };

  const primary = selectPrimary(
    'body',
    /^(?:govde|govdemetni|metin|body|bodytext|normal|normalparagraphstyle|paragraf|text)$/
  );
  const heading = selectPrimary(
    'headline',
    /^(?:baslik|anabaslik|headline|title|mainheadline|maintitle)$/
  );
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
