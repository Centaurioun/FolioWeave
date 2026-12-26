import {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  classifyEditorialStyleRole,
  normalizeEditorialStyleName,
} from '../../../contracts/src/index.ts';
import { ExtractedTypographyHierarchy } from './types.ts';

interface WeightedDetectedRole {
  role: string;
  styleName: string;
  fontFamily: string | null;
  pointSize: number | null;
  leading: number | null;
  storyCount: number;
  wordWeight: number;
  completeness: number;
}

const BODY_VARIANT_HINT = /(?:first|[iı]lk|drop\s*cap|dropcap|[iı]ndent|g[iı]r[iı]nt[iı]|lead|s[iı]debar|kutu|box|alt)/;

function pickPrimaryBody(candidates: WeightedDetectedRole[]): WeightedDetectedRole | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  return [...candidates].sort((a, b) => {
    if (b.storyCount !== a.storyCount) return b.storyCount - a.storyCount;
    if (b.wordWeight !== a.wordWeight) return b.wordWeight - a.wordWeight;
    if (b.completeness !== a.completeness) return b.completeness - a.completeness;
    const aVariant = BODY_VARIANT_HINT.test(normalizeEditorialStyleName(a.styleName)) ? 1 : 0;
    const bVariant = BODY_VARIANT_HINT.test(normalizeEditorialStyleName(b.styleName)) ? 1 : 0;
    if (aVariant !== bVariant) return aVariant - bVariant;
    if (a.styleName.length !== b.styleName.length) return a.styleName.length - b.styleName.length;
    return a.styleName.localeCompare(b.styleName);
  })[0];
}

function pickPrimaryHeadline(candidates: WeightedDetectedRole[]): WeightedDetectedRole | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  return [...candidates].sort((a, b) => {
    const aSize = a.pointSize ?? -1;
    const bSize = b.pointSize ?? -1;
    if (bSize !== aSize) return bSize - aSize;
    if (b.storyCount !== a.storyCount) return b.storyCount - a.storyCount;
    if (b.completeness !== a.completeness) return b.completeness - a.completeness;
    return a.styleName.localeCompare(b.styleName);
  })[0];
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

  const weightedRoles: WeightedDetectedRole[] = appliedParagraphStyles.map((style) => {
    const size = typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0 ? style.pointSize : null;
    const parsedLeading = style.leading === null ? null : Number.parseFloat(style.leading);
    const leading = parsedLeading !== null && Number.isFinite(parsedLeading) && parsedLeading > 0 ? parsedLeading : null;
    const role = classifyEditorialStyleRole(style.name, { pointSize: size });

    let storyCount = 0;
    let wordWeight = 0;
    for (const story of activeStories) {
      if (story.appliedParagraphStyles.includes(style.styleId) || story.appliedParagraphStyles.includes(style.name)) {
        storyCount += 1;
        wordWeight += Math.max(1, story.wordCount);
      }
    }
    const completeness =
      (style.fontFamily ? 1 : 0) +
      (size !== null ? 1 : 0) +
      (leading !== null ? 1 : 0);

    return {
      role,
      styleName: style.name,
      fontFamily: style.fontFamily,
      pointSize: size,
      leading,
      storyCount,
      wordWeight,
      completeness,
    };
  });

  const body = weightedRoles.filter((r) => r.role === 'body');
  const headline = weightedRoles.filter((r) => r.role === 'headline');
  const primary = pickPrimaryBody(body);
  const heading = pickPrimaryHeadline(headline);
  const ratio = heading?.pointSize && primary?.pointSize ? Number((heading.pointSize / primary.pointSize).toFixed(2)) : null;
  const leadingRatio = primary?.leading && primary.pointSize ? Number((primary.leading / primary.pointSize).toFixed(2)) : null;

  const detectedRoles = weightedRoles.map(({ role, styleName, fontFamily, pointSize, leading }) => ({
    role,
    styleName,
    fontFamily,
    pointSize,
    leading,
  }));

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
