import { z } from 'zod';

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

export const CANONICAL_PREFLIGHT_CHECK_IDS = Object.freeze([
  'bleed',
  'color-cmyk-icc',
  'pdf-ua-tags',
  'pdf-ua-alt-text',
  'font-embedding-and-eula-fstype',
  'effective-image-resolution',
] as const);

export const PreflightCheckResultSchema = z
  .object({
    checkId: z.enum(CANONICAL_PREFLIGHT_CHECK_IDS),
    status: PreflightCheckStatusSchema,
    blocking: z.boolean(),
    reason: z.string().min(1).max(1000),
    measured: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type PreflightCheckResult = z.infer<typeof PreflightCheckResultSchema>;

function matchesExactIdSet(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  const actualSet = new Set(actual);
  if (actualSet.size !== actual.length) {
    return false;
  }
  return expected.every((id) => actualSet.has(id));
}

const PrintVisualPreflightReportCoreSchema = z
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

type PrintVisualPreflightReportCore = z.infer<typeof PrintVisualPreflightReportCoreSchema>;

function validatePreflightChecksConsistency(
  report: PrintVisualPreflightReportCore,
  ctx: z.RefinementCtx,
): Set<string> {
  const seenCheckIds = new Set<string>();
  const failIds: string[] = [];
  const notTestedIds: string[] = [];

  for (let i = 0; i < report.checks.length; i++) {
    const check = report.checks[i];
    if (seenCheckIds.has(check.checkId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['checks', i, 'checkId'],
        message: `Duplicate preflight checkId: ${check.checkId}.`,
      });
    }
    seenCheckIds.add(check.checkId);

    if (check.status === 'FAIL') {
      failIds.push(check.checkId);
    } else if (check.status === 'NOT_TESTED') {
      notTestedIds.push(check.checkId);
    } else if (check.blocking) {
      ctx.addIssue({
        code: 'custom',
        path: ['checks', i, 'blocking'],
        message: `Passing preflight check "${check.checkId}" cannot be marked blocking.`,
      });
    }
  }

  if (!matchesExactIdSet(report.blockingFailures, failIds)) {
    ctx.addIssue({
      code: 'custom',
      path: ['blockingFailures'],
      message: 'blockingFailures must match all FAIL check IDs without duplicates.',
    });
  }
  if (!matchesExactIdSet(report.notTestedChecks, notTestedIds)) {
    ctx.addIssue({
      code: 'custom',
      path: ['notTestedChecks'],
      message: 'notTestedChecks must match all NOT_TESTED check IDs without duplicates.',
    });
  }
  if (report.overallStatus === 'NOT_TESTED' && failIds.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['overallStatus'],
      message: 'overallStatus="NOT_TESTED" cannot be asserted when FAIL checks exist.',
    });
  }

  return seenCheckIds;
}

function validatePreflightPassInvariants(
  report: PrintVisualPreflightReportCore,
  seenCheckIds: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  if (report.overallStatus !== 'PASS' && !report.printReady) {
    return;
  }
  if (report.overallStatus !== 'PASS') {
    ctx.addIssue({
      code: 'custom',
      path: ['printReady'],
      message: 'printReady=true requires overallStatus="PASS".',
    });
  }
  if (!report.nativePdfBinaryAvailable) {
    ctx.addIssue({
      code: 'custom',
      path: ['nativePdfBinaryAvailable'],
      message: 'Preflight PASS and printReady=true require nativePdfBinaryAvailable=true.',
    });
  }
  if (!report.nativeFontBinariesAvailable) {
    ctx.addIssue({
      code: 'custom',
      path: ['nativeFontBinariesAvailable'],
      message: 'Preflight PASS and printReady=true require nativeFontBinariesAvailable=true.',
    });
  }
  if (report.blockingFailures.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['blockingFailures'],
      message: 'Preflight PASS and printReady=true cannot have blockingFailures.',
    });
  }
  if (report.notTestedChecks.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['notTestedChecks'],
      message: 'Preflight PASS and printReady=true cannot have notTestedChecks.',
    });
  }
  if (report.checks.some((check) => check.status !== 'PASS' || check.blocking)) {
    ctx.addIssue({
      code: 'custom',
      path: ['checks'],
      message: 'Preflight PASS and printReady=true require every check to have status="PASS" and blocking=false.',
    });
  }
  for (const requiredCheckId of CANONICAL_PREFLIGHT_CHECK_IDS) {
    if (!seenCheckIds.has(requiredCheckId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['checks'],
        message: `Preflight PASS and printReady=true require canonical check "${requiredCheckId}".`,
      });
    }
  }
}

export const PrintVisualPreflightReportSchema = PrintVisualPreflightReportCoreSchema.superRefine(
  (report, ctx) => {
    const seenCheckIds = validatePreflightChecksConsistency(report, ctx);
    validatePreflightPassInvariants(report, seenCheckIds, ctx);
  },
);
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
  if (!ok) {
    return {
      checkId: 'bleed',
      status: 'FAIL',
      blocking: true,
      reason: `Insufficient bleed: min=${minBleed}mm is below required ${input.requiredBleedMm}mm.`,
      measured: { top, right, bottom, left, requiredBleedMm: input.requiredBleedMm },
    };
  }
  if (input.nativePdfBinaryAvailable) {
    return {
      checkId: 'bleed',
      status: 'PASS',
      blocking: false,
      reason: `All bleed sides meet minimum ${input.requiredBleedMm}mm (min=${minBleed}mm).`,
      measured: { top, right, bottom, left, requiredBleedMm: input.requiredBleedMm },
    };
  }
  return buildUnmeasuredPreflightCheck(
    'bleed',
    input.assertedPrintReady,
    'Native PDF binary unavailable; bleed measurement cannot be verified for print readiness.',
    'Native PDF binary unavailable; bleed box measurement was not verified.',
    {
      top,
      right,
      bottom,
      left,
      requiredBleedMm: input.requiredBleedMm,
      nativePdfBinaryAvailable: false,
    },
  );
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
  if (input.nativePdfBinaryAvailable) {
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
  return buildUnmeasuredPreflightCheck(
    'effective-image-resolution',
    input.assertedPrintReady,
    'Native PDF binary unavailable; effective image DPI cannot be verified for print readiness.',
    'Native PDF binary unavailable; effective image DPI was not verified.',
    {
      effectiveImageDpiMin: input.effectiveImageDpiMin,
      requiredImageDpiMin: input.requiredImageDpiMin,
      nativePdfBinaryAvailable: false,
    },
  );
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
