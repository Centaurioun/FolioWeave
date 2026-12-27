import { z } from 'zod';
import {
  DesignEra,
  SCHEMA_VERSION,
  StyleDriftReport,
  StyleDriftReportSchema,
} from '../../../contracts/src/index.ts';
import {
  DETERMINISTIC_EXTRACTION_TIMESTAMP,
  computeDesignDnaSha256,
} from '../canonical.ts';
import { calculateStyleDrift } from '../eras/drift.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const DriftSensitivityBandSchema = z.enum([
  'stable',
  'watch',
  'drift-alert',
  'era-boundary-break',
]);
export type DriftSensitivityBand = z.infer<typeof DriftSensitivityBandSchema>;

export const DriftSensitivityThresholdsSchema = z
  .object({
    profileId: z.string().min(1),
    stableMax: z.number().min(0).max(1),
    watchMax: z.number().min(0).max(1),
    driftAlertMax: z.number().min(0).max(1),
    breakOnBodyFontChange: z.boolean().default(true),
    breakOnPageSizeChange: z.boolean().default(true),
    watchOnColumnCountChange: z.boolean().default(true),
    watchOnMarginsChange: z.boolean().default(true),
  })
  .superRefine((t, ctx) => {
    if (!(t.stableMax < t.watchMax && t.watchMax < t.driftAlertMax)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['stableMax'],
        message:
          'INVALID_DRIFT_THRESHOLDS: Thresholds must be strictly ascending (stableMax < watchMax < driftAlertMax).',
      });
    }
  });
export type DriftSensitivityThresholds = z.infer<typeof DriftSensitivityThresholdsSchema>;

export const DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS: DriftSensitivityThresholds =
  DriftSensitivityThresholdsSchema.parse({
    profileId: 'baseline-v1',
    stableMax: 0.08,
    watchMax: 0.2,
    driftAlertMax: 0.35,
    breakOnBodyFontChange: true,
    breakOnPageSizeChange: true,
    watchOnColumnCountChange: true,
    watchOnMarginsChange: true,
  });

export const CONSERVATIVE_DRIFT_SENSITIVITY_THRESHOLDS: DriftSensitivityThresholds =
  DriftSensitivityThresholdsSchema.parse({
    profileId: 'conservative-v1',
    stableMax: 0.04,
    watchMax: 0.12,
    driftAlertMax: 0.25,
    breakOnBodyFontChange: true,
    breakOnPageSizeChange: true,
    watchOnColumnCountChange: true,
    watchOnMarginsChange: true,
  });

export const PERMISSIVE_DRIFT_SENSITIVITY_THRESHOLDS: DriftSensitivityThresholds =
  DriftSensitivityThresholdsSchema.parse({
    profileId: 'permissive-v1',
    stableMax: 0.12,
    watchMax: 0.28,
    driftAlertMax: 0.45,
    breakOnBodyFontChange: false,
    breakOnPageSizeChange: false,
    watchOnColumnCountChange: true,
    watchOnMarginsChange: true,
  });

export const DriftSensitivityEvaluationBodySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  reportId: z.string().min(1),
  fromEraId: z.string().min(1),
  toEraId: z.string().min(1),
  profileId: z.string().min(1),
  thresholds: DriftSensitivityThresholdsSchema,
  compositeDriftScore: z.number().min(0).max(1),
  geometricDrift: z.number().min(0).max(1),
  typographicDrift: z.number().min(0).max(1),
  layoutDrift: z.number().min(0).max(1),
  band: DriftSensitivityBandSchema,
  requiresNewEra: z.boolean(),
  requiresEditorialReview: z.boolean(),
  triggeredRules: z.array(z.string().min(1)),
  evaluatedAt: z.string().min(1),
});
export type DriftSensitivityEvaluationBody = z.infer<
  typeof DriftSensitivityEvaluationBodySchema
>;

export const DriftSensitivityEvaluationSchema = DriftSensitivityEvaluationBodySchema.extend({
  evaluationSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
});
export type DriftSensitivityEvaluation = z.infer<typeof DriftSensitivityEvaluationSchema>;

export const DriftSensitivitySweepReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  pairCount: z.number().int().min(0),
  profileIds: z.array(z.string().min(1)).min(1),
  evaluations: z.array(DriftSensitivityEvaluationSchema),
  bandCountsByProfile: z.record(
    z.string(),
    z.object({
      stable: z.number().int().min(0),
      watch: z.number().int().min(0),
      'drift-alert': z.number().int().min(0),
      'era-boundary-break': z.number().int().min(0),
    })
  ),
  boundaryFlipReportIds: z.array(z.string()),
  sweepSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
});
export type DriftSensitivitySweepReport = z.infer<typeof DriftSensitivitySweepReportSchema>;

/**
 * Classifies a StyleDriftReport into a deterministic sensitivity band
 * (`stable`, `watch`, `drift-alert`, or `era-boundary-break`) under the
 * supplied threshold profile (FW-03-002).
 */
export function evaluateDriftSensitivity(
  rawDriftReport: StyleDriftReport,
  rawThresholds: DriftSensitivityThresholds = DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS,
  options: { evaluatedAt?: string } = {}
): DriftSensitivityEvaluation {
  const driftReport = StyleDriftReportSchema.parse(rawDriftReport);
  const thresholds = DriftSensitivityThresholdsSchema.parse(rawThresholds);
  const triggeredRules: string[] = [];

  let band: DriftSensitivityBand = 'stable';

  const isHardBreak =
    (thresholds.breakOnBodyFontChange && driftReport.typographicShift.bodyFontChanged) ||
    (thresholds.breakOnPageSizeChange && driftReport.geometricShift.pageSizeChanged);

  if (driftReport.compositeDriftScore >= thresholds.driftAlertMax) {
    band = 'era-boundary-break';
    triggeredRules.push(
      `composite_drift_ge_${thresholds.driftAlertMax}`
    );
  }
  if (thresholds.breakOnBodyFontChange && driftReport.typographicShift.bodyFontChanged) {
    band = 'era-boundary-break';
    triggeredRules.push('hard_trigger:body_font_changed');
  }
  if (thresholds.breakOnPageSizeChange && driftReport.geometricShift.pageSizeChanged) {
    band = 'era-boundary-break';
    triggeredRules.push('hard_trigger:page_size_changed');
  }

  if (band !== 'era-boundary-break' && !isHardBreak) {
    if (driftReport.compositeDriftScore >= thresholds.watchMax) {
      band = 'drift-alert';
      triggeredRules.push(`composite_drift_ge_${thresholds.watchMax}`);
    } else if (driftReport.compositeDriftScore >= thresholds.stableMax) {
      band = 'watch';
      triggeredRules.push(`composite_drift_ge_${thresholds.stableMax}`);
    }

    if (thresholds.watchOnColumnCountChange && driftReport.gridShift.columnCountChanged) {
      if (band === 'stable') band = 'watch';
      triggeredRules.push('soft_trigger:column_count_changed');
    }
    if (thresholds.watchOnMarginsChange && driftReport.geometricShift.marginsChanged) {
      if (band === 'stable') band = 'watch';
      triggeredRules.push('soft_trigger:margins_changed');
    }
    if (thresholds.watchOnMarginsChange && driftReport.geometricShift.marginsChanged === null) {
      if (band === 'stable') band = 'watch';
      triggeredRules.push('soft_trigger:margins_unknown');
    }
  }

  if (triggeredRules.length === 0) {
    triggeredRules.push('within_stable_band');
  }

  const body: DriftSensitivityEvaluationBody = {
    schemaVersion: SCHEMA_VERSION,
    reportId: driftReport.reportId,
    fromEraId: driftReport.fromEraId,
    toEraId: driftReport.toEraId,
    profileId: thresholds.profileId,
    thresholds,
    compositeDriftScore: driftReport.compositeDriftScore,
    geometricDrift: driftReport.geometricDrift,
    typographicDrift: driftReport.typographicDrift,
    layoutDrift: driftReport.layoutDrift,
    band,
    requiresNewEra: band === 'era-boundary-break',
    requiresEditorialReview: band === 'watch' || band === 'drift-alert' || band === 'era-boundary-break',
    triggeredRules: [...triggeredRules].sort(),
    evaluatedAt: options.evaluatedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
  };

  const evaluationSha256 = computeDesignDnaSha256(body);
  return DriftSensitivityEvaluationSchema.parse({
    ...body,
    evaluationSha256,
  });
}

/**
 * Evaluates consecutive era pairs in an ordered DesignEra sequence.
 */
export function evaluateEraSequenceDriftSensitivity(
  eras: readonly DesignEra[],
  thresholds: DriftSensitivityThresholds = DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS,
  options: { evaluatedAt?: string } = {}
): DriftSensitivityEvaluation[] {
  const results: DriftSensitivityEvaluation[] = [];
  for (let i = 1; i < eras.length; i++) {
    const report = calculateStyleDrift(eras[i - 1], eras[i], {
      calculatedAt: options.evaluatedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
    });
    results.push(
      evaluateDriftSensitivity(report, thresholds, {
        evaluatedAt: options.evaluatedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
      })
    );
  }
  return results;
}

/**
 * Sweeps the same drift reports across multiple threshold profiles to surface
 * boundary flips deterministically (FW-03-002).
 */
export function runDriftSensitivitySweep(
  driftReports: readonly StyleDriftReport[],
  profiles: readonly DriftSensitivityThresholds[] = [
    CONSERVATIVE_DRIFT_SENSITIVITY_THRESHOLDS,
    DEFAULT_DRIFT_SENSITIVITY_THRESHOLDS,
    PERMISSIVE_DRIFT_SENSITIVITY_THRESHOLDS,
  ],
  options: { evaluatedAt?: string } = {}
): DriftSensitivitySweepReport {
  if (profiles.length === 0) {
    throw new Error('INVALID_DRIFT_SWEEP: At least one threshold profile is required.');
  }

  const parsedProfiles = profiles.map((p) => DriftSensitivityThresholdsSchema.parse(p));
  const profileIds = parsedProfiles.map((p) => p.profileId);
  if (new Set(profileIds).size !== profileIds.length) {
    throw new Error('INVALID_DRIFT_SWEEP: Threshold profileId values must be unique.');
  }

  const evaluations: DriftSensitivityEvaluation[] = [];
  const bandCountsByProfile: DriftSensitivitySweepReport['bandCountsByProfile'] = {};
  const bandsByReportId = new Map<string, Set<DriftSensitivityBand>>();

  for (const profile of parsedProfiles) {
    const counts = {
      stable: 0,
      watch: 0,
      'drift-alert': 0,
      'era-boundary-break': 0,
    };
    for (const report of driftReports) {
      const evalResult = evaluateDriftSensitivity(report, profile, options);
      evaluations.push(evalResult);
      counts[evalResult.band]++;
      let seen = bandsByReportId.get(evalResult.reportId);
      if (!seen) {
        seen = new Set();
        bandsByReportId.set(evalResult.reportId, seen);
      }
      seen.add(evalResult.band);
    }
    bandCountsByProfile[profile.profileId] = counts;
  }

  evaluations.sort((a, b) => {
    const byReport = a.reportId.localeCompare(b.reportId);
    if (byReport !== 0) return byReport;
    return a.profileId.localeCompare(b.profileId);
  });

  const boundaryFlipReportIds = Array.from(bandsByReportId.entries())
    .filter(([, bands]) => bands.size > 1)
    .map(([reportId]) => reportId)
    .sort();

  const body = {
    schemaVersion: SCHEMA_VERSION,
    pairCount: driftReports.length,
    profileIds: [...profileIds].sort(),
    evaluations,
    bandCountsByProfile,
    boundaryFlipReportIds,
  };

  return DriftSensitivitySweepReportSchema.parse({
    ...body,
    sweepSha256: computeDesignDnaSha256(body),
  });
}
