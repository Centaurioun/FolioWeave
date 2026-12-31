import {
  PORTABLE_PUBLICATION_PROFILE_BUNDLE_FORMAT,
  type PortablePublicationProfileBundle,
  PortablePublicationProfileBundleSchema,
  type PublicationAdSlot,
  type PublicationEraSummary,
  type PublicationExceptionRule,
  type PublicationFixedPage,
  type PublicationProfile,
  PublicationProfileSchema,
  type PublicationRecurringSection,
  type PublicationSourceDigest,
} from '../../contracts/src/r14/publication-profile.ts';
import type { ProvenanceRichLayoutArchetype, SynthesizedDesignRule } from '../../contracts/src/r14/design-dna.ts';
import { SCHEMA_VERSION } from '../../contracts/src/r14/schema-version.ts';
import { DETERMINISTIC_EXTRACTION_TIMESTAMP, computeDesignDnaSha256 } from './canonical.ts';
import { assertNoCrossEraContamination } from './eras/barrier.ts';

const ABSOLUTE_PATH_LEAK_RE = /(?:^|[\s"'])(?:\/Users\/|\/home\/|\/private\/tmp\/|[A-Za-z]:\\|\.local\/)/i;

export function deduplicateSourceDigests(
  digests: readonly PublicationSourceDigest[],
): PublicationSourceDigest[] {
  const bySha = new Map<string, PublicationSourceDigest>();
  for (const item of digests) {
    const key = item.sha256.toLowerCase();
    if (!bySha.has(key)) {
      bySha.set(key, { ...item, sha256: key });
    }
  }
  return [...bySha.values()].sort(
    (a, b) => a.sha256.localeCompare(b.sha256) || a.role.localeCompare(b.role),
  );
}

export function computeReferenceDigestSetHash(
  digests: readonly PublicationSourceDigest[],
): string {
  const canonical = deduplicateSourceDigests(digests).map((d) => ({
    sha256: d.sha256,
    role: d.role,
  }));
  return computeDesignDnaSha256(canonical);
}

export interface BuildPublicationProfileInput {
  profileId: string;
  version?: number;
  publicationId: string;
  publicationName: string;
  era: PublicationEraSummary;
  sourceDigests: readonly PublicationSourceDigest[];
  layoutArchetypes: readonly ProvenanceRichLayoutArchetype[];
  typographyRules: readonly SynthesizedDesignRule[];
  recurringSections?: readonly PublicationRecurringSection[];
  fixedPages?: readonly PublicationFixedPage[];
  adSlots?: readonly PublicationAdSlot[];
  exceptions?: readonly PublicationExceptionRule[];
  approvalStatus?: PublicationProfile['approvalStatus'];
  updatedAt?: string;
}

export function buildPublicationProfile(input: BuildPublicationProfileInput): PublicationProfile {
  assertNoCrossEraContamination(input.era.eraId, input.layoutArchetypes);
  assertNoCrossEraContamination(input.era.eraId, input.typographyRules);

  const uniqueDigests = deduplicateSourceDigests(input.sourceDigests);
  const referenceDigestSetHash = computeReferenceDigestSetHash(uniqueDigests);
  const sortedArchetypes = [...input.layoutArchetypes].sort((a, b) =>
    a.archetypeId.localeCompare(b.archetypeId),
  );
  const sortedRules = [...input.typographyRules].sort((a, b) =>
    a.ruleId.localeCompare(b.ruleId),
  );

  return PublicationProfileSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    profileId: input.profileId,
    version: input.version ?? 1,
    publicationId: input.publicationId,
    publicationName: input.publicationName,
    era: input.era,
    sourceDigests: uniqueDigests,
    layoutArchetypes: sortedArchetypes,
    typographyRules: sortedRules,
    recurringSections: [...(input.recurringSections ?? [])],
    fixedPages: [...(input.fixedPages ?? [])],
    adSlots: [...(input.adSlots ?? [])],
    exceptions: [...(input.exceptions ?? [])],
    invalidatedByReferenceChange: false,
    referenceDigestSetHash,
    approvalStatus: input.approvalStatus ?? 'draft',
    updatedAt: input.updatedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
  });
}

export function approvePublicationProfile(
  profile: PublicationProfile,
  updatedAt = new Date().toISOString(),
): PublicationProfile {
  const parsed = PublicationProfileSchema.parse(profile);
  const currentHash = computeReferenceDigestSetHash(parsed.sourceDigests);
  if (parsed.sourceDigests.length === 0) {
    throw new Error('PUBLICATION_PROFILE_NO_SOURCES: Onay için en az bir kaynak özeti gereklidir.');
  }
  if (
    parsed.invalidatedByReferenceChange ||
    parsed.approvalStatus === 'invalidated' ||
    (parsed.referenceDigestSetHash && parsed.referenceDigestSetHash !== currentHash)
  ) {
    throw new Error(
      'PUBLICATION_PROFILE_INVALIDATED: Referans, dönem veya sürüm değişikliği nedeniyle profil yeniden inceleme gerektirir.',
    );
  }
  return PublicationProfileSchema.parse({
    ...parsed,
    approvalStatus: 'editor-reviewed',
    referenceDigestSetHash: currentHash,
    updatedAt,
  });
}

export interface ProfileInvalidationCheck {
  invalidated: boolean;
  reasons: string[];
  profile: PublicationProfile;
}

export function reconcilePublicationProfileWithReferences(
  profile: PublicationProfile,
  params: {
    currentSourceDigests?: readonly PublicationSourceDigest[];
    expectedEraId?: string;
    expectedVersion?: number;
    updatedAt?: string;
  },
): ProfileInvalidationCheck {
  const parsed = PublicationProfileSchema.parse(profile);
  const reasons: string[] = [];

  if (params.expectedEraId !== undefined && params.expectedEraId !== parsed.era.eraId) {
    reasons.push(`era-changed:${parsed.era.eraId}->${params.expectedEraId}`);
  }
  if (params.expectedVersion !== undefined && params.expectedVersion !== parsed.version) {
    reasons.push(`version-changed:v${parsed.version}->v${params.expectedVersion}`);
  }
  if (params.currentSourceDigests !== undefined) {
    const nextHash = computeReferenceDigestSetHash(params.currentSourceDigests);
    const prevHash = parsed.referenceDigestSetHash ?? computeReferenceDigestSetHash(parsed.sourceDigests);
    if (nextHash !== prevHash) {
      reasons.push(`reference-digests-changed:${prevHash.slice(0, 12)}->${nextHash.slice(0, 12)}`);
    }
  }

  if (reasons.length === 0) {
    return { invalidated: false, reasons: [], profile: parsed };
  }

  const nextProfile = PublicationProfileSchema.parse({
    ...parsed,
    invalidatedByReferenceChange: true,
    approvalStatus: 'invalidated',
    updatedAt: params.updatedAt ?? parsed.updatedAt,
  });
  return { invalidated: true, reasons, profile: nextProfile };
}

function assertNoPrivatePathLeak(profile: PublicationProfile): void {
  const serialized = JSON.stringify(profile);
  if (ABSOLUTE_PATH_LEAK_RE.test(serialized)) {
    throw new Error(
      'PRIVATE_ASSET_PATH_LEAK: Taşınabilir yayın profili yerel veya özel dosya yolu içeremez.',
    );
  }
}

export function exportPortablePublicationProfileBundle(
  profileInput: PublicationProfile,
  exportedAt = new Date().toISOString(),
): PortablePublicationProfileBundle {
  const profile = PublicationProfileSchema.parse(profileInput);
  assertNoCrossEraContamination(profile.era.eraId, profile.layoutArchetypes);
  assertNoCrossEraContamination(profile.era.eraId, profile.typographyRules);
  assertNoPrivatePathLeak(profile);

  const profileSha256 = computeDesignDnaSha256(profile);
  return PortablePublicationProfileBundleSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    bundleFormat: PORTABLE_PUBLICATION_PROFILE_BUNDLE_FORMAT,
    exportedAt,
    profileSha256,
    portableRulesOnly: true,
    excludesPrivateAssets: true,
    profile,
  });
}

export function migratePublicationProfile(
  profileInput: PublicationProfile,
  nextVersion: number,
  patch?: {
    era?: PublicationEraSummary;
    sourceDigests?: readonly PublicationSourceDigest[];
    recurringSections?: readonly PublicationRecurringSection[];
    fixedPages?: readonly PublicationFixedPage[];
    adSlots?: readonly PublicationAdSlot[];
    exceptions?: readonly PublicationExceptionRule[];
    updatedAt?: string;
  },
): PublicationProfile {
  const current = PublicationProfileSchema.parse(profileInput);
  if (!Number.isInteger(nextVersion) || nextVersion <= current.version) {
    throw new Error(
      `PUBLICATION_PROFILE_VERSION_REGRESSION: Yeni sürüm (${nextVersion}) mevcut sürümden (v${current.version}) büyük olmalıdır.`,
    );
  }

  const nextEra = patch?.era ?? current.era;
  const nextDigests = patch?.sourceDigests
    ? deduplicateSourceDigests(patch.sourceDigests)
    : current.sourceDigests;
  const nextDigestHash = computeReferenceDigestSetHash(nextDigests);
  const eraChanged = nextEra.eraId !== current.era.eraId;
  const digestChanged =
    nextDigestHash !== (current.referenceDigestSetHash ?? computeReferenceDigestSetHash(current.sourceDigests));

  return PublicationProfileSchema.parse({
    ...current,
    version: nextVersion,
    era: nextEra,
    sourceDigests: nextDigests,
    recurringSections: [...(patch?.recurringSections ?? current.recurringSections)],
    fixedPages: [...(patch?.fixedPages ?? current.fixedPages)],
    adSlots: [...(patch?.adSlots ?? current.adSlots)],
    exceptions: [...(patch?.exceptions ?? current.exceptions)],
    referenceDigestSetHash: nextDigestHash,
    invalidatedByReferenceChange: current.invalidatedByReferenceChange || eraChanged || digestChanged,
    approvalStatus:
      current.invalidatedByReferenceChange || eraChanged || digestChanged ? 'invalidated' : 'draft',
    updatedAt: patch?.updatedAt ?? new Date().toISOString(),
  });
}

export function importPortablePublicationProfileBundle(
  rawBundle: unknown,
  options?: {
    expectedPublicationId?: string;
    expectedSourceDigests?: readonly PublicationSourceDigest[];
    targetVersion?: number;
    updatedAt?: string;
  },
): {
  bundle: PortablePublicationProfileBundle;
  profile: PublicationProfile;
  invalidatedReasons: string[];
} {
  const bundle = PortablePublicationProfileBundleSchema.parse(rawBundle);
  const expectedSha = computeDesignDnaSha256(bundle.profile);
  if (bundle.profileSha256.toLowerCase() !== expectedSha.toLowerCase()) {
    throw new Error(
      `PUBLICATION_PROFILE_DIGEST_MISMATCH: Beklenen özet ${expectedSha}, gelen ${bundle.profileSha256}.`,
    );
  }
  assertNoPrivatePathLeak(bundle.profile);
  assertNoCrossEraContamination(bundle.profile.era.eraId, bundle.profile.layoutArchetypes);
  assertNoCrossEraContamination(bundle.profile.era.eraId, bundle.profile.typographyRules);

  if (options?.expectedPublicationId && bundle.profile.publicationId !== options.expectedPublicationId) {
    throw new Error(
      `PUBLICATION_PROFILE_ID_MISMATCH: Profil "${bundle.profile.publicationId}" yayın kimliğine ait, beklenen "${options.expectedPublicationId}".`,
    );
  }

  let profile = bundle.profile;
  const check = reconcilePublicationProfileWithReferences(profile, {
    currentSourceDigests: options?.expectedSourceDigests,
    updatedAt: options?.updatedAt,
  });
  profile = check.profile;

  if (options?.targetVersion !== undefined && options.targetVersion > profile.version) {
    profile = migratePublicationProfile(profile, options.targetVersion, {
      updatedAt: options.updatedAt,
    });
  }

  return {
    bundle,
    profile,
    invalidatedReasons: check.reasons,
  };
}
