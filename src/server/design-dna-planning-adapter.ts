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

interface StyleRoleRule {
  role: ContentSegmentRole;
  namePattern?: RegExp;
  collapsedPattern?: RegExp;
}

const STYLE_ROLE_RULES: readonly StyleRoleRule[] = [
  {
    role: 'caption',
    namePattern: /(?:resim ?alti|alt ?yazi|fotograf ?alti|caption|cutline)/,
    collapsedPattern: /(?:resimalti|altyazi|fotografalti|caption|cutline)/,
  },
  { role: 'footnote', namePattern: /(?:dipnot|footnote)/ },
  { role: 'endnote', namePattern: /(?:sonnot|endnote)/ },
  { role: 'pullQuote', collapsedPattern: /(?:alinti|quote|pullquote)/ },
  { role: 'byline', namePattern: /(?:yazar|imza|byline|author)/ },
  { role: 'subtitle', collapsedPattern: /(?:altbaslik|subtitle|subhead|deck|dek)/, namePattern: /\bspot\b/ },
  { role: 'lead', collapsedPattern: /(?:giris|acilis|lead|opening)/ },
  { role: 'heading', collapsedPattern: /(?:arabaslik|heading)/, namePattern: /\b(?:ara|h[2-6])\b/ },
  { role: 'headline', collapsedPattern: /(?:baslik|headline|title)/, namePattern: /\bhead\b/ },
  { role: 'body', namePattern: /(?:govde|metin|body|normal|paragraf|text)/ },
];

function matchesStyleRoleRule(rule: StyleRoleRule, name: string, collapsed: string): boolean {
  if (rule.namePattern?.test(name)) return true;
  return Boolean(rule.collapsedPattern?.test(collapsed));
}

function classifyStyleRoleByPointSize(pointSize?: number | null): ContentSegmentRole | null {
  if (typeof pointSize !== 'number') return null;
  if (!Number.isFinite(pointSize) || pointSize <= 0) return null;
  if (pointSize >= 20) return 'headline';
  if (pointSize >= 12) return 'subtitle';
  return pointSize < 8.5 ? 'caption' : null;
}

function classifyParagraphStyleRole(style: {
  name: string;
  pointSize?: number | null;
}): ContentSegmentRole | null {
  const name = normalizeStyleName(style.name);
  const collapsed = collapseStyleName(style.name);
  const matched = STYLE_ROLE_RULES.find((rule) => matchesStyleRoleRule(rule, name, collapsed));
  if (matched) return matched.role;
  return classifyStyleRoleByPointSize(style.pointSize);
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

function dedupeExplicitRoleStyleMappings(
  explicitMappings: ReadonlyArray<DesignDnaRoleStyleMapping>
): DesignDnaRoleStyleMapping[] {
  const deduped = new Map<string, DesignDnaRoleStyleMapping>();
  for (const item of explicitMappings) {
    const mapping = IssueCompositionRoleStyleMappingSchema.parse(item);
    const key = `${mapping.role}\u0000${mapping.sourceStyleName ?? ''}`;
    if (!deduped.has(key)) {
      deduped.set(key, mapping);
    }
  }
  return sortRoleStyleMappings(Array.from(deduped.values()));
}

function registerParagraphStyleMapping(
  byRole: Map<ContentSegmentRole, DesignDnaRoleStyleMapping>,
  style: { name: string; pointSize?: number | null },
  paragraphStyleId: string
): void {
  const role = classifyParagraphStyleRole(style);
  if (!role || byRole.has(role)) return;
  const parsed = IssueCompositionRoleStyleMappingSchema.safeParse({ role, paragraphStyleId });
  if (parsed.success) {
    byRole.set(role, parsed.data);
  }
}

function collectActiveAppliedStyleIds(report: IdmlInspectionReport): Set<string> {
  return new Set(
    report.stories
      .filter((story) => story.isActive && story.storyContext === 'document-active')
      .flatMap((story) => story.appliedParagraphStyles)
  );
}

function getPrioritizedParagraphStyles(report: IdmlInspectionReport): IdmlStyleRecord[] {
  const activeAppliedIds = collectActiveAppliedStyleIds(report);
  const rank = (style: IdmlStyleRecord): number =>
    activeAppliedIds.has(style.styleId) || activeAppliedIds.has(style.name) ? 0 : 1;
  return report.styles
    .filter((style): style is IdmlStyleRecord => style.kind === 'paragraph')
    .sort((a, b) => rank(a) - rank(b) || a.styleId.localeCompare(b.styleId));
}

function collectRoleMappingsFromIdmlReports(
  idmlReports: ReadonlyArray<IdmlInspectionReport>,
  sourceCorpusHashes: readonly string[]
): DesignDnaRoleStyleMapping[] {
  const byRole = new Map<ContentSegmentRole, DesignDnaRoleStyleMapping>();
  const hashSet = new Set(sourceCorpusHashes.map((hash) => hash.toLowerCase()));
  const prioritizedStyles = [...idmlReports]
    .filter((report) => hashSet.has(report.sha256.toLowerCase()))
    .sort((a, b) => a.sha256.localeCompare(b.sha256) || a.fileId.localeCompare(b.fileId))
    .flatMap(getPrioritizedParagraphStyles);

  for (const style of prioritizedStyles) {
    registerParagraphStyleMapping(byRole, style, style.styleId);
  }
  return sortRoleStyleMappings(Array.from(byRole.values()));
}

function collectRoleMappingsFromArchetypes(
  eraArchetypes: readonly ProvenanceRichLayoutArchetype[]
): DesignDnaRoleStyleMapping[] {
  const byRole = new Map<ContentSegmentRole, DesignDnaRoleStyleMapping>();
  const styleNames = [...eraArchetypes]
    .sort((a, b) => a.archetypeId.localeCompare(b.archetypeId))
    .flatMap((arch) => [...arch.typography.appliedParagraphStyles].sort((a, b) => a.localeCompare(b)));

  for (const styleName of styleNames) {
    registerParagraphStyleMapping(byRole, { name: styleName }, styleName);
  }
  return sortRoleStyleMappings(Array.from(byRole.values()));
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
    return dedupeExplicitRoleStyleMappings(params.explicitRoleStyleMappings);
  }
  if (params.idmlReports && params.idmlReports.length > 0) {
    return collectRoleMappingsFromIdmlReports(params.idmlReports, params.sourceCorpusHashes);
  }
  return collectRoleMappingsFromArchetypes(params.eraArchetypes);
}

function isRejectedArchetype(archetype: ProvenanceRichLayoutArchetype): boolean {
  return archetype.status === 'rejected' || archetype.provenance.reviewLifecycleStatus === 'rejected';
}

function projectArchetypeForCompatibilityLookup(
  archetype: ProvenanceRichLayoutArchetype
): DesignDnaArchetypeLike | undefined {
  if (isRejectedArchetype(archetype)) {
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

function buildOfflineFallbackContext(
  targetDesignEraId: string | null,
  requestedEraNotFound: boolean
): ProjectDesignDnaPlannerContext {
  return {
    mode: 'offline-fallback',
    targetDesignEraId,
    bundle: null,
    designDnaBundleSha256: null,
    designDnaProvider: new OfflineFallbackDesignDnaProvider(),
    requestedEraNotFound,
  };
}

function indexArchetypesIntoLookup(
  lookup: Map<string, DesignDnaArchetypeLike>,
  archetypes: readonly ProvenanceRichLayoutArchetype[]
): void {
  for (const arch of archetypes) {
    const projected = projectArchetypeForCompatibilityLookup(arch);
    if (projected) {
      lookup.set(projected.archetypeId, projected);
    }
  }
}

function buildCrossEraAndRejectedLookup(
  repository: ProjectDesignDnaRepositoryLike,
  projectId: string,
  availableEraIds: readonly string[],
  bundle: DesignDnaConstraintBundle
): Map<string, DesignDnaArchetypeLike> {
  const lookup = new Map<string, DesignDnaArchetypeLike>();
  const otherEraArchetypes = availableEraIds
    .filter((eraId) => eraId !== bundle.designEraId)
    .flatMap((eraId) => repository.getDesignDnaProjection(projectId, eraId)?.designDna?.archetypes ?? []);
  indexArchetypesIntoLookup(lookup, otherEraArchetypes);
  // Also index rejected archetypes within the target era so assertEraCompatibility
  // rejects them explicitly with MISSING_OR_UNSUPPORTED_ARCHETYPE (rejected).
  indexArchetypesIntoLookup(lookup, bundle.archetypes.filter(isRejectedArchetype));
  return lookup;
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
  if (!baseProjection?.designDna) {
    return buildOfflineFallbackContext(null, false);
  }

  if (trimmedEraId && !repository.getDesignDnaProjection(projectId, trimmedEraId)?.eraFound) {
    return buildOfflineFallbackContext(trimmedEraId, true);
  }

  const targetEraId = trimmedEraId ?? baseProjection.designDna.activeEraId;
  const bundle = repository.buildProjectDesignDnaBundle(projectId, targetEraId);
  if (!bundle) {
    return buildOfflineFallbackContext(null, false);
  }

  const planningLibrary = toOfflinePlanningLibrary(bundle);
  const crossEraLookup = buildCrossEraAndRejectedLookup(
    repository,
    projectId,
    baseProjection.designDna.availableEraIds ?? [],
    bundle
  );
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
