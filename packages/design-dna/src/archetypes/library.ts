import { SCHEMA_VERSION, type EditorialContentRole } from '../../../contracts/src/common.ts';
import {
  ArchetypeLibrarySchema,
  type ArchetypeLibrary,
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
} from '../../../contracts/src/design-dna.ts';
import { DETERMINISTIC_EXTRACTION_TIMESTAMP } from '../canonical.ts';
import { filterByDesignEraStrict } from '../eras/barrier.ts';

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
