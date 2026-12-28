import {
  IssueCompositionRoleStyleMappingSchema,
  collapseStyleName,
  normalizeStyleName,
  type ContentSegmentRole,
  type IdmlInspectionReport,
  type IdmlStyleRecord,
  type ProvenanceRichLayoutArchetype,
} from '../../packages/contracts/src/index.ts';
import {
  toOfflinePlanningArchetype,
  toOfflinePlanningLibrary,
  type DesignDnaConstraintBundle,
  type DesignDnaRoleStyleMapping,
} from '../../packages/design-dna/src/index.ts';
import {
  LiveDesignDnaAdapter,
  OfflineFallbackDesignDnaProvider,
  type DesignDnaArchetypeLike,
  type DesignDnaLibraryLike,
  type DesignDnaProvider,
} from '../../packages/issue-planner/src/design-dna-adapter.ts';

export type ProjectDesignDnaMode = 'live-bundle' | 'offline-fallback';

export interface ProjectDesignDnaPlannerContext {
  mode: ProjectDesignDnaMode;
  targetDesignEraId: string | null;
  bundle: DesignDnaConstraintBundle | null;
  designDnaBundleSha256: string | null;
  designDnaProvider: DesignDnaProvider;
  requestedEraNotFound: boolean;
}

export interface ProjectDesignDnaRepositoryLike {
  buildProjectDesignDnaBundle(projectId: string, eraId?: string): DesignDnaConstraintBundle | null;
  getDesignDnaProjection(
    projectId: string,
    eraId?: string
  ): {
    eraFound: boolean;
    designDna: {
      activeEraId: string;
      availableEraIds?: string[];
      archetypes: ProvenanceRichLayoutArchetype[];
    } | null;
  } | null;
}

function classifyParagraphStyleRole(style: {
  name: string;
  pointSize?: number | null;
}): ContentSegmentRole | null {
  const name = normalizeStyleName(style.name);
  const collapsed = collapseStyleName(style.name);
  const size =
    typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0
      ? style.pointSize
      : null;

  if (
    /(?:resim ?alti|alt ?yazi|fotograf ?alti|caption|cutline)/.test(name) ||
    /(?:resimalti|altyazi|fotografalti|caption|cutline)/.test(collapsed)
  ) {
    return 'caption';
  }
  if (/(?:dipnot|footnote)/.test(name)) {
    return 'footnote';
  }
  if (/(?:sonnot|endnote)/.test(name)) {
    return 'endnote';
  }
  if (/(?:alinti|quote|pullquote)/.test(collapsed)) {
    return 'pullQuote';
  }
  if (/(?:yazar|imza|byline|author)/.test(name)) {
    return 'byline';
  }
  if (/(?:altbaslik|subtitle|subhead|deck|dek)/.test(collapsed) || /\bspot\b/.test(name)) {
    return 'subtitle';
  }
  if (/(?:giris|acilis|lead|opening)/.test(collapsed)) {
    return 'lead';
  }
  if (/(?:arabaslik|heading)/.test(collapsed) || /\b(?:ara|h[2-6])\b/.test(name)) {
    return 'heading';
  }
  if (/(?:baslik|headline|title)/.test(collapsed) || /\bhead\b/.test(name)) {
    return 'headline';
  }
  if (/(?:govde|metin|body|normal|paragraf|text)/.test(name)) {
    return 'body';
  }
  if (size !== null && size >= 20) {
    return 'headline';
  }
  if (size !== null && size >= 12 && size < 20) {
    return 'subtitle';
  }
  if (size !== null && size < 8.5) {
    return 'caption';
  }
  return null;
}

function sortRoleStyleMappings(
  mappings: readonly DesignDnaRoleStyleMapping[]
): DesignDnaRoleStyleMapping[] {
  return [...mappings].sort(
    (a, b) =>
      a.role.localeCompare(b.role) ||
      (a.sourceStyleName ?? '').localeCompare(b.sourceStyleName ?? '') ||
      (a.paragraphStyleId ?? '').localeCompare(b.paragraphStyleId ?? '') ||
      (a.characterStyleId ?? '').localeCompare(b.characterStyleId ?? '')
  );
}

/**
 * Deterministically derives and validates roleStyleMappings for an era-scoped
 * DesignDnaConstraintBundle from explicit mappings, era-scoped IDML reports, or
 * era archetype applied paragraph styles. Never mixes styles from outside
 * `sourceCorpusHashes`.
 */
export function deriveProjectRoleStyleMappings(params: {
  sourceCorpusHashes: readonly string[];
  eraArchetypes: readonly ProvenanceRichLayoutArchetype[];
  idmlReports?: ReadonlyArray<IdmlInspectionReport>;
  explicitRoleStyleMappings?: ReadonlyArray<DesignDnaRoleStyleMapping>;
}): DesignDnaRoleStyleMapping[] {
  if (params.explicitRoleStyleMappings && params.explicitRoleStyleMappings.length > 0) {
    const validated = params.explicitRoleStyleMappings.map((item) =>
      IssueCompositionRoleStyleMappingSchema.parse(item)
    );
    const deduped = new Map<string, DesignDnaRoleStyleMapping>();
    for (const mapping of validated) {
      const key = `${mapping.role}\u0000${mapping.sourceStyleName ?? ''}`;
      if (!deduped.has(key)) {
        deduped.set(key, mapping);
      }
    }
    return sortRoleStyleMappings(Array.from(deduped.values()));
  }

  const byRole = new Map<ContentSegmentRole, DesignDnaRoleStyleMapping>();
  const hashSet = new Set(params.sourceCorpusHashes.map((hash) => hash.toLowerCase()));

  if (params.idmlReports && params.idmlReports.length > 0) {
    const matchingReports = [...params.idmlReports]
      .filter((report) => hashSet.has(report.sha256.toLowerCase()))
      .sort((a, b) => a.sha256.localeCompare(b.sha256) || a.fileId.localeCompare(b.fileId));

    for (const report of matchingReports) {
      const activeAppliedIds = new Set(
        report.stories
          .filter((story) => story.isActive && story.storyContext === 'document-active')
          .flatMap((story) => story.appliedParagraphStyles)
      );
      const paragraphStyles = report.styles
        .filter((style): style is IdmlStyleRecord => style.kind === 'paragraph')
        .sort((a, b) => {
          const aApplied = activeAppliedIds.has(a.styleId) || activeAppliedIds.has(a.name) ? 0 : 1;
          const bApplied = activeAppliedIds.has(b.styleId) || activeAppliedIds.has(b.name) ? 0 : 1;
          return aApplied - bApplied || a.styleId.localeCompare(b.styleId);
        });

      for (const style of paragraphStyles) {
        const role = classifyParagraphStyleRole(style);
        if (!role || byRole.has(role)) continue;
        const parsed = IssueCompositionRoleStyleMappingSchema.safeParse({
          role,
          paragraphStyleId: style.styleId,
        });
        if (parsed.success) {
          byRole.set(role, parsed.data);
        }
      }
    }
  } else {
    const sortedArchetypes = [...params.eraArchetypes].sort((a, b) =>
      a.archetypeId.localeCompare(b.archetypeId)
    );
    for (const arch of sortedArchetypes) {
      const styleNames = [...arch.typography.appliedParagraphStyles].sort((a, b) =>
        a.localeCompare(b)
      );
      for (const styleName of styleNames) {
        const role = classifyParagraphStyleRole({ name: styleName });
        if (!role || byRole.has(role)) continue;
        const parsed = IssueCompositionRoleStyleMappingSchema.safeParse({
          role,
          paragraphStyleId: styleName,
        });
        if (parsed.success) {
          byRole.set(role, parsed.data);
        }
      }
    }
  }

  return sortRoleStyleMappings(Array.from(byRole.values()));
}

function projectArchetypeForCompatibilityLookup(
  archetype: ProvenanceRichLayoutArchetype
): DesignDnaArchetypeLike | undefined {
  if (archetype.status === 'rejected' || archetype.provenance.reviewLifecycleStatus === 'rejected') {
    const { status: _status, ...rest } = archetype;
    return {
      ...rest,
      status: 'rejected',
      calibratedNativeMeasurement: false,
    };
  }
  const projected = toOfflinePlanningArchetype(archetype);
  if (!projected) return undefined;
  return {
    ...projected,
    calibratedNativeMeasurement: false,
  };
}

/**
 * Strictly read-only helper that resolves a project's DesignDnaConstraintBundle
 * for a requested or active era, projects it through `toOfflinePlanningLibrary`,
 * and returns a configured `LiveDesignDnaAdapter` (or `OfflineFallbackDesignDnaProvider`
 * when no Design DNA bundle exists, such as sample or unextracted projects).
 *
 * Preserves strict era isolation for candidate retrieval while retaining read-only
 * cross-era archetype lookup so `assertEraCompatibility` raises
 * `CROSS_ERA_CONTAMINATION_PREVENTED` on cross-era locked/candidate archetypes.
 */
export function resolveProjectDesignDnaPlannerContext(
  repository: ProjectDesignDnaRepositoryLike,
  projectId: string,
  requestedEraId?: string
): ProjectDesignDnaPlannerContext {
  const trimmedEraId = requestedEraId?.trim() || undefined;
  const baseProjection = repository.getDesignDnaProjection(projectId);
  if (!baseProjection || !baseProjection.designDna) {
    return {
      mode: 'offline-fallback',
      targetDesignEraId: null,
      bundle: null,
      designDnaBundleSha256: null,
      designDnaProvider: new OfflineFallbackDesignDnaProvider(),
      requestedEraNotFound: false,
    };
  }

  if (trimmedEraId) {
    const requestedProjection = repository.getDesignDnaProjection(projectId, trimmedEraId);
    if (!requestedProjection || !requestedProjection.eraFound) {
      return {
        mode: 'offline-fallback',
        targetDesignEraId: trimmedEraId,
        bundle: null,
        designDnaBundleSha256: null,
        designDnaProvider: new OfflineFallbackDesignDnaProvider(),
        requestedEraNotFound: true,
      };
    }
  }

  const targetEraId = trimmedEraId ?? baseProjection.designDna.activeEraId;
  const bundle = repository.buildProjectDesignDnaBundle(projectId, targetEraId);
  if (!bundle) {
    return {
      mode: 'offline-fallback',
      targetDesignEraId: null,
      bundle: null,
      designDnaBundleSha256: null,
      designDnaProvider: new OfflineFallbackDesignDnaProvider(),
      requestedEraNotFound: false,
    };
  }

  const planningLibrary = toOfflinePlanningLibrary(bundle);
  const crossEraLookup = new Map<string, DesignDnaArchetypeLike>();
  for (const eraId of baseProjection.designDna.availableEraIds ?? []) {
    if (eraId === bundle.designEraId) continue;
    const otherProjection = repository.getDesignDnaProjection(projectId, eraId);
    for (const arch of otherProjection?.designDna?.archetypes ?? []) {
      const projected = projectArchetypeForCompatibilityLookup(arch);
      if (projected) {
        crossEraLookup.set(projected.archetypeId, projected);
      }
    }
  }

  // Also index rejected archetypes within the target era so assertEraCompatibility
  // rejects them explicitly with MISSING_OR_UNSUPPORTED_ARCHETYPE (rejected).
  for (const arch of bundle.archetypes) {
    if (arch.status === 'rejected' || arch.provenance.reviewLifecycleStatus === 'rejected') {
      const projected = projectArchetypeForCompatibilityLookup(arch);
      if (projected) {
        crossEraLookup.set(projected.archetypeId, projected);
      }
    }
  }

  const adapterLibrary: DesignDnaLibraryLike = {
    archetypes: planningLibrary.archetypes,
    getArchetype: (archetypeId: string) =>
      planningLibrary.getArchetype(archetypeId) ?? crossEraLookup.get(archetypeId),
    queryArchetypes: planningLibrary.queryArchetypes,
  };

  return {
    mode: 'live-bundle',
    targetDesignEraId: bundle.designEraId,
    bundle,
    designDnaBundleSha256: bundle.contentSha256,
    designDnaProvider: new LiveDesignDnaAdapter(adapterLibrary),
    requestedEraNotFound: false,
  };
}
