import { z } from 'zod';
import { SCHEMA_VERSION } from '../../../contracts/src/common.ts';
import { ArchetypeRetrievalRequestSchema, type ArchetypeLibrary } from '../../../contracts/src/design-dna.ts';
import { ArchetypeLibraryStore } from '../archetypes/library.ts';
import {
  DETERMINISTIC_EXTRACTION_TIMESTAMP,
  computeDesignDnaSha256,
} from '../canonical.ts';
import { rankArchetypesForContent } from '../retrieval/engine.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const HoldoutEvalSampleSchema = z.object({
  sampleId: z.string().min(1),
  corpusOrigin: z.enum(['synthetic', 'real-held-out']),
  split: z.enum(['synthetic-holdout', 'private-holdout']),
  request: ArchetypeRetrievalRequestSchema,
  expectedArchetypeId: z.string().min(1),
});
export type HoldoutEvalSample = z.infer<typeof HoldoutEvalSampleSchema>;

export const HoldoutSampleOutcomeSchema = z.object({
  sampleId: z.string().min(1),
  targetDesignEraId: z.string().min(1),
  expectedArchetypeId: z.string().min(1),
  status: z.enum(['matched', 'no-match']),
  matchedRank: z.number().int().positive().nullable(),
  topCandidateArchetypeId: z.string().nullable(),
  returnedCandidateIds: z.array(z.string()),
  reciprocalRank: z.number().min(0).max(1),
  top1Hit: z.boolean(),
  topKHit: z.boolean(),
  eraLeakageDetected: z.boolean(),
  leakedCandidateIds: z.array(z.string()),
});
export type HoldoutSampleOutcome = z.infer<typeof HoldoutSampleOutcomeSchema>;

export const HoldoutEvalReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  evaluationId: z.string().min(1),
  evaluationOrigin: z.literal('synthetic-only'),
  realCorpusQualified: z.literal(false),
  calibratedNativeMeasurement: z.literal(false),
  topK: z.number().int().positive(),
  sampleCount: z.number().int().positive(),
  matchedCount: z.number().int().min(0),
  noMatchCount: z.number().int().min(0),
  top1Hits: z.number().int().min(0),
  topKHits: z.number().int().min(0),
  top1Accuracy: z.number().min(0).max(1),
  topKAccuracy: z.number().min(0).max(1),
  meanReciprocalRank: z.number().min(0).max(1),
  eraLeakageCount: z.number().int().min(0),
  eraLeakagePassed: z.boolean(),
  outcomes: z.array(HoldoutSampleOutcomeSchema),
  evaluatedAt: z.string().min(1),
  reportSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
});
export type HoldoutEvalReport = z.infer<typeof HoldoutEvalReportSchema>;

export interface EvaluateSyntheticHoldoutParams {
  evaluationId: string;
  library: ArchetypeLibraryStore | ArchetypeLibrary;
  samples: readonly HoldoutEvalSample[];
  topK?: number;
  evaluatedAt?: string;
}

/**
 * Evaluates deterministic top-k archetype retrieval accuracy, Mean Reciprocal Rank
 * (MRR), and strict zero cross-era leakage over synthetic holdout splits.
 * Rejects real-held-out/private-holdout samples so synthetic runs never masquerade
 * as real-corpus qualification.
 */
export function evaluateSyntheticHoldout(
  params: EvaluateSyntheticHoldoutParams
): HoldoutEvalReport {
  const topK = params.topK ?? 3;
  if (!Number.isInteger(topK) || topK < 1) {
    throw new Error('INVALID_HOLDOUT_EVAL: topK must be a positive integer.');
  }
  if (params.samples.length === 0) {
    throw new Error('INVALID_HOLDOUT_EVAL: At least one synthetic holdout sample is required.');
  }

  const parsedSamples = params.samples.map((s) => HoldoutEvalSampleSchema.parse(s));
  const seenIds = new Set<string>();
  for (const sample of parsedSamples) {
    if (seenIds.has(sample.sampleId)) {
      throw new Error(`INVALID_HOLDOUT_EVAL: Duplicate sampleId "${sample.sampleId}".`);
    }
    seenIds.add(sample.sampleId);
    if (sample.corpusOrigin !== 'synthetic' || sample.split !== 'synthetic-holdout') {
      throw new Error(
        `SYNTHETIC_ONLY_HOLDOUT_VIOLATION: Sample "${sample.sampleId}" (${sample.corpusOrigin}/${sample.split}) is not allowed in evaluateSyntheticHoldout().`
      );
    }
  }

  const allArchetypes =
    params.library instanceof ArchetypeLibraryStore
      ? params.library.getAllArchetypes()
      : params.library.archetypes;
  const eraByArchetypeId = new Map(allArchetypes.map((a) => [a.archetypeId, a.designEraId]));

  // Sort samples deterministically by sampleId
  const orderedSamples = [...parsedSamples].sort((a, b) =>
    a.sampleId.localeCompare(b.sampleId)
  );

  let matchedCount = 0;
  let noMatchCount = 0;
  let top1Hits = 0;
  let topKHits = 0;
  let rrSum = 0;
  let eraLeakageCount = 0;

  const outcomes: HoldoutSampleOutcome[] = [];

  for (const sample of orderedSamples) {
    const result = rankArchetypesForContent(sample.request, params.library);
    const targetEra = sample.request.targetDesignEraId;

    const returnedIds =
      result.status === 'matched'
        ? result.candidates.map((c) => c.archetypeId)
        : result.closestDisqualifiedCandidates.map((c) => c.archetypeId);

    const leakedCandidateIds = returnedIds.filter((id) => {
      const actualEra = eraByArchetypeId.get(id);
      return actualEra !== undefined && actualEra !== targetEra;
    });
    const eraLeakageDetected = leakedCandidateIds.length > 0;
    if (eraLeakageDetected) {
      eraLeakageCount += leakedCandidateIds.length;
    }

    if (result.status === 'matched') {
      matchedCount++;
      const foundIndex = result.candidates.findIndex(
        (c) => c.archetypeId === sample.expectedArchetypeId
      );
      const matchedRank = foundIndex >= 0 ? result.candidates[foundIndex].rank : null;
      const top1Hit = matchedRank === 1;
      const topKHit = matchedRank !== null && matchedRank <= topK;
      const reciprocalRank = matchedRank !== null ? Number((1 / matchedRank).toFixed(4)) : 0;

      if (top1Hit) top1Hits++;
      if (topKHit) topKHits++;
      rrSum += reciprocalRank;

      outcomes.push({
        sampleId: sample.sampleId,
        targetDesignEraId: targetEra,
        expectedArchetypeId: sample.expectedArchetypeId,
        status: 'matched',
        matchedRank,
        topCandidateArchetypeId: result.candidates[0]?.archetypeId ?? null,
        returnedCandidateIds: returnedIds,
        reciprocalRank,
        top1Hit,
        topKHit,
        eraLeakageDetected,
        leakedCandidateIds,
      });
    } else {
      noMatchCount++;
      outcomes.push({
        sampleId: sample.sampleId,
        targetDesignEraId: targetEra,
        expectedArchetypeId: sample.expectedArchetypeId,
        status: 'no-match',
        matchedRank: null,
        topCandidateArchetypeId: null,
        returnedCandidateIds: returnedIds,
        reciprocalRank: 0,
        top1Hit: false,
        topKHit: false,
        eraLeakageDetected,
        leakedCandidateIds,
      });
    }
  }

  const sampleCount = orderedSamples.length;
  const body = {
    schemaVersion: SCHEMA_VERSION,
    evaluationId: params.evaluationId,
    evaluationOrigin: 'synthetic-only' as const,
    realCorpusQualified: false as const,
    calibratedNativeMeasurement: false as const,
    topK,
    sampleCount,
    matchedCount,
    noMatchCount,
    top1Hits,
    topKHits,
    top1Accuracy: Number((top1Hits / sampleCount).toFixed(4)),
    topKAccuracy: Number((topKHits / sampleCount).toFixed(4)),
    meanReciprocalRank: Number((rrSum / sampleCount).toFixed(4)),
    eraLeakageCount,
    eraLeakagePassed: eraLeakageCount === 0,
    outcomes,
    evaluatedAt: params.evaluatedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
  };

  return HoldoutEvalReportSchema.parse({
    ...body,
    reportSha256: computeDesignDnaSha256(body),
  });
}
