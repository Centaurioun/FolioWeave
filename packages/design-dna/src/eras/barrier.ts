import {
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
} from '../../../contracts/src/index.ts';

export type EraScopedCandidate =
  | ProvenanceRichLayoutArchetype
  | SynthesizedDesignRule
  | { designEraId: string; archetypeId?: string; ruleId?: string; entryId?: string };

function candidateIdentifier(item: EraScopedCandidate): string {
  if ('archetypeId' in item && item.archetypeId) return item.archetypeId;
  if ('ruleId' in item && item.ruleId) return item.ruleId;
  if ('entryId' in item && item.entryId) return item.entryId;
  return 'unknown-candidate';
}

function isNonEmptyEraId(eraId: unknown): eraId is string {
  return typeof eraId === 'string' && eraId.trim().length > 0 && eraId === eraId.trim();
}

/**
 * Anti-Contamination Runtime Barrier:
 * Prevents silent mixing, averaging, or clustering of layout archetypes, rules,
 * or corpus records across incompatible publication design eras.
 */
export function assertNoCrossEraContamination(
  targetEraId: string,
  candidate: EraScopedCandidate | ReadonlyArray<EraScopedCandidate>
): void {
  if (!isNonEmptyEraId(targetEraId)) {
    throw new Error(
      'CROSS_ERA_CONTAMINATION_PREVENTED: Hedef tasarım dönemi kimliği (targetEraId) boş veya geçersiz olamaz.'
    );
  }

  const candidates = Array.isArray(candidate) ? candidate : [candidate];

  for (const item of candidates) {
    if (!isNonEmptyEraId(item.designEraId) || item.designEraId !== targetEraId) {
      const id = candidateIdentifier(item);
      throw new Error(
        `CROSS_ERA_CONTAMINATION_PREVENTED: "${id}" arketipi ` +
        `"${String(item.designEraId)}" dönemine ait; hedef dönem ("${targetEraId}") ile ` +
        `karıştırılamaz veya öneri havuzuna dahil edilemez.`
      );
    }
  }
}

/**
 * Strict era-isolated filter guaranteeing zero cross-era leakage when querying
 * or filtering Design DNA records by target era. Fails closed (returns empty)
 * if targetEraId is empty or malformed.
 */
export function filterByDesignEraStrict<T extends { designEraId: string }>(
  targetEraId: string,
  candidates: readonly T[]
): T[] {
  if (!isNonEmptyEraId(targetEraId)) {
    return [];
  }
  const matched = candidates.filter(
    (item) => isNonEmptyEraId(item.designEraId) && item.designEraId === targetEraId
  );
  assertNoCrossEraContamination(targetEraId, matched);
  return matched;
}

/**
 * Queries era-scoped records with optional strict rejection if any candidate
 * in the input pool belongs to another era.
 */
export function queryEraScopedRecords<T extends { designEraId: string }>(
  targetEraId: string,
  candidates: readonly T[],
  options: { rejectCrossEraInput?: boolean } = {}
): T[] {
  if (!isNonEmptyEraId(targetEraId)) {
    if (options.rejectCrossEraInput) {
      assertNoCrossEraContamination(targetEraId, []);
    }
    return [];
  }
  if (options.rejectCrossEraInput) {
    assertNoCrossEraContamination(targetEraId, candidates);
  }
  return filterByDesignEraStrict(targetEraId, candidates);
}
