import { SCHEMA_VERSION, type EditorialContentRole } from '../../../contracts/src/common.ts';
import {
  ArchetypeLibrarySchema,
  ProvenanceRichLayoutArchetypeSchema,
  SynthesizedDesignRuleSchema,
  type ArchetypeLibrary,
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
} from '../../../contracts/src/design-dna.ts';
import { DETERMINISTIC_EXTRACTION_TIMESTAMP } from '../canonical.ts';
import { assertNoCrossEraContamination, filterByDesignEraStrict } from '../eras/barrier.ts';

/**
 * Human review transition input for Design DNA archetypes and rules.
 *
 * Contract:
 * - Review decisions are intentionally reversible (`inferred-candidate` → `approved` | `rejected`,
 *   `approved` ↔ `rejected`, and repeated same-decision re-reviews are all permitted).
 * - `provenance.reviewedBy` and `provenance.reviewNote` store ONLY the latest review decision
 *   metadata (current state); this store does not persist an append-only review history ledger.
 * - Items with `status === 'sample-only'` or `provenance.reviewLifecycleStatus === 'sample'`
 *   are immutable and always refuse review transitions (`DESIGN_DNA_SAMPLE_IMMUTABLE`).
 */
export interface DesignDnaReviewTransitionInput {
  decision: 'approved' | 'rejected';
  actorId: string;
  reason: string;
  reviewedAt?: string;
  expectedEraId?: string;
}

export class ArchetypeLibraryStore {
  private libraryId: string;
  private publicationName: string;
  private archetypesMap = new Map<string, ProvenanceRichLayoutArchetype>();
  private rulesMap = new Map<string, SynthesizedDesignRule>();
  private updatedAt: string;

  constructor(
    libraryId = 'folioweave-design-dna-library',
    publicationName = 'FolioWeave Publication',
    updatedAt = DETERMINISTIC_EXTRACTION_TIMESTAMP
  ) {
    this.libraryId = libraryId;
    this.publicationName = publicationName;
    this.updatedAt = updatedAt;
  }

  registerArchetype(archetype: ProvenanceRichLayoutArchetype, updatedAt?: string): void {
    this.archetypesMap.set(archetype.archetypeId, archetype);
    if (updatedAt !== undefined) {
      this.updatedAt = updatedAt;
    }
  }

  registerRule(rule: SynthesizedDesignRule, updatedAt?: string): void {
    this.rulesMap.set(rule.ruleId, rule);
    if (updatedAt !== undefined) {
      this.updatedAt = updatedAt;
    }
  }

  getArchetype(archetypeId: string): ProvenanceRichLayoutArchetype | undefined {
    return this.archetypesMap.get(archetypeId);
  }

  getRule(ruleId: string): SynthesizedDesignRule | undefined {
    return this.rulesMap.get(ruleId);
  }

  reviewArchetype(
    archetypeId: string,
    input: DesignDnaReviewTransitionInput
  ): ProvenanceRichLayoutArchetype {
    const existing = this.archetypesMap.get(archetypeId);
    if (!existing) {
      throw new Error(`DESIGN_DNA_ARCHETYPE_NOT_FOUND: "${archetypeId}" arketipi bulunamadı.`);
    }
    const actorId = input.actorId.trim();
    const reason = input.reason.trim();
    if (!actorId) {
      throw new Error('DESIGN_DNA_REVIEW_ACTOR_REQUIRED: İncelemeyi yapan kişi (actorId) zorunludur.');
    }
    if (!reason) {
      throw new Error('DESIGN_DNA_REVIEW_REASON_REQUIRED: İnceleme gerekçesi (reason) zorunludur.');
    }
    if (input.expectedEraId !== undefined) {
      assertNoCrossEraContamination(input.expectedEraId, existing);
    }
    if (existing.status === 'sample-only' || existing.provenance.reviewLifecycleStatus === 'sample') {
      throw new Error(
        `DESIGN_DNA_SAMPLE_IMMUTABLE: "${archetypeId}" örnek veri arketipi onaylanamaz veya değiştirilemez.`
      );
    }

    const updated = ProvenanceRichLayoutArchetypeSchema.parse({
      ...existing,
      status: input.decision,
      provenance: {
        ...existing.provenance,
        reviewLifecycleStatus: input.decision,
        reviewedBy: actorId,
        reviewNote: reason,
      },
    });
    this.archetypesMap.set(archetypeId, updated);
    this.updatedAt = input.reviewedAt ?? new Date().toISOString();
    return updated;
  }

  reviewRule(
    ruleId: string,
    input: DesignDnaReviewTransitionInput
  ): SynthesizedDesignRule {
    const existing = this.rulesMap.get(ruleId);
    if (!existing) {
      throw new Error(`DESIGN_DNA_RULE_NOT_FOUND: "${ruleId}" kuralı bulunamadı.`);
    }
    const actorId = input.actorId.trim();
    const reason = input.reason.trim();
    if (!actorId) {
      throw new Error('DESIGN_DNA_REVIEW_ACTOR_REQUIRED: İncelemeyi yapan kişi (actorId) zorunludur.');
    }
    if (!reason) {
      throw new Error('DESIGN_DNA_REVIEW_REASON_REQUIRED: İnceleme gerekçesi (reason) zorunludur.');
    }
    if (input.expectedEraId !== undefined) {
      assertNoCrossEraContamination(input.expectedEraId, existing);
    }
    if (existing.status === 'sample-only' || existing.provenance.reviewLifecycleStatus === 'sample') {
      throw new Error(
        `DESIGN_DNA_SAMPLE_IMMUTABLE: "${ruleId}" örnek veri kuralı onaylanamaz veya değiştirilemez.`
      );
    }

    const updated = SynthesizedDesignRuleSchema.parse({
      ...existing,
      status: input.decision,
      confidenceAvailability: existing.confidenceAvailability ?? 'uncalibrated',
      provenance: {
        ...existing.provenance,
        reviewLifecycleStatus: input.decision,
        reviewedBy: actorId,
        reviewNote: reason,
      },
    });
    this.rulesMap.set(ruleId, updated);
    this.updatedAt = input.reviewedAt ?? new Date().toISOString();
    return updated;
  }

  getAllArchetypes(): ProvenanceRichLayoutArchetype[] {
    return Array.from(this.archetypesMap.values()).sort((a, b) =>
      a.archetypeId.localeCompare(b.archetypeId)
    );
  }

  getArchetypesForEra(eraId: string): ProvenanceRichLayoutArchetype[] {
    return filterByDesignEraStrict(eraId, this.getAllArchetypes());
  }

  getArchetypesForRole(
    role: EditorialContentRole,
    eraId?: string
  ): ProvenanceRichLayoutArchetype[] {
    const roleFiltered = this.getAllArchetypes().filter((a) => a.contentRole === role);
    if (eraId !== undefined) {
      return filterByDesignEraStrict(eraId, roleFiltered);
    }
    return roleFiltered;
  }

  getRulesForEra(eraId: string): SynthesizedDesignRule[] {
    return filterByDesignEraStrict(eraId, this.getAllRules());
  }

  getAllRules(): SynthesizedDesignRule[] {
    return Array.from(this.rulesMap.values()).sort((a, b) =>
      a.ruleId.localeCompare(b.ruleId)
    );
  }

  toJSON(): ArchetypeLibrary {
    const raw: ArchetypeLibrary = {
      schemaVersion: SCHEMA_VERSION,
      libraryId: this.libraryId,
      publicationName: this.publicationName,
      updatedAt: this.updatedAt,
      archetypes: this.getAllArchetypes(),
      rules: this.getAllRules(),
    };
    return ArchetypeLibrarySchema.parse(raw);
  }

  static fromJSON(data: unknown): ArchetypeLibraryStore {
    const validated = ArchetypeLibrarySchema.parse(data);
    const store = new ArchetypeLibraryStore(
      validated.libraryId,
      validated.publicationName,
      validated.updatedAt
    );
    for (const arch of validated.archetypes) {
      store.registerArchetype(arch);
    }
    for (const rule of validated.rules) {
      store.registerRule(rule);
    }
    return store;
  }
}
