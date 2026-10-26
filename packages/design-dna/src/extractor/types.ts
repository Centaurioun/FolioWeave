export interface ExtractedPageGeometry {
  pageId: string;
  pageName: string;
  pageIndex: number;
  widthPt: number;
  heightPt: number;
  widthMm: number;
  heightMm: number;
  aspectRatio: number;
  parity: 'verso' | 'recto' | 'single';
  marginsPt: {
    top: number;
    bottom: number;
    inside: number;
    outside: number;
  };
  marginsMm: {
    top: number;
    bottom: number;
    inside: number;
    outside: number;
  };
  liveAreaBounds: {
    top: number;
    left: number;
    bottom: number;
    right: number;
  };
  liveAreaPt2: number;
  totalAreaPt2: number;
}

export interface ExtractedGridStructure {
  columnCount: number;
  columnWidthPt: number;
  gutterWidthPt: number;
  baselineGridPt: number | null;
  baselineGridConformance: number;
  isAsymmetric: boolean;
}

export interface ExtractedWhitespaceMetrics {
  totalWhitespaceRatio: number;
  internalLiveAreaWhitespaceRatio: number;
  marginWhitespaceRatio: number;
  contentAreaPt2: number;
}

export interface ExtractedTypographyHierarchy {
  primaryBodyFontFamily: string;
  primaryBodyPointSizePt: number;
  primaryBodyLeadingPt: number;
  primaryHeadingFontFamily: string | null;
  primaryHeadingPointSizePt: number | null;
  headlineToBodyRatio: number | null;
  bodyLeadingRatio: number;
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
  bounds: { top: number; left: number; bottom: number; right: number };
  widthPt: number;
  heightPt: number;
  aspectRatio: number;
  orientation: 'landscape' | 'portrait' | 'square';
  isHero: boolean;
}

export interface ExtractedImageOccupancy {
  imageCount: number;
  totalImageAreaPt2: number;
  imageOccupancyRatio: number;
  hasHeroImage: boolean;
  frames: ExtractedImageFrameItem[];
}

export interface ExtractedTitlePlacementZones {
  hasTitle: boolean;
  titleFrameId: string | null;
  verticalZone: 'top' | 'middle' | 'bottom' | null;
  horizontalZone: 'verso-left' | 'centered' | 'recto-right' | 'cross-gutter-span' | null;
  normalizedCentroid: { x: number; y: number } | null;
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
  estimatedWordCapacity: number;
  estimatedCharacterCapacity: number;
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
}

export interface ExtractedPublicationFeatures {
  issueId: string;
  fileName: string;
  sha256: string;
  documentFingerprint: string;
  spreads: ExtractedSpreadFeatures[];
  aggregateBaselineGeometry: {
    trimWidthMm: number;
    trimHeightMm: number;
    defaultColumns: number;
    defaultMarginsMm: {
      top: number;
      bottom: number;
      inside: number;
      outside: number;
    };
  };
  aggregateBaselineTypography: {
    primaryBodyFontFamily: string;
    primaryBodySizePt: number;
    primaryLeadingPt: number;
    primaryHeadlineFontFamily: string;
  };
}
