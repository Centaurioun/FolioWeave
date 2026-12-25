import {
  ArchetypeRetrievalRequestSchema,
  ArchetypeRetrievalResultSchema,
  type ArchetypeRetrievalRequest,
  type ArchetypeRetrievalResult,
  type ArchetypeLibrary,
  type NoMatchDiagnosticReason,
  type ScoredCandidateArchetype,
  type ProvenanceRichLayoutArchetype,
} from '../../../contracts/src/design-dna.ts';
import { ArchetypeLibraryStore } from '../archetypes/library.ts';
import { assertNoCrossEraContamination, filterByDesignEraStrict } from '../eras/barrier.ts';
import { evaluateHardConstraints } from './filters.ts';
import { scoreCandidateArchetype } from './scoring.ts';

function getArchetypesList(
  library: ArchetypeLibraryStore | ArchetypeLibrary
): ProvenanceRichLayoutArchetype[] {
  if (library instanceof ArchetypeLibraryStore) {
    return library.getAllArchetypes();
  }
  return library.archetypes;
}

export function rankArchetypesForContent(
  rawRequest: ArchetypeRetrievalRequest,
  library: ArchetypeLibraryStore | ArchetypeLibrary
): ArchetypeRetrievalResult {
  const request = ArchetypeRetrievalRequestSchema.parse(rawRequest);
  const allArchetypes = getArchetypesList(library);

  // 1. Filter archetypes belonging to target design era via strict barrier (0 cross-era leakage)
  const eraArchetypes = filterByDesignEraStrict(request.targetDesignEraId, allArchetypes);
  assertNoCrossEraContamination(request.targetDesignEraId, eraArchetypes);

  if (eraArchetypes.length === 0) {
    const noMatchResult: ArchetypeRetrievalResult = {
      status: 'no-match',
      requestId: request.requestId,
      targetDesignEraId: request.targetDesignEraId,
      diagnosticReasons: [
        {
          code: 'NO_ARCHETYPES_IN_ERA',
          message: `Talep edilen "${request.targetDesignEraId}" döneminde kayıtlı arketip bulunamadı.`,
          disqualificationDetail: `archetypes_in_era_count: 0`,
        },
      ],
      closestDisqualifiedCandidates: [],
      recommendedAction:
        'Hedef dönem için IDML şablonlarından arketip çıkarımı yapın veya geçerli bir dönem seçin.',
    };
    return ArchetypeRetrievalResultSchema.parse(noMatchResult);
  }

  // 2. Evaluate hard constraints for all era archetypes
  const passedCandidates: ProvenanceRichLayoutArchetype[] = [];
  const diagnosticReasons: NoMatchDiagnosticReason[] = [];
  const disqualifiedScored: ScoredCandidateArchetype[] = [];

  for (const candidate of eraArchetypes) {
    const hardEval = evaluateHardConstraints(candidate, request);
    if (hardEval.passed) {
      passedCandidates.push(candidate);
    } else {
      if (hardEval.reason) {
        diagnosticReasons.push(hardEval.reason);
      }
      // Calculate provisional score for diagnostic explanation
      const provisionalScore = scoreCandidateArchetype(candidate, request, 999);
      disqualifiedScored.push(provisionalScore);
    }
  }

  // If all candidates failed hard constraints
  if (passedCandidates.length === 0) {
    // Sort disqualified by preliminary score descending to show closest
    disqualifiedScored.sort((a, b) => b.overallScore - a.overallScore);
    const closest = disqualifiedScored.slice(0, 3);

    const primaryReason = diagnosticReasons[0] || {
      code: 'HARD_CONSTRAINT_VIOLATION',
      message: 'Mevcut arketiplerin hiçbiri zorunlu kısıtları karşılayamadı.',
    };

    const noMatchResult: ArchetypeRetrievalResult = {
      status: 'no-match',
      requestId: request.requestId,
      targetDesignEraId: request.targetDesignEraId,
      diagnosticReasons: diagnosticReasons.length > 0 ? diagnosticReasons : [primaryReason],
      closestDisqualifiedCandidates: closest,
      recommendedAction:
        'Makale hacmini arketip kapasitesine uygun olacak şekilde düzenleyin veya yeni bir mizanpaj şablonu tanımlayın.',
    };
    return ArchetypeRetrievalResultSchema.parse(noMatchResult);
  }

  // 3. Score all passed candidates
  const scoredCandidates: ScoredCandidateArchetype[] = passedCandidates.map((c) =>
    scoreCandidateArchetype(c, request)
  );

  // Deterministic sorting: overallScore descending, then higher supportCount, then lexicographical archetypeId
  scoredCandidates.sort((a, b) => {
    if (b.overallScore !== a.overallScore) {
      return b.overallScore - a.overallScore;
    }
    const candA = eraArchetypes.find((item) => item.archetypeId === a.archetypeId);
    const candB = eraArchetypes.find((item) => item.archetypeId === b.archetypeId);
    const suppA = candA?.supportCount ?? 0;
    const suppB = candB?.supportCount ?? 0;
    if (suppB !== suppA) {
      return suppB - suppA;
    }
    return a.archetypeId.localeCompare(b.archetypeId);
  });

  // Assign 1-based ranks
  for (let i = 0; i < scoredCandidates.length; i++) {
    scoredCandidates[i].rank = i + 1;
  }

  // 4. Check confidence threshold
  const minConfidence = request.editorialPreferences.minimumConfidenceThreshold ?? 0.5;
  const bestCandidate = scoredCandidates[0];

  if (eraArchetypes.find((candidate) => candidate.archetypeId === bestCandidate.archetypeId)?.provenance.measurementConfidence == null || bestCandidate.confidence < minConfidence) {
    const noMatchResult: ArchetypeRetrievalResult = {
      status: 'no-match',
      requestId: request.requestId,
      targetDesignEraId: request.targetDesignEraId,
      diagnosticReasons: [
        {
          code: 'SCORE_BELOW_CONFIDENCE_THRESHOLD',
          message: `En iyi arketip güven skoru (${bestCandidate.confidence}) asgari eşiğin (${minConfidence}) altında kaldı.`,
          candidateArchetypeId: bestCandidate.archetypeId,
          disqualificationDetail: `confidence: ${bestCandidate.confidence} < threshold: ${minConfidence}`,
        },
      ],
      closestDisqualifiedCandidates: [bestCandidate],
      recommendedAction:
        'Yazı yapısına daha uygun bir arketip tanımlayın veya arama eşik değerini esnetin.',
    };
    return ArchetypeRetrievalResultSchema.parse(noMatchResult);
  }

  const successResult: ArchetypeRetrievalResult = {
    status: 'matched',
    requestId: request.requestId,
    targetDesignEraId: request.targetDesignEraId,
    candidates: scoredCandidates,
  };

  return ArchetypeRetrievalResultSchema.parse(successResult);
}

// Convenient alias matching specs.md
export const retrieveAndRankArchetypes = rankArchetypesForContent;
