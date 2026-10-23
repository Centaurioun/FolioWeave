import {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  LayoutArchetype,
  PageRangeEstimate,
  SCHEMA_VERSION,
  StructuredArticle,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../contracts/src/index.ts';

export const UNASSIGNED_ARCHETYPE_ID = 'unassigned-archetype' as const;

export interface IssuePlanValidationContext {
  knownArticleIds: ReadonlySet<string>;
  knownArchetypeIds: ReadonlySet<string>;
  inspectedIdmlByFileId: ReadonlyMap<string, IdmlInspectionReport>;
}

export function estimateHeuristicPageRange(
  article: StructuredArticle,
  archetype?: LayoutArchetype
): PageRangeEstimate {
  const words = article.lossAccounting.totalWordsExtracted;
  const imageCount = article.images.length + article.lossAccounting.embeddedMediaCount;
  const tableCount = article.lossAccounting.tablesDetected;

  // Approximate editorial density: ~320-450 words per magazine page, plus opener/image overhead
  const baseMin = Math.max(1, Math.ceil(words / 460) + (imageCount > 0 ? 1 : 0));
  const baseMax = Math.max(
    baseMin + 1,
    Math.ceil(words / 290) + Math.ceil(imageCount * 0.6) + tableCount + 1
  );

  const roleNote =
    archetype?.contentRole === 'poetry'
      ? 'Şiir/kısa metin geniş boşluklu tek sütun sezgisel tahmini'
      : archetype?.contentRole === 'interview'
      ? 'Söyleşi açılış görseli ve soru-cevap akışı sezgisel tahmini'
      : 'Kelime sayısı, görsel ve tablo yoğunluğuna dayalı sezgisel (ölçülmemiş) tahmin';

  return {
    min: baseMin,
    max: baseMax,
    source: 'heuristic-unmeasured',
    rationale: `${words} kelime, ${imageCount} görsel, ${tableCount} tablo (${roleNote}). Gerçek sayfa sığdırma ölçümü yerel InDesign dizgi motoru gerektirir.`,
  };
}

export function validateIssuePlanProposal(
  plan: VersionedIssuePlan,
  context: IssuePlanValidationContext
): { valid: true; warnings: string[] } {
  // 1. Validate schema
  const parsed = VersionedIssuePlanSchema.parse(plan);
  const warnings: string[] = [];

  // 2. Check duplicate positions or duplicate articleIds
  const seenArticles = new Set<string>();
  const seenPositions = new Set<number>();

  for (const item of parsed.articles) {
    if (!context.knownArticleIds.has(item.articleId)) {
      throw new Error(
        `BILINMEYEN_MAKALE_REFERANSI: Sayı planındaki "${item.articleId}" kimlikli makale projede bulunamadı.`
      );
    }
    if (seenArticles.has(item.articleId)) {
      throw new Error(`TEKRARLANAN_MAKALE: "${item.articleId}" sayı planına birden fazla kez eklenmiş.`);
    }
    seenArticles.add(item.articleId);

    if (seenPositions.has(item.position)) {
      throw new Error(`TEKRARLANAN_SIRA_NO: Sayı planında ${item.position}. sıra birden fazla öğeye atanmış.`);
    }
    seenPositions.add(item.position);

    for (const archId of item.archetypeCandidates) {
      if (archId === UNASSIGNED_ARCHETYPE_ID) {
        warnings.push(
          `Sıra #${item.position} (${item.articleId}): Henüz onaylanmış bir mizanpaj arketipi atanmadı (${UNASSIGNED_ARCHETYPE_ID}).`
        );
        continue;
      }
      if (!context.knownArchetypeIds.has(archId)) {
        throw new Error(
          `BILINMEYEN_ARKETIP_ADAYI: "${item.articleId}" makalesi için belirtilen "${archId}" mizanpaj arketipi kayıtlı değil.`
        );
      }
    }

    if (item.estimatedPages.min > item.estimatedPages.max) {
      throw new Error(
        `GECERSIZ_SAYFA_ARALIGI: "${item.articleId}" için minimum sayfa (${item.estimatedPages.min}) maksimum sayfadan (${item.estimatedPages.max}) büyük olamaz.`
      );
    }

    // 3. Check optional IDML Story binding
    if (item.targetIssueFileId && item.targetStoryId) {
      const report = context.inspectedIdmlByFileId.get(item.targetIssueFileId);
      if (!report) {
        throw new Error(
          `BILINMEYEN_HEDEF_IDML: "${item.targetIssueFileId}" kimlikli IDML denetim raporu bulunamadı.`
        );
      }
      const story = report.stories.find((s) => s.storyId === item.targetStoryId);
      if (!story) {
        throw new Error(
          `BILINMEYEN_HEDEF_OYKU: "${item.targetStoryId}" öyküsü "${report.fileName}" arşivinde mevcut değil.`
        );
      }
      if (story.storyContext === 'master-spread-only') {
        throw new Error(
          `MASTER_SPREAD_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde yalnızca kalıp sayfada (MasterSpread) yer alıyor; belge makalesi bağlanamaz.`
        );
      }
      if (!story.isActive) {
        throw new Error(
          `YETIM_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde hiçbir görünür TextFrame tarafından referans alınmıyor (yetim öykü).`
        );
      }
      if (story.editSafety === 'unsupported-read-only') {
        throw new Error(
          `DESTEKLENMEYEN_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde desteklenmeyen yapı (${story.unsupportedConstructs.join(', ') || 'bozuk zincir'}) içerdiği için güvenli düzenlenebilir değil.`
        );
      }
    }

    if (item.reviewRequired) {
      warnings.push(
        `Sıra #${item.position} (${item.articleId}): Tasarımcı/editör incelemesi bekliyor.`
      );
    }
  }

  const totalMin = parsed.articles.reduce((s, a) => s + a.estimatedPages.min, 0);
  const totalMax = parsed.articles.reduce((s, a) => s + a.estimatedPages.max, 0);
  if (totalMin > parsed.targetPageBudget) {
    warnings.push(
      `Sezgisel en düşük sayfa toplamı (${totalMin} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşıyor.`
    );
  } else if (totalMax > parsed.targetPageBudget) {
    warnings.push(
      `Sezgisel üst sayfa sınırı (${totalMax} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşabilir.`
    );
  }

  return { valid: true, warnings };
}

export function applyIssuePlanUpdate(
  existing: VersionedIssuePlan,
  expectedVersion: number,
  patch: {
    issueTitle?: string;
    issueNumber?: string;
    targetPageBudget?: number;
    status?: VersionedIssuePlan['status'];
    articles?: IssuePlanArticleItem[];
  },
  context: IssuePlanValidationContext
): { plan: VersionedIssuePlan; warnings: string[] } {
  if (existing.version !== expectedVersion) {
    throw new Error(
      `SURUM_CAKISMASI (VERSION_CONFLICT): Plan sürümü değişmiş (beklenen: v${expectedVersion}, mevcut: v${existing.version}). Üzerine yazma engellendi.`
    );
  }

  const updated: VersionedIssuePlan = {
    ...existing,
    issueTitle: patch.issueTitle ?? existing.issueTitle,
    issueNumber: patch.issueNumber ?? existing.issueNumber,
    targetPageBudget: patch.targetPageBudget ?? existing.targetPageBudget,
    status: patch.status ?? existing.status,
    articles: patch.articles
      ? patch.articles.map((item, idx) => ({
          ...item,
          position: idx + 1,
        }))
      : existing.articles,
    version: existing.version + 1,
    updatedAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    nativeLayoutVerified: false,
  };

  const { warnings } = validateIssuePlanProposal(updated, context);
  return { plan: updated, warnings };
}
