import { z } from 'zod';
import { SCHEMA_VERSION } from '../../contracts/src/common.ts';
import { IssueCompositionRoleStyleMappingSchema } from '../../contracts/src/composition.ts';
import {
  ArchetypeRetrievalRequestSchema,
  ProvenanceRichLayoutArchetypeSchema,
  SynthesizedDesignRuleSchema,
  type ArchetypeLibrary,
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
} from '../../contracts/src/design-dna.ts';

export type DesignDnaRoleStyleMapping = z.infer<typeof IssueCompositionRoleStyleMappingSchema>;
import {
  DETERMINISTIC_EXTRACTION_TIMESTAMP,
  computeDesignDnaSha256,
} from './canonical.ts';
import {
  type DesignDnaCorpusTargetUsage,
  assertAdmittedDesignDnaCorpusSource,
} from './corpus/admission.ts';
import { assertNoCrossEraContamination } from './eras/barrier.ts';
import { rankArchetypesForContent } from './retrieval/engine.ts';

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

export const DesignDnaCalibrationStatusSchema = z.enum([
  'uncalibrated-synthetic',
  'uncalibrated-local-project',
  'uncalibrated-real-held-out',
  'calibrated-real-held-out',
]);
export type DesignDnaCalibrationStatus = z.infer<typeof DesignDnaCalibrationStatusSchema>;

export const DesignDnaHeldOutCalibrationEvidenceSchema = z.object({
  heldOutIssueCount: z.number().int().positive(),
  calibrationReceiptSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'Must be a 64-char hex SHA-256 hash'),
  calibratedAt: z.string().min(1),
});
export type DesignDnaHeldOutCalibrationEvidence = z.infer<
  typeof DesignDnaHeldOutCalibrationEvidenceSchema
>;

export type OfflinePlanningArchetypeProjection = Omit<ProvenanceRichLayoutArchetype, 'status'> & {
  calibratedNativeMeasurement: false;
};

export interface OfflinePlanningLibraryProjection {
  archetypes: OfflinePlanningArchetypeProjection[];
  getArchetype: (archetypeId: string) => OfflinePlanningArchetypeProjection | undefined;
  queryArchetypes: (request: unknown) => ReturnType<typeof rankArchetypesForContent>;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const UncalibratedBundleArchetypeSchema = ProvenanceRichLayoutArchetypeSchema.extend({
  calibratedNativeMeasurement: z.literal(false).optional(),
});

export const DesignDnaConstraintBundleBodySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  bundleId: z.string().min(1),
  designEraId: z.string().min(1),
  publicationName: z.string().min(1),
  corpusOrigin: z.enum(['synthetic', 'local-project', 'real-held-out']),
  calibrationStatus: DesignDnaCalibrationStatusSchema,
  calibratedNativeMeasurement: z.literal(false),
  sourceCorpusHashes: z.array(z.string().regex(SHA256_HEX_RE)).min(1),
  archetypes: z.array(UncalibratedBundleArchetypeSchema),
  rules: z.array(SynthesizedDesignRuleSchema),
  roleStyleMappings: z.array(IssueCompositionRoleStyleMappingSchema).default([]),
  heldOutCalibrationEvidence: DesignDnaHeldOutCalibrationEvidenceSchema.optional(),
  createdAt: z.string().min(1),
});

export type DesignDnaConstraintBundleBody = z.infer<typeof DesignDnaConstraintBundleBodySchema>;

export function computeDesignDnaConstraintBundleSha256(
  body: DesignDnaConstraintBundleBody
): string {
  const parsedBody = DesignDnaConstraintBundleBodySchema.parse(body);
  return computeDesignDnaSha256(parsedBody);
}

export const DesignDnaConstraintBundleSchema = DesignDnaConstraintBundleBodySchema.extend({
  contentSha256: z.string().regex(SHA256_HEX_RE, 'Must be a 64-char hex SHA-256 hash'),
}).superRefine((bundle, ctx) => {
  if (bundle.corpusOrigin === 'synthetic') {
    if (bundle.calibrationStatus !== 'uncalibrated-synthetic') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['calibrationStatus'],
        message:
          'Synthetic corpus bundles must carry calibrationStatus="uncalibrated-synthetic".',
      });
    }
    if (bundle.heldOutCalibrationEvidence !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['heldOutCalibrationEvidence'],
        message: 'Synthetic corpus bundles cannot claim heldOutCalibrationEvidence.',
      });
    }
  } else if (bundle.corpusOrigin === 'local-project') {
    if (bundle.calibrationStatus !== 'uncalibrated-local-project') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['calibrationStatus'],
        message:
          'Local project bundles must carry calibrationStatus="uncalibrated-local-project".',
      });
    }
    if (bundle.heldOutCalibrationEvidence !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['heldOutCalibrationEvidence'],
        message: 'Local project bundles cannot claim heldOutCalibrationEvidence.',
      });
    }
  } else {
    if (
      bundle.calibrationStatus === 'uncalibrated-synthetic' ||
      bundle.calibrationStatus === 'uncalibrated-local-project'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['calibrationStatus'],
        message:
          'Real held-out corpus bundles cannot be labeled calibrationStatus="uncalibrated-synthetic" or "uncalibrated-local-project".',
      });
    }
    if (
      bundle.calibrationStatus === 'calibrated-real-held-out' &&
      bundle.heldOutCalibrationEvidence === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['heldOutCalibrationEvidence'],
        message:
          'calibrated-real-held-out bundles must supply heldOutCalibrationEvidence.',
      });
    }
  }

  const declaredHashes = new Set(bundle.sourceCorpusHashes.map((h) => h.toLowerCase()));

  for (let i = 0; i < bundle.archetypes.length; i++) {
    const arch = bundle.archetypes[i];
    if (arch.designEraId !== bundle.designEraId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['archetypes', i, 'designEraId'],
        message: `CROSS_ERA_CONTAMINATION_PREVENTED: Archetype "${arch.archetypeId}" era "${arch.designEraId}" does not match bundle era "${bundle.designEraId}".`,
      });
    }
    if (!declaredHashes.has(arch.provenance.sourceSha256.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['archetypes', i, 'provenance', 'sourceSha256'],
        message: `Archetype "${arch.archetypeId}" sourceSha256 is not present in bundle.sourceCorpusHashes.`,
      });
    }
    if (toOfflinePlanningArchetype(arch) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['archetypes', i, 'status'],
        message: `Archetype "${arch.archetypeId}" has contradictory rejected status vs provenance.reviewLifecycleStatus.`,
      });
    }
  }

  for (let i = 0; i < bundle.rules.length; i++) {
    const rule = bundle.rules[i];
    if (rule.designEraId !== bundle.designEraId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rules', i, 'designEraId'],
        message: `CROSS_ERA_CONTAMINATION_PREVENTED: Rule "${rule.ruleId}" era "${rule.designEraId}" does not match bundle era "${bundle.designEraId}".`,
      });
    }
    if (!declaredHashes.has(rule.provenance.sourceSha256.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rules', i, 'provenance', 'sourceSha256'],
        message: `Rule "${rule.ruleId}" sourceSha256 is not present in bundle.sourceCorpusHashes.`,
      });
    }
  }

  const { contentSha256, ...body } = bundle;
  const parsedBody = DesignDnaConstraintBundleBodySchema.safeParse(body);
  if (parsedBody.success) {
    const expectedSha = computeDesignDnaSha256(parsedBody.data);
    if (contentSha256.toLowerCase() !== expectedSha.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['contentSha256'],
        message: `Bundle contentSha256 mismatch: expected ${expectedSha}, got ${contentSha256}.`,
      });
    }
  }
});

export type DesignDnaConstraintBundle = z.infer<typeof DesignDnaConstraintBundleSchema>;

export interface BuildDesignDnaConstraintBundleParams {
  bundleId: string;
  designEraId: string;
  publicationName: string;
  corpusOrigin: 'synthetic' | 'local-project' | 'real-held-out';
  calibrationStatus?: DesignDnaCalibrationStatus;
  archetypes: ReadonlyArray<ProvenanceRichLayoutArchetype>;
  rules: ReadonlyArray<SynthesizedDesignRule>;
  roleStyleMappings?: ReadonlyArray<DesignDnaRoleStyleMapping>;
  heldOutCalibrationEvidence?: DesignDnaHeldOutCalibrationEvidence;
  sourceCorpusHashes?: ReadonlyArray<string>;
  corpusEntries?: ReadonlyArray<unknown>;
  targetUsage?: DesignDnaCorpusTargetUsage;
  createdAt?: string;
}

export function buildDesignDnaConstraintBundle(
  params: BuildDesignDnaConstraintBundleParams
): DesignDnaConstraintBundle {
  if (!params.designEraId || params.designEraId.trim().length === 0) {
    throw new Error('CROSS_ERA_CONTAMINATION_PREVENTED: designEraId must be non-empty.');
  }

  // Enforce strict era barrier before bundling
  assertNoCrossEraContamination(params.designEraId, params.archetypes);
  assertNoCrossEraContamination(params.designEraId, params.rules);

  if (
    params.corpusOrigin === 'local-project' &&
    params.targetUsage !== undefined &&
    params.targetUsage !== 'local-analysis'
  ) {
    throw new Error(
      `PRIVATE_CORPUS_SYNTHETIC_LEAKAGE: Local project DesignDnaConstraintBundle is restricted to targetUsage="local-analysis" (got "${params.targetUsage}").`
    );
  }

  const inferredTargetUsage: DesignDnaCorpusTargetUsage =
    params.targetUsage ??
    (params.corpusOrigin === 'synthetic' ? 'synthetic-output' : 'local-analysis');

  const admittedHashes: string[] = [];
  if (params.corpusEntries !== undefined) {
    for (const rawEntry of params.corpusEntries) {
      const admitted = assertAdmittedDesignDnaCorpusSource(rawEntry, {
        targetEraId: params.designEraId,
        targetUsage: inferredTargetUsage,
      });
      if (
        params.corpusOrigin === 'synthetic' &&
        admitted.entry.corpusKind !== 'synthetic-fixture'
      ) {
        throw new Error(
          `PRIVATE_CORPUS_SYNTHETIC_LEAKAGE: Non-synthetic corpus entry "${admitted.entry.entryId}" cannot back a synthetic DesignDnaConstraintBundle.`
        );
      }
      admittedHashes.push(admitted.entry.sourceSha256.toLowerCase());
    }

    const admittedHashSet = new Set(admittedHashes);
    for (const arch of params.archetypes) {
      const hash = arch.provenance.sourceSha256.toLowerCase();
      if (!admittedHashSet.has(hash)) {
        throw new Error(
          `CORPUS_ADMISSION_DENIED [UNADMITTED_SOURCE_HASH]: Archetype "${arch.archetypeId}" references sourceSha256 "${arch.provenance.sourceSha256}" which is not present in admitted corpusEntries.`
        );
      }
    }
    for (const rule of params.rules) {
      const hash = rule.provenance.sourceSha256.toLowerCase();
      if (!admittedHashSet.has(hash)) {
        throw new Error(
          `CORPUS_ADMISSION_DENIED [UNADMITTED_SOURCE_HASH]: Rule "${rule.ruleId}" references sourceSha256 "${rule.provenance.sourceSha256}" which is not present in admitted corpusEntries.`
        );
      }
    }
    for (const declaredHash of params.sourceCorpusHashes ?? []) {
      if (!admittedHashSet.has(declaredHash.toLowerCase())) {
        throw new Error(
          `CORPUS_ADMISSION_DENIED [UNADMITTED_SOURCE_HASH]: sourceCorpusHashes entry "${declaredHash}" is not present in admitted corpusEntries.`
        );
      }
    }
  }

  const collectedHashes = new Set<string>([
    ...admittedHashes,
    ...(params.sourceCorpusHashes ?? []).map((h) => h.toLowerCase()),
    ...params.archetypes.map((a) => a.provenance.sourceSha256.toLowerCase()),
    ...params.rules.map((r) => r.provenance.sourceSha256.toLowerCase()),
  ]);

  const calibrationStatus: DesignDnaCalibrationStatus =
    params.calibrationStatus ??
    (params.corpusOrigin === 'synthetic'
      ? 'uncalibrated-synthetic'
      : params.corpusOrigin === 'local-project'
        ? 'uncalibrated-local-project'
        : 'uncalibrated-real-held-out');

  const sortedArchetypes = [...params.archetypes].sort((a, b) =>
    a.archetypeId.localeCompare(b.archetypeId)
  );
  const sortedRules = [...params.rules].sort((a, b) => a.ruleId.localeCompare(b.ruleId));
  const sortedMappings = [...(params.roleStyleMappings ?? [])].sort((a, b) =>
    a.role.localeCompare(b.role)
  );

  const body: DesignDnaConstraintBundleBody = {
    schemaVersion: SCHEMA_VERSION,
    bundleId: params.bundleId,
    designEraId: params.designEraId,
    publicationName: params.publicationName,
    corpusOrigin: params.corpusOrigin,
    calibrationStatus,
    calibratedNativeMeasurement: false,
    sourceCorpusHashes: Array.from(collectedHashes).sort(),
    archetypes: sortedArchetypes,
    rules: sortedRules,
    roleStyleMappings: sortedMappings,
    ...(params.heldOutCalibrationEvidence !== undefined
      ? { heldOutCalibrationEvidence: params.heldOutCalibrationEvidence }
      : {}),
    createdAt: params.createdAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
  };

  const contentSha256 = computeDesignDnaConstraintBundleSha256(body);
  return parseDesignDnaConstraintBundle({
    ...body,
    contentSha256,
  });
}

function findRawCalibratedClaimErrors(input: unknown): string[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return [];
  const errors: string[] = [];
  const record = input as Record<string, unknown>;
  if (record.calibratedNativeMeasurement === true) {
    errors.push(
      'UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED: Bundle cannot claim calibratedNativeMeasurement=true.'
    );
  }
  if (Array.isArray(record.archetypes)) {
    for (let i = 0; i < record.archetypes.length; i++) {
      const arch = record.archetypes[i];
      if (
        typeof arch === 'object' &&
        arch !== null &&
        (arch as Record<string, unknown>).calibratedNativeMeasurement === true
      ) {
        errors.push(
          `UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED: archetypes[${i}] cannot claim calibratedNativeMeasurement=true.`
        );
      }
    }
  }
  return errors;
}

export function validateDesignDnaConstraintBundle(
  input: unknown
): { valid: true; bundle: DesignDnaConstraintBundle } | { valid: false; errors: string[] } {
  const rawErrors = findRawCalibratedClaimErrors(input);
  const parsed = DesignDnaConstraintBundleSchema.safeParse(input);
  if (!parsed.success) {
    const zodErrors = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || 'bundle'}: ${issue.message}`
    );
    return {
      valid: false,
      errors: [...rawErrors, ...zodErrors],
    };
  }
  if (rawErrors.length > 0) {
    return { valid: false, errors: rawErrors };
  }
  return { valid: true, bundle: parsed.data };
}

export function parseDesignDnaConstraintBundle(input: unknown): DesignDnaConstraintBundle {
  const result = validateDesignDnaConstraintBundle(input);
  if (!result.valid) {
    throw new Error(`INVALID_DESIGN_DNA_CONSTRAINT_BUNDLE: ${result.errors.join(' | ')}`);
  }
  return result.bundle;
}

/**
 * Projects a validated DesignDnaConstraintBundle to the LiveDesignDnaAdapter
 * DesignDnaLibraryLike surface (C:FW-0.4.2>FW-3.3.1), preserving uncalibrated
 * measurement guardrails and strict era filtering.
 */
export function toOfflinePlanningLibrary(
  bundleInput: DesignDnaConstraintBundle
): OfflinePlanningLibraryProjection {
  const bundle = parseDesignDnaConstraintBundle(bundleInput);
  const projectedArchetypes: OfflinePlanningArchetypeProjection[] = [];
  const byId = new Map<string, OfflinePlanningArchetypeProjection>();

  for (const arch of bundle.archetypes) {
    if (arch.status === 'rejected' || arch.provenance.reviewLifecycleStatus === 'rejected') {
      continue;
    }
    const projected = toOfflinePlanningArchetype(arch);
    if (!projected) continue;
    const item: OfflinePlanningArchetypeProjection = {
      ...projected,
      calibratedNativeMeasurement: false,
    };
    projectedArchetypes.push(item);
    byId.set(item.archetypeId, item);
  }

  const library: ArchetypeLibrary = {
    schemaVersion: SCHEMA_VERSION,
    libraryId: bundle.bundleId,
    publicationName: bundle.publicationName,
    updatedAt: bundle.createdAt,
    archetypes: bundle.archetypes,
    rules: bundle.rules,
  };

  return {
    archetypes: projectedArchetypes,
    getArchetype: (archetypeId: string) => byId.get(archetypeId),
    queryArchetypes: (rawRequest: unknown) => {
      const request = ArchetypeRetrievalRequestSchema.parse(rawRequest);
      return rankArchetypesForContent(request, library);
    },
  };
}
