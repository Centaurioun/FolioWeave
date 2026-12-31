import type {
  DesignDnaDiagnosticReason,
  DesignDnaRecommendation,
  EditorialSectionRole,
  IssueSectionConstraint,
  LayoutArchetype,
} from '../../contracts/src/index.ts';
import { type DesignDnaProvider, isVerifiedRealProvenance } from './design-dna-adapter.ts';
import { UNASSIGNED_ARCHETYPE_ID } from './index.ts';

/**
 * Opt-in, non-locking editorial override for a single article in `planWholeIssue`.
 * Preserves saved unlocked ordering, custom section labels, and explicit archetype
 * selections without converting them into hard `lockedArticles` constraints.
 */
export interface EditorialArticleOverride {
  articleId: string;
  position?: number;
  sectionLabel?: string;
  archetypeCandidates?: readonly string[];
}

export function indexEditorialOverrides(
  overrides: readonly EditorialArticleOverride[] | undefined,
  knownInputArticleIds: ReadonlySet<string>
): Map<string, EditorialArticleOverride> {
  const byArticleId = new Map<string, EditorialArticleOverride>();
  if (!overrides || overrides.length === 0) {
    return byArticleId;
  }

  for (const override of overrides) {
    if (!knownInputArticleIds.has(override.articleId)) {
      throw new Error(
        `UNKNOWN_EDITORIAL_OVERRIDE: Editoryal geçersiz kılma kaydı bilinmeyen "${override.articleId}" makalesine referans veriyor.`
      );
    }
    if (byArticleId.has(override.articleId)) {
      throw new Error(
        `DUPLICATE_EDITORIAL_OVERRIDE: "${override.articleId}" makalesi için birden fazla editoryal geçersiz kılma kaydı bulunuyor.`
      );
    }
    if (
      override.position !== undefined &&
      (!Number.isInteger(override.position) || override.position < 1)
    ) {
      throw new Error(
        `INVALID_EDITORIAL_OVERRIDE_POSITION: "${override.articleId}" makalesi için geçersiz konum (${override.position}).`
      );
    }
    if (override.sectionLabel !== undefined && override.sectionLabel.trim().length === 0) {
      throw new Error(
        `INVALID_EDITORIAL_OVERRIDE_SECTION_LABEL: "${override.articleId}" makalesi için bölüm etiketi boş olamaz.`
      );
    }
    if (override.archetypeCandidates !== undefined && override.archetypeCandidates.length === 0) {
      throw new Error(
        `INVALID_EDITORIAL_OVERRIDE_ARCHETYPES: "${override.articleId}" makalesi için en az bir arketip adayı belirtilmelidir.`
      );
    }
    byArticleId.set(override.articleId, override);
  }

  return byArticleId;
}

/**
 * Builds a deterministic, collision-free section ID for a `(sectionRole, sectionLabel)`
 * pair using UTF-8 NFC normalization and explicit `tr-TR` casing so distinct Turkish
 * labels (including `I/İ/ı/i` distinctions) never collide.
 */
export function buildDeterministicEditorialSectionId(
  sectionRole: EditorialSectionRole,
  sectionLabel: string,
  assignedIdsByKey: Map<string, string>,
  reservedIds?: ReadonlySet<string>
): string {
  const nfcLabel = sectionLabel.normalize('NFC');
  const key = `${sectionRole}\0${nfcLabel}`;
  const existing = assignedIdsByKey.get(key);
  if (existing) {
    return existing;
  }

  const slug = nfcLabel
    .trim()
    .toLocaleLowerCase('tr-TR')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const baseId = `sec-${sectionRole}-${slug || 'label'}`;

  const usedIds = new Set<string>(assignedIdsByKey.values());
  if (reservedIds) {
    for (const id of reservedIds) {
      usedIds.add(id);
    }
  }

  let candidate = baseId;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${baseId}-${suffix}`;
    suffix += 1;
  }

  assignedIdsByKey.set(key, candidate);
  return candidate;
}

export function resolveEditorialOverrideSection(options: {
  sectionLabel: string;
  validRole: EditorialSectionRole;
  sectionConstraints: readonly IssueSectionConstraint[];
  editorialSectionIdsByKey?: Map<string, string>;
  reservedSectionIds?: ReadonlySet<string>;
}): { sectionId: string; sectionLabel: string; sectionRole: EditorialSectionRole } {
  const { sectionLabel, validRole, sectionConstraints, editorialSectionIdsByKey, reservedSectionIds } = options;
  const matchedConstraint = sectionConstraints.find(
    (s) => s.sectionLabel === sectionLabel || s.sectionId === sectionLabel
  );
  if (matchedConstraint) {
    return {
      sectionId: matchedConstraint.sectionId,
      sectionLabel: matchedConstraint.sectionLabel,
      sectionRole: (matchedConstraint.sectionRole ?? validRole) as EditorialSectionRole,
    };
  }
  const sectionId = editorialSectionIdsByKey
    ? buildDeterministicEditorialSectionId(validRole, sectionLabel, editorialSectionIdsByKey, reservedSectionIds)
    : `sec-${validRole}-${sectionLabel.normalize('NFC').toLocaleLowerCase('tr-TR').replace(/\s+/gu, '-')}`;
  return { sectionId, sectionLabel, sectionRole: validRole };
}

export interface ResolvedEditorialArchetypeSelection {
  archetypeCandidates: string[];
  bindingStatus: 'unassigned' | 'inferred' | 'confirmed';
  primaryDnaRec?: DesignDnaRecommendation;
  matchedFallbackArch?: LayoutArchetype;
  noMatchDiagnostics: DesignDnaDiagnosticReason[];
  provenanceVerified: boolean;
  notes: string;
}

interface EditorialArchetypeValidationContext {
  designDna: DesignDnaProvider;
  targetEraId: string;
  fallbackArchetypes?: readonly LayoutArchetype[];
  knownArchetypeIds?: ReadonlySet<string>;
}

function validateFallbackEditorialArchetype(
  candidateId: string,
  context: EditorialArchetypeValidationContext
): void {
  const { fallbackArchetypes, designDna, knownArchetypeIds } = context;
  if (!fallbackArchetypes) {
    return;
  }
  const matched = fallbackArchetypes.find((arch) => arch.archetypeId === candidateId);
  if (matched?.status === 'rejected') {
    throw new Error(
      `MISSING_OR_UNSUPPORTED_ARCHETYPE: Editoryal arketip seçimi "${candidateId}" reddedilmiş.`
    );
  }
  if (!matched && !designDna.isAvailable() && !knownArchetypeIds) {
    throw new Error(
      `MISSING_OR_UNSUPPORTED_ARCHETYPE: Editoryal arketip seçimi "${candidateId}" bulunamadı.`
    );
  }
}

function validateEditorialArchetypeCandidate(
  candidateId: string,
  context: EditorialArchetypeValidationContext
): void {
  if (candidateId === UNASSIGNED_ARCHETYPE_ID) {
    return;
  }
  const { designDna, targetEraId, knownArchetypeIds } = context;
  if (knownArchetypeIds && !knownArchetypeIds.has(candidateId)) {
    throw new Error(
      `MISSING_OR_UNSUPPORTED_ARCHETYPE: Editoryal arketip seçimi "${candidateId}" bilinen arketip havuzunda bulunmuyor.`
    );
  }
  if (designDna.isAvailable()) {
    designDna.assertEraCompatibility(targetEraId, [candidateId]);
  }
  validateFallbackEditorialArchetype(candidateId, context);
}

function resolveDesignDnaEditorialSelection(
  archetypeCandidates: string[],
  primaryArchId: string,
  designDna: DesignDnaProvider
): ResolvedEditorialArchetypeSelection | undefined {
  if (!designDna.isAvailable()) {
    return undefined;
  }
  const dnaArch = designDna.getArchetype(primaryArchId);
  if (!dnaArch) {
    return undefined;
  }
  const provenanceVerified = isVerifiedRealProvenance(dnaArch.provenance, dnaArch.status);
  const primaryDnaRec: DesignDnaRecommendation = {
    archetypeId: dnaArch.archetypeId,
    label: dnaArch.label,
    pageCount: dnaArch.pageCount,
    heuristicAffinityScore: 1.0,
    sourceIssueId: dnaArch.provenance.issueId,
    ...(dnaArch.provenance.sourceSha256 ? { sourceSha256: dnaArch.provenance.sourceSha256 } : {}),
    designEraId: dnaArch.designEraId,
    reviewLifecycleStatus: dnaArch.provenance.reviewLifecycleStatus,
    factorRationales: ['Editoryal arketip seçimi.'],
  };
  const isConfirmed =
    dnaArch.provenance.reviewLifecycleStatus === 'approved' && provenanceVerified;
  return {
    archetypeCandidates,
    bindingStatus: isConfirmed ? 'confirmed' : 'inferred',
    primaryDnaRec,
    noMatchDiagnostics: [],
    provenanceVerified,
    notes: `Editoryal arketip seçimi (${primaryArchId}).`,
  };
}

export function resolveEditorialOverrideArchetype(options: {
  candidates: readonly string[];
  designDna: DesignDnaProvider;
  targetEraId: string;
  fallbackArchetypes?: readonly LayoutArchetype[];
  knownArchetypeIds?: ReadonlySet<string>;
}): ResolvedEditorialArchetypeSelection {
  const { candidates, designDna, fallbackArchetypes } = options;

  for (const candidateId of candidates) {
    validateEditorialArchetypeCandidate(candidateId, options);
  }

  const archetypeCandidates = [...candidates];
  const primaryArchId = archetypeCandidates[0];

  if (primaryArchId === UNASSIGNED_ARCHETYPE_ID) {
    return {
      archetypeCandidates,
      bindingStatus: 'unassigned',
      noMatchDiagnostics: [],
      provenanceVerified: false,
      notes: 'Editoryal seçimde atanmış arketip yok; sezgisel sayfa aralığı hesaplandı.',
    };
  }

  const dnaSelection = resolveDesignDnaEditorialSelection(
    archetypeCandidates,
    primaryArchId,
    designDna
  );
  if (dnaSelection) {
    return dnaSelection;
  }

  const matchedFallbackArch = fallbackArchetypes?.find((arch) => arch.archetypeId === primaryArchId);
  return {
    archetypeCandidates,
    bindingStatus: 'inferred',
    matchedFallbackArch,
    noMatchDiagnostics: [],
    provenanceVerified: false,
    notes: `Editoryal arketip seçimi (${primaryArchId}).`,
  };
}
