import { z } from 'zod';

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const IdSchema = z.string().min(1).max(128);

export const NATIVE_AUDIT_SCHEMA_VERSION = '1.0.0' as const;
export const NATIVE_AUDIT_REQUIRED_CHECKS = Object.freeze([
  'text-overset',
  'font-integrity',
  'link-integrity',
  'effective-image-resolution',
  'color-print-compatibility',
  'unsupported-constructs',
  'story-ledger-consistency',
  'source-derivative-identity',
  'pdf-export-provenance',
  'coverage-completeness',
] as const);

export const NativeAuditCheckStateSchema = z.enum(['pass', 'finding', 'skipped', 'disabled', 'not-measured', 'error']);
export const NativeAuditEvidenceClassificationSchema = z.enum([
  'structural-finding',
  'synthetic-contract-verification',
  'native-observation',
  'native-inspection-not-performed',
  'human-review',
]);

const NativeAuditIdentitySchema = z.object({
  projectId: IdSchema,
  documentId: IdSchema,
  artifactId: IdSchema,
  sha256: Sha256Schema,
}).strict();

const NativeAuditMeasurementSchema = z.object({
  value: z.union([z.string().min(1).max(256), z.number().finite(), z.boolean()]),
  unit: z.enum(['dpi', 'pt', 'mm', 'count', 'percent', 'profile', 'preset', 'sha256']).optional(),
  expectedValue: z.union([z.string().min(1).max(256), z.number().finite(), z.boolean()]).optional(),
}).strict().superRefine((measurement, ctx) => {
  if (typeof measurement.value === 'number' && measurement.unit === undefined) {
    ctx.addIssue({ code: 'custom', path: ['unit'], message: 'Numeric measurements require an explicit supported unit.' });
  }
  if (typeof measurement.value === 'string' && measurement.unit === 'dpi') {
    ctx.addIssue({ code: 'custom', path: ['unit'], message: 'DPI measurements must be numeric.' });
  }
});

const NativeAuditEvidenceSchema = z.object({
  classification: NativeAuditEvidenceClassificationSchema,
  sourceArtifactId: IdSchema,
  sourceSha256: Sha256Schema,
  derivativeArtifactId: IdSchema,
  derivativeSha256: Sha256Schema,
  evidenceArtifactId: IdSchema.optional(),
  evidenceSha256: Sha256Schema.optional(),
  evidenceReference: z.string().min(1).max(512).optional(),
}).strict().superRefine((evidence, ctx) => {
  if ((evidence.evidenceArtifactId === undefined) !== (evidence.evidenceSha256 === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['evidenceSha256'], message: 'Evidence artifact identity requires both an artifact ID and SHA-256.' });
  }
});

const NativeAuditCheckSchema = z.object({
  checkId: z.string().regex(/^preflight\.[a-z][a-z0-9-]{1,80}$/),
  category: z.enum(NATIVE_AUDIT_REQUIRED_CHECKS),
  state: NativeAuditCheckStateSchema,
  inspectionProfileVersion: IdSchema,
  inspectionVersion: IdSchema,
  evidence: NativeAuditEvidenceSchema,
  measurement: NativeAuditMeasurementSchema.optional(),
  capabilityState: z.enum(['enabled', 'disabled', 'unsupported', 'unavailable']),
  severity: z.enum(['info', 'warning', 'major', 'critical']),
  blocking: z.boolean(),
  findingCount: z.number().int().nonnegative().max(100_000),
  occurrenceIds: z.array(IdSchema).max(100_000),
  observedCount: z.number().int().nonnegative().max(100_000),
  expectedCount: z.number().int().nonnegative().max(100_000).nullable(),
  coverage: z.enum(['complete', 'partial', 'unknown']),
  requiredCapabilities: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,80}$/)).min(1).max(32),
  availableCapabilities: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,80}$/)).max(64),
  reason: z.string().min(1).max(512).optional(),
}).strict().superRefine((check, ctx) => {
  const unavailable = ['skipped', 'disabled', 'not-measured', 'error'].includes(check.state);
  if (unavailable && check.reason === undefined) {
    ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Unavailable checks require an explicit reason.' });
  }
  if (check.state === 'finding' && check.measurement === undefined) {
    ctx.addIssue({ code: 'custom', path: ['measurement'], message: 'A finding requires an observed measurement.' });
  }
  if (['skipped', 'disabled', 'not-measured'].includes(check.state) && check.measurement !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['measurement'], message: 'Skipped, disabled, and not-measured checks cannot carry a measured value.' });
  }
  if (check.findingCount !== check.occurrenceIds.length || new Set(check.occurrenceIds).size !== check.occurrenceIds.length) {
    ctx.addIssue({ code: 'custom', path: ['occurrenceIds'], message: 'Finding count must equal the number of unique occurrence IDs.' });
  }
  if (check.state === 'finding' && check.findingCount === 0) {
    ctx.addIssue({ code: 'custom', path: ['findingCount'], message: 'A finding state requires at least one finding occurrence.' });
  }
  if (check.state === 'pass' && (check.findingCount !== 0 || check.measurement === undefined || check.coverage !== 'complete' || check.capabilityState !== 'enabled')) {
    ctx.addIssue({ code: 'custom', path: ['state'], message: 'A passing check requires a measurement, zero findings, and complete coverage.' });
  }
  if (check.state === 'pass' && check.requiredCapabilities.some((capability) => !check.availableCapabilities.includes(capability))) {
    ctx.addIssue({ code: 'custom', path: ['availableCapabilities'], message: 'A passing check must demonstrate every required capability.' });
  }
  if (check.observedCount > (check.expectedCount ?? check.observedCount)) {
    ctx.addIssue({ code: 'custom', path: ['observedCount'], message: 'Observed coverage cannot exceed the expected count.' });
  }
  if (check.coverage === 'complete' && (check.expectedCount === null || check.observedCount !== check.expectedCount)) {
    ctx.addIssue({ code: 'custom', path: ['coverage'], message: 'Complete coverage requires a known total equal to the observed count.' });
  }
  if (check.coverage === 'partial' && check.expectedCount !== null && check.observedCount >= check.expectedCount) {
    ctx.addIssue({ code: 'custom', path: ['coverage'], message: 'Partial coverage requires an unknown or greater expected count.' });
  }
  if (check.coverage === 'unknown' && (check.observedCount !== 0 || check.expectedCount !== null || check.reason === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['coverage'], message: 'Unknown coverage requires zero observations, no expected total, and a reason.' });
  }
  if (check.state === 'pass' && check.evidence.classification === 'native-inspection-not-performed') {
    ctx.addIssue({ code: 'custom', path: ['evidence', 'classification'], message: 'Unperformed native inspection cannot pass.' });
  }
  if (check.measurement !== undefined && check.state === 'pass' && isContradictoryCleanValue(check.category, check.measurement)) {
    ctx.addIssue({ code: 'custom', path: ['measurement'], message: 'Measured value contradicts a clean result.' });
  }
  if (check.state === 'pass' && !isConclusiveCleanValue(check.category, check.measurement)) {
    ctx.addIssue({ code: 'custom', path: ['measurement'], message: 'Passing requires a conclusive category-specific measurement and expected value where applicable.' });
  }
  const requiredUnit = check.category === 'effective-image-resolution' ? 'dpi'
    : check.category === 'unsupported-constructs' ? 'count'
      : check.category === 'color-print-compatibility' ? 'profile'
        : check.category === 'pdf-export-provenance' ? 'preset'
          : undefined;
  if (requiredUnit !== undefined && check.measurement !== undefined && check.measurement.unit !== requiredUnit) {
    ctx.addIssue({ code: 'custom', path: ['measurement', 'unit'], message: `${check.category} requires ${requiredUnit} units.` });
  }
  if (check.category === 'coverage-completeness' && check.measurement !== undefined && !['count', 'percent'].includes(check.measurement.unit ?? '')) {
    ctx.addIssue({ code: 'custom', path: ['measurement', 'unit'], message: 'Coverage completeness requires count or percent units.' });
  }
});

function isContradictoryCleanValue(category: (typeof NATIVE_AUDIT_REQUIRED_CHECKS)[number], measurement: z.infer<typeof NativeAuditMeasurementSchema>): boolean {
  const value = measurement.value;
  switch (category) {
    case 'text-overset': return value === true || value === 'overset';
    case 'font-integrity': return value === 'missing' || value === 'substituted';
    case 'link-integrity': return value === 'missing' || value === 'out-of-date' || value === 'broken';
    case 'effective-image-resolution': return typeof value === 'number' && typeof measurement.expectedValue === 'number' && value < measurement.expectedValue;
    case 'color-print-compatibility': return typeof value === 'string' && typeof measurement.expectedValue === 'string' && value !== measurement.expectedValue;
    case 'unsupported-constructs': return typeof value === 'number' && value > 0;
    case 'story-ledger-consistency': return value === false || value === 'mismatch';
    case 'source-derivative-identity': return value === false || value === 'mismatch';
    case 'pdf-export-provenance': return value === false || value === 'unverified';
    case 'coverage-completeness': return typeof value === 'number' && typeof measurement.expectedValue === 'number' && value < measurement.expectedValue;
  }
}

function isConclusiveCleanValue(category: (typeof NATIVE_AUDIT_REQUIRED_CHECKS)[number], measurement: z.infer<typeof NativeAuditMeasurementSchema> | undefined): boolean {
  if (!measurement) return false;
  const { value, expectedValue, unit } = measurement;
  switch (category) {
    case 'text-overset': return value === false;
    case 'font-integrity': return value === 'available' || value === 'embedded';
    case 'link-integrity': return value === 'linked' || value === 'embedded';
    case 'effective-image-resolution': return typeof value === 'number' && value > 0 && typeof expectedValue === 'number' && expectedValue > 0 && unit === 'dpi';
    case 'color-print-compatibility': return typeof value === 'string' && typeof expectedValue === 'string' && value === expectedValue && unit === 'profile';
    case 'unsupported-constructs': return typeof value === 'number' && value === 0 && unit === 'count';
    case 'story-ledger-consistency': return value === true;
    case 'source-derivative-identity': return value === true;
    case 'pdf-export-provenance': return typeof value === 'string' && typeof expectedValue === 'string' && value === expectedValue && unit === 'preset';
    case 'coverage-completeness': return typeof value === 'number' && typeof expectedValue === 'number' && value === expectedValue && unit !== undefined && ['count', 'percent'].includes(unit);
  }
}

export const NativeAuditReportSchema = z.object({
  schemaVersion: z.literal(NATIVE_AUDIT_SCHEMA_VERSION),
  auditId: IdSchema,
  createdAt: z.string().datetime(),
  source: NativeAuditIdentitySchema,
  derivative: NativeAuditIdentitySchema,
  nativeDocumentId: IdSchema.nullable(),
  inspectionOutcome: z.enum(['completed', 'not-performed', 'timed-out', 'failed']),
  inspectionProfile: z.object({ profileId: IdSchema, version: IdSchema }).strict(),
  inspectionVersion: IdSchema,
  humanReview: z.object({
    status: z.enum(['not-required', 'pending', 'approved', 'rejected']),
    reviewerId: IdSchema.optional(),
    reviewedOutputSha256: Sha256Schema.optional(),
  }).strict(),
  checks: z.array(NativeAuditCheckSchema).max(10_000),
}).strict().superRefine((report, ctx) => {
  if (report.source.projectId !== report.derivative.projectId || report.source.documentId !== report.derivative.documentId) {
    ctx.addIssue({ code: 'custom', path: ['derivative'], message: 'Source and derivative must bind the same project and logical document identity.' });
  }
  if (report.source.artifactId === report.derivative.artifactId || report.source.sha256 === report.derivative.sha256) {
    ctx.addIssue({ code: 'custom', path: ['derivative'], message: 'Derivative must be a distinct artifact with distinct bytes.' });
  }
  if (report.inspectionOutcome === 'completed' && report.nativeDocumentId === null) {
    ctx.addIssue({ code: 'custom', path: ['nativeDocumentId'], message: 'Completed native inspection requires an exact native document identity.' });
  }
  const ids = new Set<string>();
  const categories = new Set<string>();
  report.checks.forEach((check, index) => {
    if (ids.has(check.checkId)) ctx.addIssue({ code: 'custom', path: ['checks', index, 'checkId'], message: 'Check IDs must be unique.' });
    if (categories.has(check.category)) ctx.addIssue({ code: 'custom', path: ['checks', index, 'category'], message: 'Each required check category must occur exactly once.' });
    ids.add(check.checkId);
    categories.add(check.category);
    if (check.checkId !== `preflight.${check.category}`) ctx.addIssue({ code: 'custom', path: ['checks', index, 'checkId'], message: 'Check ID must be the stable ID assigned to its category.' });
    if (check.inspectionProfileVersion !== report.inspectionProfile.version || check.inspectionVersion !== report.inspectionVersion) {
      ctx.addIssue({ code: 'custom', path: ['checks', index], message: 'Check profile and inspection versions must match the report.' });
    }
    if (check.evidence.sourceArtifactId !== report.source.artifactId || check.evidence.sourceSha256 !== report.source.sha256 ||
        check.evidence.derivativeArtifactId !== report.derivative.artifactId || check.evidence.derivativeSha256 !== report.derivative.sha256) {
      ctx.addIssue({ code: 'custom', path: ['checks', index, 'evidence'], message: 'Check evidence must match the report source and derivative identities.' });
    }
    if (report.inspectionOutcome === 'not-performed' && check.evidence.classification === 'native-observation') {
      ctx.addIssue({ code: 'custom', path: ['checks', index, 'evidence'], message: 'A native observation cannot exist when inspection was not performed.' });
    }
    if (report.inspectionOutcome === 'timed-out' && check.state === 'pass' && check.evidence.classification === 'native-observation') {
      ctx.addIssue({ code: 'custom', path: ['checks', index, 'state'], message: 'A timed-out inspection cannot report successful native checks.' });
    }
  });
  for (const category of NATIVE_AUDIT_REQUIRED_CHECKS) {
    if (!categories.has(category)) ctx.addIssue({ code: 'custom', path: ['checks'], message: `Required check ${category} is missing.` });
  }
  if (report.humanReview.status === 'approved' && (!report.humanReview.reviewerId || !report.humanReview.reviewedOutputSha256)) {
    ctx.addIssue({ code: 'custom', path: ['humanReview'], message: 'Approved human review must identify the reviewer and reviewed output digest.' });
  }
});

export type NativeAuditReport = z.infer<typeof NativeAuditReportSchema>;
export type NativeAuditCheck = z.infer<typeof NativeAuditCheckSchema>;
export type NativeAuditCheckState = z.infer<typeof NativeAuditCheckStateSchema>;

export interface NativeAuditEvaluation {
  readonly disposition: 'preflight-clear' | 'blocked' | 'invalid';
  readonly preflightClear: boolean;
  readonly blockers: readonly string[];
  readonly issues: readonly string[];
}

export interface NativeAuditTrustContext {
  /** Resolve every native evidence reference against authenticated host receipts and trusted artifact records. */
  verifyNativeEvidence?: (report: NativeAuditReport) => boolean;
}

export function evaluateNativeAuditReport(input: unknown, trust: NativeAuditTrustContext = {}): NativeAuditEvaluation {
  const parsed = NativeAuditReportSchema.safeParse(input);
  if (!parsed.success) {
    return { disposition: 'invalid', preflightClear: false, blockers: [], issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) };
  }
  const report = parsed.data;
  const blockers: string[] = [];
  if (report.inspectionOutcome !== 'completed') blockers.push(`Inspection outcome is ${report.inspectionOutcome}.`);
  report.checks.forEach((check) => {
    if (check.state !== 'pass') blockers.push(`${check.checkId} is ${check.state}.`);
    if (check.coverage !== 'complete') blockers.push(`${check.checkId} coverage is ${check.coverage}.`);
    if (check.blocking && check.findingCount > 0) blockers.push(`${check.checkId} has blocking findings.`);
    if (check.evidence.classification !== 'native-observation') blockers.push(`${check.checkId} evidence is ${check.evidence.classification}.`);
  });
  let evidenceVerified = false;
  try {
    evidenceVerified = trust.verifyNativeEvidence?.(report) ?? false;
  } catch {
    evidenceVerified = false;
  }
  if (!evidenceVerified) blockers.push('Native observations are not authenticated by a trusted evidence verifier.');
  const preflightClear = blockers.length === 0;
  return { disposition: preflightClear ? 'preflight-clear' : 'blocked', preflightClear, blockers, issues: [] };
}
