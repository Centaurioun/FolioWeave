import { ProvenanceRichLayoutArchetype } from '../../contracts/src/index.ts';

/**
 * Projects a Design DNA record to the offline planner's duck-typed input shape.
 * The planner has its own optional top-level status field; approval authority
 * remains the shared provenance.reviewLifecycleStatus field.
 */
export function toOfflinePlanningArchetype(
  archetype: ProvenanceRichLayoutArchetype
): Omit<ProvenanceRichLayoutArchetype, 'status'> | null {
  if (archetype.status === 'rejected' && archetype.provenance.reviewLifecycleStatus !== 'rejected') return null;
  const { status: _status, ...planningInput } = archetype;
  return planningInput;
}
