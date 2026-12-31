import crypto from 'node:crypto';
import {
  DesignProfile,
  IdmlInspectionReport,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
} from '../../../packages/contracts/src/index.ts';
import {
  ArchetypeLibraryStore,
  EditorialOverrideTrace,
  type DesignDnaConstraintBundle,
} from '../../../packages/design-dna/src/index.ts';
import {
  PersistedProjectDesignDnaState,
  PersistedProjectDesignDnaStateSchema,
  ProjectDesignDnaSummary,
  appendProjectEditorialOverride,
  assertDesignDnaStateVersion,
  buildProjectDesignDnaConstraintBundle,
  buildProjectDesignDnaSummary,
  extractProjectDesignDna,
  syncDesignProfileFromLibrary,
} from '../design-dna-state.ts';

export interface DesignStateReadView {
  readonly projects: ReadonlyMap<string, ProjectRecord>;
  readonly files: ReadonlyMap<string, UploadedFileRecord>;
  readonly fileBuffers: ReadonlyMap<string, Buffer>;
  readonly idmlReports: ReadonlyMap<string, IdmlInspectionReport>;
  readonly articles: ReadonlyMap<string, StructuredArticle>;
  readonly designProfiles: ReadonlyMap<string, DesignProfile>;
  readonly designDnaStates: ReadonlyMap<string, PersistedProjectDesignDnaState>;
}

export interface DesignDnaExtractionOptions {
  eraId?: string;
  eraLabel?: string;
  selectedReferences?: { fileId: string; sourceSha256: string }[];
  expectedStateVersion?: number;
}

export interface DesignDnaReviewInput {
  decision: 'approved' | 'rejected';
  actorId: string;
  reason: string;
  expectedEraId?: string;
  expectedStateVersion: number;
}

export interface DesignDnaOverrideInput {
  articleId?: string;
  targetDesignEraId: string;
  selectedDesignEraId: string;
  selectedArchetypeId: string;
  actorId: string;
  reason: string;
  overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
  expectedStateVersion: number;
}

interface ReferenceSelectionRef {
  fileId: string;
  sourceSha256: string;
}

interface ReferenceSelectionContext {
  view: DesignStateReadView;
  projectId: string;
  requestedEra: string | undefined;
  selection: readonly ReferenceSelectionRef[];
  expectedStateVersion: number | undefined;
}

interface LibraryReviewPayload {
  decision: 'approved' | 'rejected';
  actorId: string;
  reason: string;
  expectedEraId: string;
}

const REVIEW_READONLY_ERRORS = {
  rule: 'ORNEK_PROJE_SALT_OKUNUR: Örnek proje kuralları değiştirilemez.',
  archetype: 'ORNEK_PROJE_SALT_OKUNUR: Örnek proje arketipleri değiştirilemez.',
} as const;

export function getProjectDesignDnaSummaryView(
  view: Pick<DesignStateReadView, 'projects' | 'designDnaStates'>,
  projectId: string,
  eraId?: string,
): ProjectDesignDnaSummary | null {
  if (!view.projects.has(projectId)) return null;
  const state = view.designDnaStates.get(projectId);
  if (!state) return null;
  return buildProjectDesignDnaSummary(state, eraId);
}

function collectKnownEraIds(state: PersistedProjectDesignDnaState): Set<string> {
  const library = ArchetypeLibraryStore.fromJSON(state.library);
  return new Set([
    state.activeEraId,
    ...(state.referenceSets ?? []).map((set) => set.eraId),
    ...state.eras.map((era) => era.eraId),
    ...library.getAllArchetypes().map((archetype) => archetype.designEraId),
    ...library.getAllRules().map((rule) => rule.designEraId),
  ]);
}

function buildUnextractedEraProjection(
  existingProfile: DesignProfile | null,
  eraId: string | undefined,
): {
  eraFound: boolean;
  designDna: ProjectDesignDnaSummary | null;
  designProfile: DesignProfile | null;
} {
  return {
    eraFound: eraId === undefined,
    designDna: null,
    designProfile: eraId ? null : existingProfile,
  };
}

/** Returns an era projection from one captured Design DNA state. */
export function getProjectDesignDnaProjectionView(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  projectId: string,
  eraId?: string,
): {
  eraFound: boolean;
  designDna: ProjectDesignDnaSummary | null;
  designProfile: DesignProfile | null;
} | null {
  if (!view.projects.has(projectId)) return null;
  const state = view.designDnaStates.get(projectId);
  const existingProfile = view.designProfiles.get(projectId) ?? null;
  if (!state) return buildUnextractedEraProjection(existingProfile, eraId);
  if (eraId !== undefined && !collectKnownEraIds(state).has(eraId)) {
    return { eraFound: false, designDna: null, designProfile: null };
  }
  const designProfile = existingProfile
    ? syncDesignProfileFromLibrary({ existingProfile, state, eraId })
    : null;
  return {
    eraFound: true,
    designDna: buildProjectDesignDnaSummary(state, eraId),
    designProfile,
  };
}

/** Strictly read-only: projects an era-scoped DesignProfile without mutating state.activeEraId or persisted profile. */
export function getProjectDesignProfileForEraView(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  projectId: string,
  eraId?: string,
): DesignProfile | null {
  if (!view.projects.has(projectId)) return null;
  const existingProfile = view.designProfiles.get(projectId);
  const state = view.designDnaStates.get(projectId);
  if (!existingProfile || !state) return null;
  return syncDesignProfileFromLibrary({
    existingProfile,
    state,
    eraId,
  });
}

/** Strictly read-only: builds and validates a DesignDnaConstraintBundle without mutating state. */
export function buildProjectDesignDnaBundleView(
  view: Pick<DesignStateReadView, 'projects' | 'files' | 'idmlReports' | 'designDnaStates'>,
  projectId: string,
  eraId?: string,
): DesignDnaConstraintBundle | null {
  const project = view.projects.get(projectId);
  if (!project || project.isSampleData) return null;
  const state = view.designDnaStates.get(projectId);
  if (!state) return null;
  const fileIds = new Set(
    Array.from(view.files.values())
      .filter((file) => file.projectId === projectId && file.kind === 'idml')
      .map((file) => file.fileId),
  );
  const idmlReports = Array.from(view.idmlReports.values()).filter((report) =>
    fileIds.has(report.fileId),
  );
  return buildProjectDesignDnaConstraintBundle({
    projectId,
    publicationName: project.publicationTitle,
    state,
    eraId,
    idmlReports,
  });
}

function isValidReferenceFile(
  file: UploadedFileRecord | undefined,
  expected: { projectId: string; sourceSha256: string },
): boolean {
  if (!file || file.isSampleData) return false;
  if (file.projectId !== expected.projectId || file.kind !== 'idml') return false;
  return file.status === 'parsed' && file.sha256 === expected.sourceSha256;
}

function isValidReferenceReport(
  report: IdmlInspectionReport | undefined,
  ref: ReferenceSelectionRef,
): boolean {
  if (!report || report.isSampleData) return false;
  if (report.status !== 'parsed' || report.fileId !== ref.fileId) return false;
  return report.sha256 === ref.sourceSha256;
}

function hasMatchingSourceBuffer(bytes: Buffer | undefined, ref: ReferenceSelectionRef): boolean {
  if (!bytes) return false;
  return crypto.createHash('sha256').update(bytes).digest('hex') === ref.sourceSha256;
}

function assertReferenceSourceMatches(context: {
  view: DesignStateReadView;
  projectId: string;
  ref: ReferenceSelectionRef;
}): void {
  const { view, projectId, ref } = context;
  if (!isValidReferenceFile(view.files.get(ref.fileId), { projectId, sourceSha256: ref.sourceSha256 })) {
    throw new Error('REFERENCE_SOURCE_CHANGED');
  }
  if (!isValidReferenceReport(view.idmlReports.get(ref.fileId), ref)) {
    throw new Error('REFERENCE_SOURCE_CHANGED');
  }
  if (!hasMatchingSourceBuffer(view.fileBuffers.get(ref.fileId), ref)) {
    throw new Error('REFERENCE_SOURCE_CHANGED');
  }
}

function isValidReferenceRange(selection: readonly ReferenceSelectionRef[]): boolean {
  return selection.length >= 2 && selection.length <= 6;
}

function hasUniqueReferenceHashes(selection: readonly ReferenceSelectionRef[]): boolean {
  return new Set(selection.map((item) => item.sourceSha256)).size === selection.length;
}

function hasValidReferenceEraState(context: ReferenceSelectionContext): boolean {
  const { view, projectId, requestedEra, expectedStateVersion } = context;
  if (!requestedEra || !requestedEra.startsWith('fwref-')) return false;
  const existingState = view.designDnaStates.get(projectId);
  const currentVersion = existingState ? existingState.stateVersion : 0;
  if (expectedStateVersion !== currentVersion) return false;
  const projection = getProjectDesignDnaProjectionView(view, projectId, requestedEra);
  return !(projection && projection.eraFound);
}

function assertValidReferenceSelection(context: ReferenceSelectionContext): void {
  if (!hasValidReferenceEraState(context)) throw new Error('REFERENCE_SELECTION_CHANGED');
  if (!isValidReferenceRange(context.selection) || !hasUniqueReferenceHashes(context.selection)) {
    throw new Error('REFERENCE_SELECTION_CHANGED');
  }
  for (const ref of context.selection) {
    assertReferenceSourceMatches({ view: context.view, projectId: context.projectId, ref });
  }
}

function validateReferenceExtractionRequest(request: {
  view: DesignStateReadView;
  projectId: string;
  requestedEra: string | undefined;
  options: DesignDnaExtractionOptions;
}): void {
  const { view, projectId, requestedEra, options } = request;
  const selection = options.selectedReferences;
  if (!selection) {
    if (requestedEra?.startsWith('fwref-')) {
      throw new Error('SELECTED_REFERENCE_ERA_IMMUTABLE');
    }
    return;
  }
  assertValidReferenceSelection({
    view,
    projectId,
    requestedEra,
    selection,
    expectedStateVersion: options.expectedStateVersion,
  });
}

function collectProjectIdmlReports(request: {
  view: DesignStateReadView;
  projectId: string;
  selection: readonly ReferenceSelectionRef[] | undefined;
}): IdmlInspectionReport[] {
  const { view, projectId, selection } = request;
  const selectedIds = selection ? new Set(selection.map((ref) => ref.fileId)) : null;
  const projectFileIds = new Set(
    Array.from(view.files.values())
      .filter(
        (file) =>
          file.projectId === projectId &&
          file.kind === 'idml' &&
          (!selectedIds || selectedIds.has(file.fileId)),
      )
      .map((file) => file.fileId),
  );
  return Array.from(view.idmlReports.values()).filter((report) => projectFileIds.has(report.fileId));
}

function appendReferenceSetMetadata(request: {
  state: PersistedProjectDesignDnaState;
  projectId: string;
  requestedEra: string;
  selection: readonly ReferenceSelectionRef[];
  eraLabel: string | undefined;
}): void {
  const { state, projectId, requestedEra, selection, eraLabel } = request;
  const hashes = selection.map((ref) => ref.sourceSha256).sort();
  const identity = crypto.createHash('sha256').update(JSON.stringify([projectId, hashes])).digest('hex');
  if (requestedEra !== 'fwref-' + identity.slice(0, 24)) {
    throw new Error('REFERENCE_IDENTITY_CHANGED');
  }
  state.referenceSets = [
    ...(state.referenceSets ?? []),
    {
      eraId: requestedEra,
      label: eraLabel?.trim() || requestedEra,
      hashes,
    },
  ];
  PersistedProjectDesignDnaStateSchema.parse(state);
}

function resolveMutableExtractionTarget(request: {
  view: DesignStateReadView;
  projectId: string;
}): { project: ProjectRecord; existingProfile: DesignProfile } {
  const { view, projectId } = request;
  const project = view.projects.get(projectId);
  if (!project) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
  }
  if (project.isSampleData) {
    throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde Tasarım DNA çıkarımı çalıştırılamaz.');
  }
  const existingProfile = view.designProfiles.get(projectId);
  if (!existingProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}"`);
  }
  return { project, existingProfile };
}

function resolveRequestedExtractionEra(request: {
  view: DesignStateReadView;
  projectId: string;
  options: DesignDnaExtractionOptions;
}): string | undefined {
  const trimmedEra = request.options.eraId?.trim();
  if (trimmedEra) return trimmedEra;
  return request.view.designDnaStates.get(request.projectId)?.activeEraId;
}

export function prepareDesignDnaExtraction(
  view: DesignStateReadView,
  projectId: string,
  options?: DesignDnaExtractionOptions,
): { state: PersistedProjectDesignDnaState; designProfile: DesignProfile } {
  const extractionOptions = options ?? {};
  const { project, existingProfile } = resolveMutableExtractionTarget({ view, projectId });
  const requestedEra = resolveRequestedExtractionEra({ view, projectId, options: extractionOptions });
  validateReferenceExtractionRequest({ view, projectId, requestedEra, options: extractionOptions });

  const selection = extractionOptions.selectedReferences;
  const reports = collectProjectIdmlReports({ view, projectId, selection });
  const { state, designProfile } = extractProjectDesignDna({
    projectId,
    publicationName: project.publicationTitle,
    reports,
    existingProfile,
    existingState: view.designDnaStates.get(projectId),
    eraId: extractionOptions.eraId,
    eraLabel: extractionOptions.eraLabel,
  });

  if (selection && requestedEra) {
    appendReferenceSetMetadata({
      state,
      projectId,
      requestedEra,
      selection,
      eraLabel: extractionOptions.eraLabel,
    });
  }

  return { state, designProfile };
}

function loadMutableDesignDnaForReview(request: {
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>;
  projectId: string;
  sampleReadOnlyError: string;
  expectedStateVersion: number;
}): { state: PersistedProjectDesignDnaState; existingProfile: DesignProfile } {
  const { view, projectId, sampleReadOnlyError, expectedStateVersion } = request;
  const project = view.projects.get(projectId);
  if (!project) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
  }
  if (project.isSampleData) {
    throw new Error(sampleReadOnlyError);
  }
  const state = view.designDnaStates.get(projectId);
  const existingProfile = view.designProfiles.get(projectId);
  if (!state || !existingProfile) {
    throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
  }
  assertDesignDnaStateVersion(state, expectedStateVersion);
  return { state, existingProfile };
}

export function buildDesignDnaReviewResponse(
  nextState: PersistedProjectDesignDnaState,
  nextProfile: DesignProfile,
  expectedEraId?: string,
): { designProfile: DesignProfile; designDna: ProjectDesignDnaSummary } {
  const responseEraId = expectedEraId?.trim() || nextState.activeEraId;
  const responseProfile =
    responseEraId !== nextState.activeEraId
      ? syncDesignProfileFromLibrary({
          existingProfile: nextProfile,
          state: nextState,
          eraId: responseEraId,
        })
      : nextProfile;
  return {
    designProfile: responseProfile,
    designDna: buildProjectDesignDnaSummary(nextState, responseEraId),
  };
}

function applyDesignDnaLibraryReview<T>(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  params: {
    projectId: string;
    kind: keyof typeof REVIEW_READONLY_ERRORS;
    input: DesignDnaReviewInput;
    applyReview: (store: ArchetypeLibraryStore, reviewInput: LibraryReviewPayload) => T;
  },
): { updated: T; nextState: PersistedProjectDesignDnaState; nextProfile: DesignProfile } {
  const { state, existingProfile } = loadMutableDesignDnaForReview({
    view,
    projectId: params.projectId,
    sampleReadOnlyError: REVIEW_READONLY_ERRORS[params.kind],
    expectedStateVersion: params.input.expectedStateVersion,
  });
  const store = ArchetypeLibraryStore.fromJSON(state.library);
  const updated = params.applyReview(store, {
    decision: params.input.decision,
    actorId: params.input.actorId,
    reason: params.input.reason,
    expectedEraId: params.input.expectedEraId ?? state.activeEraId,
  });
  const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
    ...state,
    stateVersion: state.stateVersion + 1,
    library: store.toJSON(),
  });
  const nextProfile = syncDesignProfileFromLibrary({ existingProfile, state: nextState });
  return { updated, nextState, nextProfile };
}

export function prepareDesignDnaRuleReview(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  projectId: string,
  ruleId: string,
  input: DesignDnaReviewInput,
) {
  const { updated: updatedRule, nextState, nextProfile } = applyDesignDnaLibraryReview(view, {
    projectId, kind: 'rule', input, applyReview: (store, reviewInput) => store.reviewRule(ruleId, reviewInput),
  });
  return { updatedRule, nextState, nextProfile };
}

export function prepareDesignDnaArchetypeReview(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  projectId: string,
  archetypeId: string,
  input: DesignDnaReviewInput,
) {
  const { updated: updatedArchetype, nextState, nextProfile } = applyDesignDnaLibraryReview(view, {
    projectId, kind: 'archetype', input, applyReview: (store, reviewInput) => store.reviewArchetype(archetypeId, reviewInput),
  });
  return { updatedArchetype, nextState, nextProfile };
}

function resolveOverrideArticle(request: {
  view: Pick<DesignStateReadView, 'files' | 'articles'>;
  projectId: string;
  articleId: string | undefined;
}): StructuredArticle | undefined {
  const { view, projectId, articleId } = request;
  if (!articleId) return undefined;
  const candidate = view.articles.get(articleId);
  const sourceFile = candidate ? view.files.get(candidate.sourceFileId) : undefined;
  if (!candidate || sourceFile?.projectId !== projectId) {
    throw new Error(`MAKALE_BULUNAMADI: "${articleId}" bu projede bulunamadı.`);
  }
  return candidate;
}

export function prepareDesignDnaOverride(
  view: Pick<DesignStateReadView, 'projects' | 'files' | 'articles' | 'designDnaStates'>,
  projectId: string,
  input: DesignDnaOverrideInput,
): {
  nextState: PersistedProjectDesignDnaState;
  trace: EditorialOverrideTrace;
  chainVerification: { valid: true; count: number } | { valid: false; error: string };
} {
  const project = view.projects.get(projectId);
  if (!project) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
  }
  if (project.isSampleData) {
    throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde editoryal değişiklik kaydedilemez.');
  }
  const state = view.designDnaStates.get(projectId);
  if (!state) {
    throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
  }
  assertDesignDnaStateVersion(state, input.expectedStateVersion);
  const article = resolveOverrideArticle({ view, projectId, articleId: input.articleId });

  const { state: nextState, trace, chainVerification } = appendProjectEditorialOverride({
    state,
    expectedStateVersion: input.expectedStateVersion,
    article,
    targetDesignEraId: input.targetDesignEraId,
    selectedDesignEraId: input.selectedDesignEraId,
    selectedArchetypeId: input.selectedArchetypeId,
    actorId: input.actorId,
    reason: input.reason,
    overrideKind: input.overrideKind,
  });

  return { nextState, trace, chainVerification };
}
