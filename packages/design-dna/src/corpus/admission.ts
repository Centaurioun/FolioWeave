import { z } from 'zod';
import { SCHEMA_VERSION } from '../../../contracts/src/common.ts';

export const DesignDnaCorpusKindSchema = z.enum([
  'synthetic-fixture',
  'licensed-publication-archive',
  'private-local-corpus',
]);
export type DesignDnaCorpusKind = z.infer<typeof DesignDnaCorpusKindSchema>;

export const DesignDnaCorpusLicenseStatusSchema = z.enum([
  'synthetic-redistributable',
  'cleared',
  'private-local-only',
  'restricted',
  'unknown',
]);
export type DesignDnaCorpusLicenseStatus = z.infer<typeof DesignDnaCorpusLicenseStatusSchema>;

export const DesignDnaCorpusOriginPathKindSchema = z.enum([
  'tracked-synthetic-fixture',
  'external-authorized-archive',
  'gitignored-local-private',
]);
export type DesignDnaCorpusOriginPathKind = z.infer<typeof DesignDnaCorpusOriginPathKindSchema>;

export const DesignDnaEraVerificationStatusSchema = z.enum([
  'verified',
  'unverified',
  'proposed',
  'rejected',
]);
export type DesignDnaEraVerificationStatus = z.infer<typeof DesignDnaEraVerificationStatusSchema>;

export const DesignDnaCorpusRightsSchema = z.object({
  licenseStatus: DesignDnaCorpusLicenseStatusSchema,
  licenseRef: z.string().min(1),
  rightsHolder: z.string().min(1),
  consentEvidence: z.string().min(1),
  redistributable: z.boolean(),
  allowSyntheticDerivedOutput: z.boolean(),
  verifiedAt: z.string().min(1),
});
export type DesignDnaCorpusRights = z.infer<typeof DesignDnaCorpusRightsSchema>;

export const DesignDnaCorpusEntrySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  entryId: z.string().min(1),
  issueId: z.string().min(1),
  publicationName: z.string().min(1),
  fileName: z.string().min(1),
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/i, 'Must be a 64-char hex SHA-256 hash'),
  corpusKind: DesignDnaCorpusKindSchema,
  originPathKind: DesignDnaCorpusOriginPathKindSchema,
  chronologyOrder: z.number().int().positive(),
  designEraId: z.string().min(1),
  eraVerificationStatus: DesignDnaEraVerificationStatusSchema,
  eraTagEvidence: z.string().min(1).optional(),
  reviewLifecycleStatus: z.enum(['inferred', 'approved', 'rejected', 'sample']),
  rights: DesignDnaCorpusRightsSchema,
});
export type DesignDnaCorpusEntry = z.infer<typeof DesignDnaCorpusEntrySchema>;

export const DesignDnaCorpusManifestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  manifestId: z.string().min(1),
  publicationName: z.string().min(1),
  createdAt: z.string().min(1),
  entries: z.array(DesignDnaCorpusEntrySchema).min(1),
});
export type DesignDnaCorpusManifest = z.infer<typeof DesignDnaCorpusManifestSchema>;

export type DesignDnaCorpusTargetUsage =
  | 'local-analysis'
  | 'synthetic-output'
  | 'tracked-fixture';

export type DesignDnaCorpusAdmissionRejectionReason =
  | 'INVALID_CORPUS_ENTRY'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'MISSING_OR_INVALID_SOURCE_SHA256'
  | 'SOURCE_SHA256_MISMATCH'
  | 'MISSING_OR_UNVERIFIED_RIGHTS'
  | 'RESTRICTED_OR_UNKNOWN_LICENSE'
  | 'PROVENANCE_REJECTED'
  | 'UNVERIFIED_ERA_TAG'
  | 'CROSS_ERA_CONTAMINATION_PREVENTED'
  | 'UNKNOWN_DESIGN_ERA'
  | 'PRIVATE_CORPUS_SYNTHETIC_LEAKAGE'
  | 'DUPLICATE_CHRONOLOGY_ORDER';

export interface DesignDnaCorpusAdmissionOptions {
  targetUsage?: DesignDnaCorpusTargetUsage;
  targetEraId?: string;
  knownEraIds?: readonly string[];
  actualSourceSha256?: string;
}

export type DesignDnaCorpusAdmissionResult =
  | {
      admitted: true;
      reasons: [];
      messages: [];
      entry: DesignDnaCorpusEntry;
      calibrationStatus: 'uncalibrated-synthetic' | 'uncalibrated-real-held-out';
      redistributable: boolean;
      offlineProvenanceVerified: false;
    }
  | {
      admitted: false;
      reasons: DesignDnaCorpusAdmissionRejectionReason[];
      messages: string[];
      entry: null;
      calibrationStatus: null;
      redistributable: false;
      offlineProvenanceVerified: false;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const COVERED_ADMISSION_SCHEMA_ROOTS = new Set([
  'schemaVersion',
  'sourceSha256',
  'rights',
  'reviewLifecycleStatus',
  'designEraId',
  'eraVerificationStatus',
]);

type AdmissionFailureRecorder = (
  reason: DesignDnaCorpusAdmissionRejectionReason,
  message: string
) => void;

function rejectedAdmissionResult(
  reasons: DesignDnaCorpusAdmissionRejectionReason[],
  messages: string[]
): Extract<DesignDnaCorpusAdmissionResult, { admitted: false }> {
  return {
    admitted: false,
    reasons,
    messages,
    entry: null,
    calibrationStatus: null,
    redistributable: false,
    offlineProvenanceVerified: false,
  };
}

function validateSourceSha256(
  input: Record<string, unknown>,
  options: DesignDnaCorpusAdmissionOptions,
  pushFailure: AdmissionFailureRecorder
): void {
  const sha = input.sourceSha256;
  if (!nonEmptyString(sha) || !SHA256_HEX_RE.test(sha)) {
    pushFailure(
      'MISSING_OR_INVALID_SOURCE_SHA256',
      'Corpus entry must declare a 64-character hex sourceSha256 digest.'
    );
    return;
  }

  if (
    options.actualSourceSha256 !== undefined &&
    sha.toLowerCase() !== options.actualSourceSha256.toLowerCase()
  ) {
    pushFailure(
      'SOURCE_SHA256_MISMATCH',
      `Declared sourceSha256 (${sha}) does not match computed source digest (${options.actualSourceSha256}).`
    );
  }
}

function validateCorpusRights(
  rights: unknown,
  pushFailure: AdmissionFailureRecorder
): Record<string, unknown> | null {
  if (!isPlainRecord(rights)) {
    pushFailure(
      'MISSING_OR_UNVERIFIED_RIGHTS',
      'Corpus entry must include an explicit rights and consent declaration.'
    );
    return null;
  }

  const licenseStatus = rights.licenseStatus;
  if (
    !nonEmptyString(licenseStatus) ||
    !nonEmptyString(rights.licenseRef) ||
    !nonEmptyString(rights.rightsHolder) ||
    !nonEmptyString(rights.consentEvidence) ||
    !nonEmptyString(rights.verifiedAt) ||
    typeof rights.redistributable !== 'boolean' ||
    typeof rights.allowSyntheticDerivedOutput !== 'boolean'
  ) {
    pushFailure(
      'MISSING_OR_UNVERIFIED_RIGHTS',
      'Corpus rights must declare licenseStatus, licenseRef, rightsHolder, consentEvidence, verifiedAt, redistributable, and allowSyntheticDerivedOutput.'
    );
  }

  if (licenseStatus === 'unknown' || licenseStatus === 'restricted') {
    pushFailure(
      'RESTRICTED_OR_UNKNOWN_LICENSE',
      `Corpus licenseStatus "${String(licenseStatus)}" is not admitted for Design DNA extraction.`
    );
  }

  return rights;
}

function validateEraAdmission(
  input: Record<string, unknown>,
  options: DesignDnaCorpusAdmissionOptions,
  pushFailure: AdmissionFailureRecorder
): void {
  if (!nonEmptyString(input.designEraId) || input.eraVerificationStatus !== 'verified') {
    pushFailure(
      'UNVERIFIED_ERA_TAG',
      `Design era tag must be explicitly verified (got designEraId="${String(input.designEraId)}", eraVerificationStatus="${String(input.eraVerificationStatus)}").`
    );
    return;
  }

  if (input.corpusKind !== 'synthetic-fixture' && !nonEmptyString(input.eraTagEvidence)) {
    pushFailure(
      'UNVERIFIED_ERA_TAG',
      'Non-synthetic corpus entry with verified era tag must include eraTagEvidence.'
    );
  }
  if (options.targetEraId !== undefined && input.designEraId !== options.targetEraId) {
    pushFailure(
      'CROSS_ERA_CONTAMINATION_PREVENTED',
      `Corpus entry belongs to era "${input.designEraId}", incompatible with target era "${options.targetEraId}".`
    );
  }
  if (options.knownEraIds !== undefined && !options.knownEraIds.includes(input.designEraId)) {
    pushFailure(
      'UNKNOWN_DESIGN_ERA',
      `Corpus entry era "${input.designEraId}" is not in the admitted knownEraIds registry.`
    );
  }
}

function isPrivateCorpusOrigin(
  input: Record<string, unknown>,
  rights: Record<string, unknown>
): boolean {
  return (
    input.corpusKind === 'private-local-corpus' ||
    input.originPathKind === 'gitignored-local-private' ||
    rights.licenseStatus === 'private-local-only'
  );
}

function validateSyntheticLeakageBoundary(
  input: Record<string, unknown>,
  rights: Record<string, unknown>,
  targetUsage: DesignDnaCorpusTargetUsage,
  pushFailure: AdmissionFailureRecorder
): void {
  const isPrivateOrigin = isPrivateCorpusOrigin(input, rights);

  if (
    isPrivateOrigin &&
    (rights.redistributable === true ||
      rights.allowSyntheticDerivedOutput === true ||
      input.corpusKind === 'synthetic-fixture')
  ) {
    pushFailure(
      'PRIVATE_CORPUS_SYNTHETIC_LEAKAGE',
      'Private local corpus source cannot declare redistributable=true, allowSyntheticDerivedOutput=true, or corpusKind="synthetic-fixture".'
    );
  }

  if (
    input.corpusKind === 'synthetic-fixture' &&
    (rights.redistributable !== true ||
      rights.licenseStatus !== 'synthetic-redistributable' ||
      input.originPathKind !== 'tracked-synthetic-fixture')
  ) {
    pushFailure(
      'PRIVATE_CORPUS_SYNTHETIC_LEAKAGE',
      'Synthetic fixture entry must have licenseStatus="synthetic-redistributable", redistributable=true, and originPathKind="tracked-synthetic-fixture".'
    );
  }

  if (
    targetUsage === 'synthetic-output' &&
    (isPrivateOrigin || rights.redistributable !== true || rights.allowSyntheticDerivedOutput !== true)
  ) {
    pushFailure(
      'PRIVATE_CORPUS_SYNTHETIC_LEAKAGE',
      'Non-redistributable or private-corpus entry cannot be admitted into synthetic outputs.'
    );
  } else if (
    targetUsage === 'tracked-fixture' &&
    (isPrivateOrigin ||
      input.corpusKind !== 'synthetic-fixture' ||
      input.originPathKind !== 'tracked-synthetic-fixture' ||
      rights.redistributable !== true ||
      rights.allowSyntheticDerivedOutput !== true)
  ) {
    pushFailure(
      'PRIVATE_CORPUS_SYNTHETIC_LEAKAGE',
      'Only redistributable tracked synthetic fixtures can be admitted for tracked-fixture usage.'
    );
  }
}

function appendUncoveredSchemaIssues(
  issues: ReadonlyArray<z.ZodIssue>,
  reasons: ReadonlyArray<DesignDnaCorpusAdmissionRejectionReason>,
  pushFailure: AdmissionFailureRecorder
): void {
  const relevantIssues =
    reasons.length === 0
      ? issues
      : issues.filter((issue) => !COVERED_ADMISSION_SCHEMA_ROOTS.has(String(issue.path[0] ?? '')));

  if (relevantIssues.length > 0) {
    pushFailure(
      'INVALID_CORPUS_ENTRY',
      `Schema validation failed: ${relevantIssues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  }
}

function collectBlockedPrivateHashes(
  privateCorpusRegistry: ReadonlyArray<DesignDnaCorpusEntry>
): Set<string> {
  return new Set(
    privateCorpusRegistry
      .filter(
        (entry) =>
          entry.corpusKind === 'private-local-corpus' ||
          entry.originPathKind === 'gitignored-local-private' ||
          !entry.rights.redistributable ||
          !entry.rights.allowSyntheticDerivedOutput
      )
      .map((entry) => entry.sourceSha256.toLowerCase())
  );
}

/**
 * Fail-closed admission gate for Design DNA corpus entries (FW-3.1.1 / FW-3.1.2).
 * Refuses entries with missing/invalid sourceSha256, missing/restricted/unknown rights,
 * unverified era tags, cross-era mismatches, or private-corpus leakage into synthetic outputs.
 */
export function admitDesignDnaCorpusSource(
  input: unknown,
  options: DesignDnaCorpusAdmissionOptions = {}
): DesignDnaCorpusAdmissionResult {
  const reasons: DesignDnaCorpusAdmissionRejectionReason[] = [];
  const messages: string[] = [];

  const pushFailure: AdmissionFailureRecorder = (reason, message) => {
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
    messages.push(message);
  };

  if (!isPlainRecord(input)) {
    pushFailure('INVALID_CORPUS_ENTRY', 'Corpus entry must be a plain object.');
    return rejectedAdmissionResult(reasons, messages);
  }

  if (input.schemaVersion !== SCHEMA_VERSION) {
    pushFailure(
      'UNSUPPORTED_SCHEMA_VERSION',
      `Unsupported corpus schemaVersion "${String(input.schemaVersion)}"; expected "${SCHEMA_VERSION}".`
    );
  }

  validateSourceSha256(input, options, pushFailure);
  const rightsRecord = validateCorpusRights(input.rights, pushFailure);

  if (input.reviewLifecycleStatus === 'rejected') {
    pushFailure(
      'PROVENANCE_REJECTED',
      'Corpus entry reviewLifecycleStatus is "rejected" and cannot be admitted.'
    );
  }

  validateEraAdmission(input, options, pushFailure);

  if (rightsRecord !== null) {
    validateSyntheticLeakageBoundary(
      input,
      rightsRecord,
      options.targetUsage ?? 'local-analysis',
      pushFailure
    );
  }

  const parsed = DesignDnaCorpusEntrySchema.safeParse(input);
  if (!parsed.success) {
    appendUncoveredSchemaIssues(parsed.error.issues, reasons, pushFailure);
  }

  if (reasons.length > 0 || !parsed.success) {
    return rejectedAdmissionResult(reasons, messages);
  }

  const calibrationStatus =
    parsed.data.corpusKind === 'synthetic-fixture'
      ? 'uncalibrated-synthetic'
      : 'uncalibrated-real-held-out';

  return {
    admitted: true,
    reasons: [],
    messages: [],
    entry: parsed.data,
    calibrationStatus,
    redistributable: parsed.data.rights.redistributable,
    offlineProvenanceVerified: false,
  };
}

export function assertAdmittedDesignDnaCorpusSource(
  input: unknown,
  options: DesignDnaCorpusAdmissionOptions = {}
): Extract<DesignDnaCorpusAdmissionResult, { admitted: true }> {
  const result = admitDesignDnaCorpusSource(input, options);
  if (!result.admitted) {
    throw new Error(
      `CORPUS_ADMISSION_DENIED [${result.reasons.join(', ')}]: ${result.messages.join(' | ')}`
    );
  }
  return result;
}

export interface DesignDnaCorpusManifestAdmissionResult {
  allAdmitted: boolean;
  admittedEntries: DesignDnaCorpusEntry[];
  rejectedEntries: Array<{
    index: number;
    entryId: string | null;
    reasons: DesignDnaCorpusAdmissionRejectionReason[];
    messages: string[];
  }>;
}

export function admitDesignDnaCorpusManifest(
  entries: ReadonlyArray<unknown>,
  options: DesignDnaCorpusAdmissionOptions & { requireUniqueChronology?: boolean } = {}
): DesignDnaCorpusManifestAdmissionResult {
  const admittedEntries: DesignDnaCorpusEntry[] = [];
  const rejectedEntries: DesignDnaCorpusManifestAdmissionResult['rejectedEntries'] = [];
  const seenChronology = new Map<string, Set<number>>();

  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    const entryId = isPlainRecord(raw) && nonEmptyString(raw.entryId) ? raw.entryId : null;
    const res = admitDesignDnaCorpusSource(raw, options);
    if (!res.admitted) {
      rejectedEntries.push({
        index: i,
        entryId,
        reasons: res.reasons,
        messages: res.messages,
      });
      continue;
    }

    if (options.requireUniqueChronology) {
      const pubSet = seenChronology.get(res.entry.publicationName) ?? new Set<number>();
      if (pubSet.has(res.entry.chronologyOrder)) {
        rejectedEntries.push({
          index: i,
          entryId: res.entry.entryId,
          reasons: ['DUPLICATE_CHRONOLOGY_ORDER'],
          messages: [
            `Duplicate chronologyOrder ${res.entry.chronologyOrder} for publication "${res.entry.publicationName}".`,
          ],
        });
        continue;
      }
      pubSet.add(res.entry.chronologyOrder);
      seenChronology.set(res.entry.publicationName, pubSet);
    }

    admittedEntries.push(res.entry);
  }

  return {
    allAdmitted: rejectedEntries.length === 0 && admittedEntries.length === entries.length,
    admittedEntries,
    rejectedEntries,
  };
}

/**
 * Runtime leakage barrier ensuring no private or non-redistributable corpus
 * entries or source SHA-256 digests leak into synthetic outputs.
 */
export function assertNoPrivateCorpusLeakageToSyntheticOutput(
  syntheticSourceEntries: ReadonlyArray<unknown>,
  options: {
    privateCorpusRegistry?: ReadonlyArray<DesignDnaCorpusEntry>;
    referencedSourceHashes?: ReadonlyArray<string>;
  } = {}
): void {
  const admittedEntries: DesignDnaCorpusEntry[] = [];
  for (const entry of syntheticSourceEntries) {
    const result = admitDesignDnaCorpusSource(entry, { targetUsage: 'synthetic-output' });
    if (!result.admitted) {
      throw new Error(
        `PRIVATE_CORPUS_SYNTHETIC_LEAKAGE_PREVENTED [${result.reasons.join(', ')}]: ${result.messages.join(' | ')}`
      );
    }
    admittedEntries.push(result.entry);
  }

  if (!options.privateCorpusRegistry) {
    return;
  }

  const blockedHashes = collectBlockedPrivateHashes(options.privateCorpusRegistry);

  for (const entry of admittedEntries) {
    if (blockedHashes.has(entry.sourceSha256.toLowerCase())) {
      throw new Error(
        `PRIVATE_CORPUS_SYNTHETIC_LEAKAGE_PREVENTED: Synthetic source entry "${entry.entryId}" references sourceSha256 "${entry.sourceSha256}" belonging to a non-redistributable private corpus entry.`
      );
    }
  }

  for (const hash of options.referencedSourceHashes ?? []) {
    if (blockedHashes.has(hash.toLowerCase())) {
      throw new Error(
        `PRIVATE_CORPUS_SYNTHETIC_LEAKAGE_PREVENTED: Referenced sourceSha256 "${hash}" belongs to a non-redistributable private corpus entry.`
      );
    }
  }
}
