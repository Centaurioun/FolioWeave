import { z } from 'zod';
import { SCHEMA_VERSION } from '../../../contracts/src/common.ts';
import {
  DETERMINISTIC_EXTRACTION_TIMESTAMP,
  computeDesignDnaSha256,
} from '../canonical.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const GeometryCalibrationSourceSchema = z.enum([
  'synthetic-baseline',
  'owner-authorized-native-indesign',
]);
export type GeometryCalibrationSource = z.infer<typeof GeometryCalibrationSourceSchema>;

export const GeometryMetricToleranceSchema = z.object({
  metric: z.enum([
    'trimWidthMm',
    'trimHeightMm',
    'marginMm',
    'frameBoundsPt',
    'gutterWidthPt',
    'baselineGridPt',
    'bodyFontSizePt',
    'bodyLeadingPt',
  ]),
  unit: z.enum(['mm', 'pt']),
  maxAbsoluteDelta: z.number().positive(),
  rationale: z.string().min(1),
});
export type GeometryMetricTolerance = z.infer<typeof GeometryMetricToleranceSchema>;

export const NativeMeasurementEvidenceSchema = z.object({
  authorizationReceiptSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
  measuredIssueCount: z.number().int().positive(),
  sourceDocumentSha256s: z.array(z.string().regex(SHA256_HEX_RE)).min(1),
  measuredAt: z.string().min(1),
  indesignVersion: z.string().min(1),
});
export type NativeMeasurementEvidence = z.infer<typeof NativeMeasurementEvidenceSchema>;

export const DEFAULT_SYNTHETIC_GEOMETRY_TOLERANCES: readonly GeometryMetricTolerance[] = [
  {
    metric: 'trimWidthMm',
    unit: 'mm',
    maxAbsoluteDelta: 0.5,
    rationale: 'Synthetic baseline envelope for trim width structural preview vs native reference.',
  },
  {
    metric: 'trimHeightMm',
    unit: 'mm',
    maxAbsoluteDelta: 0.5,
    rationale: 'Synthetic baseline envelope for trim height structural preview vs native reference.',
  },
  {
    metric: 'marginMm',
    unit: 'mm',
    maxAbsoluteDelta: 1.0,
    rationale: 'Synthetic baseline envelope for spread/page margin differences prior to native calibration.',
  },
  {
    metric: 'frameBoundsPt',
    unit: 'pt',
    maxAbsoluteDelta: 2.0,
    rationale: 'Synthetic baseline envelope for frame bounding box rounding in IDML structural previews.',
  },
  {
    metric: 'gutterWidthPt',
    unit: 'pt',
    maxAbsoluteDelta: 1.0,
    rationale: 'Synthetic baseline envelope for column gutter geometry comparisons.',
  },
  {
    metric: 'baselineGridPt',
    unit: 'pt',
    maxAbsoluteDelta: 0.5,
    rationale: 'Synthetic baseline envelope for baseline grid increment comparisons.',
  },
  {
    metric: 'bodyFontSizePt',
    unit: 'pt',
    maxAbsoluteDelta: 0.25,
    rationale: 'Synthetic baseline envelope for primary body font point-size fidelity.',
  },
  {
    metric: 'bodyLeadingPt',
    unit: 'pt',
    maxAbsoluteDelta: 0.5,
    rationale: 'Synthetic baseline envelope for primary body leading fidelity.',
  },
];

export const GeometryToleranceManifestBodySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  manifestId: z.string().min(1),
  designEraId: z.string().min(1),
  comparisonScope: z.literal('structural-idml-preview-vs-native-indesign'),
  calibrationSource: GeometryCalibrationSourceSchema,
  calibratedNativeMeasurement: z.boolean(),
  nativeMeasurementEvidence: NativeMeasurementEvidenceSchema.optional(),
  tolerances: z.array(GeometryMetricToleranceSchema).min(1),
  createdAt: z.string().min(1),
});
export type GeometryToleranceManifestBody = z.infer<
  typeof GeometryToleranceManifestBodySchema
>;

export const GeometryToleranceManifestSchema = GeometryToleranceManifestBodySchema.extend({
  manifestSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
}).superRefine((manifest, ctx) => {
  if (manifest.calibrationSource === 'synthetic-baseline') {
    if (manifest.calibratedNativeMeasurement !== false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['calibratedNativeMeasurement'],
        message:
          'UNCALIBRATED_NATIVE_MEASUREMENT_FORGED: synthetic-baseline manifests must set calibratedNativeMeasurement=false.',
      });
    }
    if (manifest.nativeMeasurementEvidence !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['nativeMeasurementEvidence'],
        message:
          'UNCALIBRATED_NATIVE_MEASUREMENT_FORGED: synthetic-baseline manifests cannot attach nativeMeasurementEvidence.',
      });
    }
  } else if (manifest.calibrationSource === 'owner-authorized-native-indesign') {
    if (manifest.calibratedNativeMeasurement !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['calibratedNativeMeasurement'],
        message:
          'owner-authorized-native-indesign manifests must record calibratedNativeMeasurement=true.',
      });
    }
    if (manifest.nativeMeasurementEvidence === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['nativeMeasurementEvidence'],
        message:
          'UNCALIBRATED_NATIVE_MEASUREMENT_FORGED: owner-authorized-native-indesign manifests require nativeMeasurementEvidence.',
      });
    }
  }

  const seenMetrics = new Set<string>();
  for (let i = 0; i < manifest.tolerances.length; i++) {
    const metric = manifest.tolerances[i].metric;
    if (seenMetrics.has(metric)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tolerances', i, 'metric'],
        message: `Duplicate geometry tolerance metric "${metric}".`,
      });
    }
    seenMetrics.add(metric);
  }

  const { manifestSha256, ...body } = manifest;
  const parsedBody = GeometryToleranceManifestBodySchema.safeParse(body);
  if (parsedBody.success) {
    const expectedSha = computeDesignDnaSha256(parsedBody.data);
    if (manifestSha256.toLowerCase() !== expectedSha.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['manifestSha256'],
        message: `Manifest manifestSha256 mismatch: expected ${expectedSha}, got ${manifestSha256}.`,
      });
    }
  }
});
export type GeometryToleranceManifest = z.infer<typeof GeometryToleranceManifestSchema>;

export interface BuildGeometryToleranceManifestParams {
  manifestId: string;
  designEraId: string;
  calibrationSource?: GeometryCalibrationSource;
  calibratedNativeMeasurement?: boolean;
  nativeMeasurementEvidence?: NativeMeasurementEvidence;
  tolerances?: readonly GeometryMetricTolerance[];
  createdAt?: string;
}

/**
 * Builds a canonical, SHA-256-sealed structural-vs-native geometry tolerance
 * manifest (FW-03-003). Defaults to `synthetic-baseline` with
 * `calibratedNativeMeasurement: false` and fails closed on forged native claims.
 */
export function buildGeometryToleranceManifest(
  params: BuildGeometryToleranceManifestParams
): GeometryToleranceManifest {
  const calibrationSource: GeometryCalibrationSource =
    params.calibrationSource ?? 'synthetic-baseline';
  const calibratedNativeMeasurement =
    params.calibratedNativeMeasurement ?? calibrationSource === 'owner-authorized-native-indesign';

  if (
    calibrationSource === 'synthetic-baseline' &&
    calibratedNativeMeasurement === true
  ) {
    throw new Error(
      'UNCALIBRATED_NATIVE_MEASUREMENT_FORGED: Cannot set calibratedNativeMeasurement=true on a synthetic-baseline tolerance manifest.'
    );
  }

  if (
    calibrationSource === 'owner-authorized-native-indesign' &&
    params.nativeMeasurementEvidence === undefined
  ) {
    throw new Error(
      'UNCALIBRATED_NATIVE_MEASUREMENT_FORGED: nativeMeasurementEvidence is required when calibrationSource="owner-authorized-native-indesign".'
    );
  }

  const tolerances = [...(params.tolerances ?? DEFAULT_SYNTHETIC_GEOMETRY_TOLERANCES)].sort(
    (a, b) => a.metric.localeCompare(b.metric)
  );

  const body: GeometryToleranceManifestBody = {
    schemaVersion: SCHEMA_VERSION,
    manifestId: params.manifestId,
    designEraId: params.designEraId,
    comparisonScope: 'structural-idml-preview-vs-native-indesign',
    calibrationSource,
    calibratedNativeMeasurement,
    ...(params.nativeMeasurementEvidence !== undefined
      ? { nativeMeasurementEvidence: params.nativeMeasurementEvidence }
      : {}),
    tolerances,
    createdAt: params.createdAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
  };

  const parsedBody = GeometryToleranceManifestBodySchema.parse(body);
  const manifestSha256 = computeDesignDnaSha256(parsedBody);

  return parseGeometryToleranceManifest({
    ...parsedBody,
    manifestSha256,
  });
}

export function validateGeometryToleranceManifest(
  input: unknown
):
  | { valid: true; manifest: GeometryToleranceManifest }
  | { valid: false; errors: string[] } {
  const parsed = GeometryToleranceManifestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`
      ),
    };
  }
  return { valid: true, manifest: parsed.data };
}

export function parseGeometryToleranceManifest(
  input: unknown
): GeometryToleranceManifest {
  const result = validateGeometryToleranceManifest(input);
  if (!result.valid) {
    throw new Error(`INVALID_GEOMETRY_TOLERANCE_MANIFEST: ${result.errors.join(' | ')}`);
  }
  return result.manifest;
}

export interface GeometryObservationDelta {
  metric: GeometryMetricTolerance['metric'];
  structuralValue: number;
  referenceValue: number;
}

export interface GeometryToleranceCheckResult {
  manifestId: string;
  calibrationSource: GeometryCalibrationSource;
  calibratedNativeMeasurement: boolean;
  allWithinTolerance: boolean;
  checks: Array<{
    metric: GeometryMetricTolerance['metric'];
    unit: GeometryMetricTolerance['unit'];
    absoluteDelta: number;
    maxAbsoluteDelta: number;
    withinTolerance: boolean;
  }>;
  missingToleranceMetrics: GeometryMetricTolerance['metric'][];
}

/**
 * Compares observed structural vs reference deltas against a validated
 * GeometryToleranceManifest. Fails closed if any metric lacks a manifest entry.
 */
export function evaluateGeometryWithinTolerance(
  manifestInput: GeometryToleranceManifest,
  observations: readonly GeometryObservationDelta[]
): GeometryToleranceCheckResult {
  const manifest = parseGeometryToleranceManifest(manifestInput);
  const toleranceMap = new Map(manifest.tolerances.map((t) => [t.metric, t]));
  const missingToleranceMetrics: GeometryMetricTolerance['metric'][] = [];
  const checks: GeometryToleranceCheckResult['checks'] = [];

  for (const obs of observations) {
    const tol = toleranceMap.get(obs.metric);
    if (!tol) {
      missingToleranceMetrics.push(obs.metric);
      continue;
    }
    const absoluteDelta = Number(Math.abs(obs.structuralValue - obs.referenceValue).toFixed(4));
    checks.push({
      metric: obs.metric,
      unit: tol.unit,
      absoluteDelta,
      maxAbsoluteDelta: tol.maxAbsoluteDelta,
      withinTolerance: absoluteDelta <= tol.maxAbsoluteDelta,
    });
  }

  return {
    manifestId: manifest.manifestId,
    calibrationSource: manifest.calibrationSource,
    calibratedNativeMeasurement: manifest.calibratedNativeMeasurement,
    allWithinTolerance:
      missingToleranceMetrics.length === 0 && checks.every((c) => c.withinTolerance),
    checks,
    missingToleranceMetrics,
  };
}
