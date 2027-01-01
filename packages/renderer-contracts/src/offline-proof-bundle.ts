import crypto from 'node:crypto';
import { z } from 'zod';
import { CanonicalProofKindSchema } from '../../contracts/src/common.ts';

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
// FW-5.4.1 & FW-5.4.2 — Honest Print / PDF-UA / CMYK / Font EULA (fsType) Preflight
// ============================================================================

export const PreflightCheckStatusSchema = z.enum(['PASS', 'FAIL', 'NOT_TESTED']);
export type PreflightCheckStatus = z.infer<typeof PreflightCheckStatusSchema>;

/** OpenType OS/2 fsType bit 1: Restricted License embedding. */
export const OPENTYPE_FSTYPE_RESTRICTED_LICENSE_BIT = 0x0002;

export const FontEmbeddingAuditInputSchema = z
  .object({
    fontName: z.string().min(1).max(256),
    postScriptName: z.string().min(1).max(256).optional(),
    embedded: z.boolean().nullable().optional(),
    subset: z.boolean().nullable().optional(),
    /** OpenType OS/2 fsType bitmask (0..65535). Null/undefined when font binary is unavailable. */
    fsType: z.number().int().min(0).max(0xffff).nullable().optional(),
    eulaVerified: z.boolean().nullable().optional(),
  })
  .strict();
export type FontEmbeddingAuditInput = z.infer<typeof FontEmbeddingAuditInputSchema>;

export const BleedMeasurementSchema = z
  .object({
    top: z.number().finite().nonnegative(),
    right: z.number().finite().nonnegative(),
    bottom: z.number().finite().nonnegative(),
    left: z.number().finite().nonnegative(),
  })
  .strict();

export const PrintVisualPreflightInputSchema = z
  .object({
    assertedPrintReady: z.boolean().default(false),
    nativePdfBinaryAvailable: z.boolean().default(false),
    nativeFontBinariesAvailable: z.boolean().default(false),
    bleedMm: BleedMeasurementSchema.nullable().optional(),
    requiredBleedMm: z.number().finite().positive().default(3),
    colorSpace: z.enum(['CMYK', 'RGB', 'DeviceN', 'Gray', 'unknown']).optional(),
    iccProfileVerified: z.boolean().nullable().optional(),
    outputIntentProfile: z.string().min(1).max(256).nullable().optional(),
    pdfUaTagged: z.boolean().nullable().optional(),
    altTextComplete: z.boolean().nullable().optional(),
    missingAltTextCount: z.number().int().nonnegative().nullable().optional(),
    fonts: z.array(FontEmbeddingAuditInputSchema).optional(),
    effectiveImageDpiMin: z.number().finite().positive().nullable().optional(),
    requiredImageDpiMin: z.number().finite().positive().default(300),
  })
  .strict();
export type PrintVisualPreflightInput = z.input<typeof PrintVisualPreflightInputSchema>;

export const PreflightCheckResultSchema = z
  .object({
    checkId: z.enum([
      'bleed',
      'color-cmyk-icc',
      'pdf-ua-tags',
      'pdf-ua-alt-text',
      'font-embedding-and-eula-fstype',
      'effective-image-resolution',
    ]),
    status: PreflightCheckStatusSchema,
    blocking: z.boolean(),
    reason: z.string().min(1).max(1000),
    measured: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type PreflightCheckResult = z.infer<typeof PreflightCheckResultSchema>;

export const PrintVisualPreflightReportSchema = z
  .object({
    schemaVersion: z.literal('1.0.0'),
    overallStatus: PreflightCheckStatusSchema,
    assertedPrintReady: z.boolean(),
    printReady: z.boolean(),
    nativePdfBinaryAvailable: z.boolean(),
    nativeFontBinariesAvailable: z.boolean(),
    checks: z.array(PreflightCheckResultSchema).min(1),
    blockingFailures: z.array(z.string()),
    notTestedChecks: z.array(z.string()),
  })
  .strict();
export type PrintVisualPreflightReport = z.infer<typeof PrintVisualPreflightReportSchema>;

type ParsedPrintVisualPreflightInput = z.infer<typeof PrintVisualPreflightInputSchema>;

function buildUnmeasuredPreflightCheck(
  checkId: PreflightCheckResult['checkId'],
  assertedPrintReady: boolean,
  assertedReason: string,
  notTestedReason: string,
  measured?: Record<string, unknown>,
): PreflightCheckResult {
  return {
    checkId,
    status: assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
    blocking: assertedPrintReady,
    reason: assertedPrintReady ? assertedReason : notTestedReason,
    ...(measured !== undefined ? { measured } : {}),
  };
}

function evaluateBleedPreflightCheck(input: ParsedPrintVisualPreflightInput): PreflightCheckResult {
  if (input.bleedMm == null) {
    return buildUnmeasuredPreflightCheck(
      'bleed',
      input.assertedPrintReady,
      'Missing bleed measurement while artifact is asserted as print-ready.',
      'Bleed box measurement not available (native PDF binary unavailable or unmeasured).',
    );
  }
  const { top, right, bottom, left } = input.bleedMm;
  const minBleed = Math.min(top, right, bottom, left);
  const ok = minBleed >= input.requiredBleedMm;
  return {
    checkId: 'bleed',
    status: ok ? 'PASS' : 'FAIL',
    blocking: !ok,
    reason: ok
      ? `All bleed sides meet minimum ${input.requiredBleedMm}mm (min=${minBleed}mm).`
      : `Insufficient bleed: min=${minBleed}mm is below required ${input.requiredBleedMm}mm.`,
    measured: { top, right, bottom, left, requiredBleedMm: input.requiredBleedMm },
  };
}

function hasUnverifiedColorMetadata(input: ParsedPrintVisualPreflightInput): boolean {
  return (
    !input.nativePdfBinaryAvailable &&
    input.colorSpace === undefined &&
    input.iccProfileVerified == null &&
    !input.outputIntentProfile
  );
}

function canSkipUnmeasuredColorCheck(input: ParsedPrintVisualPreflightInput): boolean {
  return (
    !input.assertedPrintReady &&
    !input.nativePdfBinaryAvailable &&
    input.colorSpace !== 'RGB' &&
    input.iccProfileVerified !== false
  );
}

function evaluateColorCmykIccPreflightCheck(input: ParsedPrintVisualPreflightInput): PreflightCheckResult {
  if (hasUnverifiedColorMetadata(input)) {
    return buildUnmeasuredPreflightCheck(
      'color-cmyk-icc',
      input.assertedPrintReady,
      'Cannot assert print-ready without verified CMYK color space and ICC output intent profile.',
      'Native PDF binary unavailable; CMYK/ICC profile inspection was not performed.',
    );
  }
  const hasCmyk = input.colorSpace === 'CMYK';
  const hasVerifiedIcc = input.iccProfileVerified === true && Boolean(input.outputIntentProfile);
  if (hasCmyk && hasVerifiedIcc && input.nativePdfBinaryAvailable) {
    return {
      checkId: 'color-cmyk-icc',
      status: 'PASS',
      blocking: false,
      reason: `Verified CMYK color space with ICC profile "${input.outputIntentProfile}".`,
      measured: { colorSpace: input.colorSpace, outputIntentProfile: input.outputIntentProfile, iccProfileVerified: true },
    };
  }
  if (canSkipUnmeasuredColorCheck(input)) {
    return {
      checkId: 'color-cmyk-icc',
      status: 'NOT_TESTED',
      blocking: false,
      reason: 'Native PDF binary unavailable; CMYK/ICC profile cannot be verified.',
      measured: { colorSpace: input.colorSpace ?? 'unknown', iccProfileVerified: input.iccProfileVerified ?? null },
    };
  }
  return {
    checkId: 'color-cmyk-icc',
    status: 'FAIL',
    blocking: true,
    reason: 'Color space is not verified CMYK or ICC output intent profile is missing/unverified.',
    measured: {
      colorSpace: input.colorSpace ?? 'unknown',
      iccProfileVerified: input.iccProfileVerified ?? null,
      outputIntentProfile: input.outputIntentProfile ?? null,
      nativePdfBinaryAvailable: input.nativePdfBinaryAvailable,
    },
  };
}

function evaluatePdfUaTagsPreflightCheck(input: ParsedPrintVisualPreflightInput): PreflightCheckResult {
  if (input.pdfUaTagged === false) {
    return {
      checkId: 'pdf-ua-tags',
      status: 'FAIL',
      blocking: true,
      reason: 'PDF/UA structure tagging metadata is missing (pdfUaTagged=false).',
      measured: { pdfUaTagged: false },
    };
  }
  if (input.pdfUaTagged === true && input.nativePdfBinaryAvailable) {
    return {
      checkId: 'pdf-ua-tags',
      status: 'PASS',
      blocking: false,
      reason: 'PDF/UA structure tag metadata verified.',
      measured: { pdfUaTagged: true },
    };
  }
  return buildUnmeasuredPreflightCheck(
    'pdf-ua-tags',
    input.assertedPrintReady,
    'PDF/UA structure tag metadata cannot be verified as present.',
    'Native PDF binary unavailable; PDF/UA structure tags were not inspected.',
  );
}

function evaluatePdfUaAltTextPreflightCheck(input: ParsedPrintVisualPreflightInput): PreflightCheckResult {
  const missingAlt = input.missingAltTextCount ?? 0;
  if (input.altTextComplete === false || missingAlt > 0) {
    return {
      checkId: 'pdf-ua-alt-text',
      status: 'FAIL',
      blocking: true,
      reason: missingAlt > 0
        ? `PDF/UA alt-text incomplete: ${missingAlt} figure(s) missing alternative text.`
        : 'PDF/UA alt-text metadata is marked incomplete.',
      measured: { altTextComplete: input.altTextComplete ?? false, missingAltTextCount: missingAlt },
    };
  }
  if (input.altTextComplete === true && input.nativePdfBinaryAvailable) {
    return {
      checkId: 'pdf-ua-alt-text',
      status: 'PASS',
      blocking: false,
      reason: 'PDF/UA figure alt-text metadata verified complete.',
      measured: { altTextComplete: true, missingAltTextCount: 0 },
    };
  }
  return buildUnmeasuredPreflightCheck(
    'pdf-ua-alt-text',
    input.assertedPrintReady,
    'PDF/UA alt-text metadata is unverified for print/accessibility readiness.',
    'Native PDF binary unavailable; PDF/UA alt-text metadata was not inspected.',
  );
}

function collectFontFailureReasons(font: FontEmbeddingAuditInput): { failures: string[]; unmeasured: boolean } {
  const failures: string[] = [];
  if (font.embedded === false) failures.push(`${font.fontName}: not embedded`);
  if (typeof font.fsType === 'number' && (font.fsType & OPENTYPE_FSTYPE_RESTRICTED_LICENSE_BIT) !== 0) {
    failures.push(`${font.fontName}: restricted fsType license bit (0x${font.fsType.toString(16)})`);
  }
  if (font.eulaVerified === false) failures.push(`${font.fontName}: EULA not verified for distribution/print`);
  const unmeasured = font.embedded == null || font.fsType == null || font.eulaVerified == null;
  return { failures, unmeasured };
}

function evaluateFontEmbeddingPreflightCheck(input: ParsedPrintVisualPreflightInput): PreflightCheckResult {
  const fonts = input.fonts ?? [];
  const fontFailures: string[] = [];
  let fontUnmeasured = false;

  for (const font of fonts) {
    const res = collectFontFailureReasons(font);
    fontFailures.push(...res.failures);
    if (res.unmeasured) fontUnmeasured = true;
  }

  if (fontFailures.length > 0) {
    return {
      checkId: 'font-embedding-and-eula-fstype',
      status: 'FAIL',
      blocking: true,
      reason: `Font embedding/license check failed: ${fontFailures.join('; ')}.`,
      measured: { fontCount: fonts.length, failures: fontFailures },
    };
  }
  if (!input.nativeFontBinariesAvailable || fonts.length === 0 || fontUnmeasured) {
    return buildUnmeasuredPreflightCheck(
      'font-embedding-and-eula-fstype',
      input.assertedPrintReady,
      'Font binaries, embedding flags, fsType bitmasks, or EULA verification are incomplete.',
      'Native font binaries unavailable or fsType/EULA metadata absent; font check NOT_TESTED.',
      { fontCount: fonts.length, nativeFontBinariesAvailable: input.nativeFontBinariesAvailable },
    );
  }
  return {
    checkId: 'font-embedding-and-eula-fstype',
    status: 'PASS',
    blocking: false,
    reason: `All ${fonts.length} font(s) embedded with permissible fsType and verified EULA.`,
    measured: { fontCount: fonts.length },
  };
}

function evaluateEffectiveImageResolutionPreflightCheck(
  input: ParsedPrintVisualPreflightInput,
): PreflightCheckResult {
  if (input.effectiveImageDpiMin == null) {
    return buildUnmeasuredPreflightCheck(
      'effective-image-resolution',
      input.assertedPrintReady,
      'Effective image DPI is unmeasured while asserted print-ready.',
      'Native PDF binary unavailable; effective image DPI was not measured.',
    );
  }
  if (input.effectiveImageDpiMin < input.requiredImageDpiMin) {
    return {
      checkId: 'effective-image-resolution',
      status: 'FAIL',
      blocking: true,
      reason: `Effective image resolution ${input.effectiveImageDpiMin} DPI is below minimum ${input.requiredImageDpiMin} DPI.`,
      measured: {
        effectiveImageDpiMin: input.effectiveImageDpiMin,
        requiredImageDpiMin: input.requiredImageDpiMin,
      },
    };
  }
  return {
    checkId: 'effective-image-resolution',
    status: 'PASS',
    blocking: false,
    reason: `Effective image resolution ${input.effectiveImageDpiMin} DPI meets minimum ${input.requiredImageDpiMin} DPI.`,
    measured: {
      effectiveImageDpiMin: input.effectiveImageDpiMin,
      requiredImageDpiMin: input.requiredImageDpiMin,
    },
  };
}

export function evaluatePrintVisualPreflight(rawInput: PrintVisualPreflightInput): PrintVisualPreflightReport {
  const input = PrintVisualPreflightInputSchema.parse(rawInput);
  const checks: PreflightCheckResult[] = [
    evaluateBleedPreflightCheck(input),
    evaluateColorCmykIccPreflightCheck(input),
    evaluatePdfUaTagsPreflightCheck(input),
    evaluatePdfUaAltTextPreflightCheck(input),
    evaluateFontEmbeddingPreflightCheck(input),
    evaluateEffectiveImageResolutionPreflightCheck(input),
  ];

  const blockingFailures = checks.filter((c) => c.status === 'FAIL').map((c) => c.checkId);
  const notTestedChecks = checks.filter((c) => c.status === 'NOT_TESTED').map((c) => c.checkId);
  const overallStatus: PreflightCheckStatus =
    blockingFailures.length > 0 ? 'FAIL' : notTestedChecks.length > 0 ? 'NOT_TESTED' : 'PASS';

  return PrintVisualPreflightReportSchema.parse({
    schemaVersion: '1.0.0',
    overallStatus,
    assertedPrintReady: input.assertedPrintReady,
    printReady: overallStatus === 'PASS' && blockingFailures.length === 0,
    nativePdfBinaryAvailable: input.nativePdfBinaryAvailable,
    nativeFontBinariesAvailable: input.nativeFontBinariesAvailable,
    checks,
    blockingFailures,
    notTestedChecks,
  });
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
  const matched = bundle.artifacts.some(
    (artifact) => artifact.sha256 === bundle.humanReview!.artifactSha256,
  );
  if (!matched) {
    ctx.addIssue({
      code: 'custom',
      path: ['humanReview', 'artifactSha256'],
      message: 'Human editorial review artifactSha256 must match a declared artifact in the bundle manifest.',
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

function verifySingleManifestEntry(
  entry: OfflineArtifactManifestEntry,
  actual: Buffer | undefined,
  blockers: string[],
): void {
  if (!actual) {
    blockers.push(`Missing declared artifact: ${entry.path}`);
    return;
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
}

function collectArtifactManifestBlockers(
  declaredArtifacts: readonly OfflineArtifactManifestEntry[],
  actualArtifacts: ReadonlyMap<string, Buffer> | Readonly<Record<string, Buffer>>,
  blockers: string[],
): void {
  const artifactMap =
    actualArtifacts instanceof Map
      ? actualArtifacts
      : new Map<string, Buffer>(Object.entries(actualArtifacts));

  const declaredPaths = new Set<string>();
  for (const entry of declaredArtifacts) {
    declaredPaths.add(entry.path);
    verifySingleManifestEntry(entry, artifactMap.get(entry.path), blockers);
  }

  for (const actualPath of artifactMap.keys()) {
    if (!declaredPaths.has(actualPath)) {
      blockers.push(`Unexpected extra artifact not declared in manifest: ${actualPath}`);
    }
  }
}

export function verifyOfflineProofBundle(
  bundleInput: unknown,
  actualArtifacts: ReadonlyMap<string, Buffer> | Readonly<Record<string, Buffer>>,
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

  collectArtifactManifestBlockers(bundle.artifacts, actualArtifacts, blockers);

  let humanReviewApproved = false;
  if (bundle.humanReview !== null) {
    const reviewCheck = verifyHumanEditorialReviewRecord(bundle.humanReview, {
      projectId: bundle.projectId,
      artifactSha256: bundle.humanReview.artifactSha256,
    });
    if (!reviewCheck.valid) {
      blockers.push(...reviewCheck.blockers);
    } else {
      humanReviewApproved = reviewCheck.approved;
    }
  }

  return {
    valid: blockers.length === 0,
    proofKind: bundle.proofKind,
    nativeLayoutVerified: blockers.length === 0 && bundle.nativeLayoutVerified,
    humanReviewApproved,
    preflightStatus: bundle.preflight.overallStatus,
    issues: [],
    blockers,
  };
}
