import type { DesignProfile } from '../../packages/contracts/src/index.ts';
import { ArchetypeLibraryStore } from '../../packages/design-dna/src/index.ts';
import {
  assertDesignDnaStateVersion,
  buildProjectDesignDnaSummary,
  PersistedProjectDesignDnaStateSchema,
  syncDesignProfileFromLibrary,
  type PersistedProjectDesignDnaState,
  type ProjectDesignDnaSummary,
} from './design-dna-state.ts';

export interface DesignDnaReviewInput {
  decision: 'approved' | 'rejected';
  actorId: string;
  reason: string;
  expectedEraId?: string;
  expectedStateVersion: number;
}

export function applyDesignDnaReviewTransition<TUpdated>(input: {
  state: PersistedProjectDesignDnaState;
  existingProfile: DesignProfile;
  review: DesignDnaReviewInput;
  applyToStore: (store: ArchetypeLibraryStore, expectedEraId: string) => TUpdated;
}): {
  updated: TUpdated;
  nextState: PersistedProjectDesignDnaState;
  nextProfile: DesignProfile;
  responseProfile: DesignProfile;
  designDna: ProjectDesignDnaSummary;
} {
  const { state, existingProfile, review, applyToStore } = input;
  assertDesignDnaStateVersion(state, review.expectedStateVersion);

  const store = ArchetypeLibraryStore.fromJSON(state.library);
  const updated = applyToStore(store, review.expectedEraId ?? state.activeEraId);
  const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
    ...state,
    stateVersion: state.stateVersion + 1,
    library: store.toJSON(),
  });
  const nextProfile = syncDesignProfileFromLibrary({
    existingProfile,
    state: nextState,
  });
  const responseEraId = review.expectedEraId?.trim() || nextState.activeEraId;
  const responseProfile =
    responseEraId !== nextState.activeEraId
      ? syncDesignProfileFromLibrary({
          existingProfile: nextProfile,
          state: nextState,
          eraId: responseEraId,
        })
      : nextProfile;

  return {
    updated,
    nextState,
    nextProfile,
    responseProfile,
    designDna: buildProjectDesignDnaSummary(nextState, responseEraId),
  };
}

export function transitionActiveDesignEraState(input: {
  state: PersistedProjectDesignDnaState;
  existingProfile: DesignProfile;
  eraId: string;
  expectedStateVersion: number;
}): {
  nextState: PersistedProjectDesignDnaState;
  nextProfile: DesignProfile;
  designDna: ProjectDesignDnaSummary;
} {
  const { state, existingProfile, eraId, expectedStateVersion } = input;
  assertDesignDnaStateVersion(state, expectedStateVersion);

  const normalizedEraId = eraId.trim();
  const hasEraMetadata = state.eras.some((era) => era.eraId === normalizedEraId);
  const hasEraLibraryItems =
    state.library.archetypes.some((arch) => arch.designEraId === normalizedEraId) ||
    state.library.rules.some((rule) => rule.designEraId === normalizedEraId);
  if (!hasEraMetadata && !hasEraLibraryItems) {
    throw new Error(
      `DESIGN_DNA_ERA_NOT_FOUND: "${normalizedEraId}" kimlikli tasarım dönemi bulunamadı.`
    );
  }

  const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
    ...state,
    stateVersion: state.stateVersion + 1,
    activeEraId: normalizedEraId,
  });
  const nextProfile = syncDesignProfileFromLibrary({
    existingProfile,
    state: nextState,
  });

  return {
    nextState,
    nextProfile,
    designDna: buildProjectDesignDnaSummary(nextState),
  };
}
