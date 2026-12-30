import {
  IssueCompositionRoleStyleMappingSchema,
  collapseStyleName,
  normalizeStyleName,
  type ContentSegmentRole,
  type IdmlInspectionReport,
  type ProvenanceRichLayoutArchetype,
} from '../../packages/contracts/src/index.ts';
import {
  toOfflinePlanningLibrary,
  type DesignDnaConstraintBundle,
  type DesignDnaRoleStyleMapping,
} from '../../packages/design-dna/src/index.ts';
import { LiveDesignDnaAdapter } from '../../packages/issue-planner/src/design-dna-adapter.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../../packages/issue-planner/src/index.ts';
import type { ProjectRepository } from './repository.ts';

/**
 * Classifies a paragraph style name (and optional point size) into a valid
 * `ContentSegmentRole` using Turkish-aware NFC normalization (`normalizeStyleName`
 * / `collapseStyleName`). Specific compound patterns are checked before generic
 * fallbacks (e.g. `Dipnot_Metni` -> `footnote` before `metin` -> `body`).
 */
export function classifyParagraphStyleRole(
  styleName: string,
  pointSize?: number | null
): ContentSegmentRole | null {
  const name = normalizeStyleName(styleName);
  const collapsed = collapseStyleName(styleName);
  if (!name && !collapsed) return null;

  if (
    /(?:resim ?alti|alt ?yazi|fotograf ?alti|caption|cutline)/.test(name) ||
    /(?:resimalti|altyazi|fotografalti|caption|cutline)/.test(collapsed)
  ) {
    return 'caption';
  }
  if (/(?:sonnot|endnote)/.test(name) || /(?:sonnot|endnote)/.test(collapsed)) {
    return 'endnote';
  }
  if (/(?:dipnot|footnote)/.test(name) || /(?:dipnot|footnote)/.test(collapsed)) {
    return 'footnote';
  }
  if (/(?:tablo|table)/.test(name) || /(?:tablo|table)/.test(collapsed)) {
    return 'table';
  }
  if (/(?:alinti|pullquote|blockquote|quote)/.test(collapsed)) {
    return 'pullQuote';
  }
  if (/(?:yazar|imza|byline|author)/.test(name)) {
    return 'byline';
  }
  if (/(?:altbaslik|subtitle|subhead|deck|dek)/.test(collapsed)) {
    return 'subtitle';
  }
  if (/\b(?:spot|giris|lead|intro)\b/.test(name) || /(?:spotgiris|leadparagraph)/.test(collapsed)) {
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
  if (typeof pointSize === 'number' && Number.isFinite(pointSize) && pointSize > 0) {
    if (pointSize >= 20) return 'headline';
    if (pointSize >= 12 && pointSize < 20) return 'subtitle';
    if (pointSize < 8.5) return 'caption';
  }
  return null;
}

/**
 * Deterministically derives era-scoped `roleStyleMappings` for a
 * `DesignDnaConstraintBundle`. Prefers explicit mappings when supplied, then
 * era-scoped IDML paragraph style definitions (filtered strictly to
 * `sourceCorpusHashes`), and falls back to applied paragraph styles recorded on
 * era archetypes.
 */
export function deriveEraRoleStyleMappings(params: {
  sourceCorpusHashes: ReadonlyArray<string>;
  eraArchetypes: ReadonlyArray<ProvenanceRichLayoutArchetype>;
  idmlReports?: ReadonlyArray<IdmlInspectionReport>;
  explicitRoleStyleMappings?: ReadonlyArray<DesignDnaRoleStyleMapping>;
}): DesignDnaRoleStyleMapping[] {
  if (params.explicitRoleStyleMappings && params.explicitRoleStyleMappings.length > 0) {
    return params.explicitRoleStyleMappings
      .map((entry) => IssueCompositionRoleStyleMappingSchema.parse(entry))
      .sort((a, b) =>
        a.role.localeCompare(b.role) ||
        (a.sourceStyleName ?? '').localeCompare(b.sourceStyleName ?? '') ||
        (a.paragraphStyleId ?? '').localeCompare(b.paragraphStyleId ?? '')
      );
  }

  const byRole = new Map<ContentSegmentRole, DesignDnaRoleStyleMapping>();
  const allowedHashes = new Set(params.sourceCorpusHashes.map((h) => h.toLowerCase()));

  if (params.idmlReports && params.idmlReports.length > 0) {
    const eraReports = [...params.idmlReports]
      .filter((report) => allowedHashes.has(report.sha256.toLowerCase()))
      .sort((a, b) => a.fileId.localeCompare(b.fileId));

    for (const report of eraReports) {
      const paragraphStyles = [...report.styles]
        .filter((style) => style.kind === 'paragraph' && style.styleId.trim().length > 0)
        .sort((a, b) => a.styleId.localeCompare(b.styleId));

      for (const style of paragraphStyles) {
        const role = classifyParagraphStyleRole(style.name, style.pointSize);
        if (!role || byRole.has(role)) continue;
        byRole.set(
          role,
          IssueCompositionRoleStyleMappingSchema.parse({
            role,
            paragraphStyleId: style.styleId,
          })
        );
      }
    }
  }

  if (byRole.size === 0) {
    const styleNames = new Set<string>();
    for (const arch of params.eraArchetypes) {
      for (const styleName of arch.typography.appliedParagraphStyles) {
        if (styleName.trim().length > 0) styleNames.add(styleName.trim());
      }
    }
    for (const styleName of [...styleNames].sort((a, b) => a.localeCompare(b))) {
      const role = classifyParagraphStyleRole(styleName);
      if (!role || byRole.has(role)) continue;
      byRole.set(
        role,
        IssueCompositionRoleStyleMappingSchema.parse({
          role,
          paragraphStyleId: styleName,
        })
      );
    }
  }

  return [...byRole.values()].sort((a, b) => a.role.localeCompare(b.role));
}

/**
 * Read-only check verifying that none of the supplied archetype candidate IDs
 * belong to a different Design DNA era of the same project. Returns a
 * `CROSS_ERA_CONTAMINATION_PREVENTED` error message on violation, or `null`.
 */
export function findCrossEraArchetypeViolation(
  repository: ProjectRepository,
  projectId: string,
  targetDesignEraId: string,
  archetypeIds: Iterable<string>
): string | null {
  const candidates = new Set<string>();
  for (const id of archetypeIds) {
    if (id && id !== UNASSIGNED_ARCHETYPE_ID) candidates.add(id);
  }
  if (candidates.size === 0) return null;

  const summary = repository.getDesignDnaSummary(projectId);
  const availableEraIds = summary?.availableEraIds ?? [];
  if (!summary || availableEraIds.length <= 1) return null;

  const activeArchetypeIds = new Set(summary.archetypes.map((arch) => arch.archetypeId));
  for (const otherEraId of availableEraIds) {
    if (otherEraId === targetDesignEraId) continue;
    const otherSummary = repository.getDesignDnaSummary(projectId, otherEraId);
    if (!otherSummary) continue;
    for (const arch of otherSummary.archetypes) {
      if (candidates.has(arch.archetypeId) && !activeArchetypeIds.has(arch.archetypeId)) {
        return `CROSS_ERA_CONTAMINATION_PREVENTED: "${arch.archetypeId}" arketipi "${arch.designEraId}" tasarım dönemine aittir; hedef sayı dönemi ("${targetDesignEraId}") ile karıştırılamaz.`;
      }
    }
  }
  return null;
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
