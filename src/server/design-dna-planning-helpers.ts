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

interface StyleRoleRule {
  role: ContentSegmentRole;
  namePattern?: RegExp;
  collapsedPattern?: RegExp;
}

const STYLE_ROLE_RULES: ReadonlyArray<StyleRoleRule> = [
  {
    role: 'caption',
    namePattern: /(?:resim ?alti|alt ?yazi|fotograf ?alti|caption|cutline)/,
    collapsedPattern: /(?:resimalti|altyazi|fotografalti|caption|cutline)/,
  },
  { role: 'endnote', namePattern: /(?:sonnot|endnote)/, collapsedPattern: /(?:sonnot|endnote)/ },
  { role: 'footnote', namePattern: /(?:dipnot|footnote)/, collapsedPattern: /(?:dipnot|footnote)/ },
  { role: 'table', namePattern: /(?:tablo|table)/, collapsedPattern: /(?:tablo|table)/ },
  { role: 'pullQuote', collapsedPattern: /(?:alinti|pullquote|blockquote|quote)/ },
  { role: 'byline', namePattern: /(?:yazar|imza|byline|author)/ },
  { role: 'subtitle', collapsedPattern: /(?:altbaslik|subtitle|subhead|deck|dek)/ },
  {
    role: 'lead',
    namePattern: /\b(?:spot|giris|lead|intro)\b/,
    collapsedPattern: /(?:spotgiris|leadparagraph)/,
  },
  { role: 'heading', namePattern: /\b(?:ara|h[2-6])\b/, collapsedPattern: /(?:arabaslik|heading)/ },
  { role: 'headline', namePattern: /\bhead\b/, collapsedPattern: /(?:baslik|headline|title)/ },
  { role: 'body', namePattern: /(?:govde|metin|body|normal|paragraf|text)/ },
];

function matchesStyleRoleRule(rule: StyleRoleRule, name: string, collapsed: string): boolean {
  if (rule.namePattern?.test(name)) return true;
  return Boolean(rule.collapsedPattern?.test(collapsed));
}

function classifyRoleByPointSize(pointSize?: number | null): ContentSegmentRole | null {
  if (typeof pointSize !== 'number') return null;
  if (!Number.isFinite(pointSize) || pointSize <= 0) return null;
  if (pointSize >= 20) return 'headline';
  if (pointSize >= 12) return 'subtitle';
  if (pointSize < 8.5) return 'caption';
  return null;
}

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

  const matched = STYLE_ROLE_RULES.find((rule) => matchesStyleRoleRule(rule, name, collapsed));
  return matched ? matched.role : classifyRoleByPointSize(pointSize);
}

function compareRoleStyleMappings(
  a: DesignDnaRoleStyleMapping,
  b: DesignDnaRoleStyleMapping
): number {
  const byRole = a.role.localeCompare(b.role);
  if (byRole !== 0) return byRole;
  const bySource = (a.sourceStyleName ?? '').localeCompare(b.sourceStyleName ?? '');
  if (bySource !== 0) return bySource;
  return (a.paragraphStyleId ?? '').localeCompare(b.paragraphStyleId ?? '');
}

function normalizeExplicitRoleStyleMappings(
  entries: ReadonlyArray<DesignDnaRoleStyleMapping>
): DesignDnaRoleStyleMapping[] {
  return entries
    .map((entry) => IssueCompositionRoleStyleMappingSchema.parse(entry))
    .sort(compareRoleStyleMappings);
}

function recordRoleStyleMapping(
  byRole: Map<ContentSegmentRole, DesignDnaRoleStyleMapping>,
  role: ContentSegmentRole | null,
  paragraphStyleId: string
): void {
  if (!role || byRole.has(role)) return;
  byRole.set(
    role,
    IssueCompositionRoleStyleMappingSchema.parse({ role, paragraphStyleId })
  );
}

function collectReportRoleStyleMappings(
  report: IdmlInspectionReport,
  byRole: Map<ContentSegmentRole, DesignDnaRoleStyleMapping>
): void {
  const paragraphStyles = report.styles
    .filter((style) => style.kind === 'paragraph' && style.styleId.trim().length > 0)
    .sort((a, b) => a.styleId.localeCompare(b.styleId));

  for (const style of paragraphStyles) {
    recordRoleStyleMapping(byRole, classifyParagraphStyleRole(style.name, style.pointSize), style.styleId);
  }
}

function collectIdmlRoleStyleMappings(
  idmlReports: ReadonlyArray<IdmlInspectionReport>,
  allowedHashes: ReadonlySet<string>,
  byRole: Map<ContentSegmentRole, DesignDnaRoleStyleMapping>
): void {
  const eraReports = idmlReports
    .filter((report) => allowedHashes.has(report.sha256.toLowerCase()))
    .sort((a, b) => a.fileId.localeCompare(b.fileId));

  for (const report of eraReports) {
    collectReportRoleStyleMappings(report, byRole);
  }
}

function collectArchetypeRoleStyleMappings(
  eraArchetypes: ReadonlyArray<ProvenanceRichLayoutArchetype>,
  byRole: Map<ContentSegmentRole, DesignDnaRoleStyleMapping>
): void {
  const styleNames = new Set(
    eraArchetypes
      .flatMap((arch) => arch.typography.appliedParagraphStyles)
      .map((styleName) => styleName.trim())
      .filter((styleName) => styleName.length > 0)
  );

  for (const styleName of [...styleNames].sort((a, b) => a.localeCompare(b))) {
    recordRoleStyleMapping(byRole, classifyParagraphStyleRole(styleName), styleName);
  }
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
  if (params.explicitRoleStyleMappings?.length) {
    return normalizeExplicitRoleStyleMappings(params.explicitRoleStyleMappings);
  }

  const byRole = new Map<ContentSegmentRole, DesignDnaRoleStyleMapping>();
  const allowedHashes = new Set(params.sourceCorpusHashes.map((h) => h.toLowerCase()));

  if (params.idmlReports?.length) {
    collectIdmlRoleStyleMappings(params.idmlReports, allowedHashes, byRole);
  }
  if (byRole.size === 0) {
    collectArchetypeRoleStyleMappings(params.eraArchetypes, byRole);
  }

  return [...byRole.values()].sort((a, b) => a.role.localeCompare(b.role));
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
