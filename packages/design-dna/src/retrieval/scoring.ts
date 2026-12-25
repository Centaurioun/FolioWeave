import {
  type ArchetypeRetrievalRequest,
  type ProvenanceRichLayoutArchetype,
  type ScoredCandidateArchetype,
} from '../../../contracts/src/index.ts';

export function scoreCandidateArchetype(
  candidate: ProvenanceRichLayoutArchetype,
  request: ArchetypeRetrievalRequest,
  rank = 1
): ScoredCandidateArchetype {
  const manuscript = request.manuscriptMetrics;
  const targetBudget = request.editorialPreferences.targetPageBudget;
  const budgetPages = Array.isArray(targetBudget) ? targetBudget[0] : targetBudget;

  // 1. Role Score (weight: 0.30)
  let roleScore = 0.20;
  let roleRationale = 'Genel metin uyumu.';
  if (candidate.contentRole === request.editorialContentRole) {
    roleScore = 1.0;
    roleRationale = `Birebir rol eşleşmesi: "${candidate.contentRole}".`;
  } else if (
    (candidate.contentRole === 'essay' && request.editorialContentRole === 'column') ||
    (candidate.contentRole === 'column' && request.editorialContentRole === 'essay') ||
    (candidate.contentRole === 'essay' && request.editorialContentRole === 'dossier')
  ) {
    roleScore = 0.65;
    roleRationale = `Uyumlu rol ailesi (${request.editorialContentRole} <-> ${candidate.contentRole}).`;
  } else if (
    (candidate.contentRole === 'poetry' && request.editorialContentRole === 'interview') ||
    (candidate.contentRole === 'photo-essay' && request.editorialContentRole === 'poetry')
  ) {
    roleScore = 0.0;
    roleRationale = `Uyumsuz içerik tipi (${request.editorialContentRole} ile ${candidate.contentRole} bağdaşmıyor).`;
  }

  // 2. Word Count Fit (weight: 0.25)
  const optWords = candidate.softConstraints.optimalWords;
  const wordDiff = optWords == null ? 0 : manuscript.wordCount - optWords;
  const minWords = candidate.hardConstraints.minWords;
  const maxWords = candidate.hardConstraints.maxWords;
  const sigma = minWords == null || maxWords == null ? null : Math.max(50, (maxWords - minWords) / 3.0);
  const wordScore = sigma === null || optWords == null ? 0 : Number(Math.exp(-(wordDiff ** 2) / (2 * sigma ** 2)).toFixed(4));
  let wordRationale = optWords == null ? 'Kelime kapasitesi ölçülmedi; karşılaştırma yapılamıyor.' : `İdeal kelime kapasitesi (${optWords}) ile tam uyumlu.`;
  if (optWords != null && wordScore < 0.8) {
    wordRationale = `Kelime sayısı (${manuscript.wordCount}) optimum değerden (${optWords}) sapma gösteriyor.`;
  }

  // 3. Image Fit (weight: 0.20)
  const imageSlots = candidate.slots.filter(
    (s) => s.role === 'hero-image' || s.role === 'secondary-image' || s.role === 'thumbnail'
  ).length;
  let imageScore = 1.0;
  if (imageSlots !== manuscript.imageCount) {
    imageScore = Number(Math.max(0, 1.0 - 0.30 * Math.abs(manuscript.imageCount - imageSlots)).toFixed(4));
  }
  const imageRationale =
    imageSlots === manuscript.imageCount
      ? `Görsel slotları (${imageSlots}) sağlanan görsellerle (${manuscript.imageCount}) birebir eşleşiyor.`
      : `Mevcut ${imageSlots} görsel slotu, makaledeki ${manuscript.imageCount} görsel ile kısmen uyumlu.`;

  // 4. Structural Fit (weight: 0.15)
  let structChecks = 0;
  let totalStructChecks = 0;

  if (manuscript.hasSubtitle) {
    totalStructChecks++;
    if (candidate.slots.some((s) => s.role === 'subtitle')) structChecks++;
  }
  if (manuscript.hasByline) {
    totalStructChecks++;
    if (candidate.slots.some((s) => s.role === 'byline')) structChecks++;
  }
  if (manuscript.pullquoteCount > 0) {
    totalStructChecks++;
    if (candidate.slots.some((s) => s.role === 'pullquote')) structChecks++;
  }
  if (manuscript.footnoteCount > 0) {
    totalStructChecks++;
    if (candidate.slots.some((s) => s.role === 'footnote-zone')) structChecks++;
  }

  const structScore = totalStructChecks > 0 ? Number((structChecks / totalStructChecks).toFixed(4)) : 1.0;
  const structRationale =
    structScore >= 0.9
      ? 'Tüm yapısal öğeler (başlık, spot, imza, dipnot) arketip slotlarıyla tam karşılanıyor.'
      : 'Bazı yapısal öğeler için arketipte özel slot bulunmuyor.';

  // 5. Page Budget Fit (weight: 0.10)
  let budgetScore = 1.0;
  const pageDiff = Math.abs(candidate.pageCount - budgetPages);
  if (pageDiff > 0) {
    budgetScore = Number(Math.max(0, 1.0 - 0.5 * pageDiff).toFixed(4));
  }
  const budgetRationale =
    pageDiff === 0
      ? `Hedeflenen ${budgetPages} sayfa bütçesi ile tam örtüşüyor.`
      : `Hedef ${budgetPages} sayfa iken arketip ${candidate.pageCount} sayfa yayılımı öngörüyor.`;

  // Composite Score
  const overallScore = Number(
    (
      0.30 * roleScore +
      0.25 * wordScore +
      0.20 * imageScore +
      0.15 * structScore +
      0.10 * budgetScore
    ).toFixed(4)
  );

  const suggestedAdjustments: string[] = [];
  if (optWords != null && wordDiff > 150) {
    suggestedAdjustments.push(`Yazı uzunluğu ${wordDiff} kelime fazlalık içeriyor; gövde puntosunu 0.5pt küçültme veya metin kısaltma önerilir.`);
  } else if (optWords != null && wordDiff < -150) {
    suggestedAdjustments.push(`Yazı ${Math.abs(wordDiff)} kelime eksik; görsel büyütme veya spot ekleme önerilir.`);
  }
  if (manuscript.imageCount > imageSlots) {
    suggestedAdjustments.push(`${manuscript.imageCount - imageSlots} adet görsel için ek yan sütun çerçevesi açılması gerekir.`);
  }

  return {
    rank,
    archetypeId: candidate.archetypeId,
    label: candidate.label,
    overallScore,
    confidence: Number(
      Math.min(1.0, overallScore * (candidate.provenance.measurementConfidence ?? 0)).toFixed(4)
    ),
    factorBreakdown: {
      roleFit: { score: roleScore, weight: 0.30, rationale: roleRationale },
      wordCountFit: {
        score: wordScore,
        weight: 0.25,
        optimalWords: optWords ?? null,
        manuscriptWords: manuscript.wordCount,
        rationale: wordRationale,
      },
      imageFit: {
        score: imageScore,
        weight: 0.20,
        slotsAvailable: imageSlots,
        imagesProvided: manuscript.imageCount,
        rationale: imageRationale,
      },
      structuralFit: { score: structScore, weight: 0.15, rationale: structRationale },
      pageBudgetFit: {
        score: budgetScore,
        weight: 0.10,
        archetypePages: candidate.pageCount,
        budgetPages,
        rationale: budgetRationale,
      },
    },
    provenance: candidate.provenance,
    suggestedAdjustments,
  };
}
