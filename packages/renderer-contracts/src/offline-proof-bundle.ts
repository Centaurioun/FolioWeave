import crypto from 'node:crypto';
import { z } from 'zod';
import { CanonicalProofKindSchema } from '../../contracts/src/index.ts';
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
  const expectedReviewRole: OfflineArtifactRole =
    bundle.proofKind === 'source-proof-pdf' ? 'source' : 'derivative';
  const matched = bundle.artifacts.some(
    (artifact) =>
      artifact.role === expectedReviewRole &&
      artifact.sha256 === bundle.humanReview!.artifactSha256,
  );
  if (!matched) {
    ctx.addIssue({
      code: 'custom',
      path: ['humanReview', 'artifactSha256'],
      message: `Human editorial review artifactSha256 must match a declared "${expectedReviewRole}" artifact in the bundle manifest.`,
    });
  }
}

function refineOfflineProofBundle(
  bundle: OfflineProofBundleCore,
  ctx: z.RefinementCtx,
): void {
  checkUniqueManifestPaths(bundle.artifacts, ctx);
  checkHonestProofClassification(bundle, ctx);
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

export interface OfflineProofBundleTrustContext {
  /**
   * Must authenticate native-app-verified proof claims against external host receipts or
   * cryptographic provenance rather than self-asserted JSON fields.
   */
  verifyNativeBundleTrust?: (
    bundle: OfflineProofBundle,
    artifacts: ReadonlyMap<string, Buffer>,
  ) => boolean;
}

function verifySingleManifestEntry(
  entry: OfflineArtifactManifestEntry,
  actual: Buffer | undefined,
  blockers: string[],
): string | undefined {
  if (!actual) {
    blockers.push(`Missing declared artifact: ${entry.path}`);
    return undefined;
  }
  if (actual.byteLength !== entry.sizeBytes) {
    blockers.push(
      `Artifact size mismatch for ${entry.path}: expected ${entry.sizeBytes}, got ${actual.byteLength}.`,
    );
  }
  const actualSha = sha256Hex(actual);
  if (actualSha !== entry.sha256) {
    blockers.push(
      `Artifact SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}.`,
    );
  }
  return actualSha;
}

function recordVerifiedArtifactEntry(
  entry: OfflineArtifactManifestEntry,
  artifactMap: ReadonlyMap<string, Buffer>,
  actualShaByPath: Map<string, string>,
  blockers: string[],
): void {
  const actualSha = verifySingleManifestEntry(entry, artifactMap.get(entry.path), blockers);
  if (actualSha !== undefined) {
    actualShaByPath.set(entry.path, actualSha);
  }
}

function collectUnexpectedArtifactBlockers(
  declaredPaths: ReadonlySet<string>,
  artifactPaths: Iterable<string>,
  blockers: string[],
): void {
  const unexpectedPaths = Array.from(artifactPaths).filter((path) => !declaredPaths.has(path));
  for (const actualPath of unexpectedPaths) {
    blockers.push(`Unexpected extra artifact not declared in manifest: ${actualPath}`);
  }
}

function collectArtifactManifestBlockers(
  declaredArtifacts: readonly OfflineArtifactManifestEntry[],
  artifactMap: ReadonlyMap<string, Buffer>,
  blockers: string[],
): Map<string, string> {
  const declaredPaths = new Set<string>();
  const actualShaByPath = new Map<string, string>();
  for (const entry of declaredArtifacts) {
    declaredPaths.add(entry.path);
    recordVerifiedArtifactEntry(entry, artifactMap, actualShaByPath, blockers);
  }

  collectUnexpectedArtifactBlockers(declaredPaths, artifactMap.keys(), blockers);
  return actualShaByPath;
}

function verifyBundleHumanReview(
  bundle: OfflineProofBundle,
  actualShaByPath: ReadonlyMap<string, string>,
  blockers: string[],
): boolean {
  if (bundle.humanReview === null) {
    return false;
  }
  const expectedReviewRole: OfflineArtifactRole =
    bundle.proofKind === 'source-proof-pdf' ? 'source' : 'derivative';
  const matchedArtifact = bundle.artifacts.find(
    (artifact) =>
      artifact.role === expectedReviewRole &&
      artifact.sha256 === bundle.humanReview!.artifactSha256,
  );
  const expectedReviewArtifactSha256 = matchedArtifact
    ? (actualShaByPath.get(matchedArtifact.path) ?? '')
    : '';
  const reviewCheck = verifyHumanEditorialReviewRecord(bundle.humanReview, {
    projectId: bundle.projectId,
    artifactSha256: expectedReviewArtifactSha256,
    proofKind: bundle.proofKind,
  });
  if (!reviewCheck.valid) {
    blockers.push(...reviewCheck.blockers);
    return false;
  }
  return reviewCheck.approved;
}

function verifyBundleNativeTrust(
  bundle: OfflineProofBundle,
  artifactMap: ReadonlyMap<string, Buffer>,
  trust: OfflineProofBundleTrustContext,
  blockers: string[],
): boolean {
  const requiresNativeTrust =
    bundle.nativeLayoutVerified || bundle.proofKind === 'native-app-verified';
  if (!requiresNativeTrust) {
    return false;
  }
  if (typeof trust.verifyNativeBundleTrust !== 'function') {
    blockers.push(
      'Native layout verification requires an external trust verifier callback (fail-closed).',
    );
    return false;
  }
  let verified = false;
  try {
    verified = trust.verifyNativeBundleTrust(bundle, artifactMap) === true;
  } catch {
    blockers.push('External native bundle trust verifier threw an exception.');
    return false;
  }
  if (!verified) {
    blockers.push('External native bundle trust verifier rejected native layout verification.');
  }
  return verified;
}

export function verifyOfflineProofBundle(
  bundleInput: unknown,
  actualArtifacts: ReadonlyMap<string, Buffer> | Readonly<Record<string, Buffer>>,
  trust: OfflineProofBundleTrustContext = {},
): OfflineProofBundleVerificationResult {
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

  const artifactMap =
    actualArtifacts instanceof Map
      ? actualArtifacts
      : new Map<string, Buffer>(Object.entries(actualArtifacts));
  const actualShaByPath = collectArtifactManifestBlockers(bundle.artifacts, artifactMap, blockers);
  const humanReviewApproved = verifyBundleHumanReview(bundle, actualShaByPath, blockers);
  const nativeTrustVerified = verifyBundleNativeTrust(bundle, artifactMap, trust, blockers);

  const valid = blockers.length === 0;
  return {
    valid,
    proofKind: bundle.proofKind,
    nativeLayoutVerified: valid && bundle.nativeLayoutVerified && nativeTrustVerified,
    humanReviewApproved,
    preflightStatus: bundle.preflight.overallStatus,
    issues: [],
    blockers,
  };
}
