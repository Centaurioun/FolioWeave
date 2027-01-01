import crypto from 'node:crypto';
import { z } from 'zod';
import {
  ArchetypeLibrarySchema,
  ArchetypeRetrievalRequest,
  ArchetypeRetrievalResult,
  ArchetypeRetrievalResultSchema,
  DesignEra,
  DesignEraSchema,
  DesignProfile,
  IdmlInspectionReport,
  type PortablePublicationProfileBundle,
  ProvenanceRichLayoutArchetype,
  type PublicationProfile,
  SCHEMA_VERSION,
  StyleDriftReport,
  StructuredArticle,
  SynthesizedDesignRule,
} from '../../packages/contracts/src/index.ts';
import {
  ArchetypeLibraryStore,
  assertNoCrossEraContamination,
  assertProjectDnaReportsReady,
  buildDesignDnaConstraintBundle,
  buildEraPlanningBundleContext,
  buildEraSnapshotsMap,
  buildPublicationProfile,
  calculateStyleDrift,
  deriveLayoutArchetypes,
  EditorialOverrideTrace,
  EditorialOverrideTraceLedger,
  EditorialOverrideTraceSchema,
  type EraDesignDnaSnapshot,
  exportPortablePublicationProfileBundle,
  extractPublicationLayoutFeatures,
  filterByDesignEraStrict,
  findCrossEraArchetypeViolation,
  importPortablePublicationProfileBundle,
  maybeBuildExtractedDesignEra,
  rankArchetypesForContent,
  registerExtractedEraArtifacts,
  scoreCandidateArchetype,
  syncDesignProfileWithExtractedState,
  synthesizeDesignRules,
  uniqueSortedStrings,
  validateDesignDnaConstraintBundle,
  validateDesignDnaEraProvenance,
  validateDesignDnaLibraryProvenance,
  type DesignDnaConstraintBundle,
  type DesignDnaRoleStyleMapping,
  type ExtractedPublicationFeatures,
} from '../../packages/design-dna/src/index.ts';
import {
  type DesignDnaProvider,
  isVerifiedRealProvenance,
  LiveDesignDnaAdapter,
  OfflineFallbackDesignDnaProvider,
} from '../../packages/issue-planner/src/design-dna-adapter.ts';
import {
  createProjectDesignDnaPlanningContext as createBundleDesignDnaPlanningContext,
  deriveEraRoleStyleMappings,
  type ProjectDesignDnaPlanningContext as BundleDesignDnaPlanningContext,
} from './design-dna-planning-helpers.ts';

export const DEFAULT_DESIGN_ERA_ID = 'era-2026-default';

const ReferenceSet = z.object({
  eraId: z.string().regex(/^fwref-[a-f0-9]{24}$/),
  label: z.string().min(1).max(120),
  hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(2).max(6),
}).strict();

export const PersistedProjectDesignDnaStateSchema = z.object({
  referenceSets: z.array(ReferenceSet).optional(),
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

export { findCrossEraArchetypeViolation };

export function expectedDesignDnaLibraryId(projectId: string): string {
  return `lib-${projectId}`;
}

function validateReferenceSets(
  projectId: string,
  referenceSets: PersistedProjectDesignDnaState['referenceSets'],
  ownedIdmlSha256s: ReadonlySet<string>,
): void {
  const selected = new Set<string>();
  for (const set of referenceSets ?? []) {
    const digest = crypto
      .createHash('sha256')
      .update(JSON.stringify([projectId, [...set.hashes].sort()]))
      .digest('hex');
    const hasDuplicateHashes = new Set(set.hashes).size !== set.hashes.length;
    const hasUnownedHash = set.hashes.some((h) => !ownedIdmlSha256s.has(h));
    if (set.eraId !== 'fwref-' + digest.slice(0, 24) || selected.has(set.eraId) || hasDuplicateHashes || hasUnownedHash) {
      throw new Error('INVALID_PUBLICATION_REFERENCE_SET');
    }
    selected.add(set.eraId);
  }
}

export function validatePersistedProjectDesignDnaState(params: {
  projectId: string;
  publicationName: string;
  isSampleData: boolean;
  ownedIdmlReports: IdmlInspectionReport[];
  state: PersistedProjectDesignDnaState;
}): void {
  const { projectId, publicationName, isSampleData, ownedIdmlReports, state } = params;
  if (isSampleData) {
    throw new Error(`PERSISTED_DESIGN_DNA_INVALID: Sample project "${projectId}" cannot own persisted Design DNA state.`);
  }
  const expectedLibId = expectedDesignDnaLibraryId(projectId);
  if (state.library.libraryId !== expectedLibId) {
    throw new Error(`PERSISTED_DESIGN_DNA_PROJECT_MISMATCH: Library ID "${state.library.libraryId}" does not match owning project "${projectId}" (expected "${expectedLibId}").`);
  }
  if (state.library.publicationName !== publicationName) {
    throw new Error(`PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH: Library publication "${state.library.publicationName}" does not match owning project "${projectId}" publication "${publicationName}".`);
  }
  const ownedIdmlSha256s = new Set(ownedIdmlReports.map((report) => report.sha256.toLowerCase()));
  if (ownedIdmlSha256s.size === 0) {
    throw new Error(`PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Project "${projectId}" has no owned IDML records for persisted Design DNA state.`);
  }
  validateReferenceSets(projectId, state.referenceSets, ownedIdmlSha256s);
  ArchetypeLibraryStore.fromJSON(state.library);
  validateDesignDnaEraProvenance(projectId, publicationName, state.eras, ownedIdmlSha256s);
  validateDesignDnaLibraryProvenance(projectId, state.library, ownedIdmlSha256s);
  EditorialOverrideTraceLedger.fromJSON(state.overrideTraces);
}

export function assertDesignDnaStateVersion(
  state: PersistedProjectDesignDnaState,
  expectedStateVersion: number,
): void {
  if (!Number.isInteger(expectedStateVersion) || expectedStateVersion <= 0) {
    throw new Error(`DESIGN_DNA_VERSION_CONFLICT: Geçersiz beklenen sürüm (${expectedStateVersion}).`);
  }
  if (state.stateVersion !== expectedStateVersion) {
    throw new Error(
      `DESIGN_DNA_VERSION_CONFLICT: Tasarım DNA durumu güncel değil (beklenen sürüm: ${expectedStateVersion}, mevcut sürüm: ${state.stateVersion}). Lütfen sayfayı yenileyip tekrar deneyin.`,
    );
  }
}

export interface ProjectDesignDnaSummary {
  referenceSets?: PersistedProjectDesignDnaState['referenceSets'];
  stateVersion: number;
  activeEraId: string;
  availableEraIds?: string[];
  eraSnapshots?: Record<string, EraDesignDnaSnapshot>;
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

export function syncDesignProfileFromLibrary(params: {
  existingProfile: DesignProfile;
  state: PersistedProjectDesignDnaState;
  eraId?: string;
  featuresList?: ExtractedPublicationFeatures[];
  reports?: IdmlInspectionReport[];
}): DesignProfile {
  const targetEraId = params.eraId?.trim() || params.state.activeEraId;
  const store = ArchetypeLibraryStore.fromJSON(params.state.library);
  return syncDesignProfileWithExtractedState({
    existingProfile: params.existingProfile,
    store,
    eras: params.state.eras,
    activeEraId: params.state.activeEraId,
    targetEraId,
    featuresList: params.featuresList,
    reports: params.reports,
  });
}

function preserveApprovedOrRejectedReview<
  T extends {
    designEraId: string;
    status: ProvenanceRichLayoutArchetype['status'];
    provenance: ProvenanceRichLayoutArchetype['provenance'];
  },
>(existing: T | undefined, candidate: T, eraId: string): T {
  const sameEraAndSource =
    existing &&
    existing.designEraId === eraId &&
    existing.provenance.sourceSha256.toLowerCase() === candidate.provenance.sourceSha256.toLowerCase();
  const isFinalReview = existing && (existing.status === 'approved' || existing.status === 'rejected');
  if (!sameEraAndSource || !isFinalReview) return candidate;
  return {
    ...candidate,
    status: existing.status,
    provenance: {
      ...candidate.provenance,
      reviewLifecycleStatus: existing.provenance.reviewLifecycleStatus,
      reviewedBy: existing.provenance.reviewedBy,
      reviewNote: existing.provenance.reviewNote,
    },
  };
}

function openProjectLibraryStore(params: {
  projectId: string;
  publicationName: string;
  existingState?: PersistedProjectDesignDnaState;
  extractedAt: string;
  eraId: string;
  hashes: string[];
  reportIds: Set<string>;
}): ArchetypeLibraryStore {
  const expectedLibId = expectedDesignDnaLibraryId(params.projectId);
  if (!params.existingState) {
    return new ArchetypeLibraryStore(expectedLibId, params.publicationName, params.extractedAt);
  }
  if (params.existingState.library.libraryId !== expectedLibId) {
    throw new Error(`PERSISTED_DESIGN_DNA_PROJECT_MISMATCH: Existing library "${params.existingState.library.libraryId}" does not match project "${params.projectId}".`);
  }
  if (params.existingState.library.publicationName !== params.publicationName) {
    throw new Error(`PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH: Existing library publication "${params.existingState.library.publicationName}" does not match project "${params.projectId}".`);
  }
  const { library } = params.existingState;
  const previous = declaredEraSources(params.existingState, params.eraId) ?? observedEraSources(library, params.eraId);
  const unchanged = JSON.stringify([...previous].sort()) === JSON.stringify(params.hashes);
  const retain = (item: ProvenanceRichLayoutArchetype | SynthesizedDesignRule) =>
    item.designEraId !== params.eraId || (unchanged && params.reportIds.has(item.provenance.issueId));
  // A rule may disappear when sources disagree. Replacing this era instead
  // of appending to it also prevents transferring prior editor decisions.
  return ArchetypeLibraryStore.fromJSON({
    ...library,
    archetypes: library.archetypes.filter(retain),
    rules: library.rules.filter(retain),
  });
}

export function declaredEraSources(
  state: Pick<ProjectDesignDnaSummary, 'referenceSets' | 'eras'>, eraId: string,
) {
  const selection = state.referenceSets?.find(s => s.eraId === eraId);
  const era = state.eras.find(e => e.eraId === eraId);
  return selection?.hashes ?? era?.contributingIssueHashes;
}

export function observedEraSources(
  library: Pick<ProjectDesignDnaSummary, 'archetypes' | 'rules'>,
  eraId: string,
): string[] {
  const archetypes = filterByDesignEraStrict(eraId, library.archetypes);
  const rules = filterByDesignEraStrict(eraId, library.rules);
  return uniqueSortedStrings([
    ...archetypes.flatMap(a => [a.provenance, ...a.secondaryEvidence].map(p => p.sourceSha256)),
    ...rules.flatMap(r => [r.provenance.sourceSha256, ...(r.supportingSources ?? []).map(s => s.sourceFileHash)]),
  ].map(hash => hash.toLowerCase()));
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
  const seen = new Set<string>();
  const sortedReports = assertProjectDnaReportsReady(params.reports).filter(report => {
    const hash = report.sha256.toLowerCase();
    if (seen.has(hash)) return false;
    seen.add(hash);
    return true;
  });
  const eraId = params.eraId?.trim() || params.existingState?.activeEraId || DEFAULT_DESIGN_ERA_ID;
  const extractedAt = params.extractedAt ?? new Date().toISOString();
  const store = openProjectLibraryStore({
    projectId: params.projectId,
    publicationName: params.publicationName,
    existingState: params.existingState,
    extractedAt,
    eraId,
    hashes: [...seen].sort(),
    reportIds: new Set(sortedReports.map(report => report.fileId)),
  });

  const featuresList = sortedReports.map((report) => extractPublicationLayoutFeatures(report));
  const { contributingIssueHashes, eraArchetypeIds } = registerExtractedEraArtifacts({
    store,
    featuresList,
    eraId,
    defaultEraId: DEFAULT_DESIGN_ERA_ID,
    extractedAt,
    deriveArchetypes: deriveLayoutArchetypes,
    synthesizeRules: synthesizeDesignRules,
    preserveReview: preserveApprovedOrRejectedReview,
  });

  const nextEras = (params.existingState?.eras ?? []).filter((era) => era.eraId !== eraId);
  const extractedEra = maybeBuildExtractedDesignEra({
    eraId,
    eraLabel: params.eraLabel,
    publicationName: params.publicationName,
    sortedReports,
    featuresList,
    contributingIssueHashes,
    eraArchetypeIds,
  });
  if (extractedEra) nextEras.push(extractedEra);

  const nextState = PersistedProjectDesignDnaStateSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    ...(params.existingState?.referenceSets ? { referenceSets: params.existingState.referenceSets } : {}),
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
  requestedEraId?: string,
): ProjectDesignDnaSummary {
  const activeEraId = requestedEraId?.trim() || state.activeEraId;
  const store = ArchetypeLibraryStore.fromJSON(state.library);
  const allArchetypes = store.getAllArchetypes();
  const allRules = store.getAllRules();
  const availableEraIds = uniqueSortedStrings([
    state.activeEraId,
    activeEraId,
    ...(state.referenceSets ?? []).map((set) => set.eraId),
    ...state.eras.map((era) => era.eraId),
    ...allArchetypes.map((arch) => arch.designEraId),
    ...allRules.map((rule) => rule.designEraId),
  ]);

  const ledger = EditorialOverrideTraceLedger.fromJSON(state.overrideTraces);
  const orderedEras = [...state.eras].sort((a, b) => a.eraId.localeCompare(b.eraId));
  const driftReports: StyleDriftReport[] = orderedEras
    .slice(1)
    .map((era, idx) =>
      calculateStyleDrift(orderedEras[idx]!, era, {
        calculatedAt: state.lastExtractedAt ?? '1970-01-01T00:00:00.000Z',
      }),
    );

  return {
    stateVersion: state.stateVersion,
    activeEraId,
    availableEraIds,
    eraSnapshots: buildEraSnapshotsMap({
      availableEraIds,
      eras: state.eras,
      allArchetypes,
      allRules,
      referenceSets: state.referenceSets,
    }),
    referenceSets: state.referenceSets,
    eras: state.eras,
    driftReports,
    archetypes: filterByDesignEraStrict(activeEraId, allArchetypes),
    rules: filterByDesignEraStrict(activeEraId, allRules),
    overrideTraces: ledger.getAll(),
    chainVerification: ledger.verifyChain(),
    lastExtractedAt: state.lastExtractedAt,
    calibratedNativeMeasurement: false,
    confidenceAvailability: 'uncalibrated',
    offlineProvenanceVerified: isVerifiedRealProvenance(),
  };
}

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
  const eraContext = buildEraPlanningBundleContext({
    projectId: params.projectId,
    publicationName: params.publicationName,
    targetDesignEraId: targetEraId,
    allArchetypes: store.getAllArchetypes(),
    allRules: store.getAllRules(),
    eras: params.state.eras,
    idmlReports: params.idmlReports,
    lastExtractedAt: params.state.lastExtractedAt,
  });
  if (!eraContext.bundle) return null;

  const roleStyleMappings = deriveEraRoleStyleMappings({
    sourceCorpusHashes: eraContext.bundle.sourceCorpusHashes,
    eraArchetypes: eraContext.eraArchetypes,
    idmlReports: params.idmlReports,
    explicitRoleStyleMappings: params.roleStyleMappings,
  });
  if (roleStyleMappings.length === 0) return eraContext.bundle;

  const rebuilt = buildDesignDnaConstraintBundle({
    bundleId: eraContext.bundle.bundleId,
    designEraId: eraContext.bundle.designEraId,
    publicationName: eraContext.bundle.publicationName,
    corpusOrigin: eraContext.bundle.corpusOrigin,
    calibrationStatus: eraContext.bundle.calibrationStatus,
    targetUsage: 'local-analysis',
    archetypes: eraContext.eraArchetypes,
    rules: eraContext.eraRules,
    roleStyleMappings,
    sourceCorpusHashes: eraContext.bundle.sourceCorpusHashes,
    createdAt: eraContext.bundle.createdAt,
  });
  const validated = validateDesignDnaConstraintBundle(rebuilt);
  if (!validated.valid) {
    throw new Error(`DESIGN_DNA_BUNDLE_INVALID: ${validated.errors.join(' | ')}`);
  }
  return validated.bundle;
}

export interface ProjectDesignDnaPlanningContext {
  targetDesignEraId: string;
  bundle: DesignDnaConstraintBundle | null;
  designDnaBundleSha256: string | null;
  designDnaProvider: DesignDnaProvider;
  roleStyleMappings: DesignDnaRoleStyleMapping[];
  eraArchetypes: ProvenanceRichLayoutArchetype[];
  eraRules: SynthesizedDesignRule[];
  allArchetypes: ProvenanceRichLayoutArchetype[];
}

function extractAllArtifactsFromStateOrSummary(
  source: PersistedProjectDesignDnaState | ProjectDesignDnaSummary,
): {
  allArchetypes: ProvenanceRichLayoutArchetype[];
  allRules: SynthesizedDesignRule[];
} {
  if ('library' in source) {
    const store = ArchetypeLibraryStore.fromJSON(source.library);
    return { allArchetypes: store.getAllArchetypes(), allRules: store.getAllRules() };
  }
  const snapshots = Object.values(source.eraSnapshots ?? {});
  if (snapshots.length > 0) {
    const archMap = new Map<string, ProvenanceRichLayoutArchetype>();
    const ruleMap = new Map<string, SynthesizedDesignRule>();
    for (const snap of snapshots) {
      for (const a of snap.archetypes) archMap.set(a.archetypeId, a);
      for (const r of snap.rules) ruleMap.set(r.ruleId, r);
    }
    return { allArchetypes: [...archMap.values()], allRules: [...ruleMap.values()] };
  }
  return { allArchetypes: [...source.archetypes], allRules: [...source.rules] };
}

export interface CreateProjectDesignDnaPlanningContextParams {
  projectId: string;
  publicationName: string;
  state?: PersistedProjectDesignDnaState | ProjectDesignDnaSummary;
  targetDesignEraId?: string;
  idmlReports?: readonly IdmlInspectionReport[];
}

export function createProjectDesignDnaPlanningContext(
  bundle: DesignDnaConstraintBundle | null | undefined,
): BundleDesignDnaPlanningContext | null;
export function createProjectDesignDnaPlanningContext(
  params: CreateProjectDesignDnaPlanningContextParams,
): ProjectDesignDnaPlanningContext;
export function createProjectDesignDnaPlanningContext(
  input: CreateProjectDesignDnaPlanningContextParams | DesignDnaConstraintBundle | null | undefined,
): ProjectDesignDnaPlanningContext | BundleDesignDnaPlanningContext | null {
  if (input == null) {
    return null;
  }
  if ('bundleId' in input) {
    return createBundleDesignDnaPlanningContext(input);
  }
  const params = input;
  const targetEraId = params.targetDesignEraId?.trim() || params.state?.activeEraId || DEFAULT_DESIGN_ERA_ID;
  if (!params.state) {
    return {
      targetDesignEraId: targetEraId,
      bundle: null,
      designDnaBundleSha256: null,
      designDnaProvider: new OfflineFallbackDesignDnaProvider(),
      roleStyleMappings: [],
      eraArchetypes: [],
      eraRules: [],
      allArchetypes: [],
    };
  }
  const { allArchetypes, allRules } = extractAllArtifactsFromStateOrSummary(params.state);
  const eraContext = buildEraPlanningBundleContext({
    projectId: params.projectId,
    publicationName: params.publicationName,
    targetDesignEraId: targetEraId,
    allArchetypes,
    allRules,
    eras: params.state.eras,
    idmlReports: params.idmlReports,
    lastExtractedAt: params.state.lastExtractedAt,
  });
  const hasAdmissibleEraArchetypes = eraContext.eraArchetypes.some(
    (arch) =>
      arch.status === 'approved' &&
      arch.provenance.reviewLifecycleStatus === 'approved' &&
      arch.provenance.measurementConfidence != null,
  );
  return {
    targetDesignEraId: eraContext.targetDesignEraId,
    bundle: eraContext.bundle,
    designDnaBundleSha256: eraContext.designDnaBundleSha256,
    designDnaProvider:
      eraContext.planningLibrary && hasAdmissibleEraArchetypes
        ? new LiveDesignDnaAdapter(eraContext.planningLibrary)
        : new OfflineFallbackDesignDnaProvider(),
    roleStyleMappings: eraContext.roleStyleMappings,
    eraArchetypes: eraContext.eraArchetypes,
    eraRules: eraContext.eraRules,
    allArchetypes,
  };
}

function publicationEraSummary(eraId: string, era?: DesignEra) {
  if (!era) return {
    eraId, label: eraId, startIssueNumber: null, endIssueNumber: null,
    trimWidthMm: null, trimHeightMm: null, defaultColumns: null,
  };
  const { baselineGeometry: geometry } = era;
  return {
    eraId,
    label: era.label,
    startIssueNumber: era.startIssueNumber,
    endIssueNumber: era.endIssueNumber,
    trimWidthMm: geometry.trimWidthMm,
    trimHeightMm: geometry.trimHeightMm,
    defaultColumns: geometry.defaultColumns,
  };
}

export function buildProjectPublicationProfile(params: {
  projectId: string;
  publicationId: string;
  publicationName: string;
  state: PersistedProjectDesignDnaState | ProjectDesignDnaSummary;
  eraId?: string;
}): PublicationProfile {
  const targetEraId = params.eraId?.trim() || params.state.activeEraId;
  const library = 'library' in params.state ? params.state.library : params.state;
  const eraArchetypes = filterByDesignEraStrict(targetEraId, library.archetypes);
  const eraRules = filterByDesignEraStrict(targetEraId, library.rules);
  const eraMeta = params.state.eras.find((e) => e.eraId === targetEraId);
  const observed = observedEraSources(library, targetEraId);
  const refHashes = declaredEraSources(params.state, targetEraId) ?? observed;
  if (!refHashes.length || observed.some(hash => !refHashes.includes(hash))) {
    throw new Error('PROFILE_REFERENCE_CHANGED');
  }

  return buildPublicationProfile({
    profileId: `pubprof-${params.projectId}-${targetEraId}`,
    version: params.state.stateVersion,
    publicationId: params.publicationId,
    publicationName: params.publicationName,
    era: publicationEraSummary(targetEraId, eraMeta),
    sourceDigests: refHashes.map((sha256) => ({ sha256, role: 'interior' as const })),
    layoutArchetypes: eraArchetypes,
    typographyRules: eraRules,
    exceptions: params.state.overrideTraces.filter(t => t.targetDesignEraId === targetEraId).map(t => ({
      exceptionId: t.auditSha256,
      scope: 'archetype',
      condition: 'recommendation-' + crypto.createHash('sha256').update(JSON.stringify(t.originalRecommendation)).digest('hex'),
      action: t.overrideKind,
      // Keep private reasoning in the local ledger. The trace digest binds
      // this exception to the original reason without exporting prose.
      rationale: 'Local editorial override recorded in the source ledger',
      approvedByEditor: false,
    })),
    updatedAt: params.state.lastExtractedAt ?? new Date().toISOString(),
  });
}

export function exportProjectPublicationProfile(params: {
  projectId: string;
  publicationId: string;
  publicationName: string;
  state: PersistedProjectDesignDnaState;
  eraId?: string;
}): PortablePublicationProfileBundle {
  return exportPortablePublicationProfileBundle(buildProjectPublicationProfile(params));
}

export function importProjectPublicationProfile(
  rawBundle: unknown,
  options?: Parameters<typeof importPortablePublicationProfileBundle>[1],
) {
  return importPortablePublicationProfileBundle(rawBundle, options);
}

function buildOverrideRetrievalRequest(params: {
  requestId: string;
  targetDesignEraId: string;
  selectedArchetype: ProvenanceRichLayoutArchetype;
  article?: StructuredArticle;
}): ArchetypeRetrievalRequest {
  const { requestId, targetDesignEraId, selectedArchetype, article } = params;
  const wordCount = article?.lossAccounting.totalWordsExtracted ?? 600;
  return {
    schemaVersion: SCHEMA_VERSION,
    requestId,
    targetDesignEraId,
    editorialContentRole: selectedArchetype.contentRole,
    manuscriptMetrics: {
      wordCount,
      characterCount: wordCount * 6,
      paragraphCount: article?.segments.length ?? 6,
      imageCount: article?.lossAccounting.embeddedMediaCount ?? 0,
      tableCount: article?.lossAccounting.tablesDetected ?? 0,
      footnoteCount: article?.lossAccounting.footnotesDetected ?? 0,
      hasSubtitle: Boolean(article?.segments.some((segment) => segment.role === 'subtitle')),
      hasByline: Boolean(article?.segments.some((segment) => segment.role === 'byline')),
      pullquoteCount: article?.segments.filter((segment) => segment.role === 'pullQuote').length ?? 0,
    },
    editorialPreferences: {
      targetPageBudget: selectedArchetype.pageCount,
      allowPageBudgetFlexibility: true,
      minimumConfidenceThreshold: 0,
    },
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
    throw new Error(`DESIGN_DNA_ARCHETYPE_NOT_FOUND: "${params.selectedArchetypeId}" arketipi proje kütüphanesinde bulunamadı.`);
  }
  assertNoCrossEraContamination(params.targetDesignEraId, selectedArchetype);
  if (params.selectedDesignEraId !== params.targetDesignEraId) {
    throw new Error(`CROSS_ERA_CONTAMINATION_PREVENTED: Override dönemi ("${params.selectedDesignEraId}") hedef dönemle ("${params.targetDesignEraId}") eşleşmiyor.`);
  }
  if (selectedArchetype.status !== 'approved' || selectedArchetype.provenance.reviewLifecycleStatus !== 'approved') {
    throw new Error(`OVERRIDE_REQUIRES_APPROVED_ARCHETYPE: "${params.selectedArchetypeId}" arketipi henüz onaylanmadı (durum: ${selectedArchetype.status}).`);
  }

  const sameEraApproved = filterByDesignEraStrict(params.targetDesignEraId, store.getAllArchetypes())
    .filter((c) => c.status === 'approved' && c.provenance.reviewLifecycleStatus === 'approved');

  const requestId = `req-override-${params.article?.articleId ?? 'project'}-${crypto.randomUUID().slice(0, 8)}`;
  const retrievalRequest = buildOverrideRetrievalRequest({
    requestId,
    targetDesignEraId: params.targetDesignEraId,
    selectedArchetype,
    article: params.article,
  });

  let retrievalResult: ArchetypeRetrievalResult = rankArchetypesForContent(retrievalRequest, store);
  if (retrievalResult.status !== 'matched') {
    const scored = sameEraApproved
      .map((candidate) => scoreCandidateArchetype(candidate, retrievalRequest, 1))
      .sort((a, b) => b.overallScore - a.overallScore || a.archetypeId.localeCompare(b.archetypeId))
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

  const nextState = PersistedProjectDesignDnaStateSchema.parse({
    ...params.state,
    stateVersion: params.state.stateVersion + 1,
    overrideTraces: ledger.getAll(),
  });
  return { state: nextState, trace, chainVerification };
}
