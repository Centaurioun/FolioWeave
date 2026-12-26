import { z } from 'zod';
import { SCHEMA_VERSION } from '../../../contracts/src/common.ts';
import {
  ArchetypeRetrievalResultSchema,
  LayoutProvenanceSchema,
  ScoredCandidateArchetypeSchema,
  type ArchetypeRetrievalResult,
} from '../../../contracts/src/design-dna.ts';
import {
  DETERMINISTIC_EXTRACTION_TIMESTAMP,
  computeDesignDnaSha256,
} from '../canonical.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const RecommendationExplanationBodySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  explanationId: z.string().min(1),
  requestId: z.string().min(1),
  targetDesignEraId: z.string().min(1),
  archetypeId: z.string().min(1),
  archetypeLabel: z.string().min(1),
  rank: z.number().int().positive(),
  overallScore: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  calibrationStatus: z.enum(['uncalibrated-synthetic', 'uncalibrated-real-held-out']),
  calibratedNativeMeasurement: z.literal(false),
  factorBreakdown: ScoredCandidateArchetypeSchema.shape.factorBreakdown,
  rationaleSummary: z.array(z.string().min(1)).min(1),
  suggestedAdjustments: z.array(z.string()),
  provenance: LayoutProvenanceSchema,
  generatedAt: z.string().min(1),
});
export type RecommendationExplanationBody = z.infer<
  typeof RecommendationExplanationBodySchema
>;

export const RecommendationExplanationSchema = RecommendationExplanationBodySchema.extend({
  explanationSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
});
export type RecommendationExplanation = z.infer<typeof RecommendationExplanationSchema>;

/**
 * Generates an immutable, deterministic explanation record for a matched
 * recommendation candidate (FW-3.5.1).
 */
export function buildRecommendationExplanation(
  rawResult: ArchetypeRetrievalResult,
  archetypeId?: string,
  options: {
    calibrationStatus?: 'uncalibrated-synthetic' | 'uncalibrated-real-held-out';
    generatedAt?: string;
  } = {}
): RecommendationExplanation {
  const result = ArchetypeRetrievalResultSchema.parse(rawResult);
  if (result.status !== 'matched') {
    throw new Error(
      `EXPLANATION_UNAVAILABLE_NO_MATCH: Retrieval request "${result.requestId}" returned status="no-match".`
    );
  }

  const candidate =
    archetypeId === undefined
      ? result.candidates[0]
      : result.candidates.find((c) => c.archetypeId === archetypeId);

  if (!candidate) {
    throw new Error(
      `EXPLANATION_CANDIDATE_NOT_FOUND: Archetype "${archetypeId}" was not found in matched candidates for request "${result.requestId}".`
    );
  }

  const fb = candidate.factorBreakdown;
  const rationaleSummary: string[] = [
    `roleFit=${fb.roleFit.score} (w=${fb.roleFit.weight}): ${fb.roleFit.rationale}`,
    `wordCountFit=${fb.wordCountFit.score} (w=${fb.wordCountFit.weight}): ${fb.wordCountFit.rationale}`,
    `imageFit=${fb.imageFit.score} (w=${fb.imageFit.weight}): ${fb.imageFit.rationale}`,
    `structuralFit=${fb.structuralFit.score} (w=${fb.structuralFit.weight}): ${fb.structuralFit.rationale}`,
    `pageBudgetFit=${fb.pageBudgetFit.score} (w=${fb.pageBudgetFit.weight}): ${fb.pageBudgetFit.rationale}`,
  ];

  const body: RecommendationExplanationBody = {
    schemaVersion: SCHEMA_VERSION,
    explanationId: `exp-${result.requestId}-${candidate.archetypeId}`,
    requestId: result.requestId,
    targetDesignEraId: result.targetDesignEraId,
    archetypeId: candidate.archetypeId,
    archetypeLabel: candidate.label,
    rank: candidate.rank,
    overallScore: candidate.overallScore,
    confidence: candidate.confidence,
    calibrationStatus: options.calibrationStatus ?? 'uncalibrated-synthetic',
    calibratedNativeMeasurement: false,
    factorBreakdown: candidate.factorBreakdown,
    rationaleSummary,
    suggestedAdjustments: [...candidate.suggestedAdjustments],
    provenance: candidate.provenance,
    generatedAt: options.generatedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
  };

  return RecommendationExplanationSchema.parse({
    ...body,
    explanationSha256: computeDesignDnaSha256(body),
  });
}

export const OriginalRecommendationSnapshotSchema = z.object({
  requestId: z.string().min(1),
  targetDesignEraId: z.string().min(1),
  topArchetypeId: z.string().min(1),
  topRank: z.number().int().positive(),
  topOverallScore: z.number().min(0).max(1),
  topConfidence: z.number().min(0).max(1),
  rankedArchetypeIds: z.array(z.string().min(1)).min(1),
});
export type OriginalRecommendationSnapshot = z.infer<
  typeof OriginalRecommendationSnapshotSchema
>;

export const EditorialOverrideTraceBodySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  traceId: z.string().min(1),
  requestId: z.string().min(1),
  targetDesignEraId: z.string().min(1),
  selectedDesignEraId: z.string().min(1),
  selectedArchetypeId: z.string().min(1),
  overrideKind: z.enum(['re-rank-selection', 'manual-replacement', 'reject-recommendation']),
  actorId: z.string().min(1),
  reason: z.string().min(1),
  recordedAt: z.string().min(1),
  mutatesHistoricalVectors: z.literal(false),
  originalRecommendation: OriginalRecommendationSnapshotSchema,
  previousAuditSha256: z
    .string()
    .regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash')
    .nullable(),
});
export type EditorialOverrideTraceBody = z.infer<typeof EditorialOverrideTraceBodySchema>;

export const EditorialOverrideTraceSchema = EditorialOverrideTraceBodySchema.extend({
  auditSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
}).superRefine((trace, ctx) => {
  if (trace.selectedDesignEraId !== trace.targetDesignEraId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['selectedDesignEraId'],
      message: `CROSS_ERA_CONTAMINATION_PREVENTED: Override era "${trace.selectedDesignEraId}" does not match recommendation era "${trace.targetDesignEraId}".`,
    });
  }
  const { auditSha256, ...body } = trace;
  const parsedBody = EditorialOverrideTraceBodySchema.safeParse(body);
  if (parsedBody.success) {
    const expectedSha = computeDesignDnaSha256(parsedBody.data);
    if (auditSha256.toLowerCase() !== expectedSha.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['auditSha256'],
        message: `Override auditSha256 mismatch: expected ${expectedSha}, got ${auditSha256}.`,
      });
    }
  }
});
export type EditorialOverrideTrace = z.infer<typeof EditorialOverrideTraceSchema>;

export interface RecordEditorialOverrideParams {
  traceId: string;
  retrievalResult: ArchetypeRetrievalResult;
  selectedArchetypeId: string;
  selectedDesignEraId: string;
  actorId: string;
  reason: string;
  recordedAt?: string;
  previousAuditSha256?: string | null;
  overrideKind?: EditorialOverrideTraceBody['overrideKind'];
}

/**
 * Records an immutable editorial override trace preserving the original ranked
 * recommendation snapshot, actor, reason, timestamp, and deterministic audit
 * hash without mutating historical vectors or recommendations (FW-3.5.1).
 */
export function recordEditorialOverride(
  params: RecordEditorialOverrideParams
): EditorialOverrideTrace {
  const result = ArchetypeRetrievalResultSchema.parse(params.retrievalResult);
  if (result.status !== 'matched') {
    throw new Error(
      `OVERRIDE_REQUIRES_MATCHED_RECOMMENDATION: Retrieval request "${result.requestId}" returned status="no-match".`
    );
  }
  if (params.selectedDesignEraId !== result.targetDesignEraId) {
    throw new Error(
      `CROSS_ERA_CONTAMINATION_PREVENTED: Override era "${params.selectedDesignEraId}" does not match recommendation era "${result.targetDesignEraId}".`
    );
  }

  const topCandidate = result.candidates[0];
  const rankedIds = result.candidates.map((c) => c.archetypeId);
  const inferredKind: EditorialOverrideTraceBody['overrideKind'] =
    params.overrideKind ??
    (rankedIds.includes(params.selectedArchetypeId)
      ? 're-rank-selection'
      : 'manual-replacement');

  const body: EditorialOverrideTraceBody = {
    schemaVersion: SCHEMA_VERSION,
    traceId: params.traceId,
    requestId: result.requestId,
    targetDesignEraId: result.targetDesignEraId,
    selectedDesignEraId: params.selectedDesignEraId,
    selectedArchetypeId: params.selectedArchetypeId,
    overrideKind: inferredKind,
    actorId: params.actorId.trim(),
    reason: params.reason.trim(),
    recordedAt: params.recordedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
    mutatesHistoricalVectors: false,
    originalRecommendation: {
      requestId: result.requestId,
      targetDesignEraId: result.targetDesignEraId,
      topArchetypeId: topCandidate.archetypeId,
      topRank: topCandidate.rank,
      topOverallScore: topCandidate.overallScore,
      topConfidence: topCandidate.confidence,
      rankedArchetypeIds: rankedIds,
    },
    previousAuditSha256: params.previousAuditSha256 ?? null,
  };

  const parsedBody = EditorialOverrideTraceBodySchema.parse(body);
  return EditorialOverrideTraceSchema.parse({
    ...parsedBody,
    auditSha256: computeDesignDnaSha256(parsedBody),
  });
}

export function verifyEditorialOverrideTrace(
  input: unknown
): { valid: true; trace: EditorialOverrideTrace } | { valid: false; errors: string[] } {
  const parsed = EditorialOverrideTraceSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'trace'}: ${issue.message}`
      ),
    };
  }
  return { valid: true, trace: parsed.data };
}

/**
 * Append-only, hash-chained ledger of editorial override traces.
 * Guarantees historical entries are never mutated in place.
 */
export class EditorialOverrideTraceLedger {
  private readonly traces: EditorialOverrideTrace[] = [];

  append(params: Omit<RecordEditorialOverrideParams, 'previousAuditSha256'>): EditorialOverrideTrace {
    const previous = this.traces.length > 0 ? this.traces[this.traces.length - 1].auditSha256 : null;
    const trace = recordEditorialOverride({
      ...params,
      previousAuditSha256: previous,
    });
    this.traces.push(Object.freeze({
      ...trace,
      originalRecommendation: Object.freeze({
        ...trace.originalRecommendation,
        rankedArchetypeIds: [...trace.originalRecommendation.rankedArchetypeIds],
      }),
    }));
    return trace;
  }

  getAll(): EditorialOverrideTrace[] {
    return this.traces.map((t) => structuredClone(t));
  }

  verifyChain(): { valid: true; count: number } | { valid: false; error: string } {
    let expectedPrev: string | null = null;
    for (let i = 0; i < this.traces.length; i++) {
      const check = verifyEditorialOverrideTrace(this.traces[i]);
      if (!check.valid) {
        return { valid: false, error: `Trace[${i}] invalid: ${check.errors.join(' | ')}` };
      }
      if (check.trace.previousAuditSha256 !== expectedPrev) {
        return {
          valid: false,
          error: `Trace[${i}] chain break: expected previousAuditSha256=${expectedPrev}, got ${check.trace.previousAuditSha256}.`,
        };
      }
      expectedPrev = check.trace.auditSha256;
    }
    return { valid: true, count: this.traces.length };
  }

  static fromJSON(rawTraces: unknown): EditorialOverrideTraceLedger {
    if (!Array.isArray(rawTraces)) {
      throw new Error('INVALID_OVERRIDE_TRACE_LEDGER: Expected an array of override traces.');
    }
    const ledger = new EditorialOverrideTraceLedger();
    for (let i = 0; i < rawTraces.length; i++) {
      const check = verifyEditorialOverrideTrace(rawTraces[i]);
      if (!check.valid) {
        throw new Error(`INVALID_OVERRIDE_TRACE_LEDGER[${i}]: ${check.errors.join(' | ')}`);
      }
      ledger.traces.push(
        Object.freeze({
          ...check.trace,
          originalRecommendation: Object.freeze({
            ...check.trace.originalRecommendation,
            rankedArchetypeIds: [...check.trace.originalRecommendation.rankedArchetypeIds],
          }),
        })
      );
    }
    const verification = ledger.verifyChain();
    if (!verification.valid) {
      throw new Error(`OVERRIDE_TRACE_CHAIN_INVALID: ${verification.error}`);
    }
    return ledger;
  }
}
