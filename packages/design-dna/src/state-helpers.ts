import {
  type ArchetypeSlot,
  type DesignEra,
  DesignEraSchema,
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
} from '../../contracts/src/r14/design-dna.ts';
import {
  type DesignProfile,
  DesignProfileSchema,
  type DesignRule,
  type LayoutArchetype,
} from '../../contracts/src/r14/archetype-design-profile.ts';
import type { IdmlInspectionReport } from '../../contracts/src/r14/idml-inspection.ts';
import { SCHEMA_VERSION } from '../../contracts/src/r14/schema-version.ts';
import { ArchetypeLibraryStore } from './archetypes/library.ts';
import { type ExtractedPublicationFeatures } from './extractor/types.ts';

const PARAGRAPH_STYLE_SLOT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/headline|title|başlık|baslik/, 'headline'],
  [/subtitle|dek|spot|altbaşlık|altbaslik/, 'subtitle'],
  [/byline|author|yazar|imza/, 'byline'],
  [/quote|alıntı|alinti/, 'pullQuote'],
  [/caption|altyazı|altyazi|resimalt/, 'caption'],
  [/heading|arabaşlık|arabaslik/, 'heading'],
  [/body|text|metin|gövde|govde/, 'body'],
];

function inferSlotFromStyle(styleName: string): string | null {
  const normalized = styleName.toLocaleLowerCase('tr-TR').replace(/[\s_-]+/g, '');
  for (const [pattern, slot] of PARAGRAPH_STYLE_SLOT_PATTERNS) {
    if (pattern.test(normalized)) return slot;
  }
  return null;
}

export function uniqueSortedStrings(values: Iterable<string>): string[] {
  return [...new Set(Array.from(values).map((v) => v.trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}

export function firstObservedNumber(values: Array<number | null | undefined>): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Number(value.toFixed(2));
    }
  }
  return null;
}

export function firstObservedString(values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function collectSpreadFonts(features: ExtractedPublicationFeatures): string[] {
  const out: string[] = [];
  const baseTypo = features.aggregateBaselineTypography;
  if (baseTypo.primaryBodyFontFamily) out.push(baseTypo.primaryBodyFontFamily);
  if (baseTypo.primaryHeadlineFontFamily) out.push(baseTypo.primaryHeadlineFontFamily);
  for (const spread of features.spreads) {
    if (spread.typography.primaryBodyFontFamily) out.push(spread.typography.primaryBodyFontFamily);
    if (spread.typography.primaryHeadingFontFamily) out.push(spread.typography.primaryHeadingFontFamily);
  }
  return out;
}

export function collectFeatureFontFamilies(
  featuresList: ExtractedPublicationFeatures[],
  reports: IdmlInspectionReport[],
): string[] {
  const featureFonts = featuresList.flatMap(collectSpreadFonts);
  const styleFonts = reports.flatMap((r) =>
    r.styles.map((s) => s.fontFamily).filter((f): f is string => Boolean(f?.trim())),
  );
  return uniqueSortedStrings([...featureFonts, ...styleFonts]);
}

export function mapSynthesizedRuleToProfileRule(rule: SynthesizedDesignRule): DesignRule {
  const sourceRefs =
    rule.supportingSources && rule.supportingSources.length > 0
      ? rule.supportingSources.map(
          (src) => `${src.issueId} / s.${src.pageIndex} (#${src.sourceFileHash.slice(0, 8)})`,
        )
      : [`${rule.provenance.issueId} (#${rule.provenance.sourceSha256.slice(0, 8)})`];

  return {
    ruleId: rule.ruleId,
    category: rule.category,
    title: rule.title,
    rationale: rule.rationale,
    enforcement: rule.enforcement,
    supportCount: rule.supportCount,
    confidence: null,
    sourceReferences: sourceRefs,
    status: rule.status,
  };
}

const DESIGN_DNA_SLOT_TO_EXPECTED_SLOT: Record<ArchetypeSlot['role'], string> = {
  headline: 'headline',
  subtitle: 'subtitle',
  byline: 'byline',
  'lead-paragraph': 'lead',
  'body-flow': 'body',
  pullquote: 'pullQuote',
  'author-bio': 'byline',
  'footnote-zone': 'footnote',
  'hero-image': 'image',
  'secondary-image': 'image',
  'author-portrait': 'image',
  thumbnail: 'image',
  caption: 'caption',
  'table-zone': 'table',
};

function deriveExpectedSlotsForRichArchetype(arch: ProvenanceRichLayoutArchetype): string[] {
  const slotSet = new Set<string>();
  for (const slot of arch.slots) {
    slotSet.add(DESIGN_DNA_SLOT_TO_EXPECTED_SLOT[slot.role]);
  }
  for (const styleName of arch.typography.appliedParagraphStyles) {
    const inferredSlot = inferSlotFromStyle(styleName);
    if (inferredSlot) slotSet.add(inferredSlot);
  }
  const hasTextSlot = Array.from(slotSet).some((slot) => slot !== 'image');
  const hasBodyEvidence =
    arch.typography.appliedParagraphStyles.length > 0 ||
    Boolean(arch.typography.bodyFontFamily) ||
    arch.metrics.wordCapacityEstimate !== undefined;
  if (!hasTextSlot && hasBodyEvidence) slotSet.add('body');
  return slotSet.size > 0 ? uniqueSortedStrings(slotSet) : ['body'];
}

export function mapRichArchetypeToProfileArchetype(
  arch: ProvenanceRichLayoutArchetype,
): LayoutArchetype {
  const expectedSlots = deriveExpectedSlotsForRichArchetype(arch);
  const hardConstraints: string[] = [];
  if (arch.hardConstraints.minWords !== undefined && arch.hardConstraints.maxWords !== undefined) {
    hardConstraints.push(`Kelime aralığı: ${arch.hardConstraints.minWords}–${arch.hardConstraints.maxWords}`);
  }
  hardConstraints.push(`Görsel yuvaları: ${arch.hardConstraints.minImages}–${arch.hardConstraints.maxImages}`);
  if (arch.grid.columnCount) hardConstraints.push(`${arch.grid.columnCount} sütun`);

  const softConstraints: string[] = [];
  if (arch.softConstraints.optimalWords !== undefined) {
    softConstraints.push(`İdeal kelime: ~${arch.softConstraints.optimalWords}`);
  }
  if (arch.softConstraints.targetWhitespaceRatio !== undefined) {
    softConstraints.push(`Hedef beyaz alan: %${Math.round(arch.softConstraints.targetWhitespaceRatio * 100)}`);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: arch.archetypeId,
    label: arch.label,
    description:
      arch.description ??
      `${arch.pageCount} sayfa · ${arch.grid.columnCount ?? '?'} sütun · dönem: ${arch.designEraId}`,
    sourceEvidence: [
      {
        issueId: arch.provenance.issueId,
        pageIndex: arch.provenance.pageNumber ?? 1,
        sourceFileHash: arch.provenance.sourceSha256,
        spreadId: arch.provenance.spreadId,
      },
    ],
    contentRole: arch.contentRole,
    expectedSlots,
    hardConstraints,
    softConstraints,
    recommendedColumns: arch.grid.columnCount,
    adjustableGeometry: arch.adjustableGeometry,
    confidence: null,
    status: arch.status,
  };
}

type BaselineMarginsMm = DesignEra['baselineGeometry']['defaultMarginsMm'];

export interface ObservedBaselineMeasurements {
  widthMm: number | null;
  heightMm: number | null;
  defaultColumns: number | null;
  defaultMarginsMm: BaselineMarginsMm | null;
  observedFonts: string[];
  bodySizePt: number | null;
  leadingPt: number | null;
}

export function extractObservedBaselineMeasurements(
  featuresList: ExtractedPublicationFeatures[],
  reports: IdmlInspectionReport[],
): ObservedBaselineMeasurements {
  const widthMm = firstObservedNumber([
    ...featuresList.map((f) => f.aggregateBaselineGeometry.trimWidthMm),
    ...featuresList.flatMap((f) => f.spreads.flatMap((s) => s.pages.map((p) => p.widthMm))),
  ]);
  const heightMm = firstObservedNumber([
    ...featuresList.map((f) => f.aggregateBaselineGeometry.trimHeightMm),
    ...featuresList.flatMap((f) => f.spreads.flatMap((s) => s.pages.map((p) => p.heightMm))),
  ]);
  const defaultColumns = firstObservedNumber([
    ...featuresList.map((f) => f.aggregateBaselineGeometry.defaultColumns),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.grid.columnCount)),
  ]);
  const defaultMarginsMm =
    featuresList.find((f) => f.aggregateBaselineGeometry.defaultMarginsMm !== null)
      ?.aggregateBaselineGeometry.defaultMarginsMm ??
    featuresList
      .flatMap((f) => f.spreads.flatMap((s) => s.pages.map((p) => p.marginsMm)))
      .find((m): m is NonNullable<typeof m> => m !== null) ??
    null;
  const observedFonts = collectFeatureFontFamilies(featuresList, reports);
  const bodySizePt = firstObservedNumber([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryBodySizePt),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyPointSizePt)),
    ...reports.flatMap((r) => r.styles.map((s) => s.pointSize)),
  ]);
  const leadingPt = firstObservedNumber([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryLeadingPt),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyLeadingPt)),
    ...reports.flatMap((r) => r.styles.map((s) => (s.leading ? Number.parseFloat(s.leading) : null))),
  ]);

  return { widthMm, heightMm, defaultColumns, defaultMarginsMm, observedFonts, bodySizePt, leadingPt };
}

function formatColumnGrid(columns: number | null, margins: BaselineMarginsMm | null): string | null {
  const gridParts: string[] = [];
  if (columns !== null) gridParts.push(`${Math.round(columns)} sütun`);
  if (margins) {
    gridParts.push(
      `marj (üst ${margins.top} / alt ${margins.bottom} / iç ${margins.inside} / dış ${margins.outside} mm)`,
    );
  }
  return gridParts.length > 0 ? gridParts.join(' · ') : null;
}

function deriveBaselineTokensFromFeatures(
  existingProfile: DesignProfile,
  featuresList: ExtractedPublicationFeatures[],
  reports: IdmlInspectionReport[],
) {
  const observed = extractObservedBaselineMeasurements(featuresList, reports);
  const hasDimensions = observed.widthMm !== null && observed.heightMm !== null;
  return {
    issueLineageCount: featuresList.length,
    pageDimensionsMm: hasDimensions
      ? { width: observed.widthMm!, height: observed.heightMm! }
      : existingProfile.pageDimensionsMm,
    fontFamilies:
      observed.observedFonts.length > 0 ? observed.observedFonts : existingProfile.globalTokens.fontFamilies,
    primaryBodySizePt: observed.bodySizePt ?? existingProfile.globalTokens.primaryBodySizePt,
    primaryLeadingPt: observed.leadingPt ?? existingProfile.globalTokens.primaryLeadingPt,
    columnGrid: formatColumnGrid(observed.defaultColumns, observed.defaultMarginsMm) ?? existingProfile.globalTokens.columnGrid,
  };
}

function deriveBaselineTokensFromEra(
  existingProfile: DesignProfile,
  eras: readonly DesignEra[],
  activeEraId: string,
  targetEraId: string,
) {
  const targetEra = eras.find((era) => era.eraId === targetEraId);
  if (!targetEra) {
    return {
      issueLineageCount: existingProfile.issueLineageCount,
      pageDimensionsMm: existingProfile.pageDimensionsMm,
      fontFamilies: existingProfile.globalTokens.fontFamilies,
      primaryBodySizePt: existingProfile.globalTokens.primaryBodySizePt,
      primaryLeadingPt: existingProfile.globalTokens.primaryLeadingPt,
      columnGrid: existingProfile.globalTokens.columnGrid,
    };
  }
  const refreshFonts = targetEraId !== activeEraId || existingProfile.globalTokens.fontFamilies.length === 0;
  const fontFamilies = refreshFonts
    ? uniqueSortedStrings([
        targetEra.baselineTypography.primaryBodyFontFamily,
        targetEra.baselineTypography.primaryHeadlineFontFamily,
      ])
    : existingProfile.globalTokens.fontFamilies;
  return {
    issueLineageCount: targetEra.issueCount,
    pageDimensionsMm: {
      width: targetEra.baselineGeometry.trimWidthMm,
      height: targetEra.baselineGeometry.trimHeightMm,
    },
    fontFamilies,
    primaryBodySizePt: targetEra.baselineTypography.primaryBodySizePt,
    primaryLeadingPt: targetEra.baselineTypography.primaryLeadingPt,
    columnGrid:
      formatColumnGrid(targetEra.baselineGeometry.defaultColumns, targetEra.baselineGeometry.defaultMarginsMm) ??
      existingProfile.globalTokens.columnGrid,
  };
}

export function syncDesignProfileWithExtractedState(params: {
  existingProfile: DesignProfile;
  store: ArchetypeLibraryStore;
  eras: readonly DesignEra[];
  activeEraId: string;
  targetEraId: string;
  featuresList?: ExtractedPublicationFeatures[];
  reports?: IdmlInspectionReport[];
}): DesignProfile {
  const { existingProfile, store, eras, activeEraId, targetEraId, featuresList, reports } = params;
  const eraArchetypes = store.getArchetypesForEra(targetEraId);
  const eraRules = store.getRulesForEra(targetEraId);

  const tokens =
    featuresList && featuresList.length > 0 && reports
      ? deriveBaselineTokensFromFeatures(existingProfile, featuresList, reports)
      : deriveBaselineTokensFromEra(existingProfile, eras, activeEraId, targetEraId);

  return DesignProfileSchema.parse({
    ...existingProfile,
    version: '1.0.0-measured',
    issueLineageCount: tokens.issueLineageCount,
    pageDimensionsMm: tokens.pageDimensionsMm,
    globalTokens: {
      ...existingProfile.globalTokens,
      fontFamilies: tokens.fontFamilies,
      primaryBodySizePt: tokens.primaryBodySizePt,
      primaryLeadingPt: tokens.primaryLeadingPt,
      columnGrid: tokens.columnGrid,
    },
    rules: eraRules.map(mapSynthesizedRuleToProfileRule),
    archetypes: eraArchetypes.map(mapRichArchetypeToProfileArchetype),
    isSampleData: false,
  });
}

export function maybeBuildExtractedDesignEra(params: {
  eraId: string;
  eraLabel?: string;
  publicationName: string;
  sortedReports: readonly IdmlInspectionReport[];
  featuresList: ExtractedPublicationFeatures[];
  contributingIssueHashes: string[];
  eraArchetypeIds: string[];
}): DesignEra | null {
  const { eraId, eraLabel, publicationName, sortedReports, featuresList, contributingIssueHashes, eraArchetypeIds } = params;
  const observed = extractObservedBaselineMeasurements(featuresList, [...sortedReports]);
  const bodyFont = firstObservedString([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryBodyFontFamily),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyFontFamily)),
    observed.observedFonts[0],
  ]);
  const headingFont = firstObservedString([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryHeadlineFontFamily),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryHeadingFontFamily)),
    bodyFont,
  ]);
  const hasGeom =
    observed.widthMm !== null &&
    observed.heightMm !== null &&
    observed.defaultColumns !== null &&
    observed.defaultMarginsMm !== null;
  const hasTypo =
    bodyFont !== null && headingFont !== null && observed.bodySizePt !== null && observed.leadingPt !== null;

  if (!hasGeom || !hasTypo) return null;

  return DesignEraSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    eraId,
    publicationName,
    label: eraLabel?.trim() || eraId,
    startIssueNumber: 1,
    endIssueNumber: null,
    issueCount: sortedReports.length,
    contributingIssueHashes,
    baselineGeometry: {
      trimWidthMm: observed.widthMm!,
      trimHeightMm: observed.heightMm!,
      defaultColumns: Math.max(1, Math.min(6, Math.round(observed.defaultColumns!))),
      defaultMarginsMm: observed.defaultMarginsMm!,
    },
    baselineTypography: {
      primaryBodyFontFamily: bodyFont!,
      primaryBodySizePt: observed.bodySizePt!,
      primaryLeadingPt: observed.leadingPt!,
      primaryHeadlineFontFamily: headingFont!,
    },
    archetypeIds: uniqueSortedStrings(eraArchetypeIds),
    status: 'active-current',
  });
}
