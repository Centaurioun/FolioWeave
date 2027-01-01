import crypto from 'node:crypto';
import { z } from 'zod';
import { CanonicalProofKindSchema } from '../../contracts/src/index.ts';
import {
  NativeProofAttestationSchema,
  evaluateProofAttestation,
  type NativeProofAttestation,
  type ProofTrustContext,
} from './proof-attestation.ts';
import {
  PrintVisualPreflightReportSchema,
  type PreflightCheckStatus,
  type PrintVisualPreflightReport,
} from './print-visual-preflight.ts';

export * from './print-visual-preflight.ts';

const IdSchema = z.string().min(1).max(128);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const SafeRelativePathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.startsWith('\\') &&
      !/^[a-zA-Z]:/.test(value) &&
      !value.includes('\\') &&
      !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'),
    { message: 'Artifact path must be a normalized safe relative path without traversal segments.' },
  );

const sha256Hex = (value: Buffer | string): string =>
  crypto.createHash('sha256').update(value).digest('hex');

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function computeCanonicalJsonSha256(value: unknown): string {
  return sha256Hex(JSON.stringify(canonicalizeValue(value)));
}

// ============================================================================
// FW-5.5.1 — Human Editorial Review Record Schema & Verifier
// ============================================================================

export const HUMAN_EDITORIAL_REVIEW_SCHEMA_VERSION = '1.0.0' as const;

export const HumanEditorialReviewDecisionSchema = z.enum([
  'approved',
  'changes-requested',
  'rejected',
]);
export type HumanEditorialReviewDecision = z.infer<typeof HumanEditorialReviewDecisionSchema>;

export const OfflineProofKindSchema = CanonicalProofKindSchema;
export type OfflineProofKind = z.infer<typeof OfflineProofKindSchema>;

export const HumanEditorialReviewRecordSchema = z
  .object({
    schemaVersion: z.literal(HUMAN_EDITORIAL_REVIEW_SCHEMA_VERSION),
    reviewId: IdSchema,
    projectId: IdSchema,
    artifactId: IdSchema,
    artifactSha256: Sha256Schema,
    proofKind: OfflineProofKindSchema,
    decision: HumanEditorialReviewDecisionSchema,
    reviewerId: IdSchema,
    reviewerDisplayName: z.string().min(1).max(160).optional(),
    reviewedAt: z.string().datetime(),
    notes: z.string().max(4000).optional(),
  })
  .strict();

export type HumanEditorialReviewRecord = z.infer<typeof HumanEditorialReviewRecordSchema>;

export interface HumanEditorialReviewExpectation {
  projectId?: string;
  artifactId?: string;
  artifactSha256: string;
  proofKind?: OfflineProofKind;
}

export interface HumanEditorialReviewVerificationResult {
  readonly valid: boolean;
  readonly approved: boolean;
  readonly decision?: HumanEditorialReviewDecision;
  readonly issues: readonly string[];
  readonly blockers: readonly string[];
}

export function verifyHumanEditorialReviewRecord(
  input: unknown,
  expected: HumanEditorialReviewExpectation,
): HumanEditorialReviewVerificationResult {
  const parsed = HumanEditorialReviewRecordSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      approved: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      blockers: ['Human editorial review record failed schema validation.'],
    };
  }
  const record = parsed.data;
  const blockers: string[] = [];

  if (!Sha256Schema.safeParse(expected.artifactSha256).success) {
    blockers.push('Expected artifact SHA-256 is invalid.');
  } else if (record.artifactSha256 !== expected.artifactSha256) {
    blockers.push(
      `Stale or mismatched review signature: review bound to ${record.artifactSha256}, expected ${expected.artifactSha256}.`,
    );
  }
  if (expected.projectId !== undefined && record.projectId !== expected.projectId) {
    blockers.push(`Review projectId "${record.projectId}" does not match expected "${expected.projectId}".`);
  }
  if (expected.artifactId !== undefined && record.artifactId !== expected.artifactId) {
    blockers.push(`Review artifactId "${record.artifactId}" does not match expected "${expected.artifactId}".`);
  }
  if (expected.proofKind !== undefined && record.proofKind !== expected.proofKind) {
    blockers.push(`Review proofKind "${record.proofKind}" does not match expected "${expected.proofKind}".`);
  }

  const valid = blockers.length === 0;
  return {
    valid,
    approved: valid && record.decision === 'approved',
    decision: record.decision,
    issues: [],
    blockers,
  };
}

// ============================================================================
// FW-5.3.1 — Offline Verification Proof Bundle (FW-03-006)
// ============================================================================

export const OFFLINE_PROOF_BUNDLE_SCHEMA_VERSION = '1.0.0' as const;

export const OfflineArtifactRoleSchema = z.enum(['source', 'derivative', 'report']);
export type OfflineArtifactRole = z.infer<typeof OfflineArtifactRoleSchema>;

export const OfflineRendererKindSchema = z.enum([
  'structural',
  'source-pdf',
  'mock',
  'native-indesign',
]);
export type OfflineRendererKind = z.infer<typeof OfflineRendererKindSchema>;

export const OfflineArtifactManifestEntrySchema = z
  .object({
    role: OfflineArtifactRoleSchema,
    path: SafeRelativePathSchema,
    mediaType: z.string().min(1).max(128),
    sizeBytes: z.number().int().nonnegative(),
    sha256: Sha256Schema,
  })
  .strict();
export type OfflineArtifactManifestEntry = z.infer<typeof OfflineArtifactManifestEntrySchema>;

const OfflineProofBundleCoreSchema = z
  .object({
    schemaVersion: z.literal(OFFLINE_PROOF_BUNDLE_SCHEMA_VERSION),
    bundleId: IdSchema,
    createdAt: z.string().datetime(),
    projectId: IdSchema,
    proofKind: OfflineProofKindSchema,
    rendererId: IdSchema,
    rendererKind: OfflineRendererKindSchema,
    nativeLayoutVerified: z.boolean(),
    artifacts: z.array(OfflineArtifactManifestEntrySchema).min(1),
    preflight: PrintVisualPreflightReportSchema,
    humanReview: HumanEditorialReviewRecordSchema.nullable(),
    nativeAttestation: NativeProofAttestationSchema.nullable().optional(),
  })
  .strict();

type OfflineProofBundleCore = z.infer<typeof OfflineProofBundleCoreSchema>;

function checkUniqueManifestPaths(
  artifacts: OfflineProofBundleCore['artifacts'],
  ctx: z.RefinementCtx,
): void {
  const seenPaths = new Set<string>();
  for (let i = 0; i < artifacts.length; i++) {
    const entry = artifacts[i];
    if (seenPaths.has(entry.path)) {
      ctx.addIssue({
        code: 'custom',
        path: ['artifacts', i, 'path'],
        message: `Duplicate artifact path in manifest: ${entry.path}`,
      });
    }
    seenPaths.add(entry.path);
  }
}

function checkHonestProofClassification(
  bundle: OfflineProofBundleCore,
  ctx: z.RefinementCtx,
): void {
  // Honest proof classification: never allow forged native claims on structural/source-pdf/mock outputs.
  if (bundle.proofKind === 'native-app-verified' && bundle.rendererKind !== 'native-indesign') {
    ctx.addIssue({
      code: 'custom',
      path: ['proofKind'],
      message: `Forged native-app-verified claim rejected for rendererKind="${bundle.rendererKind}".`,
    });
  }
  if (bundle.proofKind === 'native-produced-unreviewed' && bundle.rendererKind !== 'native-indesign') {
    ctx.addIssue({
      code: 'custom',
      path: ['proofKind'],
      message: `Forged native-produced-unreviewed claim rejected for rendererKind="${bundle.rendererKind}".`,
    });
  }
  if (bundle.proofKind === 'source-proof-pdf' && bundle.rendererKind !== 'source-pdf') {
    ctx.addIssue({
      code: 'custom',
      path: ['proofKind'],
      message: `source-proof-pdf requires rendererKind="source-pdf", got "${bundle.rendererKind}".`,
    });
  }
}

function checkNativeAttestationBinding(
  bundle: OfflineProofBundleCore,
  ctx: z.RefinementCtx,
): void {
  if ((bundle.proofKind === 'native-app-verified' || bundle.nativeLayoutVerified) && bundle.nativeAttestation == null) {
    ctx.addIssue({
      code: 'custom',
      path: ['nativeAttestation'],
      message: 'native-app-verified and nativeLayoutVerified=true bundles require an attached NativeProofAttestation.',
    });
  }
  if (bundle.nativeAttestation == null) return;

  if (bundle.nativeAttestation.projectId !== bundle.projectId) {
    ctx.addIssue({
      code: 'custom',
      path: ['nativeAttestation', 'projectId'],
      message: 'Native proof attestation projectId must match bundle projectId.',
    });
  }
  const attestationOutputMatched = bundle.artifacts.some(
    (artifact) =>
      artifact.role === 'derivative' &&
      artifact.sha256 === bundle.nativeAttestation!.output.sha256,
  );
  if (!attestationOutputMatched) {
    ctx.addIssue({
      code: 'custom',
      path: ['nativeAttestation', 'output', 'sha256'],
      message:
        'Native proof attestation output.sha256 must match a declared derivative artifact in the bundle manifest.',
    });
  }
}

function checkNativeLayoutVerificationRequirements(
  bundle: OfflineProofBundleCore,
  ctx: z.RefinementCtx,
): void {
  if (!bundle.nativeLayoutVerified) return;

  if (bundle.proofKind !== 'native-app-verified' || bundle.rendererKind !== 'native-indesign') {
    ctx.addIssue({
      code: 'custom',
      path: ['nativeLayoutVerified'],
      message: 'nativeLayoutVerified=true is only permitted for native-indesign native-app-verified bundles.',
    });
  }
  if (bundle.preflight.overallStatus !== 'PASS') {
    ctx.addIssue({
      code: 'custom',
      path: ['preflight', 'overallStatus'],
      message: `nativeLayoutVerified=true requires preflight PASS, got ${bundle.preflight.overallStatus}.`,
    });
  }
  if (bundle.humanReview?.decision !== 'approved') {
    ctx.addIssue({
      code: 'custom',
      path: ['humanReview'],
      message: 'nativeLayoutVerified=true requires an approved human editorial review record.',
    });
  }
}

function checkHumanReviewBinding(
  bundle: OfflineProofBundleCore,
  ctx: z.RefinementCtx,
): void {
  if (bundle.humanReview === null) return;

  if (bundle.humanReview.projectId !== bundle.projectId) {
    ctx.addIssue({
      code: 'custom',
      path: ['humanReview', 'projectId'],
      message: 'Human editorial review projectId must match bundle projectId.',
    });
  }
  if (bundle.humanReview.proofKind !== bundle.proofKind) {
    ctx.addIssue({
      code: 'custom',
      path: ['humanReview', 'proofKind'],
      message: `Human editorial review proofKind "${bundle.humanReview.proofKind}" must match bundle proofKind "${bundle.proofKind}".`,
    });
  }
  const matched = bundle.artifacts.some(
    (artifact) =>
      artifact.role === 'derivative' &&
      artifact.sha256 === bundle.humanReview!.artifactSha256,
  );
  if (!matched) {
    ctx.addIssue({
      code: 'custom',
      path: ['humanReview', 'artifactSha256'],
      message:
        'Human editorial review artifactSha256 must match a declared derivative artifact in the bundle manifest.',
    });
  }
}

function refineOfflineProofBundle(
  bundle: OfflineProofBundleCore,
  ctx: z.RefinementCtx,
): void {
  checkUniqueManifestPaths(bundle.artifacts, ctx);
  checkHonestProofClassification(bundle, ctx);
  checkNativeAttestationBinding(bundle, ctx);
  checkNativeLayoutVerificationRequirements(bundle, ctx);
  checkHumanReviewBinding(bundle, ctx);
}

const ValidatedOfflineProofBundleCoreSchema = OfflineProofBundleCoreSchema.superRefine(
  refineOfflineProofBundle,
);

export const OfflineProofBundleSchema = OfflineProofBundleCoreSchema.extend({
  bundleDigestSha256: Sha256Schema,
})
  .strict()
  .superRefine((bundle, ctx) => {
    refineOfflineProofBundle(bundle, ctx);
  });

export type OfflineProofBundle = z.infer<typeof OfflineProofBundleSchema>;

export interface BuildOfflineProofBundleInput {
  bundleId: string;
  createdAt?: string;
  projectId: string;
  proofKind: OfflineProofKind;
  rendererId: string;
  rendererKind: OfflineRendererKind;
  nativeLayoutVerified?: boolean;
  artifacts: Array<{
    role: OfflineArtifactRole;
    path: string;
    mediaType: string;
    bytes: Buffer;
  }>;
  preflight: PrintVisualPreflightReport;
  humanReview?: HumanEditorialReviewRecord | null;
  nativeAttestation?: NativeProofAttestation | null;
}

export function buildOfflineProofBundle(input: BuildOfflineProofBundleInput): OfflineProofBundle {
  const manifestEntries: OfflineArtifactManifestEntry[] = [...input.artifacts]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((item) => ({
      role: item.role,
      path: item.path,
      mediaType: item.mediaType,
      sizeBytes: item.bytes.byteLength,
      sha256: sha256Hex(item.bytes),
    }));

  const core = ValidatedOfflineProofBundleCoreSchema.parse({
    schemaVersion: OFFLINE_PROOF_BUNDLE_SCHEMA_VERSION,
    bundleId: input.bundleId,
    createdAt: input.createdAt ?? new Date().toISOString(),
    projectId: input.projectId,
    proofKind: input.proofKind,
    rendererId: input.rendererId,
    rendererKind: input.rendererKind,
    nativeLayoutVerified: input.nativeLayoutVerified ?? false,
    artifacts: manifestEntries,
    preflight: input.preflight,
    humanReview: input.humanReview ?? null,
    nativeAttestation: input.nativeAttestation ?? null,
  });

  const bundleDigestSha256 = computeCanonicalJsonSha256(core);
  return OfflineProofBundleSchema.parse({
    ...core,
    bundleDigestSha256,
  });
}

export interface OfflineProofBundleVerificationResult {
  readonly valid: boolean;
  readonly proofKind?: OfflineProofKind;
  readonly nativeLayoutVerified: boolean;
  readonly humanReviewApproved: boolean;
  readonly preflightStatus?: PreflightCheckStatus;
  readonly issues: readonly string[];
  readonly blockers: readonly string[];
}

function verifySingleManifestEntry(
  entry: OfflineArtifactManifestEntry,
  actual: Buffer | undefined,
  blockers: string[],
): string | null {
  if (!actual) {
    blockers.push(`Missing declared artifact: ${entry.path}`);
    return null;
  }
  let entryValid = true;
  if (actual.byteLength !== entry.sizeBytes) {
    entryValid = false;
    blockers.push(
      `Artifact size mismatch for ${entry.path}: expected ${entry.sizeBytes}, got ${actual.byteLength}.`,
    );
  }
  const actualSha = sha256Hex(actual);
  if (actualSha !== entry.sha256) {
    entryValid = false;
    blockers.push(
      `Artifact SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}.`,
    );
  }
  if (!entryValid || entry.role !== 'derivative') {
    return null;
  }
  return actualSha;
}

function collectExtraArtifactBlockers(
  actualPaths: Iterable<string>,
  declaredPaths: ReadonlySet<string>,
  blockers: string[],
): void {
  const extraPaths = Array.from(actualPaths).filter((path) => !declaredPaths.has(path));
  for (const extraPath of extraPaths) {
    blockers.push(`Unexpected extra artifact not declared in manifest: ${extraPath}`);
  }
}

function collectArtifactManifestBlockers(
  declaredArtifacts: readonly OfflineArtifactManifestEntry[],
  actualArtifacts: ReadonlyMap<string, Buffer> | Readonly<Record<string, Buffer>>,
  blockers: string[],
): Set<string> {
  const artifactMap =
    actualArtifacts instanceof Map
      ? actualArtifacts
      : new Map<string, Buffer>(Object.entries(actualArtifacts));

  const declaredPaths = new Set<string>();
  const verifiedDerivativeSha256s = new Set<string>();
  for (const entry of declaredArtifacts) {
    declaredPaths.add(entry.path);
    const verifiedDerivativeSha = verifySingleManifestEntry(
      entry,
      artifactMap.get(entry.path),
      blockers,
    );
    if (verifiedDerivativeSha !== null) {
      verifiedDerivativeSha256s.add(verifiedDerivativeSha);
    }
  }

  collectExtraArtifactBlockers(artifactMap.keys(), declaredPaths, blockers);
  return verifiedDerivativeSha256s;
}

function evaluateBundleHumanReview(
  bundle: OfflineProofBundle,
  blockers: string[],
): boolean {
  if (bundle.humanReview === null) {
    return false;
  }
  const reviewCheck = verifyHumanEditorialReviewRecord(bundle.humanReview, {
    projectId: bundle.projectId,
    artifactSha256: bundle.humanReview.artifactSha256,
    proofKind: bundle.proofKind,
  });
  if (!reviewCheck.valid) {
    blockers.push(...reviewCheck.blockers);
    return false;
  }
  return reviewCheck.approved;
}

async function evaluateBundleNativeAttestation(
  bundle: OfflineProofBundle,
  context: {
    readonly verifiedDerivativeSha256s: ReadonlySet<string>;
    readonly trust: ProofTrustContext;
    readonly blockers: string[];
  },
): Promise<boolean> {
  // Native verification is strictly delegated to evaluateProofAttestation with caller-supplied ProofTrustContext.
  // Standalone bundle.nativeLayoutVerified is never trusted on its own.
  const attestation = bundle.nativeAttestation;
  if (attestation == null) {
    return false;
  }
  if (!context.verifiedDerivativeSha256s.has(attestation.output.sha256)) {
    context.blockers.push(
      `Native proof attestation output SHA-256 (${attestation.output.sha256}) does not match any verified derivative artifact.`,
    );
  }
  const attestationResult = await evaluateProofAttestation(attestation, context.trust);
  if (!attestationResult.valid) {
    context.blockers.push(
      'Attached native proof attestation failed validation.',
      ...attestationResult.issues,
    );
  }
  if (!attestationResult.verified) {
    context.blockers.push(...attestationResult.blockers);
  }
  if (context.blockers.length > 0) {
    return false;
  }
  const isNativeBundle =
    bundle.proofKind === 'native-app-verified' && bundle.rendererKind === 'native-indesign';
  const isAttestationTrusted = attestationResult.valid && attestationResult.verified;
  return isNativeBundle && isAttestationTrusted;
}

export async function verifyOfflineProofBundle(
  bundleInput: unknown,
  actualArtifacts: ReadonlyMap<string, Buffer> | Readonly<Record<string, Buffer>>,
  trust: ProofTrustContext = {},
): Promise<OfflineProofBundleVerificationResult> {
  const parsed = OfflineProofBundleSchema.safeParse(bundleInput);
  if (!parsed.success) {
    return {
      valid: false,
      nativeLayoutVerified: false,
      humanReviewApproved: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      blockers: ['Offline proof bundle failed schema or honesty invariant validation.'],
    };
  }

  const bundle = parsed.data;
  const { bundleDigestSha256, ...core } = bundle;
  const blockers: string[] = [];

  const recomputedDigest = computeCanonicalJsonSha256(core);
  if (recomputedDigest !== bundleDigestSha256) {
    blockers.push(
      `Bundle digest mismatch: expected ${bundleDigestSha256}, computed ${recomputedDigest}.`,
    );
  }

  const verifiedDerivativeSha256s = collectArtifactManifestBlockers(
    bundle.artifacts,
    actualArtifacts,
    blockers,
  );
  const humanReviewApproved = evaluateBundleHumanReview(bundle, blockers);
  const nativeLayoutVerified = await evaluateBundleNativeAttestation(bundle, {
    verifiedDerivativeSha256s,
    trust,
    blockers,
  });

  return {
    valid: blockers.length === 0,
    proofKind: bundle.proofKind,
    nativeLayoutVerified,
    humanReviewApproved,
    preflightStatus: bundle.preflight.overallStatus,
    issues: [],
    blockers,
  };
}
