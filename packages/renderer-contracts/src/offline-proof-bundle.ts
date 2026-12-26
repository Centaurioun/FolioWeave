import crypto from 'node:crypto';
import { z } from 'zod';
import { CanonicalProofKindSchema } from '../../contracts/src/index.ts';
import {
  NativeProofAttestationSchema,
  evaluateProofAttestation,
  type NativeProofAttestation,
  type ProofTrustContext,
} from './proof-attestation.ts';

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

const REQUIRED_PREFLIGHT_CHECK_IDS = [
  'bleed',
  'color-cmyk-icc',
  'pdf-ua-tags',
  'pdf-ua-alt-text',
  'font-embedding-and-eula-fstype',
  'effective-image-resolution',
] as const;

const PDF_BINARY_REQUIRED_CHECK_IDS = new Set<string>([
  'bleed',
  'color-cmyk-icc',
  'pdf-ua-tags',
  'pdf-ua-alt-text',
  'effective-image-resolution',
]);

export const PreflightCheckResultSchema = z
  .object({
    checkId: z.enum(REQUIRED_PREFLIGHT_CHECK_IDS),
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
  .strict()
  .superRefine((report, ctx) => {
    const seenCheckIds = new Set<string>();
    const actualFailIds: string[] = [];
    const actualNotTestedIds: string[] = [];

    for (let i = 0; i < report.checks.length; i++) {
      const check = report.checks[i];
      if (seenCheckIds.has(check.checkId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['checks', i, 'checkId'],
          message: `Duplicate preflight checkId: ${check.checkId}`,
        });
      }
      seenCheckIds.add(check.checkId);

      if (check.status === 'PASS') {
        if (check.blocking) {
          ctx.addIssue({
            code: 'custom',
            path: ['checks', i, 'blocking'],
            message: `PASS check "${check.checkId}" cannot be blocking.`,
          });
        }
        if (PDF_BINARY_REQUIRED_CHECK_IDS.has(check.checkId) && !report.nativePdfBinaryAvailable) {
          ctx.addIssue({
            code: 'custom',
            path: ['checks', i, 'status'],
            message: `Check "${check.checkId}" cannot be PASS when nativePdfBinaryAvailable is false.`,
          });
        }
        if (check.checkId === 'font-embedding-and-eula-fstype' && !report.nativeFontBinariesAvailable) {
          ctx.addIssue({
            code: 'custom',
            path: ['checks', i, 'status'],
            message: 'Check "font-embedding-and-eula-fstype" cannot be PASS when nativeFontBinariesAvailable is false.',
          });
        }
      } else if (check.status === 'FAIL') {
        actualFailIds.push(check.checkId);
        if (!check.blocking) {
          ctx.addIssue({
            code: 'custom',
            path: ['checks', i, 'blocking'],
            message: `FAIL check "${check.checkId}" must be blocking.`,
          });
        }
      } else if (check.status === 'NOT_TESTED') {
        actualNotTestedIds.push(check.checkId);
        if (check.blocking) {
          ctx.addIssue({
            code: 'custom',
            path: ['checks', i, 'blocking'],
            message: `NOT_TESTED check "${check.checkId}" cannot be blocking.`,
          });
        }
      }
    }

    for (const requiredId of REQUIRED_PREFLIGHT_CHECK_IDS) {
      if (!seenCheckIds.has(requiredId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['checks'],
          message: `Required preflight check "${requiredId}" is missing.`,
        });
      }
    }

    const sortedActualFails = [...actualFailIds].sort();
    const sortedDeclaredFails = [...report.blockingFailures].sort();
    if (
      sortedDeclaredFails.length !== sortedActualFails.length ||
      new Set(report.blockingFailures).size !== report.blockingFailures.length ||
      sortedDeclaredFails.some((id, idx) => id !== sortedActualFails[idx])
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['blockingFailures'],
        message: 'blockingFailures must exactly match checks with status FAIL.',
      });
    }

    const sortedActualNotTested = [...actualNotTestedIds].sort();
    const sortedDeclaredNotTested = [...report.notTestedChecks].sort();
    if (
      sortedDeclaredNotTested.length !== sortedActualNotTested.length ||
      new Set(report.notTestedChecks).size !== report.notTestedChecks.length ||
      sortedDeclaredNotTested.some((id, idx) => id !== sortedActualNotTested[idx])
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['notTestedChecks'],
        message: 'notTestedChecks must exactly match checks with status NOT_TESTED.',
      });
    }

    const expectedOverallStatus: PreflightCheckStatus =
      actualFailIds.length > 0 ? 'FAIL' : actualNotTestedIds.length > 0 ? 'NOT_TESTED' : 'PASS';
    if (report.overallStatus !== expectedOverallStatus) {
      ctx.addIssue({
        code: 'custom',
        path: ['overallStatus'],
        message: `overallStatus "${report.overallStatus}" contradicts check results (expected "${expectedOverallStatus}").`,
      });
    }

    const expectedPrintReady =
      expectedOverallStatus === 'PASS' &&
      actualFailIds.length === 0 &&
      report.nativePdfBinaryAvailable &&
      report.nativeFontBinariesAvailable;
    if (report.printReady !== expectedPrintReady) {
      ctx.addIssue({
        code: 'custom',
        path: ['printReady'],
        message: `printReady=${report.printReady} contradicts preflight status and binary availability (expected ${expectedPrintReady}).`,
      });
    }
  });
export type PrintVisualPreflightReport = z.infer<typeof PrintVisualPreflightReportSchema>;

export function evaluatePrintVisualPreflight(rawInput: PrintVisualPreflightInput): PrintVisualPreflightReport {
  const input = PrintVisualPreflightInputSchema.parse(rawInput);
  const checks: PreflightCheckResult[] = [];

  // 1. Bleed
  if (input.bleedMm == null) {
    checks.push({
      checkId: 'bleed',
      status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
      blocking: input.assertedPrintReady,
      reason: input.assertedPrintReady
        ? 'Missing bleed measurement while artifact is asserted as print-ready.'
        : 'Bleed box measurement not available (native PDF binary unavailable or unmeasured).',
    });
  } else {
    const { top, right, bottom, left } = input.bleedMm;
    const minBleed = Math.min(top, right, bottom, left);
    const ok = minBleed >= input.requiredBleedMm;
    if (!ok) {
      checks.push({
        checkId: 'bleed',
        status: 'FAIL',
        blocking: true,
        reason: `Insufficient bleed: min=${minBleed}mm is below required ${input.requiredBleedMm}mm.`,
        measured: { top, right, bottom, left, requiredBleedMm: input.requiredBleedMm },
      });
    } else if (!input.nativePdfBinaryAvailable) {
      checks.push({
        checkId: 'bleed',
        status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
        blocking: input.assertedPrintReady,
        reason: input.assertedPrintReady
          ? 'Native PDF binary unavailable; bleed measurement cannot be verified as print-ready.'
          : 'Native PDF binary unavailable; bleed measurement cannot be verified.',
        measured: {
          top,
          right,
          bottom,
          left,
          requiredBleedMm: input.requiredBleedMm,
          nativePdfBinaryAvailable: false,
        },
      });
    } else {
      checks.push({
        checkId: 'bleed',
        status: 'PASS',
        blocking: false,
        reason: `All bleed sides meet minimum ${input.requiredBleedMm}mm (min=${minBleed}mm).`,
        measured: { top, right, bottom, left, requiredBleedMm: input.requiredBleedMm },
      });
    }
  }

  // 2. CMYK / ICC profile
  if (!input.nativePdfBinaryAvailable && input.colorSpace === undefined && input.iccProfileVerified == null && !input.outputIntentProfile) {
    checks.push({
      checkId: 'color-cmyk-icc',
      status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
      blocking: input.assertedPrintReady,
      reason: input.assertedPrintReady
        ? 'Cannot assert print-ready without verified CMYK color space and ICC output intent profile.'
        : 'Native PDF binary unavailable; CMYK/ICC profile inspection was not performed.',
    });
  } else {
    const hasCmyk = input.colorSpace === 'CMYK';
    const hasVerifiedIcc = input.iccProfileVerified === true && Boolean(input.outputIntentProfile);
    if (hasCmyk && hasVerifiedIcc && input.nativePdfBinaryAvailable) {
      checks.push({
        checkId: 'color-cmyk-icc',
        status: 'PASS',
        blocking: false,
        reason: `Verified CMYK color space with ICC profile "${input.outputIntentProfile}".`,
        measured: { colorSpace: input.colorSpace, outputIntentProfile: input.outputIntentProfile, iccProfileVerified: true },
      });
    } else if (!input.assertedPrintReady && !input.nativePdfBinaryAvailable && input.colorSpace !== 'RGB' && input.iccProfileVerified !== false) {
      checks.push({
        checkId: 'color-cmyk-icc',
        status: 'NOT_TESTED',
        blocking: false,
        reason: 'Native PDF binary unavailable; CMYK/ICC profile cannot be verified.',
        measured: { colorSpace: input.colorSpace ?? 'unknown', iccProfileVerified: input.iccProfileVerified ?? null },
      });
    } else {
      checks.push({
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
      });
    }
  }

  // 3. PDF/UA structure tags
  if (input.pdfUaTagged === false) {
    checks.push({
      checkId: 'pdf-ua-tags',
      status: 'FAIL',
      blocking: true,
      reason: 'PDF/UA structure tagging metadata is missing (pdfUaTagged=false).',
      measured: { pdfUaTagged: false },
    });
  } else if (input.pdfUaTagged === true && input.nativePdfBinaryAvailable) {
    checks.push({
      checkId: 'pdf-ua-tags',
      status: 'PASS',
      blocking: false,
      reason: 'PDF/UA structure tag metadata verified.',
      measured: { pdfUaTagged: true },
    });
  } else {
    checks.push({
      checkId: 'pdf-ua-tags',
      status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
      blocking: input.assertedPrintReady,
      reason: input.assertedPrintReady
        ? 'PDF/UA structure tag metadata cannot be verified as present.'
        : 'Native PDF binary unavailable; PDF/UA structure tags were not inspected.',
    });
  }

  // 4. PDF/UA alt-text metadata
  const missingAlt = input.missingAltTextCount ?? 0;
  if (input.altTextComplete === false || missingAlt > 0) {
    checks.push({
      checkId: 'pdf-ua-alt-text',
      status: 'FAIL',
      blocking: true,
      reason: missingAlt > 0
        ? `PDF/UA alt-text incomplete: ${missingAlt} figure(s) missing alternative text.`
        : 'PDF/UA alt-text metadata is marked incomplete.',
      measured: { altTextComplete: input.altTextComplete ?? false, missingAltTextCount: missingAlt },
    });
  } else if (input.altTextComplete === true && input.nativePdfBinaryAvailable) {
    checks.push({
      checkId: 'pdf-ua-alt-text',
      status: 'PASS',
      blocking: false,
      reason: 'PDF/UA figure alt-text metadata verified complete.',
      measured: { altTextComplete: true, missingAltTextCount: 0 },
    });
  } else {
    checks.push({
      checkId: 'pdf-ua-alt-text',
      status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
      blocking: input.assertedPrintReady,
      reason: input.assertedPrintReady
        ? 'PDF/UA alt-text metadata is unverified for print/accessibility readiness.'
        : 'Native PDF binary unavailable; PDF/UA alt-text metadata was not inspected.',
    });
  }

  // 5. Font embedding & EULA / OpenType OS/2 fsType
  const fonts = input.fonts ?? [];
  const fontFailures: string[] = [];
  let fontUnmeasured = false;

  for (const font of fonts) {
    if (font.embedded === false) {
      fontFailures.push(`${font.fontName}: not embedded`);
    }
    if (typeof font.fsType === 'number' && (font.fsType & OPENTYPE_FSTYPE_RESTRICTED_LICENSE_BIT) !== 0) {
      fontFailures.push(`${font.fontName}: restricted fsType license bit (0x${font.fsType.toString(16)})`);
    }
    if (font.eulaVerified === false) {
      fontFailures.push(`${font.fontName}: EULA not verified for distribution/print`);
    }
    if (font.embedded == null || font.fsType == null || font.eulaVerified == null) {
      fontUnmeasured = true;
    }
  }

  if (fontFailures.length > 0) {
    checks.push({
      checkId: 'font-embedding-and-eula-fstype',
      status: 'FAIL',
      blocking: true,
      reason: `Font embedding/license check failed: ${fontFailures.join('; ')}.`,
      measured: { fontCount: fonts.length, failures: fontFailures },
    });
  } else if (!input.nativeFontBinariesAvailable || fonts.length === 0 || fontUnmeasured) {
    checks.push({
      checkId: 'font-embedding-and-eula-fstype',
      status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
      blocking: input.assertedPrintReady,
      reason: input.assertedPrintReady
        ? 'Font binaries, embedding flags, fsType bitmasks, or EULA verification are incomplete.'
        : 'Native font binaries unavailable or fsType/EULA metadata absent; font check NOT_TESTED.',
      measured: { fontCount: fonts.length, nativeFontBinariesAvailable: input.nativeFontBinariesAvailable },
    });
  } else {
    checks.push({
      checkId: 'font-embedding-and-eula-fstype',
      status: 'PASS',
      blocking: false,
      reason: `All ${fonts.length} font(s) embedded with permissible fsType and verified EULA.`,
      measured: { fontCount: fonts.length },
    });
  }

  // 6. Effective image resolution
  if (input.effectiveImageDpiMin == null) {
    checks.push({
      checkId: 'effective-image-resolution',
      status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
      blocking: input.assertedPrintReady,
      reason: input.assertedPrintReady
        ? 'Effective image DPI is unmeasured while asserted print-ready.'
        : 'Native PDF binary unavailable; effective image DPI was not measured.',
    });
  } else if (input.effectiveImageDpiMin < input.requiredImageDpiMin) {
    checks.push({
      checkId: 'effective-image-resolution',
      status: 'FAIL',
      blocking: true,
      reason: `Effective image resolution ${input.effectiveImageDpiMin} DPI is below minimum ${input.requiredImageDpiMin} DPI.`,
      measured: { effectiveImageDpiMin: input.effectiveImageDpiMin, requiredImageDpiMin: input.requiredImageDpiMin },
    });
  } else if (!input.nativePdfBinaryAvailable) {
    checks.push({
      checkId: 'effective-image-resolution',
      status: input.assertedPrintReady ? 'FAIL' : 'NOT_TESTED',
      blocking: input.assertedPrintReady,
      reason: input.assertedPrintReady
        ? 'Native PDF binary unavailable; effective image DPI cannot be verified as print-ready.'
        : 'Native PDF binary unavailable; effective image DPI cannot be verified.',
      measured: {
        effectiveImageDpiMin: input.effectiveImageDpiMin,
        requiredImageDpiMin: input.requiredImageDpiMin,
        nativePdfBinaryAvailable: false,
      },
    });
  } else {
    checks.push({
      checkId: 'effective-image-resolution',
      status: 'PASS',
      blocking: false,
      reason: `Effective image resolution ${input.effectiveImageDpiMin} DPI meets minimum ${input.requiredImageDpiMin} DPI.`,
      measured: { effectiveImageDpiMin: input.effectiveImageDpiMin, requiredImageDpiMin: input.requiredImageDpiMin },
    });
  }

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
    nativeAttestation: NativeProofAttestationSchema.nullable().optional(),
  })
  .strict();

function refineOfflineProofBundle(
  bundle: z.infer<typeof OfflineProofBundleCoreSchema>,
  ctx: z.RefinementCtx,
): void {
  const seenPaths = new Set<string>();
  for (let i = 0; i < bundle.artifacts.length; i++) {
    const entry = bundle.artifacts[i];
    if (seenPaths.has(entry.path)) {
      ctx.addIssue({
        code: 'custom',
        path: ['artifacts', i, 'path'],
        message: `Duplicate artifact path in manifest: ${entry.path}`,
      });
    }
    seenPaths.add(entry.path);
  }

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
  if (bundle.proofKind === 'native-app-verified' || bundle.nativeLayoutVerified) {
    if (bundle.nativeAttestation == null) {
      ctx.addIssue({
        code: 'custom',
        path: ['nativeAttestation'],
        message: 'native-app-verified and nativeLayoutVerified=true bundles require an attached NativeProofAttestation.',
      });
    }
  }
  if (bundle.nativeAttestation != null) {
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
  if (bundle.nativeLayoutVerified) {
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
  if (bundle.humanReview !== null) {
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
}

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

  const core = OfflineProofBundleCoreSchema.superRefine(refineOfflineProofBundle).parse({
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

  const artifactMap =
    actualArtifacts instanceof Map
      ? actualArtifacts
      : new Map<string, Buffer>(Object.entries(actualArtifacts));

  const declaredPaths = new Set<string>();
  const verifiedDerivativeSha256s = new Set<string>();
  for (const entry of bundle.artifacts) {
    declaredPaths.add(entry.path);
    const actual = artifactMap.get(entry.path);
    if (!actual) {
      blockers.push(`Missing declared artifact: ${entry.path}`);
      continue;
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
    if (entryValid && entry.role === 'derivative') {
      verifiedDerivativeSha256s.add(actualSha);
    }
  }

  for (const actualPath of artifactMap.keys()) {
    if (!declaredPaths.has(actualPath)) {
      blockers.push(`Unexpected extra artifact not declared in manifest: ${actualPath}`);
    }
  }

  let humanReviewApproved = false;
  if (bundle.humanReview !== null) {
    const reviewCheck = verifyHumanEditorialReviewRecord(bundle.humanReview, {
      projectId: bundle.projectId,
      artifactSha256: bundle.humanReview.artifactSha256,
      proofKind: bundle.proofKind,
    });
    if (!reviewCheck.valid) {
      blockers.push(...reviewCheck.blockers);
    } else {
      humanReviewApproved = reviewCheck.approved;
    }
  }

  // Native verification is strictly delegated to evaluateProofAttestation with caller-supplied ProofTrustContext.
  // Standalone bundle.nativeLayoutVerified is never trusted on its own.
  let nativeLayoutVerified = false;
  if (bundle.nativeAttestation != null) {
    if (!verifiedDerivativeSha256s.has(bundle.nativeAttestation.output.sha256)) {
      blockers.push(
        `Native proof attestation output SHA-256 (${bundle.nativeAttestation.output.sha256}) does not match any verified derivative artifact.`,
      );
    }
    const attestationResult = await evaluateProofAttestation(bundle.nativeAttestation, trust);
    if (!attestationResult.valid) {
      blockers.push(
        'Attached native proof attestation failed validation.',
        ...attestationResult.issues,
      );
    }
    if (!attestationResult.verified) {
      blockers.push(...attestationResult.blockers);
    }
    nativeLayoutVerified =
      blockers.length === 0 &&
      bundle.proofKind === 'native-app-verified' &&
      bundle.rendererKind === 'native-indesign' &&
      attestationResult.valid &&
      attestationResult.verified;
  }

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
