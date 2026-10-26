import {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
} from '../../../contracts/src/index.ts';
import { ExtractedTypographyHierarchy } from './types.ts';

export function extractTypographyHierarchy(
  stories: IdmlStoryRecord[],
  styles: IdmlStyleRecord[],
  textFrames: IdmlTextFrameRecord[]
): ExtractedTypographyHierarchy {
  // CRITICAL GUARD: Only document-active stories are evaluated for editorial typography
  const activeStoryMap = new Map<string, IdmlStoryRecord>();
  for (const story of stories) {
    if (story.isActive && story.storyContext === 'document-active') {
      activeStoryMap.set(story.storyId, story);
    }
  }

  // Find styles applied by active text frames
  const appliedStyleIds = new Set<string>();
  const activeFrames = textFrames.filter(
    (f) => f.isVisible && f.parentStoryId && activeStoryMap.has(f.parentStoryId)
  );

  for (const frame of activeFrames) {
    if (frame.objectStyle) appliedStyleIds.add(frame.objectStyle);
  }

  // Classify paragraph styles
  const paraStyles = styles.filter((s) => s.kind === 'paragraph');
  const charStyles = styles.filter((s) => s.kind === 'character');

  const appliedParagraphStyles = paraStyles.map((s) => s.name);
  const appliedCharacterStyles = charStyles.map((s) => s.name);

  // Group styles by role
  let primaryBodyFontFamily = 'Minion Pro';
  let primaryBodyPointSizePt = 10;
  let primaryBodyLeadingPt = 14;

  let primaryHeadingFontFamily: string | null = null;
  let primaryHeadingPointSizePt: number | null = null;

  const detectedRoles: ExtractedTypographyHierarchy['detectedRoles'] = [];

  for (const style of paraStyles) {
    const name = style.name.toLowerCase();
    const size = style.pointSize ?? 10;
    const font = style.fontFamily;
    const leadingStr = style.leading;
    const leadingNum = leadingStr ? parseFloat(leadingStr) : size * 1.35;

    let role = 'body';
    if (/baslik|head|title/i.test(name) || size >= 20) {
      role = 'headline';
      if (!primaryHeadingFontFamily && font) {
        primaryHeadingFontFamily = font;
        primaryHeadingPointSizePt = size;
      } else if (size > (primaryHeadingPointSizePt ?? 0)) {
        primaryHeadingPointSizePt = size;
        if (font) primaryHeadingFontFamily = font;
      }
    } else if (/spot|alt|subhead|deck/i.test(name) || (size >= 12 && size < 20)) {
      role = 'subtitle';
    } else if (/yazar|imza|byline/i.test(name)) {
      role = 'byline';
    } else if (/ara|h2|h3|heading/i.test(name)) {
      role = 'heading';
    } else if (/alinti|quote|pullquote/i.test(name)) {
      role = 'pullquote';
    } else if (/resim alti|caption/i.test(name) || size < 8.5) {
      role = 'caption';
    } else if (/dipnot|footnote/i.test(name)) {
      role = 'footnote';
    } else {
      // Default body
      role = 'body';
      if (font && font !== 'Times New Roman') {
        primaryBodyFontFamily = font;
      }
      if (size > 0) primaryBodyPointSizePt = size;
      if (leadingNum > 0) primaryBodyLeadingPt = Number(leadingNum.toFixed(1));
    }

    detectedRoles.push({
      role,
      styleName: style.name,
      fontFamily: font,
      pointSize: size,
      leading: isNaN(leadingNum) ? null : Number(leadingNum.toFixed(1)),
    });
  }

  // Fallbacks if not detected
  if (!primaryHeadingFontFamily) {
    primaryHeadingFontFamily = primaryBodyFontFamily;
    primaryHeadingPointSizePt = primaryBodyPointSizePt * 2.2;
  }

  const headlineToBodyRatio =
    primaryHeadingPointSizePt && primaryBodyPointSizePt > 0
      ? Number((primaryHeadingPointSizePt / primaryBodyPointSizePt).toFixed(2))
      : null;

  const bodyLeadingRatio = Number(
    (primaryBodyLeadingPt / (primaryBodyPointSizePt || 1)).toFixed(2)
  );

  return {
    primaryBodyFontFamily,
    primaryBodyPointSizePt,
    primaryBodyLeadingPt,
    primaryHeadingFontFamily,
    primaryHeadingPointSizePt,
    headlineToBodyRatio,
    bodyLeadingRatio,
    detectedRoles,
    appliedParagraphStyles,
    appliedCharacterStyles,
  };
}
