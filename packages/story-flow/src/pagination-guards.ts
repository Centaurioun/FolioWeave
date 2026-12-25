import { VersionedIssuePlanSchema, type VersionedIssuePlan } from '../../contracts/src/issue-plan.ts';
import { validateStoryTarget, type EditOperation, type SemanticDocumentContext } from '../../contracts/src/native-authority.ts';

export interface SourceProseSnapshot {
  articleId: string;
  blockIds: readonly string[];
  wordCount: number;
}

export interface PaginationGuardResult {
  valid: true;
  planVersion: number;
  oversetDetected: boolean;
  totalEstimatedMinPages: number;
  totalEstimatedMaxPages: number;
  proseLossDetected: false;
  warnings: string[];
  nativeLayoutVerified: false;
}

/**
 * Deterministic pagination & overset guard for FW-4.2.1.
 * Enforces:
 * 1. `expectedVersion` optimistic concurrency lock.
 * 2. Zero silent prose loss (exact source block IDs, order, and word count preserved).
 * 3. Honest non-native classification (`nativeLayoutVerified: false`).
 * 4. Deterministic overset risk flagging against targetPageBudget.
 */
export function guardPaginationPlanProposal(options: {
  plan: VersionedIssuePlan;
  expectedVersion: number;
  sourceProse: readonly SourceProseSnapshot[];
  proposedProse: readonly SourceProseSnapshot[];
}): PaginationGuardResult {
  // 1. Validate schema & enforce nativeLayoutVerified: false
  const raw = options.plan as unknown as { nativeLayoutVerified?: unknown };
  if (raw.nativeLayoutVerified === true) {
    throw new Error(
      'FABRICATED_NATIVE_FIT_REJECTED: Sezgisel sayfalama planı nativeLayoutVerified=true olarak işaretlenemez.'
    );
  }
  const parsed = VersionedIssuePlanSchema.parse(options.plan);

  // 2. Optimistic concurrency lock
  if (parsed.version !== options.expectedVersion) {
    throw new Error(
      `SURUM_CAKISMASI (VERSION_CONFLICT): Plan sürümü uyuşmuyor (beklenen: v${options.expectedVersion}, mevcut: v${parsed.version}).`
    );
  }

  // 3. Zero silent prose loss (block order + exact block IDs + word count)
  const proposedByArticle = new Map(options.proposedProse.map((entry) => [entry.articleId, entry]));
  for (const source of options.sourceProse) {
    const proposed = proposedByArticle.get(source.articleId);
    if (!proposed) {
      throw new Error(
        `METIN_KAYBI_ENGELLENDI: "${source.articleId}" makalesinin kaynak metni önerilen planda eksik.`
      );
    }
    if (proposed.blockIds.length !== source.blockIds.length) {
      throw new Error(
        `METIN_KAYBI_ENGELLENDI: "${source.articleId}" blok sayısı değişti (kaynak: ${source.blockIds.length}, önerilen: ${proposed.blockIds.length}).`
      );
    }
    for (let i = 0; i < source.blockIds.length; i++) {
      if (proposed.blockIds[i] !== source.blockIds[i]) {
        throw new Error(
          `BLOK_SIRA_DEGISIKLIGI_ENGELLENDI: "${source.articleId}" blok sırası ${i} indeksinde bozuldu (beklenen: ${source.blockIds[i]}, gelen: ${proposed.blockIds[i]}).`
        );
      }
    }
    if (proposed.wordCount !== source.wordCount) {
      throw new Error(
        `KELIME_SAYISI_UYUSMAZLIGI: "${source.articleId}" kelime sayısı değişti (kaynak: ${source.wordCount}, önerilen: ${proposed.wordCount}).`
      );
    }
  }

  // 4. Deterministic overset evaluation against page budget
  const warnings: string[] = [];
  const totalEstimatedMinPages = parsed.articles.reduce(
    (sum, item) => sum + item.estimatedPages.min,
    0
  );
  const totalEstimatedMaxPages = parsed.articles.reduce(
    (sum, item) => sum + item.estimatedPages.max,
    0
  );
  const oversetDetected = totalEstimatedMinPages > parsed.targetPageBudget;

  if (oversetDetected) {
    warnings.push(
      `TASMA_RISKI: Sezgisel en düşük sayfa toplamı (${totalEstimatedMinPages} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşıyor.`
    );
  } else if (totalEstimatedMaxPages > parsed.targetPageBudget) {
    warnings.push(
      `OLASI_TASMA_RISKI: Sezgisel üst sayfa tahmini (${totalEstimatedMaxPages} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşabilir.`
    );
  }

  return {
    valid: true,
    planVersion: parsed.version,
    oversetDetected,
    totalEstimatedMinPages,
    totalEstimatedMaxPages,
    proseLossDetected: false,
    warnings,
    nativeLayoutVerified: false,
  };
}

/**
 * Deterministic active-Story (`Self="uc29"` orphan guard) binding check wrapping
 * `validateStoryTarget` from `packages/contracts`.
 */
export function guardActiveStoryBinding(
  op: EditOperation,
  document: SemanticDocumentContext
): {
  valid: true;
  storyId: string | undefined;
  preservationStatus: 'not-required' | 'pending' | 'verified';
  nativeLayoutVerified: false;
} {
  const result = validateStoryTarget(op, document);
  return {
    valid: true,
    storyId: op.target.storyId,
    preservationStatus: result.preservationStatus,
    nativeLayoutVerified: false,
  };
}
