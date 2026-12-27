import {
  SCHEMA_VERSION,
  type ArchetypeSlot,
  type DesignEra,
  type DesignProfile,
  type DesignRule,
  type LayoutArchetype,
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
} from '../../packages/contracts/src/index.ts';
import type {
  DesignEraSnapshotDto,
  EditorialOverrideTraceDto,
  ProjectDesignDnaSummaryDto,
} from './api.ts';

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(Array.from(values).map((v) => v.trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b)
  );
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

function normalizeSlotName(value: string): string {
  return value.toLocaleLowerCase('tr-TR').replace(/[\s_-]+/g, '');
}

export function mapSynthesizedRuleToProfileRule(rule: SynthesizedDesignRule): DesignRule {
  const sourceRefs =
    rule.supportingSources && rule.supportingSources.length > 0
      ? rule.supportingSources.map(
          (src) => `${src.issueId} / s.${src.pageIndex} (#${src.sourceFileHash.slice(0, 8)})`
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

export function mapRichArchetypeToProfileArchetype(
  arch: ProvenanceRichLayoutArchetype
): LayoutArchetype {
  const slotSet = new Set<string>();
  for (const slot of arch.slots) {
    slotSet.add(DESIGN_DNA_SLOT_TO_EXPECTED_SLOT[slot.role]);
  }
  for (const styleName of arch.typography.appliedParagraphStyles) {
    const normalized = normalizeSlotName(styleName);
    if (/headline|title|başlık|baslik/.test(normalized)) slotSet.add('headline');
    else if (/subtitle|dek|spot|altbaşlık|altbaslik/.test(normalized)) slotSet.add('subtitle');
    else if (/byline|author|yazar/.test(normalized)) slotSet.add('byline');
    else if (/quote|alıntı|alinti/.test(normalized)) slotSet.add('pullQuote');
    else if (/caption|altyazı|altyazi/.test(normalized)) slotSet.add('caption');
    else if (/heading|arabaşlık|arabaslik/.test(normalized)) slotSet.add('heading');
    else if (/body|text|metin|gövde|govde/.test(normalized)) slotSet.add('body');
  }
  const hasTextSlot = Array.from(slotSet).some((slot) => slot !== 'image');
  if (
    !hasTextSlot &&
    (arch.typography.appliedParagraphStyles.length > 0 ||
      Boolean(arch.typography.bodyFontFamily) ||
      arch.metrics.wordCapacityEstimate !== undefined)
  ) {
    slotSet.add('body');
  }
  const expectedSlots = slotSet.size > 0 ? uniqueSorted(slotSet) : ['body'];

  const hardConstraints: string[] = [];
  if (arch.hardConstraints.minWords !== undefined && arch.hardConstraints.maxWords !== undefined) {
    hardConstraints.push(
      `Kelime aralığı: ${arch.hardConstraints.minWords}–${arch.hardConstraints.maxWords}`
    );
  }
  hardConstraints.push(
    `Görsel yuvaları: ${arch.hardConstraints.minImages}–${arch.hardConstraints.maxImages}`
  );
  if (arch.grid.columnCount) {
    hardConstraints.push(`${arch.grid.columnCount} sütun`);
  }

  const softConstraints: string[] = [];
  if (arch.softConstraints.optimalWords !== undefined) {
    softConstraints.push(`İdeal kelime: ~${arch.softConstraints.optimalWords}`);
  }
  if (arch.softConstraints.targetWhitespaceRatio !== undefined) {
    softConstraints.push(
      `Hedef beyaz alan: %${Math.round(arch.softConstraints.targetWhitespaceRatio * 100)}`
    );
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

export interface DesignDnaStyleReadout {
  pageDimensionsLabel: string;
  bodyTypographyLabel: string;
  fontFamiliesLabel: string;
  columnGridLabel: string;
}

export interface SelectedEraViewModel {
  selectedEra: DesignEra | null;
  eraOptions: Array<{ id: string; label: string }>;
  rules: DesignRule[];
  richRulesById: Map<string, SynthesizedDesignRule>;
  archetypes: LayoutArchetype[];
  richArchetypesById: Map<string, ProvenanceRichLayoutArchetype>;
  approvedSameEraArchetypes: ProvenanceRichLayoutArchetype[];
  recommendationArchetypes: LayoutArchetype[];
  overrideTraces: EditorialOverrideTraceDto[];
  styleReadout: DesignDnaStyleReadout;
}

export function getAvailableEraIds(designDna?: ProjectDesignDnaSummaryDto): string[] {
  if (!designDna) return [];
  return uniqueSorted([
    designDna.activeEraId,
    ...(designDna.availableEraIds ?? []),
    ...designDna.eras.map((era) => era.eraId),
    ...Object.keys(designDna.eraSnapshots ?? {}),
  ]);
}

export function resolveNextSelectedEraId(params: {
  currentSelectedEraId: string;
  pendingCreatedEraId: string | null;
  designDna?: ProjectDesignDnaSummaryDto;
  fallbackEraId?: string;
}): { nextEraId: string; clearPending: boolean } {
  const fallback = params.designDna?.activeEraId ?? params.fallbackEraId ?? 'era-2026-default';
  if (!params.designDna) {
    return { nextEraId: fallback, clearPending: params.pendingCreatedEraId !== null };
  }

  const availableIds = new Set(getAvailableEraIds(params.designDna));

  if (params.pendingCreatedEraId && availableIds.has(params.pendingCreatedEraId)) {
    return { nextEraId: params.pendingCreatedEraId, clearPending: true };
  }

  if (params.currentSelectedEraId && availableIds.has(params.currentSelectedEraId)) {
    return { nextEraId: params.currentSelectedEraId, clearPending: false };
  }

  return { nextEraId: fallback, clearPending: false };
}

function resolveEraSnapshot(
  designDna: ProjectDesignDnaSummaryDto,
  selectedEraId: string
): DesignEraSnapshotDto {
  const hydrated = designDna.eraSnapshots?.[selectedEraId];
  if (hydrated) {
    return hydrated;
  }
  if (selectedEraId === designDna.activeEraId) {
    return {
      eraId: selectedEraId,
      archetypes: designDna.archetypes.filter((arch) => arch.designEraId === selectedEraId),
      rules: designDna.rules.filter((rule) => rule.designEraId === selectedEraId),
      overrideTraces: designDna.overrideTraces.filter(
        (trace) =>
          trace.targetDesignEraId === selectedEraId || trace.selectedDesignEraId === selectedEraId
      ),
    };
  }
  return {
    eraId: selectedEraId,
    archetypes: [],
    rules: [],
    overrideTraces: [],
  };
}

function buildStyleReadout(
  selectedEra: DesignEra | null,
  designProfile: DesignProfile
): DesignDnaStyleReadout {
  if (selectedEra) {
    const { baselineGeometry, baselineTypography } = selectedEra;
    const margins = baselineGeometry.defaultMarginsMm;
    const fonts = uniqueSorted([
      baselineTypography.primaryBodyFontFamily,
      baselineTypography.primaryHeadlineFontFamily,
    ]);
    return {
      pageDimensionsLabel: `${baselineGeometry.trimWidthMm} × ${baselineGeometry.trimHeightMm} mm`,
      bodyTypographyLabel: `${baselineTypography.primaryBodySizePt} pt / ${baselineTypography.primaryLeadingPt} pt`,
      fontFamiliesLabel:
        fonts.length > 0
          ? fonts.join(' · ')
          : designProfile.globalTokens.fontFamilies.length > 0
            ? designProfile.globalTokens.fontFamilies.join(' · ')
            : 'Henüz çıkarılmadı',
      columnGridLabel: `${baselineGeometry.defaultColumns} sütun · marj (üst ${margins.top} / alt ${margins.bottom} / iç ${margins.inside} / dış ${margins.outside} mm)`,
    };
  }

  return {
    pageDimensionsLabel: designProfile.pageDimensionsMm
      ? `${designProfile.pageDimensionsMm.width} × ${designProfile.pageDimensionsMm.height} mm`
      : 'Henüz ölçülmedi',
    bodyTypographyLabel:
      designProfile.globalTokens.primaryBodySizePt !== null &&
      designProfile.globalTokens.primaryLeadingPt !== null
        ? `${designProfile.globalTokens.primaryBodySizePt} pt / ${designProfile.globalTokens.primaryLeadingPt} pt`
        : 'Henüz ölçülmedi',
    fontFamiliesLabel:
      designProfile.globalTokens.fontFamilies.length > 0
        ? designProfile.globalTokens.fontFamilies.join(' · ')
        : 'Henüz çıkarılmadı',
    columnGridLabel: designProfile.globalTokens.columnGrid,
  };
}

export function resolveSelectedEraViewModel(params: {
  designDna?: ProjectDesignDnaSummaryDto;
  designProfile: DesignProfile;
  selectedEraId: string;
}): SelectedEraViewModel {
  const { designDna, designProfile, selectedEraId } = params;
  const activeEraId = designDna?.activeEraId ?? 'era-2026-default';

  if (!designDna) {
    return {
      selectedEra: null,
      eraOptions: [{ id: activeEraId, label: activeEraId }],
      rules: designProfile.rules,
      richRulesById: new Map(),
      archetypes: designProfile.archetypes,
      richArchetypesById: new Map(),
      approvedSameEraArchetypes: [],
      recommendationArchetypes: designProfile.isSampleData
        ? designProfile.archetypes
        : designProfile.archetypes.filter((arch) => arch.status === 'approved'),
      overrideTraces: [],
      styleReadout: buildStyleReadout(null, designProfile),
    };
  }

  const erasById = new Map(designDna.eras.map((era) => [era.eraId, era]));
  const availableEraIds = getAvailableEraIds(designDna);
  const eraOptions =
    availableEraIds.length > 0
      ? availableEraIds.map((id) => ({ id, label: erasById.get(id)?.label ?? id }))
      : [{ id: activeEraId, label: activeEraId }];

  const selectedEra = erasById.get(selectedEraId) ?? null;
  const snapshot = resolveEraSnapshot(designDna, selectedEraId);

  const richRules = snapshot.rules.filter((rule) => rule.designEraId === selectedEraId);
  const richArchetypes = snapshot.archetypes.filter((arch) => arch.designEraId === selectedEraId);

  const approvedSameEraArchetypes = richArchetypes.filter(
    (arch) =>
      arch.designEraId === selectedEraId &&
      arch.status === 'approved' &&
      arch.provenance.reviewLifecycleStatus === 'approved'
  );

  return {
    selectedEra,
    eraOptions,
    rules: richRules.map(mapSynthesizedRuleToProfileRule),
    richRulesById: new Map(richRules.map((rule) => [rule.ruleId, rule])),
    archetypes: richArchetypes.map(mapRichArchetypeToProfileArchetype),
    richArchetypesById: new Map(richArchetypes.map((arch) => [arch.archetypeId, arch])),
    approvedSameEraArchetypes,
    recommendationArchetypes: approvedSameEraArchetypes.map(mapRichArchetypeToProfileArchetype),
    overrideTraces: snapshot.overrideTraces,
    styleReadout: buildStyleReadout(selectedEra, designProfile),
  };
}
