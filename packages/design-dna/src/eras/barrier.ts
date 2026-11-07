import { ProvenanceRichLayoutArchetype } from '../../../contracts/src/index.ts';

/**
 * Anti-Contamination Runtime Barrier:
 * Prevents silent mixing, averaging, or clustering of layout archetypes
 * across incompatible publication design eras.
 */
export function assertNoCrossEraContamination(
  targetEraId: string,
  candidate: ProvenanceRichLayoutArchetype | ProvenanceRichLayoutArchetype[]
): void {
  const candidates = Array.isArray(candidate) ? candidate : [candidate];

  for (const item of candidates) {
    if (item.designEraId !== targetEraId) {
      throw new Error(
        `CROSS_ERA_CONTAMINATION_PREVENTED: "${item.archetypeId}" arketipi ` +
        `"${item.designEraId}" dönemine ait; hedef dönem ("${targetEraId}") ile ` +
        `karıştırılamaz veya öneri havuzuna dahil edilemez.`
      );
    }
  }
}
