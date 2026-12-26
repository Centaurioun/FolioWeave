import { z } from 'zod';
import {
  type CanonicalProofKind,
  normalizeProofKind,
} from '../../contracts/src/common.ts';
import { NativeAuditReportSchema, evaluateNativeAuditReport } from './native-audit.ts';

const IdSchema = z.string().min(1).max(128);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const PROOF_ATTESTATION_SCHEMA_VERSION = '1.0.0' as const;
export const ProofClassificationSchema = z.enum(['source-proof', 'structural-approximation', 'native-produced-unreviewed', 'native-app-verified']);

export function toCanonicalProofKind(classification: z.infer<typeof ProofClassificationSchema>): CanonicalProofKind {
  return normalizeProofKind(classification);
}

export function fromCanonicalProofKind(proofKind: CanonicalProofKind): z.infer<typeof ProofClassificationSchema> {
  if (proofKind === 'source-proof-pdf') return 'source-proof';
  if (proofKind === 'approximate-structural-idml') return 'structural-approximation';
  return proofKind;
}

const ProofArtifactIdentitySchema = z.object({
  artifactId: IdSchema,
  sha256: Sha256Schema,
  mediaType: z.string().min(1).max(128),
}).strict();

const ProofPresetSchema = z.object({
  presetId: IdSchema,
  version: IdSchema,
  optionsSha256: Sha256Schema,
}).strict();

export const NativeProofAttestationSchema = z.object({
  schemaVersion: z.literal(PROOF_ATTESTATION_SCHEMA_VERSION),
  attestationId: IdSchema,
  createdAt: z.string().datetime(),
  classification: ProofClassificationSchema,
  projectId: IdSchema,
  documentId: IdSchema,
  nativeDocumentId: IdSchema.optional(),
  source: ProofArtifactIdentitySchema,
  derivative: ProofArtifactIdentitySchema.optional(),
  output: z.object({ artifactId: IdSchema, sha256: Sha256Schema, kind: z.enum(['source-pdf', 'structural-preview', 'pdf', 'indd', 'png']) }).strict(),
  job: z.object({ jobId: IdSchema, requestId: IdSchema, state: z.enum(['succeeded', 'failed', 'unknown-outcome', 'reconciliation-required']) }).strict().nullable(),
  renderer: z.object({ rendererId: IdSchema, version: IdSchema }).strict().nullable(),
  host: z.object({ application: IdSchema, version: IdSchema, machineId: IdSchema, evidenceDigest: Sha256Schema }).strict().nullable(),
  inspectionProfile: z.object({ profileId: IdSchema, version: IdSchema }).strict(),
  exportPreset: ProofPresetSchema.nullable(),
  audit: NativeAuditReportSchema.nullable(),
  humanReview: z.object({
    status: z.enum(['not-required', 'pending', 'approved', 'rejected']),
    reviewerId: IdSchema.optional(),
    reviewedAt: z.string().datetime().optional(),
    reviewedOutputSha256: Sha256Schema.optional(),
  }).strict(),
}).strict().superRefine((record, ctx) => {
  if (record.derivative && (record.source.artifactId === record.derivative.artifactId || record.source.sha256 === record.derivative.sha256)) {
    ctx.addIssue({ code: 'custom', path: ['derivative'], message: 'Source and derivative identities and bytes must be distinct.' });
  }
  if (record.classification === 'source-proof') {
    if (record.source.mediaType !== 'application/pdf' || record.output.kind !== 'source-pdf' ||
        record.output.artifactId !== record.source.artifactId || record.output.sha256 !== record.source.sha256) {
      ctx.addIssue({ code: 'custom', path: ['output'], message: 'Source proof must reference the immutable source PDF and its exact SHA-256.' });
    }
    if (record.job !== null || record.renderer !== null || record.host !== null || record.exportPreset !== null || record.audit !== null) {
      ctx.addIssue({ code: 'custom', path: ['classification'], message: 'Source proof cannot claim a generated renderer, host, export, or native audit.' });
    }
    if (record.humanReview.status === 'approved' && record.humanReview.reviewedOutputSha256 !== record.output.sha256) {
      ctx.addIssue({ code: 'custom', path: ['humanReview'], message: 'Human review must bind to the exact source-proof SHA-256.' });
    }
    return;
  }
  if (record.output.sha256 === record.source.sha256 ||
      (record.derivative !== undefined && record.output.sha256 === record.derivative.sha256) ||
      record.output.artifactId === record.source.artifactId ||
      (record.derivative !== undefined && record.output.artifactId === record.derivative.artifactId)) {
    ctx.addIssue({ code: 'custom', path: ['output'], message: 'Generated output must be a new artifact with bytes distinct from source and derivative.' });
  }
  if (record.classification === 'structural-approximation') {
    if (record.output.kind !== 'structural-preview' || record.host !== null || record.job !== null || record.audit !== null || record.exportPreset !== null) {
      ctx.addIssue({ code: 'custom', path: ['classification'], message: 'Structural approximation cannot claim native host, job, export preset, or native audit evidence.' });
    }
  } else {
    if (record.output.kind !== 'pdf' && record.output.kind !== 'indd' && record.output.kind !== 'png') {
      ctx.addIssue({ code: 'custom', path: ['output', 'kind'], message: 'Native-produced proof must identify a native output artifact.' });
    }
    if (record.derivative === undefined || record.job === null || record.renderer === null || record.host === null || record.nativeDocumentId === undefined || record.audit === null) {
      ctx.addIssue({ code: 'custom', path: ['host'], message: 'Native-produced proof requires job, renderer, host, document, and audit identity.' });
    } else {
      if (record.job.state !== 'succeeded') ctx.addIssue({ code: 'custom', path: ['job', 'state'], message: 'Native-produced proof requires a succeeded job; timeout or unknown outcome is not success.' });
      if (record.audit.source.projectId !== record.projectId || record.audit.source.documentId !== record.documentId ||
          record.audit.source.artifactId !== record.source.artifactId || record.audit.source.sha256 !== record.source.sha256 ||
          record.audit.derivative.artifactId !== record.derivative.artifactId || record.audit.derivative.sha256 !== record.derivative.sha256) {
        ctx.addIssue({ code: 'custom', path: ['audit'], message: 'Native audit identity must match proof project, document, source, and derivative.' });
      }
      if (record.audit.nativeDocumentId !== record.nativeDocumentId) {
        ctx.addIssue({ code: 'custom', path: ['nativeDocumentId'], message: 'Proof and audit must bind the same exact native document identity.' });
      }
      if (record.audit.inspectionProfile.profileId !== record.inspectionProfile.profileId || record.audit.inspectionProfile.version !== record.inspectionProfile.version) {
        ctx.addIssue({ code: 'custom', path: ['inspectionProfile'], message: 'Proof and audit inspection profiles must match.' });
      }
      if (record.output.kind === 'pdf' && record.exportPreset === null) {
        ctx.addIssue({ code: 'custom', path: ['exportPreset'], message: 'PDF output requires a versioned export preset and options digest.' });
      }
    }
  }
  if (record.humanReview.status === 'approved' &&
      (!record.humanReview.reviewerId || !record.humanReview.reviewedAt || record.humanReview.reviewedOutputSha256 !== record.output.sha256)) {
    ctx.addIssue({ code: 'custom', path: ['humanReview'], message: 'Approved review requires reviewer, time, and the exact output digest.' });
  }
});

export type NativeProofAttestation = z.infer<typeof NativeProofAttestationSchema>;
export type ProofClassification = z.infer<typeof ProofClassificationSchema>;

export interface ProofTrustContext {
  /** Must consult authenticated host evidence from the trusted local transport, not a record boolean. */
  verifyHostEvidence?: (record: NativeProofAttestation) => boolean | Promise<boolean>;
  /** Must validate the exact native observation records and their provenance, not only their schema. */
  verifyAuditEvidence?: (record: NativeProofAttestation) => boolean | Promise<boolean>;
  /** Must verify output/source/derivative hashes against the trusted artifact store or provenance ledger. */
  verifyArtifactProvenance?: (record: NativeProofAttestation) => boolean | Promise<boolean>;
  /** Must authenticate the human reviewer and both review records bound to the exact output SHA-256. */
  verifyHumanReview?: (record: NativeProofAttestation) => boolean | Promise<boolean>;
}

export interface ProofAttestationEvaluation {
  readonly valid: boolean;
  readonly classification?: ProofClassification;
  readonly verified: boolean;
  readonly blockers: readonly string[];
  readonly issues: readonly string[];
}

export async function evaluateProofAttestation(input: unknown, trust: ProofTrustContext = {}): Promise<ProofAttestationEvaluation> {
  const parsed = NativeProofAttestationSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      verified: false,
      blockers: [],
      issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    };
  }
  const record = parsed.data;
  if (record.classification === 'source-proof') {
    return { valid: true, classification: 'source-proof', verified: false, blockers: ['Source proof is user-provided and is not a native-verified export.'], issues: [] };
  }
  if (record.classification === 'structural-approximation') {
    return { valid: true, classification: 'structural-approximation', verified: false, blockers: ['Structural approximation is not an InDesign render.'], issues: [] };
  }

  const blockers: string[] = [];
  if (record.job?.state !== 'succeeded') blockers.push('Native production job did not succeed.');
  let hostVerified = false;
  let artifactVerified = false;
  try {
    hostVerified = Boolean(record.host?.evidenceDigest && trust.verifyHostEvidence && await trust.verifyHostEvidence(record));
  } catch {
    hostVerified = false;
  }
  try {
    artifactVerified = Boolean(trust.verifyArtifactProvenance && await trust.verifyArtifactProvenance(record));
  } catch {
    artifactVerified = false;
  }
  if (!hostVerified) {
    blockers.push('Authenticated host evidence is absent or unverified.');
  }
  if (!artifactVerified) {
    blockers.push('Artifact provenance and source/derivative/output hashes are not independently verified.');
  }
  const auditEvidenceVerified = await verifyTrusted(() => trust.verifyAuditEvidence?.(record));
  const audit = record.audit === null ? undefined : evaluateNativeAuditReport(record.audit, { verifyNativeEvidence: () => auditEvidenceVerified });
  if (!audit?.preflightClear) blockers.push('Required native preflight coverage is not complete and passing.');
  if (record.audit?.humanReview.status !== 'approved' || record.audit.humanReview.reviewedOutputSha256 !== record.output.sha256) {
    blockers.push('Audit review is not approved for this exact output artifact.');
  }
  if (record.humanReview.status !== 'approved' || record.humanReview.reviewedOutputSha256 !== record.output.sha256) {
    blockers.push('Human review is not approved for this exact output artifact.');
  }
  if (!(await verifyTrusted(() => trust.verifyHumanReview?.(record)))) {
    blockers.push('Human reviewer identity and output-bound review are not authenticated by a trusted verifier.');
  }
  const verified = blockers.length === 0;
  return {
    valid: true,
    classification: verified ? 'native-app-verified' : 'native-produced-unreviewed',
    verified,
    blockers,
    issues: [],
  };
}

async function verifyTrusted(verify: () => boolean | Promise<boolean> | undefined): Promise<boolean> {
  try {
    return Boolean(await verify());
  } catch {
    return false;
  }
}
