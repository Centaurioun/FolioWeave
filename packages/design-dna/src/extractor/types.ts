export interface ExtractedPageGeometry {
  pageId: string;
  pageName: string;
  pageIndex: number;
  widthPt: number | null;
  heightPt: number | null;
  widthMm: number | null;
  heightMm: number | null;
  aspectRatio: number | null;
  parity: 'verso' | 'recto' | 'single' | 'unknown';
  pageBounds: { top: number; left: number; bottom: number; right: number } | null;
  marginsPt: {
    top: number;
    bottom: number;
    inside: number;
    outside: number;
  } | null;
  marginsMm: {
    top: number;
    bottom: number;
    inside: number;
    outside: number;
  } | null;
  liveAreaBounds: {
    top: number;
    left: number;
    bottom: number;
    right: number;
  } | null;
  liveAreaPt2: number | null;
  totalAreaPt2: number | null;
}

export interface ExtractedGridStructure {
  columnCount: number | null;
  columnWidthPt: number | null;
  gutterWidthPt: number | null;
  baselineGridPt: number | null;
  baselineGridConformance: number | null;
  isAsymmetric: boolean | null;
}

export interface ExtractedWhitespaceMetrics {
  totalWhitespaceRatio: number | null;
  internalLiveAreaWhitespaceRatio: number | null;
  marginWhitespaceRatio: number | null;
  contentAreaPt2: number | null;
}

export interface ExtractedTypographyHierarchy {
  primaryBodyFontFamily: string | null;
  primaryBodyPointSizePt: number | null;
  primaryBodyLeadingPt: number | null;
  primaryHeadingFontFamily: string | null;
  primaryHeadingPointSizePt: number | null;
  headlineToBodyRatio: number | null;
  bodyLeadingRatio: number | null;
  detectedRoles: Array<{
    role: string;
    styleName: string;
    fontFamily: string | null;
    pointSize: number | null;
    leading: number | null;
  }>;
  appliedParagraphStyles: string[];
  appliedCharacterStyles: string[];
}

export interface ExtractedImageFrameItem {
  frameId: string;
  pageId: string;
  bounds: { top: number; left: number; bottom: number; right: number };
  widthPt: number;
  heightPt: number;
  aspectRatio: number;
  orientation: 'landscape' | 'portrait' | 'square';
  isHero: boolean;
}

export interface ExtractedImageOccupancy {
  imageCount: number;
  totalImageAreaPt2: number | null;
  imageOccupancyRatio: number | null;
  hasHeroImage: boolean;
  frames: ExtractedImageFrameItem[];
}

export interface ExtractedTitlePlacementZones {
  hasTitle: boolean;
  availability: 'observed' | 'no-candidate' | 'unknown';
  titleFrameId: string | null;
  pageId: string | null;
  verticalZone: 'top' | 'middle' | 'bottom' | null;
  horizontalZone: 'verso-left' | 'centered' | 'recto-right' | 'cross-gutter-span' | null;
  normalizedCentroid: { x: number; y: number } | null;
  normalizedBounds: { top: number; left: number; bottom: number; right: number } | null;
}

export interface ExtractedStoryThreading {
  storyId: string;
  isActive: boolean;
  storyContext: 'document-active' | 'master-spread-only' | 'hidden-only' | 'orphan';
  frameCount: number;
  frameIdsOrdered: string[];
  pageSpanCount: number;
  continuationType: 'single-page' | 'intra-spread' | 'cross-spread';
  hasCycle: boolean;
  isReciprocal: boolean;
  estimatedWordCapacity: number | null;
  estimatedCharacterCapacity: number | null;
  spreadWordCapacity?: number | null;
  /** Visible frames on this spread in story order. frameIdsOrdered spans the full story. */
  spreadFrames?: Array<{ frameId: string; pageId?: string }>;
}

export interface ExtractedSpreadStorySignals {
  hasTables: boolean;
  hasFootnotes: boolean;
  hasQuestionAnswerPattern: boolean;
  activeStoryCount: number;
  totalStoryWords: number;
}

export interface ExtractedSpreadFeatures {
  spreadId: string;
  spreadIndex: number;
  spreadType: 'document-spread' | 'master-spread';
  pageCount: number;
  pages: ExtractedPageGeometry[];
  grid: ExtractedGridStructure;
  whitespace: ExtractedWhitespaceMetrics;
  typography: ExtractedTypographyHierarchy;
  occupancy: ExtractedImageOccupancy;
  titleZone: ExtractedTitlePlacementZones;
  threads: ExtractedStoryThreading[];
  storySignals?: ExtractedSpreadStorySignals;
}

export interface ExtractedPublicationFeatures {
  issueId: string;
  fileName: string;
  sha256: string;
  documentFingerprint: string;
  spreads: ExtractedSpreadFeatures[];
  aggregateBaselineGeometry: {
    trimWidthMm: number | null;
    trimHeightMm: number | null;
    defaultColumns: number | null;
    defaultMarginsMm: {
      top: number;
      bottom: number;
      inside: number;
      outside: number;
    } | null;
  };
  aggregateBaselineTypography: {
    primaryBodyFontFamily: string | null;
    primaryBodySizePt: number | null;
    primaryLeadingPt: number | null;
    primaryHeadlineFontFamily: string | null;
  };
}
