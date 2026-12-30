import { z } from 'zod';
import {
  CompositionProfileRefSchema,
  type ContentSegmentRole,
  IssuePlanArticleItemSchema,
  type IssuePlanDesignDnaPolicy,
  IssuePlanDesignDnaPolicySchema,
  IssuePlanDesignDnaRebindSchema,
  IssueSectionConstraintSchema,
  type ProvenanceRichLayoutArchetype,
  ReviewedSectionTransitionSchema,
  SafeIssuePlanIdSchema,
  type VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../packages/contracts/src/index.ts';
import {
  ArchetypeLibraryStore,
  type DesignDnaConstraintBundle,
  type DesignDnaRoleStyleMapping,
  toOfflinePlanningArchetype,
  toOfflinePlanningLibrary,
} from '../../packages/design-dna/src/index.ts';
import {
  type DesignDnaArchetypeLike,
  type DesignDnaLibraryLike,
  LiveDesignDnaAdapter,
  UNASSIGNED_ARCHETYPE_ID,
} from '../../packages/issue-planner/src/index.ts';
import {
  buildProjectDesignDnaConstraintBundle,
  type PersistedProjectDesignDnaState,
} from './design-dna-state.ts';

export const IssuePlanCreateRequestSchema = z.object({
  projectId: z.string().min(1),
  planId: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() : value),
    z.union([z.literal(''), SafeIssuePlanIdSchema]).optional(),
  ),
  publicationId: z.string().optional(),
  issueTitle: z.string().optional(),
  issueNumber: z.string().optional(),
  targetPageBudget: z.number().int().positive().optional(),
  articles: z.array(IssuePlanArticleItemSchema.strict()).optional(),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
  compositionProfileRef: CompositionProfileRefSchema.optional(),
  targetDesignEraId: z.string().trim().min(1).max(80).optional(),
  designDnaBundleSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  designDnaPolicy: IssuePlanDesignDnaPolicySchema.optional(),
  isSampleData: z.boolean().optional(),
}).strict();

export const IssuePlanPatchRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  issueTitle: z.string().optional(),
  issueNumber: z.string().optional(),
  targetPageBudget: z.number().int().positive().optional(),
  status: VersionedIssuePlanSchema.shape.status.optional(),
  articles: z.array(IssuePlanArticleItemSchema.strict()).optional(),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
  compositionProfileRef: CompositionProfileRefSchema.nullable().optional(),
  targetDesignEraId: z.string().trim().min(1).max(80).optional(),
  designDnaBundleSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  designDnaPolicy: IssuePlanDesignDnaPolicySchema.optional(),
  designDnaRebind: IssuePlanDesignDnaRebindSchema.optional(),
  reviewedTransition: ReviewedSectionTransitionSchema.optional(),
}).strict();

function classifyParagraphStyleRole(styleName: string): ContentSegmentRole | null {
  const normalized = styleName.toLocaleLowerCase('tr-TR').replace(/[\s_-]+/gu, '');
  if (!normalized) return null;
  if (/subtitle|dek|spot|altbaşlık|altbaslik/.test(normalized)) return 'subtitle';
  if (/heading|arabaşlık|arabaslik|subhead/.test(normalized)) return 'heading';
  if (/headline|title|başlık|baslik/.test(normalized)) return 'headline';
  if (/byline|author|yazar/.test(normalized)) return 'byline';
  if (/lead|giriş|giris|kicker/.test(normalized)) return 'lead';
  if (/quote|alıntı|alinti/.test(normalized)) return 'pullQuote';
  if (/caption|altyazı|altyazi/.test(normalized)) return 'caption';
  if (/footnote|dipnot/.test(normalized)) return 'footnote';
  if (/table|tablo/.test(normalized)) return 'table';
  if (/body|text|metin|gövde|govde|normal/.test(normalized)) return 'body';
  return null;
}

type RoleStyleCount = { approvedCount: number; totalCount: number };
type RoleStyleCountMap = Map<ContentSegmentRole, Map<string, RoleStyleCount>>;

function incrementRoleStyleCount(
  countsByRole: RoleStyleCountMap,
  role: ContentSegmentRole,
  styleId: string,
  isApproved: boolean
): void {
  let styleMap = countsByRole.get(role);
  if (!styleMap) {
    styleMap = new Map();
    countsByRole.set(role, styleMap);
  }
  const prev = styleMap.get(styleId) ?? { approvedCount: 0, totalCount: 0 };
  styleMap.set(styleId, {
    approvedCount: prev.approvedCount + (isApproved ? 1 : 0),
    totalCount: prev.totalCount + 1,
  });
}

function recordArchetypeRoleStyleCounts(
  arch: ProvenanceRichLayoutArchetype,
  countsByRole: RoleStyleCountMap
): void {
  const isApproved =
    arch.status === 'approved' && arch.provenance.reviewLifecycleStatus === 'approved';
  const seenForArch = new Set<string>();
  for (const rawStyle of arch.typography.appliedParagraphStyles) {
    const styleId = rawStyle.trim();
    if (!styleId || seenForArch.has(styleId)) continue;
    seenForArch.add(styleId);
    const role = classifyParagraphStyleRole(styleId);
    if (!role) continue;
    incrementRoleStyleCount(countsByRole, role, styleId, isApproved);
  }
}

function selectBestStyleIdForRole(styleMap: ReadonlyMap<string, RoleStyleCount>): string | null {
  const ranked = [...styleMap.entries()].sort(
    ([styleA, scoreA], [styleB, scoreB]) =>
      scoreB.approvedCount - scoreA.approvedCount ||
      scoreB.totalCount - scoreA.totalCount ||
      styleA.localeCompare(styleB)
  );
  return ranked[0]?.[0] ?? null;
}

/**
 * Deterministically derives canonical roleStyleMappings from non-rejected era
 * archetypes so DesignDnaConstraintBundle.contentSha256 covers layout archetypes,
 * rules, and composition style mappings together.
 */
export function deriveDesignDnaRoleStyleMappings(
  archetypes: ReadonlyArray<ProvenanceRichLayoutArchetype>
): DesignDnaRoleStyleMapping[] {
  const countsByRole: RoleStyleCountMap = new Map();
  const ordered = [...archetypes]
    .filter(
      (arch) =>
        arch.status !== 'rejected' && arch.provenance.reviewLifecycleStatus !== 'rejected'
    )
    .sort((a, b) => a.archetypeId.localeCompare(b.archetypeId));

  for (const arch of ordered) {
    recordArchetypeRoleStyleCounts(arch, countsByRole);
  }

  return [...countsByRole.entries()]
    .flatMap(([role, styleMap]) => {
      const paragraphStyleId = selectBestStyleIdForRole(styleMap);
      return paragraphStyleId ? [{ role, paragraphStyleId }] : [];
    })
    .sort((a, b) => a.role.localeCompare(b.role));
}

export interface ResolvedProjectDesignDnaPlannerContext {
  bundle: DesignDnaConstraintBundle;
  targetDesignEraId: string;
  designDnaBundleSha256: string;
  designDnaProvider: LiveDesignDnaAdapter;
}

function projectForeignEraArchetype(
  foreign: ProvenanceRichLayoutArchetype | undefined
): DesignDnaArchetypeLike | undefined {
  if (!foreign) return undefined;
  if (foreign.status === 'rejected' || foreign.provenance.reviewLifecycleStatus === 'rejected') {
    const { status: _ignoredStatus, ...rest } = foreign;
    return {
      ...rest,
      status: 'rejected' as const,
      calibratedNativeMeasurement: false,
    };
  }
  const projected = toOfflinePlanningArchetype(foreign);
  return projected ? { ...projected, calibratedNativeMeasurement: false } : undefined;
}

/**
 * Shared server resolver: builds a validated DesignDnaConstraintBundle, projects it
 * with toOfflinePlanningLibrary, and constructs a LiveDesignDnaAdapter that preserves
 * cross-era contamination detection across all eras persisted in the project library.
 */
export function resolveProjectDesignDnaPlannerContext(params: {
  projectId: string;
  publicationName: string;
  state: PersistedProjectDesignDnaState;
  eraId?: string;
}): ResolvedProjectDesignDnaPlannerContext | null {
  const bundle = buildProjectDesignDnaConstraintBundle(params);
  if (!bundle) return null;

  const offlineLibrary = toOfflinePlanningLibrary(bundle);
  const fullStore = ArchetypeLibraryStore.fromJSON(params.state.library);

  const libraryForAdapter: DesignDnaLibraryLike = {
    archetypes: offlineLibrary.archetypes,
    getArchetype: (archetypeId: string) => {
      const targetEraHit = offlineLibrary.getArchetype(archetypeId);
      if (targetEraHit) return targetEraHit;
      // Expose cross-era records solely for assertEraCompatibility so cross-era
      // assignments fail closed with CROSS_ERA_CONTAMINATION_PREVENTED.
      return projectForeignEraArchetype(fullStore.getArchetype(archetypeId));
    },
    queryArchetypes: offlineLibrary.queryArchetypes,
  };

  return {
    bundle,
    targetDesignEraId: bundle.designEraId,
    designDnaBundleSha256: bundle.contentSha256,
    designDnaProvider: new LiveDesignDnaAdapter(libraryForAdapter),
  };
}

function assertStrictApprovedArchetypes(
  designDnaProvider: LiveDesignDnaAdapter,
  candidates: readonly string[]
): void {
  for (const archId of candidates) {
    const arch = designDnaProvider.getArchetype(archId);
    if (!arch || arch.provenance.reviewLifecycleStatus !== 'approved') {
      throw new Error(
        `STRICT_APPROVED_ARCHETYPE_REQUIRED: "${archId}" arketipi onaylı değil; strict-approved-only politikasında kullanılamaz.`
      );
    }
  }
}

function assertArticleArchetypeBinding(
  item: { articleId: string; archetypeCandidates: readonly string[] },
  targetDesignEraId: string,
  designDnaPolicy: IssuePlanDesignDnaPolicy | undefined,
  designDnaProvider: LiveDesignDnaAdapter
): void {
  const candidates = item.archetypeCandidates.filter((id) => id !== UNASSIGNED_ARCHETYPE_ID);
  if (candidates.length === 0) return;
  designDnaProvider.assertEraCompatibility(targetDesignEraId, candidates);
  if (designDnaPolicy === 'strict-approved-only') {
    assertStrictApprovedArchetypes(designDnaProvider, candidates);
  }
}

export function assertDesignDnaBindingForPlan(params: {
  targetDesignEraId: string;
  savedBundleSha256?: string;
  designDnaPolicy?: IssuePlanDesignDnaPolicy;
  articles: ReadonlyArray<{ articleId: string; archetypeCandidates: readonly string[] }>;
  resolved: ResolvedProjectDesignDnaPlannerContext | null;
}): ResolvedProjectDesignDnaPlannerContext {
  const { targetDesignEraId, savedBundleSha256, designDnaPolicy, articles, resolved } = params;
  if (!resolved) {
    throw new Error(
      `DESIGN_DNA_ERA_NOT_FOUND: "${targetDesignEraId}" tasarım dönemi için doğrulanabilir Design DNA kısıt paketi bulunamadı.`
    );
  }
  if (
    savedBundleSha256 &&
    savedBundleSha256.toLowerCase() !== resolved.designDnaBundleSha256.toLowerCase()
  ) {
    throw new Error(
      `DESIGN_DNA_BUNDLE_DIGEST_DRIFT: Planın kayıtlı Design DNA paket özeti (${savedBundleSha256.slice(0, 12)}) güncel "${targetDesignEraId}" dönemi paketiyle (${resolved.designDnaBundleSha256.slice(0, 12)}) uyuşmuyor. Değişen kuralları inceleyip planı yeniden bağlayın.`
    );
  }
  for (const item of articles) {
    assertArticleArchetypeBinding(
      item,
      targetDesignEraId,
      designDnaPolicy,
      resolved.designDnaProvider
    );
  }
  return resolved;
}

export function enrichNewIssuePlanWithDesignDna(params: {
  plan: VersionedIssuePlan;
  resolved: ResolvedProjectDesignDnaPlannerContext | null;
}): VersionedIssuePlan {
  const { plan, resolved } = params;
  if (plan.isSampleData) return plan;
  if (!resolved && plan.targetDesignEraId) {
    throw new Error(
      `DESIGN_DNA_ERA_NOT_FOUND: "${plan.targetDesignEraId}" tasarım dönemi için doğrulanabilir Design DNA kısıt paketi bulunamadı.`
    );
  }
  if (!resolved) return plan;

  assertDesignDnaBindingForPlan({
    targetDesignEraId: resolved.targetDesignEraId,
    savedBundleSha256: plan.designDnaBundleSha256,
    designDnaPolicy: plan.designDnaPolicy ?? 'allow-inferred-review',
    articles: plan.articles,
    resolved,
  });

  return {
    ...plan,
    targetDesignEraId: resolved.targetDesignEraId,
    designDnaBundleSha256: resolved.designDnaBundleSha256,
    designDnaPolicy: plan.designDnaPolicy ?? 'allow-inferred-review',
  };
}
