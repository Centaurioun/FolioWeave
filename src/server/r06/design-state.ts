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
  if (!state) {
    return { eraFound: eraId === undefined, designDna: null, designProfile: eraId ? null : existingProfile };
  }

  const library = ArchetypeLibraryStore.fromJSON(state.library);
  const knownEraIds = new Set([
    state.activeEraId,
    ...(state.referenceSets ?? []).map((set) => set.eraId),
    ...state.eras.map((era) => era.eraId),
    ...library.getAllArchetypes().map((archetype) => archetype.designEraId),
    ...library.getAllRules().map((rule) => rule.designEraId),
  ]);
  const eraFound = eraId === undefined || knownEraIds.has(eraId);
  if (!eraFound) return { eraFound: false, designDna: null, designProfile: null };

  return {
    eraFound: true,
    designDna: buildProjectDesignDnaSummary(state, eraId),
    designProfile: existingProfile
      ? syncDesignProfileFromLibrary({ existingProfile, state, eraId })
      : null,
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

export function prepareDesignDnaExtraction(
  view: DesignStateReadView,
  projectId: string,
  options?: DesignDnaExtractionOptions,
): { state: PersistedProjectDesignDnaState; designProfile: DesignProfile } {
  const project = view.projects.get(projectId);
  if (!project) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
  }
  if (project.isSampleData) {
    throw new Error(
      'ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde Tasarım DNA çıkarımı çalıştırılamaz.',
    );
  }
  const existingProfile = view.designProfiles.get(projectId);
  if (!existingProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}"`);
  }
  const requestedEra = options?.eraId?.trim() || view.designDnaStates.get(projectId)?.activeEraId;
  const selection = options?.selectedReferences;
  if (requestedEra?.startsWith('fwref-') && !selection) {
    throw new Error('SELECTED_REFERENCE_ERA_IMMUTABLE');
  }
  if (selection) {
    if (
      !requestedEra?.startsWith('fwref-') ||
      selection.length < 2 ||
      selection.length > 6 ||
      new Set(selection.map((s) => s.sourceSha256)).size !== selection.length ||
      options?.expectedStateVersion !== (view.designDnaStates.get(projectId)?.stateVersion ?? 0) ||
      getProjectDesignDnaProjectionView(view, projectId, requestedEra)?.eraFound
    ) {
      throw new Error('REFERENCE_SELECTION_CHANGED');
    }
    for (const ref of selection) {
      const file = view.files.get(ref.fileId);
      const report = view.idmlReports.get(ref.fileId);
      const bytes = view.fileBuffers.get(ref.fileId);
      if (
        !file ||
        file.isSampleData ||
        file.projectId !== projectId ||
        file.kind !== 'idml' ||
        file.status !== 'parsed' ||
        file.sha256 !== ref.sourceSha256 ||
        !report ||
        report.status !== 'parsed' ||
        report.isSampleData ||
        report.fileId !== ref.fileId ||
        report.sha256 !== ref.sourceSha256 ||
        !bytes ||
        crypto.createHash('sha256').update(bytes).digest('hex') !== ref.sourceSha256
      ) {
        throw new Error('REFERENCE_SOURCE_CHANGED');
      }
    }
  }

  const projectFileIds = new Set(
    Array.from(view.files.values())
      .filter(
        (file) =>
          file.projectId === projectId &&
          file.kind === 'idml' &&
          (!selection || selection.some((ref) => ref.fileId === file.fileId)),
      )
      .map((file) => file.fileId),
  );
  const reports = Array.from(view.idmlReports.values()).filter((report) =>
    projectFileIds.has(report.fileId),
  );

  const { state, designProfile } = extractProjectDesignDna({
    projectId,
    publicationName: project.publicationTitle,
    reports,
    existingProfile,
    existingState: view.designDnaStates.get(projectId),
    eraId: options?.eraId,
    eraLabel: options?.eraLabel,
  });

  if (selection && requestedEra) {
    const hashes = selection.map((ref) => ref.sourceSha256).sort();
    const identity = crypto.createHash('sha256').update(JSON.stringify([projectId, hashes])).digest('hex');
    if (requestedEra !== 'fwref-' + identity.slice(0, 24)) {
      throw new Error('REFERENCE_IDENTITY_CHANGED');
    }
    state.referenceSets = [
      ...(state.referenceSets ?? []),
      {
        eraId: requestedEra,
        label: options?.eraLabel?.trim() || requestedEra,
        hashes,
      },
    ];
    PersistedProjectDesignDnaStateSchema.parse(state);
  }

  return { state, designProfile };
}

function loadMutableDesignDnaForReview(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  projectId: string,
  sampleReadOnlyError: string,
  expectedStateVersion: number,
): { state: PersistedProjectDesignDnaState; existingProfile: DesignProfile } {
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

export function prepareDesignDnaRuleReview(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  projectId: string,
  ruleId: string,
  input: DesignDnaReviewInput,
) {
  const { state, existingProfile } = loadMutableDesignDnaForReview(
    view,
    projectId,
    'ORNEK_PROJE_SALT_OKUNUR: Örnek proje kuralları değiştirilemez.',
    input.expectedStateVersion,
  );
  const store = ArchetypeLibraryStore.fromJSON(state.library);
  const updatedRule = store.reviewRule(ruleId, {
    decision: input.decision,
    actorId: input.actorId,
    reason: input.reason,
    expectedEraId: input.expectedEraId ?? state.activeEraId,
  });
  const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
    ...state,
    stateVersion: state.stateVersion + 1,
    library: store.toJSON(),
  });
  const nextProfile = syncDesignProfileFromLibrary({
    existingProfile,
    state: nextState,
  });
  return { updatedRule, nextState, nextProfile };
}

export function prepareDesignDnaArchetypeReview(
  view: Pick<DesignStateReadView, 'projects' | 'designProfiles' | 'designDnaStates'>,
  projectId: string,
  archetypeId: string,
  input: DesignDnaReviewInput,
) {
  const { state, existingProfile } = loadMutableDesignDnaForReview(
    view,
    projectId,
    'ORNEK_PROJE_SALT_OKUNUR: Örnek proje arketipleri değiştirilemez.',
    input.expectedStateVersion,
  );
  const store = ArchetypeLibraryStore.fromJSON(state.library);
  const updatedArchetype = store.reviewArchetype(archetypeId, {
    decision: input.decision,
    actorId: input.actorId,
    reason: input.reason,
    expectedEraId: input.expectedEraId ?? state.activeEraId,
  });
  const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
    ...state,
    stateVersion: state.stateVersion + 1,
    library: store.toJSON(),
  });
  const nextProfile = syncDesignProfileFromLibrary({
    existingProfile,
    state: nextState,
  });
  return { updatedArchetype, nextState, nextProfile };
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

  let article: StructuredArticle | undefined;
  if (input.articleId) {
    const candidate = view.articles.get(input.articleId);
    const sourceFile = candidate ? view.files.get(candidate.sourceFileId) : undefined;
    if (!candidate || sourceFile?.projectId !== projectId) {
      throw new Error(`MAKALE_BULUNAMADI: "${input.articleId}" bu projede bulunamadı.`);
    }
    article = candidate;
  }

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
