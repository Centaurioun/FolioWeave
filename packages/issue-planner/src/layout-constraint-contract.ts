import { z } from 'zod';
import {
  IssueSectionConstraintSchema,
  LockedArticleConstraintSchema,
  OfflinePageFitEvidenceClassificationSchema,
  SCHEMA_VERSION,
} from '../../contracts/src/index.ts';
import { sha256Hex, type Sha256HexProvider } from './sha256.ts';

export const WritingDirectionSchema = z.enum(['ltr', 'rtl', 'auto', 'mixed']);
export type WritingDirection = z.infer<typeof WritingDirectionSchema>;

/**
 * Canonical layout constraint contract for heuristic/offline planning (FW-4.1.1 / FW-4.1.2).
 * Enforces `nativeLayoutVerified: false` on heuristic plans so offline constraints can never
 * masquerade as native Adobe InDesign verification.
 */
export const LayoutConstraintContractSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  planId: z.string().min(1),
  projectId: z.string().min(1),
  expectedPlanVersion: z.number().int().min(1),
  targetPageBudget: z.number().int().min(1),
  writingDirection: WritingDirectionSchema.default('ltr'),
  typographyLocale: z.string().min(2).default('tr-TR'),
  evidenceClassification: OfflinePageFitEvidenceClassificationSchema.default('heuristic-unmeasured'),
  nativeLayoutVerified: z.literal(false),
  sourceDocumentFingerprints: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/i)).default({}),
  sectionConstraints: z.array(IssueSectionConstraintSchema).default([]),
  lockedArticles: z.array(LockedArticleConstraintSchema).default([]),
  notes: z.array(z.string()).default([]),
});

export type LayoutConstraintContract = z.infer<typeof LayoutConstraintContractSchema>;

function stableCanonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableCanonicalValue);
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => a.localeCompare(b, 'en'));
    const sorted: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      sorted[key] = stableCanonicalValue(entryValue);
    }
    return sorted;
  }
  return value;
}

/**
 * Produce a deterministic canonical JSON representation of a layout constraint contract
 * after Zod validation (rejects `nativeLayoutVerified: true` and invalid schemas).
 */
export function canonicalizeLayoutConstraintContract(contract: LayoutConstraintContract): string {
  const parsed = LayoutConstraintContractSchema.parse(contract);
  const normalized: LayoutConstraintContract = {
    ...parsed,
    sectionConstraints: [...parsed.sectionConstraints].sort((a, b) =>
      a.sectionId.localeCompare(b.sectionId, 'en')
    ),
    lockedArticles: [...parsed.lockedArticles].sort((a, b) =>
      a.articleId.localeCompare(b.articleId, 'en')
    ),
    notes: [...parsed.notes],
  };
  return JSON.stringify(stableCanonicalValue(normalized));
}

/**
 * Compute a deterministic SHA-256 hex digest of a validated layout constraint contract.
 */
export function computeLayoutConstraintHash(
  contract: LayoutConstraintContract,
  options?: { sha256Hex?: Sha256HexProvider }
): string {
  const canonical = canonicalizeLayoutConstraintContract(contract);
  const hashFn = options?.sha256Hex ?? sha256Hex;
  return hashFn(canonical);
}

/**
 * Verify that a layout constraint contract matches its expected SHA-256 hash and remains
 * honestly marked as non-native (`nativeLayoutVerified: false`).
 */
export function verifyLayoutConstraintContractIntegrity(
  contract: LayoutConstraintContract,
  expectedSha256: string,
  options?: { sha256Hex?: Sha256HexProvider }
): { valid: true; canonicalSha256: string } {
  const actual = computeLayoutConstraintHash(contract, options);
  const expected = expectedSha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(
      `GECERSIZ_KISIT_OZETI: Beklenen SHA-256 özeti geçersiz (${expectedSha256}).`
    );
  }
  if (actual !== expected) {
    throw new Error(
      `KISIT_SOZLESMESI_BUTUNLUK_HATASI: Kanonik mizanpaj kısıt özeti uyuşmuyor (beklenen: ${expected}, hesaplanan: ${actual}).`
    );
  }
  return { valid: true, canonicalSha256: actual };
}
