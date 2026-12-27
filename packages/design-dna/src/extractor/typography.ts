import {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  classifyStyleRole,
  normalizeStyleName,
} from '../../../contracts/src/index.ts';
import { ExtractedTypographyHierarchy } from './types.ts';

const CANONICAL_BODY_NAMES = new Set([
  'body',
  'body text',
  'govde',
  'govde metin',
  'govde metni',
  'metin',
  'normal',
  'normalparagraphstyle',
  'basic paragraph',
  'paragraf',
  'text',
]);

const CANONICAL_HEADLINE_NAMES = new Set([
  'headline',
  'main headline',
  'baslik',
  'ana baslik',
  'baslik ana',
  'title',
  'main title',
  'head',
]);

function isRootParagraphStyle(basedOn: string | null | undefined): boolean {
  if (!basedOn) return true;
  return /\[no paragraph style\]|normalparagraphstyle/i.test(basedOn);
}

function stripStyleGroupPrefix(name: string): string {
  const normalized = normalizeStyleName(name);
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1).trim() : normalized;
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

  const usageByStyle = new Map<string, { usageCount: number; storyWordWeight: number }>();
  for (const style of appliedParagraphStyles) {
    let usageCount = 0;
    let storyWordWeight = 0;
    for (const story of activeStories) {
      if (story.appliedParagraphStyles.includes(style.styleId) || story.appliedParagraphStyles.includes(style.name)) {
        usageCount += 1;
        storyWordWeight += Math.max(0, story.wordCount ?? 0);
      }
    }
    usageByStyle.set(style.styleId, { usageCount, storyWordWeight });
  }

  const detectedCandidates = appliedParagraphStyles.map((style) => {
    const size = typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0 ? style.pointSize : null;
    const parsedLeading = style.leading === null ? null : Number.parseFloat(style.leading);
    const leading = parsedLeading !== null && Number.isFinite(parsedLeading) && parsedLeading > 0 ? parsedLeading : null;
    const role = classifyStyleRole(style.name, { pointSize: size });
    const usage = usageByStyle.get(style.styleId) ?? { usageCount: 0, storyWordWeight: 0 };
    const baseName = stripStyleGroupPrefix(style.name);
    const metricCompleteness =
      Number(Boolean(style.fontFamily)) + Number(size !== null) + Number(leading !== null);
    return {
      role,
      styleId: style.styleId,
      styleName: style.name,
      fontFamily: style.fontFamily,
      pointSize: size,
      leading,
      usageCount: usage.usageCount,
      storyWordWeight: usage.storyWordWeight,
      isCanonicalBody: CANONICAL_BODY_NAMES.has(baseName),
      isCanonicalHeadline: CANONICAL_HEADLINE_NAMES.has(baseName),
      isRootStyle: isRootParagraphStyle(style.basedOn),
      metricCompleteness,
    };
  });

  const pickPrimary = (
    candidates: typeof detectedCandidates,
    kind: 'body' | 'headline'
  ) => {
    if (candidates.length === 0) return null;
    const sorted = [...candidates].sort((a, b) => {
      if (b.usageCount !== a.usageCount) return b.usageCount - a.usageCount;
      const aCanonical = kind === 'body' ? Number(a.isCanonicalBody) : Number(a.isCanonicalHeadline);
      const bCanonical = kind === 'body' ? Number(b.isCanonicalBody) : Number(b.isCanonicalHeadline);
      if (bCanonical !== aCanonical) return bCanonical - aCanonical;
      if (Number(b.isRootStyle) !== Number(a.isRootStyle)) return Number(b.isRootStyle) - Number(a.isRootStyle);
      if (kind === 'body' && b.storyWordWeight !== a.storyWordWeight) {
        return b.storyWordWeight - a.storyWordWeight;
      }
      if (kind === 'headline' && a.pointSize !== null && b.pointSize !== null && b.pointSize !== a.pointSize) {
        return b.pointSize - a.pointSize;
      }
      if (b.metricCompleteness !== a.metricCompleteness) return b.metricCompleteness - a.metricCompleteness;
      if (b.storyWordWeight !== a.storyWordWeight) return b.storyWordWeight - a.storyWordWeight;
      return a.styleName.localeCompare(b.styleName, 'en') || a.styleId.localeCompare(b.styleId, 'en');
    });
    return sorted[0];
  };

  const detectedRoles = detectedCandidates.map(({ role, styleName, fontFamily, pointSize, leading }) => ({
    role,
    styleName,
    fontFamily,
    pointSize,
    leading,
  }));

  const primary = pickPrimary(detectedCandidates.filter((r) => r.role === 'body'), 'body');
  const heading = pickPrimary(detectedCandidates.filter((r) => r.role === 'headline'), 'headline');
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
