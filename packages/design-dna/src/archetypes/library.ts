import {
  SCHEMA_VERSION,
  ArchetypeLibrary,
  ArchetypeLibrarySchema,
  EditorialContentRole,
  ProvenanceRichLayoutArchetype,
  SynthesizedDesignRule,
} from '../../../contracts/src/index.ts';

export class ArchetypeLibraryStore {
  private libraryId: string;
  private publicationName: string;
  private archetypesMap = new Map<string, ProvenanceRichLayoutArchetype>();
  private rulesMap = new Map<string, SynthesizedDesignRule>();
  private updatedAt: string;

  constructor(libraryId = 'folioweave-design-dna-library', publicationName = 'FolioWeave Publication') {
    this.libraryId = libraryId;
    this.publicationName = publicationName;
    this.updatedAt = new Date().toISOString();
  }

  registerArchetype(archetype: ProvenanceRichLayoutArchetype): void {
    this.archetypesMap.set(archetype.archetypeId, archetype);
    this.updatedAt = new Date().toISOString();
  }

  registerRule(rule: SynthesizedDesignRule): void {
    this.rulesMap.set(rule.ruleId, rule);
    this.updatedAt = new Date().toISOString();
  }

  getArchetype(archetypeId: string): ProvenanceRichLayoutArchetype | undefined {
    return this.archetypesMap.get(archetypeId);
  }

  getAllArchetypes(): ProvenanceRichLayoutArchetype[] {
    return Array.from(this.archetypesMap.values());
  }

  getArchetypesForEra(eraId: string): ProvenanceRichLayoutArchetype[] {
    return this.getAllArchetypes().filter((a) => a.designEraId === eraId);
  }

  getArchetypesForRole(
    role: EditorialContentRole,
    eraId?: string
  ): ProvenanceRichLayoutArchetype[] {
    return this.getAllArchetypes().filter((a) => {
      const roleMatches = a.contentRole === role;
      if (!roleMatches) return false;
      if (eraId && a.designEraId !== eraId) return false;
      return true;
    });
  }

  getRulesForEra(eraId: string): SynthesizedDesignRule[] {
    return Array.from(this.rulesMap.values()).filter((r) => r.designEraId === eraId);
  }

  getAllRules(): SynthesizedDesignRule[] {
    return Array.from(this.rulesMap.values());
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
    const store = new ArchetypeLibraryStore(validated.libraryId, validated.publicationName);
    store.updatedAt = validated.updatedAt;
    for (const arch of validated.archetypes) {
      store.registerArchetype(arch);
    }
    for (const rule of validated.rules) {
      store.registerRule(rule);
    }
    return store;
  }
}
