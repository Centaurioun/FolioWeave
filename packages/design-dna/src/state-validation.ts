import type {
  DesignEra,
  ProvenanceRichLayoutArchetype,
  SynthesizedDesignRule,
} from '../../contracts/src/r14/design-dna.ts';
import type { IdmlInspectionReport } from '../../contracts/src/r14/idml-inspection.ts';
import { ArchetypeLibraryStore } from './archetypes/library.ts';

function assertOwnedSourceHash(
  ownedIdmlSha256s: ReadonlySet<string>,
  hash: string,
  errorMessage: string,
): void {
  if (!ownedIdmlSha256s.has(hash.toLowerCase())) {
    throw new Error(errorMessage);
  }
}

export function validateDesignDnaEraProvenance(
  projectId: string,
  publicationName: string,
  eras: ReadonlyArray<DesignEra>,
  ownedIdmlSha256s: ReadonlySet<string>,
): void {
  const seenEraIds = new Set<string>();
  for (const era of eras) {
    if (seenEraIds.has(era.eraId)) {
      throw new Error(`PERSISTED_DESIGN_DNA_DUPLICATE_ERA: Duplicate era "${era.eraId}" in project "${projectId}".`);
    }
    seenEraIds.add(era.eraId);
    if (era.publicationName !== publicationName) {
      throw new Error(`PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH: Era "${era.eraId}" publication "${era.publicationName}" does not match owning project "${projectId}" publication "${publicationName}".`);
    }
    if (era.contributingIssueHashes.length === 0) {
      throw new Error(`PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Era "${era.eraId}" in project "${projectId}" has no contributing issue hashes.`);
    }
    for (const hash of era.contributingIssueHashes) {
      assertOwnedSourceHash(ownedIdmlSha256s, hash, `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Era "${era.eraId}" references source hash "${hash}" not owned by project "${projectId}".`);
    }
  }
}

function validateArchetypeEntries(
  projectId: string,
  archetypes: readonly ProvenanceRichLayoutArchetype[],
  ownedIdmlSha256s: ReadonlySet<string>,
): void {
  for (const archetype of archetypes) {
    assertOwnedSourceHash(
      ownedIdmlSha256s,
      archetype.provenance.sourceSha256,
      `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Archetype "${archetype.archetypeId}" references source hash "${archetype.provenance.sourceSha256}" not owned by project "${projectId}".`,
    );
    for (const sec of archetype.secondaryEvidence ?? []) {
      assertOwnedSourceHash(
        ownedIdmlSha256s,
        sec.sourceSha256,
        `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Archetype "${archetype.archetypeId}" secondary evidence references source hash "${sec.sourceSha256}" not owned by project "${projectId}".`,
      );
    }
  }
}

function validateRuleEntries(
  projectId: string,
  rules: readonly SynthesizedDesignRule[],
  ownedIdmlSha256s: ReadonlySet<string>,
): void {
  for (const rule of rules) {
    assertOwnedSourceHash(
      ownedIdmlSha256s,
      rule.provenance.sourceSha256,
      `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Rule "${rule.ruleId}" references source hash "${rule.provenance.sourceSha256}" not owned by project "${projectId}".`,
    );
    for (const src of rule.supportingSources ?? []) {
      assertOwnedSourceHash(
        ownedIdmlSha256s,
        src.sourceFileHash,
        `PERSISTED_DESIGN_DNA_PROVENANCE_MISMATCH: Rule "${rule.ruleId}" supporting source references hash "${src.sourceFileHash}" not owned by project "${projectId}".`,
      );
    }
  }
}

export function validateDesignDnaLibraryProvenance(
  projectId: string,
  library: { archetypes: readonly ProvenanceRichLayoutArchetype[]; rules: readonly SynthesizedDesignRule[] },
  ownedIdmlSha256s: ReadonlySet<string>,
): void {
  validateArchetypeEntries(projectId, library.archetypes, ownedIdmlSha256s);
  validateRuleEntries(projectId, library.rules, ownedIdmlSha256s);
}

export function registerExtractedEraArtifacts(params: {
  store: ArchetypeLibraryStore;
  featuresList: ReadonlyArray<{ sha256: string } & Parameters<typeof import('./archetypes/derivation.ts').deriveLayoutArchetypes>[0]>;
  eraId: string;
  defaultEraId: string;
  extractedAt: string;
  deriveArchetypes: typeof import('./archetypes/derivation.ts').deriveLayoutArchetypes;
  synthesizeRules: typeof import('./archetypes/rules.ts').synthesizeDesignRules;
  preserveReview: <T extends { designEraId: string; status: ProvenanceRichLayoutArchetype['status']; provenance: ProvenanceRichLayoutArchetype['provenance'] }>(
    existing: T | undefined,
    candidate: T,
    eraId: string,
  ) => T;
}): { contributingIssueHashes: string[]; eraArchetypeIds: string[] } {
  const { store, featuresList, eraId, defaultEraId, extractedAt, deriveArchetypes, synthesizeRules, preserveReview } = params;
  const contributingIssueHashes = [
    ...new Set(featuresList.map((f) => f.sha256.toLowerCase()).filter((h) => /^[0-9a-f]{64}$/i.test(h))),
  ].sort((a, b) => a.localeCompare(b));

  const eraArchetypeIds: string[] = [];
  const safeEraSuffix = eraId.toLowerCase().replace(/[^a-z0-9_-]/g, '_');

  for (const features of featuresList) {
    for (const candidate of deriveArchetypes(features, eraId, { extractedAt })) {
      const scopedId = eraId === defaultEraId ? candidate.archetypeId : `${candidate.archetypeId}_${safeEraSuffix}`;
      store.registerArchetype(
        preserveReview(store.getArchetype(scopedId), { ...candidate, archetypeId: scopedId }, eraId),
        extractedAt,
      );
      eraArchetypeIds.push(scopedId);
    }
  }

  for (const rule of synthesizeRules([...featuresList], { eraId, contributingIssueHashes }, { extractedAt })) {
    store.registerRule(preserveReview(store.getRule(rule.ruleId), rule, eraId), extractedAt);
  }

  return { contributingIssueHashes, eraArchetypeIds };
}

export function assertProjectDnaReportsReady(
  reports: readonly IdmlInspectionReport[],
): IdmlInspectionReport[] {
  if (reports.length === 0) {
    throw new Error(
      'IDML_KAYNAGI_BULUNAMADI: Tasarım DNA\'sı çıkarmak için önce en az bir geçerli .idml dosyası içe aktarılmalıdır.',
    );
  }
  return [...reports].sort((a, b) => a.fileId.localeCompare(b.fileId));
}
