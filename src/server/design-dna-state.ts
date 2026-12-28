import crypto from 'node:crypto';
import { z } from 'zod';
import {
  ArchetypeLibrary,
  ArchetypeLibrarySchema,
  ArchetypeRetrievalRequest,
  ArchetypeRetrievalResult,
  ArchetypeRetrievalResultSchema,
  ArchetypeSlot,
  DesignEra,
  DesignEraSchema,
  DesignProfile,
  DesignProfileSchema,
  DesignRule,
  IdmlInspectionReport,
  LayoutArchetype,
  ProvenanceRichLayoutArchetype,
  SCHEMA_VERSION,
  StyleDriftReport,
  StructuredArticle,
  SynthesizedDesignRule,
} from '../../packages/contracts/src/index.ts';
import {
  ArchetypeLibraryStore,
  EditorialOverrideTrace,
  EditorialOverrideTraceLedger,
  EditorialOverrideTraceSchema,
  assertNoCrossEraContamination,
  buildDesignDnaConstraintBundle,
  calculateStyleDrift,
  deriveLayoutArchetypes,
  extractPublicationLayoutFeatures,
  filterByDesignEraStrict,
  rankArchetypesForContent,
  scoreCandidateArchetype,
  synthesizeDesignRules,
  toOfflinePlanningLibrary,
  validateDesignDnaConstraintBundle,
  type DesignDnaConstraintBundle,
  type DesignDnaRoleStyleMapping,
  type ExtractedPublicationFeatures,
} from '../../packages/design-dna/src/index.ts';
import {
  LiveDesignDnaAdapter,
  isVerifiedRealProvenance,
} from '../../packages/issue-planner/src/design-dna-adapter.ts';
import { deriveEraRoleStyleMappings } from './design-dna-planning-helpers.ts';

export const DEFAULT_DESIGN_ERA_ID = 'era-2026-default';

export const PersistedProjectDesignDnaStateSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  stateVersion: z.number().int().positive().default(1),
  activeEraId: z.string().min(1),
  eras: z.array(DesignEraSchema),
  library: ArchetypeLibrarySchema,
  overrideTraces: z.array(EditorialOverrideTraceSchema),
  lastExtractedAt: z.string().nullable(),
});
export type PersistedProjectDesignDnaState = z.infer<typeof PersistedProjectDesignDnaStateSchema>;

export type AutoDesignDnaExtractionStatus =
  | { status: 'completed'; stateVersion: number }
  | { status: 'failed'; retryable: boolean; error: string }
  | { status: 'skipped' };

export function expectedDesignDnaLibraryId(projectId: string): string {
  return `lib-${projectId}`;
}

/**
 * Validates that a persisted Design DNA state entry is bound to its owning project
 * (libraryId, publicationName, non-sample status) and that every era, archetype,
 * and rule source-provenance hash corresponds to an IDML report owned by that project.
 * Fails closed by throwing on any mismatch.
 */
export function validatePersistedProjectDesignDnaState(params: {
  projectId: string;
  publicationName: string;
  isSampleData: boolean;
  ownedIdmlReports: IdmlInspectionReport[];
  state: PersistedProjectDesignDnaState;
}): void {
  const { projectId, publicationName, isSampleData, ownedIdmlReports, state } = params;
  if (isSampleData) {
    throw new Error(
      `PERSISTED_DESIGN_DNA_INVALID: Sample project "${projectId}" cannot own persisted Design DNA state.`
    );
  }
  const expectedLibId = expectedDesignDnaLibraryId(projectId);
  if (state.library.libraryId !== expectedLibId) {
    throw new Error(
      `PERSISTED_DESIGN_DNA_PROJECT_MISMATCH: Library ID "${state.library.libraryId}" does not match owning project "${projectId}" (expected "${expectedLibId}").`
    );
  }
  if (state.library.publicationName !== publicationName) {
    throw new Error(
      `PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH: Library publication "${state.library.publicationName}" does not match owning project "${projectId}" publication "${publicationName}".`
    );
  }

  const ownedIdmlSha256s = new Set(
    ownedIdmlReports.map((report) => report.sha256.toLowerCase())
  );
  if (ownedIdmlSha256s.size === 0) {
    throw new Error(
      `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Project "${projectId}" has no owned IDML records for persisted Design DNA state.`
    );
  }

  // Validate library internal consistency (duplicate IDs / schema invariants)
  ArchetypeLibraryStore.fromJSON(state.library);

  const seenEraIds = new Set<string>();
  for (const era of state.eras) {
    if (seenEraIds.has(era.eraId)) {
      throw new Error(
        `PERSISTED_DESIGN_DNA_DUPLICATE_ERA: Duplicate era "${era.eraId}" in project "${projectId}".`
      );
    }
    seenEraIds.add(era.eraId);
    if (era.publicationName !== publicationName) {
      throw new Error(
        `PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH: Era "${era.eraId}" publication "${era.publicationName}" does not match owning project "${projectId}" publication "${publicationName}".`
      );
    }
    if (era.contributingIssueHashes.length === 0) {
      throw new Error(
        `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Era "${era.eraId}" in project "${projectId}" has no contributing issue hashes.`
      );
    }
    for (const hash of era.contributingIssueHashes) {
      if (!ownedIdmlSha256s.has(hash.toLowerCase())) {
        throw new Error(
          `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Era "${era.eraId}" references source hash "${hash}" not owned by project "${projectId}".`
        );
      }
    }
  }

  for (const archetype of state.library.archetypes) {
    const primaryHash = archetype.provenance.sourceSha256.toLowerCase();
    if (!ownedIdmlSha256s.has(primaryHash)) {
      throw new Error(
        `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Archetype "${archetype.archetypeId}" references source hash "${archetype.provenance.sourceSha256}" not owned by project "${projectId}".`
      );
    }
    for (const sec of archetype.secondaryEvidence ?? []) {
      if (!ownedIdmlSha256s.has(sec.sourceSha256.toLowerCase())) {
        throw new Error(
          `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Archetype "${archetype.archetypeId}" secondary evidence references source hash "${sec.sourceSha256}" not owned by project "${projectId}".`
        );
      }
    }
  }

  for (const rule of state.library.rules) {
    const primaryHash = rule.provenance.sourceSha256.toLowerCase();
    if (!ownedIdmlSha256s.has(primaryHash)) {
      throw new Error(
        `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Rule "${rule.ruleId}" references source hash "${rule.provenance.sourceSha256}" not owned by project "${projectId}".`
      );
    }
    for (const src of rule.supportingSources ?? []) {
      if (!ownedIdmlSha256s.has(src.sourceFileHash.toLowerCase())) {
        throw new Error(
          `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Rule "${rule.ruleId}" supporting source references hash "${src.sourceFileHash}" not owned by project "${projectId}".`
        );
      }
    }
  }

  // Verify override trace hash chain on load
  EditorialOverrideTraceLedger.fromJSON(state.overrideTraces);
}

export function assertDesignDnaStateVersion(
  state: PersistedProjectDesignDnaState,
  expectedStateVersion: number
): void {
  if (!Number.isInteger(expectedStateVersion) || expectedStateVersion <= 0) {
    throw new Error(
      `DESIGN_DNA_VERSION_CONFLICT: Geçersiz beklenen sürüm (${expectedStateVersion}).`
    );
  }
  if (state.stateVersion !== expectedStateVersion) {
    throw new Error(
      `DESIGN_DNA_VERSION_CONFLICT: Tasarım DNA durumu güncel değil (beklenen sürüm: ${expectedStateVersion}, mevcut sürüm: ${state.stateVersion}). Lütfen sayfayı yenileyip tekrar deneyin.`
    );
  }
}

export interface ProjectDesignDnaSummary {
  stateVersion: number;
  activeEraId: string;
  availableEraIds?: string[];
  eras: DesignEra[];
  driftReports: StyleDriftReport[];
  archetypes: ProvenanceRichLayoutArchetype[];
  rules: SynthesizedDesignRule[];
  overrideTraces: EditorialOverrideTrace[];
  chainVerification: { valid: true; count: number } | { valid: false; error: string };
  lastExtractedAt: string | null;
  calibratedNativeMeasurement: false;
  confidenceAvailability: 'uncalibrated';
  offlineProvenanceVerified: boolean;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(Array.from(values).map((v) => v.trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b)
  );
}

function firstObservedNumber(values: Array<number | null | undefined>): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Number(value.toFixed(2));
    }
  }
  return null;
}

function firstObservedString(values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function collectFontFamilies(
  featuresList: ExtractedPublicationFeatures[],
  reports: IdmlInspectionReport[]
): string[] {
  const fonts = new Set<string>();
  for (const features of featuresList) {
    if (features.aggregateBaselineTypography.primaryBodyFontFamily) {
      fonts.add(features.aggregateBaselineTypography.primaryBodyFontFamily);
    }
    if (features.aggregateBaselineTypography.primaryHeadlineFontFamily) {
      fonts.add(features.aggregateBaselineTypography.primaryHeadlineFontFamily);
    }
    for (const spread of features.spreads) {
      if (spread.typography.primaryBodyFontFamily) {
        fonts.add(spread.typography.primaryBodyFontFamily);
      }
      if (spread.typography.primaryHeadingFontFamily) {
        fonts.add(spread.typography.primaryHeadingFontFamily);
      }
    }
  }
  for (const report of reports) {
    for (const style of report.styles) {
      if (style.fontFamily && style.fontFamily.trim().length > 0) {
        fonts.add(style.fontFamily.trim());
      }
    }
  }
  return uniqueSorted(fonts);
}

function mapSynthesizedRuleToProfileRule(rule: SynthesizedDesignRule): DesignRule {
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

function mapRichArchetypeToProfileArchetype(arch: ProvenanceRichLayoutArchetype): LayoutArchetype {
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
    hardConstraints.push(`Kelime aralığı: ${arch.hardConstraints.minWords}–${arch.hardConstraints.maxWords}`);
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

export function syncDesignProfileFromLibrary(params: {
  existingProfile: DesignProfile;
  state: PersistedProjectDesignDnaState;
  eraId?: string;
  featuresList?: ExtractedPublicationFeatures[];
  reports?: IdmlInspectionReport[];
}): DesignProfile {
  const targetEraId = params.eraId?.trim() || params.state.activeEraId;
  const store = ArchetypeLibraryStore.fromJSON(params.state.library);
  const eraArchetypes = store.getArchetypesForEra(targetEraId);
  const eraRules = store.getRulesForEra(targetEraId);

  let pageDimensionsMm = params.existingProfile.pageDimensionsMm;
  let fontFamilies = params.existingProfile.globalTokens.fontFamilies;
  let primaryBodySizePt = params.existingProfile.globalTokens.primaryBodySizePt;
  let primaryLeadingPt = params.existingProfile.globalTokens.primaryLeadingPt;
  let columnGrid = params.existingProfile.globalTokens.columnGrid;
  let issueLineageCount = params.existingProfile.issueLineageCount;

  if (params.featuresList && params.featuresList.length > 0 && params.reports) {
    issueLineageCount = params.featuresList.length;

    const widthMm = firstObservedNumber([
      ...params.featuresList.map((f) => f.aggregateBaselineGeometry.trimWidthMm),
      ...params.featuresList.flatMap((f) => f.spreads.flatMap((s) => s.pages.map((p) => p.widthMm))),
    ]);
    const heightMm = firstObservedNumber([
      ...params.featuresList.map((f) => f.aggregateBaselineGeometry.trimHeightMm),
      ...params.featuresList.flatMap((f) => f.spreads.flatMap((s) => s.pages.map((p) => p.heightMm))),
    ]);
    if (widthMm !== null && heightMm !== null) {
      pageDimensionsMm = { width: widthMm, height: heightMm };
    }

    const observedFonts = collectFontFamilies(params.featuresList, params.reports);
    if (observedFonts.length > 0) {
      fontFamilies = observedFonts;
    }

    const bodySize = firstObservedNumber([
      ...params.featuresList.map((f) => f.aggregateBaselineTypography.primaryBodySizePt),
      ...params.featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyPointSizePt)),
      ...params.reports.flatMap((r) => r.styles.map((s) => s.pointSize)),
    ]);
    if (bodySize !== null) {
      primaryBodySizePt = bodySize;
    }

    const bodyLeading = firstObservedNumber([
      ...params.featuresList.map((f) => f.aggregateBaselineTypography.primaryLeadingPt),
      ...params.featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyLeadingPt)),
      ...params.reports.flatMap((r) =>
        r.styles.map((s) => (s.leading ? Number.parseFloat(s.leading) : null))
      ),
    ]);
    if (bodyLeading !== null) {
      primaryLeadingPt = bodyLeading;
    }

    const columns = firstObservedNumber([
      ...params.featuresList.map((f) => f.aggregateBaselineGeometry.defaultColumns),
      ...params.featuresList.flatMap((f) => f.spreads.map((s) => s.grid.columnCount)),
    ]);
    const margins =
      params.featuresList.find((f) => f.aggregateBaselineGeometry.defaultMarginsMm !== null)
        ?.aggregateBaselineGeometry.defaultMarginsMm ??
      params.featuresList
        .flatMap((f) => f.spreads.flatMap((s) => s.pages.map((p) => p.marginsMm)))
        .find((m): m is NonNullable<typeof m> => m !== null) ??
      null;

    const gridParts: string[] = [];
    if (columns !== null) {
      gridParts.push(`${Math.round(columns)} sütun`);
    }
    if (margins) {
      gridParts.push(
        `marj (üst ${margins.top} / alt ${margins.bottom} / iç ${margins.inside} / dış ${margins.outside} mm)`
      );
    }
    if (gridParts.length > 0) {
      columnGrid = gridParts.join(' · ');
    }
  } else {
    const targetEra = params.state.eras.find((era) => era.eraId === targetEraId);
    if (targetEra) {
      issueLineageCount = targetEra.issueCount;
      pageDimensionsMm = {
        width: targetEra.baselineGeometry.trimWidthMm,
        height: targetEra.baselineGeometry.trimHeightMm,
      };
      primaryBodySizePt = targetEra.baselineTypography.primaryBodySizePt;
      primaryLeadingPt = targetEra.baselineTypography.primaryLeadingPt;
      if (targetEraId !== params.state.activeEraId || fontFamilies.length === 0) {
        fontFamilies = uniqueSorted([
          targetEra.baselineTypography.primaryBodyFontFamily,
          targetEra.baselineTypography.primaryHeadlineFontFamily,
        ]);
      }
      const margins = targetEra.baselineGeometry.defaultMarginsMm;
      columnGrid = `${Math.round(targetEra.baselineGeometry.defaultColumns)} sütun · marj (üst ${margins.top} / alt ${margins.bottom} / iç ${margins.inside} / dış ${margins.outside} mm)`;
    }
  }

  return DesignProfileSchema.parse({
    ...params.existingProfile,
    version: '1.0.0-measured',
    issueLineageCount,
    pageDimensionsMm,
    globalTokens: {
      ...params.existingProfile.globalTokens,
      fontFamilies,
      primaryBodySizePt,
      primaryLeadingPt,
      columnGrid,
    },
    rules: eraRules.map(mapSynthesizedRuleToProfileRule),
    archetypes: eraArchetypes.map(mapRichArchetypeToProfileArchetype),
    isSampleData: false,
  });
}

export function extractProjectDesignDna(params: {
  projectId: string;
  publicationName: string;
  reports: IdmlInspectionReport[];
  existingProfile: DesignProfile;
  existingState?: PersistedProjectDesignDnaState;
  eraId?: string;
  eraLabel?: string;
  extractedAt?: string;
}): {
  state: PersistedProjectDesignDnaState;
  designProfile: DesignProfile;
} {
  if (params.reports.length === 0) {
    throw new Error(
      'IDML_KAYNAGI_BULUNAMADI: Tasarım DNA\'sı çıkarmak için önce en az bir geçerli .idml dosyası içe aktarılmalıdır.'
    );
  }

  const sortedReports = [...params.reports].sort((a, b) => a.fileId.localeCompare(b.fileId));
  const eraId = (params.eraId?.trim() || params.existingState?.activeEraId || DEFAULT_DESIGN_ERA_ID);
  const extractedAt = params.extractedAt ?? new Date().toISOString();

  const expectedLibId = expectedDesignDnaLibraryId(params.projectId);
  if (params.existingState) {
    if (params.existingState.library.libraryId !== expectedLibId) {
      throw new Error(
        `PERSISTED_DESIGN_DNA_PROJECT_MISMATCH: Existing library "${params.existingState.library.libraryId}" does not match project "${params.projectId}".`
      );
    }
    if (params.existingState.library.publicationName !== params.publicationName) {
      throw new Error(
        `PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH: Existing library publication "${params.existingState.library.publicationName}" does not match project "${params.projectId}".`
      );
    }
  }

  const store = params.existingState
    ? ArchetypeLibraryStore.fromJSON(params.existingState.library)
    : new ArchetypeLibraryStore(expectedLibId, params.publicationName, extractedAt);

  const featuresList = sortedReports.map((report) => extractPublicationLayoutFeatures(report));

  const contributingIssueHashes = uniqueSorted(
    featuresList.map((f) => f.sha256.toLowerCase()).filter((h) => /^[0-9a-f]{64}$/i.test(h))
  );

  const eraArchetypeIds: string[] = [];
  for (const features of featuresList) {
    const derived = deriveLayoutArchetypes(features, eraId, { extractedAt });
    for (const candidate of derived) {
      // Ensure era-scoped unique archetype ID if same file is extracted into a different era
      const scopedId =
        eraId === DEFAULT_DESIGN_ERA_ID
          ? candidate.archetypeId
          : `${candidate.archetypeId}_${eraId.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`;
      const existing = store.getArchetype(scopedId);
      const preservedReview =
        existing &&
        existing.designEraId === eraId &&
        existing.provenance.sourceSha256.toLowerCase() ===
          candidate.provenance.sourceSha256.toLowerCase() &&
        (existing.status === 'approved' || existing.status === 'rejected')
          ? {
              status: existing.status,
              provenance: {
                ...candidate.provenance,
                reviewLifecycleStatus: existing.provenance.reviewLifecycleStatus,
                reviewedBy: existing.provenance.reviewedBy,
                reviewNote: existing.provenance.reviewNote,
              },
            }
          : {};

      const toRegister: ProvenanceRichLayoutArchetype = {
        ...candidate,
        archetypeId: scopedId,
        ...preservedReview,
      };
      store.registerArchetype(toRegister, extractedAt);
      eraArchetypeIds.push(scopedId);
    }
  }

  const synthesizedRules = synthesizeDesignRules(
    featuresList,
    { eraId, contributingIssueHashes },
    { extractedAt }
  );
  for (const rule of synthesizedRules) {
    const existing = store.getRule(rule.ruleId);
    const preservedReview =
      existing &&
      existing.designEraId === eraId &&
      existing.provenance.sourceSha256.toLowerCase() ===
        rule.provenance.sourceSha256.toLowerCase() &&
      (existing.status === 'approved' || existing.status === 'rejected')
        ? {
            status: existing.status,
            provenance: {
              ...rule.provenance,
              reviewLifecycleStatus: existing.provenance.reviewLifecycleStatus,
              reviewedBy: existing.provenance.reviewedBy,
              reviewNote: existing.provenance.reviewNote,
            },
          }
        : {};
    store.registerRule({ ...rule, ...preservedReview }, extractedAt);
  }

  // Construct or update DesignEra metadata when all required baseline measurements are genuinely observed
  const existingEras = params.existingState?.eras ?? [];
  const nextEras = existingEras.filter((era) => era.eraId !== eraId);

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
  const observedFonts = collectFontFamilies(featuresList, sortedReports);
  const bodyFont = firstObservedString([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryBodyFontFamily),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyFontFamily)),
    observedFonts[0],
  ]);
  const headingFont = firstObservedString([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryHeadlineFontFamily),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryHeadingFontFamily)),
    bodyFont,
  ]);
  const bodySizePt = firstObservedNumber([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryBodySizePt),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyPointSizePt)),
    ...sortedReports.flatMap((r) => r.styles.map((s) => s.pointSize)),
  ]);
  const leadingPt = firstObservedNumber([
    ...featuresList.map((f) => f.aggregateBaselineTypography.primaryLeadingPt),
    ...featuresList.flatMap((f) => f.spreads.map((s) => s.typography.primaryBodyLeadingPt)),
    ...sortedReports.flatMap((r) =>
      r.styles.map((s) => (s.leading ? Number.parseFloat(s.leading) : null))
    ),
  ]);

  if (
    widthMm !== null &&
    heightMm !== null &&
    defaultColumns !== null &&
    defaultMarginsMm !== null &&
    bodyFont !== null &&
    headingFont !== null &&
    bodySizePt !== null &&
    leadingPt !== null
  ) {
    const era = DesignEraSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      eraId,
      publicationName: params.publicationName,
      label: params.eraLabel?.trim() || eraId,
      startIssueNumber: 1,
      endIssueNumber: null,
      issueCount: sortedReports.length,
      contributingIssueHashes,
      baselineGeometry: {
        trimWidthMm: widthMm,
        trimHeightMm: heightMm,
        defaultColumns: Math.max(1, Math.min(6, Math.round(defaultColumns))),
        defaultMarginsMm,
      },
      baselineTypography: {
        primaryBodyFontFamily: bodyFont,
        primaryBodySizePt: bodySizePt,
        primaryLeadingPt: leadingPt,
        primaryHeadlineFontFamily: headingFont,
      },
      archetypeIds: uniqueSorted(eraArchetypeIds),
      status: 'active-current',
    });
    nextEras.push(era);
  }

  const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    stateVersion: (params.existingState?.stateVersion ?? 0) + 1,
    activeEraId: eraId,
    eras: nextEras.sort((a, b) => a.eraId.localeCompare(b.eraId)),
    library: store.toJSON(),
    overrideTraces: params.existingState?.overrideTraces ?? [],
    lastExtractedAt: extractedAt,
  });

  const designProfile = syncDesignProfileFromLibrary({
    existingProfile: params.existingProfile,
    state: nextState,
    featuresList,
    reports: sortedReports,
  });

  return { state: nextState, designProfile };
}

export function buildProjectDesignDnaSummary(
  state: PersistedProjectDesignDnaState,
  requestedEraId?: string
): ProjectDesignDnaSummary {
  const activeEraId = requestedEraId?.trim() || state.activeEraId;
  const store = ArchetypeLibraryStore.fromJSON(state.library);
  const allArchetypes = store.getAllArchetypes();
  const allRules = store.getAllRules();
  const eraArchetypes = filterByDesignEraStrict(activeEraId, allArchetypes);
  const eraRules = filterByDesignEraStrict(activeEraId, allRules);
  const availableEraIds = uniqueSorted([
    state.activeEraId,
    activeEraId,
    ...state.eras.map((era) => era.eraId),
    ...allArchetypes.map((arch) => arch.designEraId),
    ...allRules.map((rule) => rule.designEraId),
  ]);

  const ledger = EditorialOverrideTraceLedger.fromJSON(state.overrideTraces);
  const chainVerification = ledger.verifyChain();

  const driftReports: StyleDriftReport[] = [];
  if (state.eras.length >= 2) {
    const orderedEras = [...state.eras].sort((a, b) => a.eraId.localeCompare(b.eraId));
    for (let i = 1; i < orderedEras.length; i++) {
      driftReports.push(
        calculateStyleDrift(orderedEras[i - 1], orderedEras[i], {
          calculatedAt: state.lastExtractedAt ?? '1970-01-01T00:00:00.000Z',
        })
      );
    }
  }

  return {
    stateVersion: state.stateVersion,
    activeEraId,
    availableEraIds,
    eras: state.eras,
    driftReports,
    archetypes: eraArchetypes,
    rules: eraRules,
    overrideTraces: ledger.getAll(),
    chainVerification,
    lastExtractedAt: state.lastExtractedAt,
    calibratedNativeMeasurement: false,
    confidenceAvailability: 'uncalibrated',
    // Always fails closed offline via isVerifiedRealProvenance
    offlineProvenanceVerified: isVerifiedRealProvenance(),
  };
}

/**
 * Strictly read-only builder for a project-derived DesignDnaConstraintBundle.
 * Uses `corpusOrigin: 'local-project'`, `calibrationStatus: 'uncalibrated-local-project'`,
 * and `targetUsage: 'local-analysis'` so non-sample user project data is never
 * mislabeled as synthetic or admitted into synthetic-output/tracked-fixture paths.
 *
 * Note: `sourceCorpusHashes` binds references to IDML digests owned by the project and
 * `contentSha256` is a canonical integrity digest of the bundle body; neither claims to
 * cryptographically authenticate all derived layout metadata or native calibration.
 */
export function buildProjectDesignDnaConstraintBundle(params: {
  projectId: string;
  publicationName: string;
  state: PersistedProjectDesignDnaState;
  eraId?: string;
  idmlReports?: ReadonlyArray<IdmlInspectionReport>;
  roleStyleMappings?: ReadonlyArray<DesignDnaRoleStyleMapping>;
}): DesignDnaConstraintBundle | null {
  const targetEraId = params.eraId?.trim() || params.state.activeEraId;
  const store = ArchetypeLibraryStore.fromJSON(params.state.library);
  const eraArchetypes = filterByDesignEraStrict(targetEraId, store.getAllArchetypes());
  const eraRules = filterByDesignEraStrict(targetEraId, store.getAllRules());
  const eraMeta = params.state.eras.find((era) => era.eraId === targetEraId);
  const sourceCorpusHashes = uniqueSorted([
    ...(eraMeta?.contributingIssueHashes ?? []),
    ...eraArchetypes.map((arch) => arch.provenance.sourceSha256.toLowerCase()),
    ...eraRules.map((rule) => rule.provenance.sourceSha256.toLowerCase()),
  ]).filter((hash) => /^[0-9a-f]{64}$/i.test(hash));

  if (sourceCorpusHashes.length === 0) {
    return null;
  }

  const roleStyleMappings = deriveEraRoleStyleMappings({
    sourceCorpusHashes,
    eraArchetypes,
    idmlReports: params.idmlReports,
    explicitRoleStyleMappings: params.roleStyleMappings,
  });

  const bundle = buildDesignDnaConstraintBundle({
    bundleId: `bundle-${params.projectId}-${targetEraId}`,
    designEraId: targetEraId,
    publicationName: params.publicationName,
    corpusOrigin: 'local-project',
    calibrationStatus: 'uncalibrated-local-project',
    targetUsage: 'local-analysis',
    archetypes: eraArchetypes,
    rules: eraRules,
    roleStyleMappings,
    sourceCorpusHashes,
    createdAt: params.state.lastExtractedAt ?? '1970-01-01T00:00:00.000Z',
  });

  const validated = validateDesignDnaConstraintBundle(bundle);
  if (!validated.valid) {
    throw new Error(`DESIGN_DNA_BUNDLE_INVALID: ${validated.errors.join(' | ')}`);
  }
  return validated.bundle;
}

export interface ProjectDesignDnaPlanningContext {
  designDnaProvider: LiveDesignDnaAdapter;
  targetDesignEraId: string;
}

/**
 * Pure read-only helper that projects a validated `DesignDnaConstraintBundle`
 * into a `LiveDesignDnaAdapter` and its active `targetDesignEraId` for server
 * issue planners. Returns `null` when no bundle exists (e.g. sample projects or
 * projects without extracted IDML reports) so callers fall back cleanly.
 */
export function createProjectDesignDnaPlanningContext(
  bundle: DesignDnaConstraintBundle | null | undefined
): ProjectDesignDnaPlanningContext | null {
  if (!bundle) return null;
  const library = toOfflinePlanningLibrary(bundle);
  return {
    designDnaProvider: new LiveDesignDnaAdapter(library),
    targetDesignEraId: bundle.designEraId,
  };
}

export function appendProjectEditorialOverride(params: {
  state: PersistedProjectDesignDnaState;
  expectedStateVersion: number;
  article?: StructuredArticle;
  targetDesignEraId: string;
  selectedDesignEraId: string;
  selectedArchetypeId: string;
  actorId: string;
  reason: string;
  overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
  recordedAt?: string;
}): {
  state: PersistedProjectDesignDnaState;
  trace: EditorialOverrideTrace;
  chainVerification: { valid: true; count: number } | { valid: false; error: string };
} {
  assertDesignDnaStateVersion(params.state, params.expectedStateVersion);
  const store = ArchetypeLibraryStore.fromJSON(params.state.library);
  const selectedArchetype = store.getArchetype(params.selectedArchetypeId);
  if (!selectedArchetype) {
    throw new Error(
      `DESIGN_DNA_ARCHETYPE_NOT_FOUND: "${params.selectedArchetypeId}" arketipi proje kütüphanesinde bulunamadı.`
    );
  }

  // Strict same-era barrier before recording any override
  assertNoCrossEraContamination(params.targetDesignEraId, selectedArchetype);
  if (params.selectedDesignEraId !== params.targetDesignEraId) {
    throw new Error(
      `CROSS_ERA_CONTAMINATION_PREVENTED: Override dönemi ("${params.selectedDesignEraId}") hedef dönemle ("${params.targetDesignEraId}") eşleşmiyor.`
    );
  }

  if (
    selectedArchetype.status !== 'approved' ||
    selectedArchetype.provenance.reviewLifecycleStatus !== 'approved'
  ) {
    throw new Error(
      `OVERRIDE_REQUIRES_APPROVED_ARCHETYPE: "${params.selectedArchetypeId}" arketipi henüz onaylanmadı (durum: ${selectedArchetype.status}).`
    );
  }

  const sameEraApproved = filterByDesignEraStrict(
    params.targetDesignEraId,
    store.getAllArchetypes()
  ).filter(
    (candidate) =>
      candidate.status === 'approved' && candidate.provenance.reviewLifecycleStatus === 'approved'
  );

  const requestId = `req-override-${params.article?.articleId ?? 'project'}-${crypto.randomUUID().slice(0, 8)}`;
  const retrievalRequest: ArchetypeRetrievalRequest = {
    schemaVersion: SCHEMA_VERSION,
    requestId,
    targetDesignEraId: params.targetDesignEraId,
    editorialContentRole: selectedArchetype.contentRole,
    manuscriptMetrics: {
      wordCount: params.article?.lossAccounting.totalWordsExtracted ?? 600,
      characterCount: (params.article?.lossAccounting.totalWordsExtracted ?? 600) * 6,
      paragraphCount: params.article?.segments.length ?? 6,
      imageCount: params.article?.lossAccounting.embeddedMediaCount ?? 0,
      tableCount: params.article?.lossAccounting.tablesDetected ?? 0,
      footnoteCount: params.article?.lossAccounting.footnotesDetected ?? 0,
      hasSubtitle: Boolean(
        params.article?.segments.some((segment) => segment.role === 'subtitle')
      ),
      hasByline: Boolean(params.article?.segments.some((segment) => segment.role === 'byline')),
      pullquoteCount:
        params.article?.segments.filter((segment) => segment.role === 'pullQuote').length ?? 0,
    },
    editorialPreferences: {
      targetPageBudget: selectedArchetype.pageCount,
      allowPageBudgetFlexibility: true,
      minimumConfidenceThreshold: 0,
    },
  };

  let retrievalResult: ArchetypeRetrievalResult = rankArchetypesForContent(retrievalRequest, store);
  if (retrievalResult.status !== 'matched') {
    // Offline candidates have uncalibrated measurementConfidence (undefined -> confidence 0).
    // Build an honest, uncalibrated ranked snapshot from same-era approved candidates without fabricating confidence.
    const scored = sameEraApproved
      .map((candidate) => scoreCandidateArchetype(candidate, retrievalRequest, 1))
      .sort(
        (a, b) =>
          b.overallScore - a.overallScore || a.archetypeId.localeCompare(b.archetypeId)
      )
      .map((candidate, index) => ({ ...candidate, rank: index + 1 }));

    retrievalResult = ArchetypeRetrievalResultSchema.parse({
      status: 'matched',
      requestId,
      targetDesignEraId: params.targetDesignEraId,
      candidates: scored,
    });
  }

  const ledger = EditorialOverrideTraceLedger.fromJSON(params.state.overrideTraces);
  const trace = ledger.append({
    traceId: `ovr-${crypto.randomUUID().slice(0, 8)}`,
    retrievalResult,
    selectedArchetypeId: params.selectedArchetypeId,
    selectedDesignEraId: params.selectedDesignEraId,
    actorId: params.actorId,
    reason: params.reason,
    overrideKind: params.overrideKind,
    recordedAt: params.recordedAt ?? new Date().toISOString(),
  });
  const chainVerification = ledger.verifyChain();
  if (!chainVerification.valid) {
    throw new Error(`OVERRIDE_TRACE_CHAIN_INVALID: ${chainVerification.error}`);
  }

  const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
    ...params.state,
    stateVersion: params.state.stateVersion + 1,
    overrideTraces: ledger.getAll(),
  });

  return { state: nextState, trace, chainVerification };
}
