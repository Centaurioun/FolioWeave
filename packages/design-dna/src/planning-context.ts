import { collapseStyleName } from '../../contracts/src/style-normalization.ts';
import type {
  DesignEra,
  ProvenanceRichLayoutArchetype,
  SynthesizedDesignRule,
} from '../../contracts/src/r14/design-dna.ts';
import type { IdmlInspectionReport } from '../../contracts/src/r14/idml-inspection.ts';
import { filterByDesignEraStrict } from './eras/barrier.ts';
import {
  buildDesignDnaConstraintBundle,
  type DesignDnaConstraintBundle,
  type DesignDnaRoleStyleMapping,
  type OfflinePlanningLibraryProjection,
  toOfflinePlanningLibrary,
  validateDesignDnaConstraintBundle,
} from './planning-compat.ts';

export interface CrossEraArchetypeViolation {
  archetypeId: string;
  actualEraId: string;
  targetEraId: string;
  code: 'CROSS_ERA_CONTAMINATION_PREVENTED';
}

const ROLE_TO_STYLE_PATTERNS: ReadonlyArray<{
  role: DesignDnaRoleStyleMapping['role'];
  patterns: readonly RegExp[];
}> = [
  { role: 'headline', patterns: [/^title$/, /^headline$/, /^anabaslik$/, /^baslik$/] },
  { role: 'subtitle', patterns: [/^subtitle$/, /^altbaslik$/, /^spot$/, /^dek$/] },
  { role: 'byline', patterns: [/byline/, /author/, /yazar/, /imza/] },
  { role: 'lead', patterns: [/lead/, /kicker/, /ustbaslik/, /opening/] },
  { role: 'heading', patterns: [/arabaslik/, /heading/, /^h[1-6]$/] },
  { role: 'pullQuote', patterns: [/pullquote/, /alinti/, /quote/] },
  { role: 'caption', patterns: [/caption/, /resimalti/, /altyazi/, /cutline/] },
  { role: 'footnote', patterns: [/footnote/, /dipnot/] },
  { role: 'body', patterns: [/^body$/, /^govde/, /^metin/, /^normal$/, /^text$/] },
];

export function findCrossEraArchetypeViolation(
  targetEraId: string,
  archetypeIds: readonly string[],
  allArchetypes: readonly Pick<ProvenanceRichLayoutArchetype, 'archetypeId' | 'designEraId'>[],
): CrossEraArchetypeViolation | null {
  const byId = new Map(allArchetypes.map((a) => [a.archetypeId, a]));
  for (const archetypeId of archetypeIds) {
    if (!archetypeId || archetypeId === 'unassigned-archetype') continue;
    const found = byId.get(archetypeId);
    if (found && found.designEraId !== targetEraId) {
      return {
        archetypeId,
        actualEraId: found.designEraId,
        targetEraId,
        code: 'CROSS_ERA_CONTAMINATION_PREVENTED',
      };
    }
  }
  return null;
}

export function deriveEraRoleStyleMappings(
  eraArchetypes: readonly ProvenanceRichLayoutArchetype[],
  idmlReports: readonly IdmlInspectionReport[] = [],
): DesignDnaRoleStyleMapping[] {
  const eraHashes = new Set(eraArchetypes.map((a) => a.provenance.sourceSha256.toLowerCase()));
  const appliedStyleNames = new Set(
    eraArchetypes.flatMap((a) => a.typography.appliedParagraphStyles),
  );
  const eraReports = idmlReports.filter((r) => eraHashes.has(r.sha256.toLowerCase()));

  const styleCandidates = new Map<string, { styleId: string; name: string; collapsed: string }>();
  for (const report of eraReports) {
    for (const style of report.styles) {
      if (style.kind !== 'paragraph') continue;
      if (appliedStyleNames.size > 0 && !appliedStyleNames.has(style.name) && !appliedStyleNames.has(style.styleId)) {
        continue;
      }
      const collapsed = collapseStyleName(style.name);
      if (!styleCandidates.has(style.styleId)) {
        styleCandidates.set(style.styleId, { styleId: style.styleId, name: style.name, collapsed });
      }
    }
  }

  const orderedStyles = [...styleCandidates.values()].sort((a, b) =>
    a.styleId.localeCompare(b.styleId),
  );
  const mappings: DesignDnaRoleStyleMapping[] = [];

  for (const { role, patterns } of ROLE_TO_STYLE_PATTERNS) {
    const matched = orderedStyles.find((s) => patterns.some((re) => re.test(s.collapsed)));
    if (matched) {
      mappings.push({ role, paragraphStyleId: matched.styleId });
    }
  }
  return mappings;
}

export interface EraDesignDnaSnapshot {
  eraId: string;
  era: DesignEra | null;
  archetypes: ProvenanceRichLayoutArchetype[];
  rules: SynthesizedDesignRule[];
  referenceSet?: { eraId: string; label: string; hashes: string[] };
}

export function buildEraSnapshotsMap(params: {
  availableEraIds: readonly string[];
  eras: readonly DesignEra[];
  allArchetypes: readonly ProvenanceRichLayoutArchetype[];
  allRules: readonly SynthesizedDesignRule[];
  referenceSets?: ReadonlyArray<{ eraId: string; label: string; hashes: string[] }>;
}): Record<string, EraDesignDnaSnapshot> {
  const result: Record<string, EraDesignDnaSnapshot> = {};
  for (const eraId of params.availableEraIds) {
    const era = params.eras.find((e) => e.eraId === eraId) ?? null;
    const referenceSet = params.referenceSets?.find((s) => s.eraId === eraId);
    result[eraId] = {
      eraId,
      era,
      archetypes: filterByDesignEraStrict(eraId, params.allArchetypes),
      rules: filterByDesignEraStrict(eraId, params.allRules),
      ...(referenceSet ? { referenceSet } : {}),
    };
  }
  return result;
}

export interface DesignDnaEraPlanningBundleResult {
  targetDesignEraId: string;
  bundle: DesignDnaConstraintBundle | null;
  designDnaBundleSha256: string | null;
  planningLibrary: OfflinePlanningLibraryProjection | null;
  roleStyleMappings: DesignDnaRoleStyleMapping[];
  eraArchetypes: ProvenanceRichLayoutArchetype[];
  eraRules: SynthesizedDesignRule[];
}

export function buildEraPlanningBundleContext(params: {
  projectId: string;
  publicationName: string;
  targetDesignEraId: string;
  allArchetypes: readonly ProvenanceRichLayoutArchetype[];
  allRules: readonly SynthesizedDesignRule[];
  eras: readonly DesignEra[];
  idmlReports?: readonly IdmlInspectionReport[];
  lastExtractedAt: string | null;
}): DesignDnaEraPlanningBundleResult {
  const eraArchetypes = filterByDesignEraStrict(params.targetDesignEraId, params.allArchetypes);
  const eraRules = filterByDesignEraStrict(params.targetDesignEraId, params.allRules);
  const eraMeta = params.eras.find((e) => e.eraId === params.targetDesignEraId);
  const roleStyleMappings = deriveEraRoleStyleMappings(eraArchetypes, params.idmlReports);

  const sourceCorpusHashes = [
    ...new Set([
      ...(eraMeta?.contributingIssueHashes ?? []),
      ...eraArchetypes.map((a) => a.provenance.sourceSha256.toLowerCase()),
      ...eraRules.map((r) => r.provenance.sourceSha256.toLowerCase()),
    ]),
  ]
    .filter((hash) => /^[0-9a-f]{64}$/i.test(hash))
    .sort();

  if (sourceCorpusHashes.length === 0) {
    return {
      targetDesignEraId: params.targetDesignEraId,
      bundle: null,
      designDnaBundleSha256: null,
      planningLibrary: null,
      roleStyleMappings,
      eraArchetypes,
      eraRules,
    };
  }

  const rawBundle = buildDesignDnaConstraintBundle({
    bundleId: `bundle-${params.projectId}-${params.targetDesignEraId}`,
    designEraId: params.targetDesignEraId,
    publicationName: params.publicationName,
    corpusOrigin: 'local-project',
    calibrationStatus: 'uncalibrated-local-project',
    targetUsage: 'local-analysis',
    archetypes: eraArchetypes,
    rules: eraRules,
    roleStyleMappings,
    sourceCorpusHashes,
    createdAt: params.lastExtractedAt ?? '1970-01-01T00:00:00.000Z',
  });
  const validated = validateDesignDnaConstraintBundle(rawBundle);
  if (!validated.valid) {
    throw new Error(`DESIGN_DNA_BUNDLE_INVALID: ${validated.errors.join(' | ')}`);
  }

  return {
    targetDesignEraId: params.targetDesignEraId,
    bundle: validated.bundle,
    designDnaBundleSha256: validated.bundle.contentSha256,
    planningLibrary: toOfflinePlanningLibrary(validated.bundle),
    roleStyleMappings,
    eraArchetypes,
    eraRules,
  };
}
