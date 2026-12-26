import { z } from 'zod';
import { SCHEMA_VERSION } from '../../contracts/src/index.ts';
import { WritingDirectionSchema, type WritingDirection } from './layout-constraint-contract.ts';
import { sha256Hex, type Sha256HexProvider } from './sha256.ts';

export const DetectedScriptDirectionSchema = z.enum(['ltr', 'rtl', 'mixed', 'neutral']);
export type DetectedScriptDirection = z.infer<typeof DetectedScriptDirectionSchema>;

export const ScriptDirectionDiagnosticCodeSchema = z.enum([
  'RTL_CONTENT_WITHOUT_EXPLICIT_DIRECTION',
  'MIXED_SCRIPT_BIDI_REVIEW_REQUIRED',
  'DIRECTION_MISMATCH_DECLARED_LTR_DETECTED_RTL',
  'DIRECTION_MISMATCH_DECLARED_RTL_DETECTED_LTR',
]);
export type ScriptDirectionDiagnosticCode = z.infer<typeof ScriptDirectionDiagnosticCodeSchema>;

export const ScriptDirectionDiagnosticSchema = z.object({
  code: ScriptDirectionDiagnosticCodeSchema,
  severity: z.enum(['warning', 'info']),
  detail: z.string().min(1),
});
export type ScriptDirectionDiagnostic = z.infer<typeof ScriptDirectionDiagnosticSchema>;

export const ScriptDirectionalityReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  declaredDirection: WritingDirectionSchema.nullable(),
  detectedDirection: DetectedScriptDirectionSchema,
  resolvedDirection: z.enum(['ltr', 'rtl', 'mixed']),
  counts: z.object({
    latinChars: z.number().int().min(0),
    turkishSpecificChars: z.number().int().min(0),
    arabicChars: z.number().int().min(0),
    hebrewChars: z.number().int().min(0),
    rtlTotalChars: z.number().int().min(0),
  }),
  requiresExplicitDirectionMetadata: z.boolean(),
  reviewRequired: z.boolean(),
  diagnostics: z.array(ScriptDirectionDiagnosticSchema),
  proseUnchanged: z.literal(true),
  nativeLayoutVerified: z.literal(false),
});
export type ScriptDirectionalityReport = z.infer<typeof ScriptDirectionalityReportSchema>;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u;
const HEBREW_CHAR_RE = /[\u0590-\u05FF\uFB1D-\uFB4F]/u;
const LATIN_CHAR_RE = /[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]/u;
const TURKISH_SPECIFIC_CHAR_RE = /[çÇğĞıİöÖşŞüÜ]/u;

/**
 * Deterministically inspect Unicode scripts and resolve writing directionality metadata (FW-05-001).
 * Never mutates source prose. Emits explicit warnings when RTL or mixed-script content lacks
 * explicit directionality metadata.
 */
export function detectUnicodeScriptsAndDirection(
  text: string,
  options: { declaredDirection?: WritingDirection } = {}
): ScriptDirectionalityReport {
  let latinChars = 0;
  let turkishSpecificChars = 0;
  let arabicChars = 0;
  let hebrewChars = 0;

  for (const ch of text) {
    if (ARABIC_CHAR_RE.test(ch)) {
      arabicChars += 1;
    } else if (HEBREW_CHAR_RE.test(ch)) {
      hebrewChars += 1;
    } else if (LATIN_CHAR_RE.test(ch)) {
      latinChars += 1;
      if (TURKISH_SPECIFIC_CHAR_RE.test(ch)) {
        turkishSpecificChars += 1;
      }
    }
  }

  const rtlTotalChars = arabicChars + hebrewChars;
  let detectedDirection: DetectedScriptDirection;
  if (rtlTotalChars > 0 && latinChars > 0) {
    detectedDirection = 'mixed';
  } else if (rtlTotalChars > 0) {
    detectedDirection = 'rtl';
  } else if (latinChars > 0) {
    detectedDirection = 'ltr';
  } else {
    detectedDirection = 'neutral';
  }

  const declared = options.declaredDirection ?? null;
  const diagnostics: ScriptDirectionDiagnostic[] = [];
  const hasExplicitRtl = declared === 'rtl' || declared === 'mixed';
  let requiresExplicitDirectionMetadata = false;

  if (detectedDirection === 'rtl' && !hasExplicitRtl) {
    requiresExplicitDirectionMetadata = true;
    diagnostics.push({
      code: 'RTL_CONTENT_WITHOUT_EXPLICIT_DIRECTION',
      severity: 'warning',
      detail:
        'Metinde Arapça/İbranice RTL karakterleri tespit edildi ancak açık "rtl" veya "mixed" yön bilgisi (writingDirection) tanımlanmamış.',
    });
  }

  if (detectedDirection === 'mixed') {
    if (declared !== 'mixed') {
      requiresExplicitDirectionMetadata = true;
      diagnostics.push({
        code: 'MIXED_SCRIPT_BIDI_REVIEW_REQUIRED',
        severity: 'warning',
        detail:
          'Metinde hem LTR (Latin/Türkçe) hem RTL (Arapça/İbranice) alfabe tespit edildi; çift yönlü (BiDi) inceleme ve açık yön metaverisi gereklidir.',
      });
    } else {
      diagnostics.push({
        code: 'MIXED_SCRIPT_BIDI_REVIEW_REQUIRED',
        severity: 'info',
        detail:
          'Karma yönlü (mixed) metin açıkça işaretlendi; yerel InDesign BiDi dizgi doğrulaması gerekir.',
      });
    }
  }

  if (declared === 'ltr' && detectedDirection === 'rtl') {
    diagnostics.push({
      code: 'DIRECTION_MISMATCH_DECLARED_LTR_DETECTED_RTL',
      severity: 'warning',
      detail: 'Bildirilen yön "ltr" ancak tespit edilen betik "rtl"; yön metaverisi uyuşmuyor.',
    });
  }

  if (declared === 'rtl' && detectedDirection === 'ltr') {
    diagnostics.push({
      code: 'DIRECTION_MISMATCH_DECLARED_RTL_DETECTED_LTR',
      severity: 'warning',
      detail: 'Bildirilen yön "rtl" ancak tespit edilen betik "ltr"; yön metaverisi uyuşmuyor.',
    });
  }

  const resolvedDirection: 'ltr' | 'rtl' | 'mixed' =
    detectedDirection === 'mixed'
      ? 'mixed'
      : detectedDirection === 'rtl'
      ? 'rtl'
      : detectedDirection === 'ltr'
      ? 'ltr'
      : declared === 'rtl'
      ? 'rtl'
      : declared === 'mixed'
      ? 'mixed'
      : 'ltr';

  const reviewRequired =
    requiresExplicitDirectionMetadata ||
    diagnostics.some((diagnostic) => diagnostic.severity === 'warning') ||
    detectedDirection === 'mixed';

  return ScriptDirectionalityReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    declaredDirection: declared,
    detectedDirection,
    resolvedDirection,
    counts: {
      latinChars,
      turkishSpecificChars,
      arabicChars,
      hebrewChars,
      rtlTotalChars,
    },
    requiresExplicitDirectionMetadata,
    reviewRequired,
    diagnostics,
    proseUnchanged: true,
    nativeLayoutVerified: false,
  });
}

export const TURKISH_LOWER_DIACRITICS = ['ç', 'ğ', 'ı', 'ö', 'ş', 'ü'] as const;
export const TURKISH_UPPER_DIACRITICS = ['Ç', 'Ğ', 'İ', 'Ö', 'Ş', 'Ü'] as const;
export const TURKISH_TARGET_DIACRITICS = ['ç', 'ğ', 'ı', 'İ', 'ö', 'ş', 'ü'] as const;

export const TurkishTypographyDiagnosticCodeSchema = z.enum([
  'NON_NFC_TURKISH_DIACRITIC',
  'TURKISH_CASE_FOLD_SENSITIVITY_DETECTED',
  'CONSECUTIVE_SOFT_HYPHENS',
  'MISPLACED_SOFT_HYPHEN_BOUNDARY',
  'APOSTROPHE_HYPHEN_SEQUENCE',
]);
export type TurkishTypographyDiagnosticCode = z.infer<typeof TurkishTypographyDiagnosticCodeSchema>;

export const TurkishTypographyDiagnosticSchema = z.object({
  code: TurkishTypographyDiagnosticCodeSchema,
  severity: z.enum(['warning', 'info']),
  detail: z.string().min(1),
  offset: z.number().int().min(0).optional(),
});
export type TurkishTypographyDiagnostic = z.infer<typeof TurkishTypographyDiagnosticSchema>;

export const TurkishTypographyAuditReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  locale: z.literal('tr-TR'),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  isNfcNormalized: z.boolean(),
  nonNfcSequenceCount: z.number().int().min(0),
  diacriticCounts: z.object({
    ç: z.number().int().min(0),
    ğ: z.number().int().min(0),
    ı: z.number().int().min(0),
    İ: z.number().int().min(0),
    ö: z.number().int().min(0),
    ş: z.number().int().min(0),
    ü: z.number().int().min(0),
  }),
  caseFolding: z.object({
    turkishLowerDiffersFromDefault: z.boolean(),
    turkishUpperDiffersFromDefault: z.boolean(),
    trRoundTripPreserved: z.boolean(),
  }),
  hyphenation: z.object({
    softHyphenCount: z.number().int().min(0),
    consecutiveSoftHyphenCount: z.number().int().min(0),
    boundarySoftHyphenCount: z.number().int().min(0),
    hardHyphenCount: z.number().int().min(0),
  }),
  diagnostics: z.array(TurkishTypographyDiagnosticSchema),
  proseUnchanged: z.literal(true),
  nativeHyphenationVerified: z.literal(false),
});
export type TurkishTypographyAuditReport = z.infer<typeof TurkishTypographyAuditReportSchema>;

const SOFT_HYPHEN = '\u00AD';
const COMBINING_DIACRITIC_RE = /[\u0300-\u036F]/;

/**
 * Turkish-aware case folding helper that guarantees `i <-> İ` and `ı <-> I` fidelity.
 */
export function toTurkishLowerCase(value: string): string {
  return value.toLocaleLowerCase('tr-TR');
}

export function toTurkishUpperCase(value: string): string {
  return value.toLocaleUpperCase('tr-TR');
}

/**
 * Read-only deterministic audit for Turkish diacritics NFC integrity, `tr-TR` case folding
 * sensitivity (`i/İ`, `ı/I`), and soft-hyphen sanity (FW-05-002).
 * Does NOT mutate source prose and never claims native InDesign hyphenation verification.
 */
export function auditTurkishTypography(
  text: string,
  options?: { sha256Hex?: Sha256HexProvider }
): TurkishTypographyAuditReport {
  const hashFn = options?.sha256Hex ?? sha256Hex;
  const sourceSha256 = hashFn(text);
  const nfc = text.normalize('NFC');
  const isNfcNormalized = text === nfc;
  const diagnostics: TurkishTypographyDiagnostic[] = [];

  let nonNfcSequenceCount = 0;
  if (!isNfcNormalized) {
    // Count combining-mark positions in source text for precise diagnostic reporting
    for (let i = 0; i < text.length; i++) {
      if (COMBINING_DIACRITIC_RE.test(text[i])) {
        nonNfcSequenceCount += 1;
      }
    }
    diagnostics.push({
      code: 'NON_NFC_TURKISH_DIACRITIC',
      severity: 'warning',
      detail: `Kaynak metinde NFC olmayan birleşik karakter dizileri tespit edildi (${nonNfcSequenceCount} birleştirici işaret). Kaynak metin değiştirilmedi.`,
    });
  }

  const diacriticCounts = { ç: 0, ğ: 0, ı: 0, İ: 0, ö: 0, ş: 0, ü: 0 };
  for (const ch of text) {
    if (ch in diacriticCounts) {
      diacriticCounts[ch as keyof typeof diacriticCounts] += 1;
    }
  }

  // Verify Turkish case-folding integrity without modifying source prose
  const trLower = toTurkishLowerCase(text);
  const trUpper = toTurkishUpperCase(text);
  const defaultLower = text.toLowerCase();
  const defaultUpper = text.toUpperCase();
  const turkishLowerDiffersFromDefault = trLower !== defaultLower;
  const turkishUpperDiffersFromDefault = trUpper !== defaultUpper;
  // Round-trip check specifically on dotted/dotless i/I characters
  const trRoundTripPreserved =
    toTurkishUpperCase('i') === 'İ' &&
    toTurkishLowerCase('İ') === 'i' &&
    toTurkishUpperCase('ı') === 'I' &&
    toTurkishLowerCase('I') === 'ı';

  if (turkishLowerDiffersFromDefault || turkishUpperDiffersFromDefault) {
    diagnostics.push({
      code: 'TURKISH_CASE_FOLD_SENSITIVITY_DETECTED',
      severity: 'info',
      detail:
        'Metin i/İ veya ı/I içeriyor; büyük/küçük harf dönüşümlerinde yalnızca tr-TR yerel ayarı kullanılmalıdır.',
    });
  }

  // Soft-hyphen & hyphenation sanity checks (read-only)
  let softHyphenCount = 0;
  let consecutiveSoftHyphenCount = 0;
  let boundarySoftHyphenCount = 0;
  let hardHyphenCount = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '-') {
      hardHyphenCount += 1;
      continue;
    }
    if (ch === SOFT_HYPHEN) {
      softHyphenCount += 1;
      const prev = i > 0 ? text[i - 1] : '';
      const next = i + 1 < text.length ? text[i + 1] : '';
      if (prev === SOFT_HYPHEN) {
        consecutiveSoftHyphenCount += 1;
        diagnostics.push({
          code: 'CONSECUTIVE_SOFT_HYPHENS',
          severity: 'warning',
          offset: i,
          detail: `Ardışık yumuşak tire (U+00AD) tespit edildi (konum: ${i}).`,
        });
      }
      if (!prev || !next || /\s/.test(prev) || /\s/.test(next)) {
        boundarySoftHyphenCount += 1;
        diagnostics.push({
          code: 'MISPLACED_SOFT_HYPHEN_BOUNDARY',
          severity: 'warning',
          offset: i,
          detail: `Kelime sınırında veya boşluk yanında yumuşak tire (U+00AD) tespit edildi (konum: ${i}).`,
        });
      }
      if (prev === "'" || prev === '’' || next === "'" || next === '’') {
        diagnostics.push({
          code: 'APOSTROPHE_HYPHEN_SEQUENCE',
          severity: 'warning',
          offset: i,
          detail: `Kesme işareti ile bitişik yumuşak tire (U+00AD) tespit edildi (konum: ${i}).`,
        });
      }
    }
  }

  return TurkishTypographyAuditReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    locale: 'tr-TR',
    sourceSha256,
    isNfcNormalized,
    nonNfcSequenceCount,
    diacriticCounts,
    caseFolding: {
      turkishLowerDiffersFromDefault,
      turkishUpperDiffersFromDefault,
      trRoundTripPreserved,
    },
    hyphenation: {
      softHyphenCount,
      consecutiveSoftHyphenCount,
      boundarySoftHyphenCount,
      hardHyphenCount,
    },
    diagnostics,
    proseUnchanged: true,
    nativeHyphenationVerified: false,
  });
}
