import {
  ArchetypeRetrievalRequest,
  ProvenanceRichLayoutArchetype,
  ScoredCandidateArchetype,
} from '../../../contracts/src/index.ts';

type RoleFitBreakdown = ScoredCandidateArchetype['factorBreakdown']['roleFit'];
type WordCountFitBreakdown = ScoredCandidateArchetype['factorBreakdown']['wordCountFit'];
type ImageFitBreakdown = ScoredCandidateArchetype['factorBreakdown']['imageFit'];
type StructuralFitBreakdown = ScoredCandidateArchetype['factorBreakdown']['structuralFit'];
type PageBudgetFitBreakdown = ScoredCandidateArchetype['factorBreakdown']['pageBudgetFit'];

function hasCandidateSlot(
  candidate: ProvenanceRichLayoutArchetype,
  role: ProvenanceRichLayoutArchetype['slots'][number]['role']
): boolean {
  return candidate.slots.some((slot) => slot.role === role);
}

function isCompatibleRoleFamily(candidateRole: string, requestedRole: string): boolean {
  return (
    (candidateRole === 'essay' && requestedRole === 'column') ||
    (candidateRole === 'column' && requestedRole === 'essay') ||
    (candidateRole === 'essay' && requestedRole === 'dossier')
  );
}

function isIncompatibleRolePair(candidateRole: string, requestedRole: string): boolean {
  return (
    (candidateRole === 'poetry' && requestedRole === 'interview') ||
    (candidateRole === 'photo-essay' && requestedRole === 'poetry')
  );
}

function scoreRoleFit(candidateRole: string, requestedRole: string): RoleFitBreakdown {
  if (candidateRole === requestedRole) {
    return {
      score: 1.0,
      weight: 0.30,
      rationale: `Birebir rol eşleşmesi: "${candidateRole}".`,
    };
  }
  if (isCompatibleRoleFamily(candidateRole, requestedRole)) {
    return {
      score: 0.65,
      weight: 0.30,
      rationale: `Uyumlu rol ailesi (${requestedRole} <-> ${candidateRole}).`,
    };
  }
  if (isIncompatibleRolePair(candidateRole, requestedRole)) {
    return {
      score: 0.0,
      weight: 0.30,
      rationale: `Uyumsuz içerik tipi (${requestedRole} ile ${candidateRole} bağdaşmıyor).`,
    };
  }
  return {
    score: 0.20,
    weight: 0.30,
    rationale: 'Genel metin uyumu.',
  };
}

function scoreWordCountFit(
  candidate: ProvenanceRichLayoutArchetype,
  manuscript: ArchetypeRetrievalRequest['manuscriptMetrics']
): { breakdown: WordCountFitBreakdown; optWords: number | null | undefined; wordDiff: number } {
  const optWords = candidate.softConstraints.optimalWords;
  const wordDiff = optWords == null ? 0 : manuscript.wordCount - optWords;
  const minWords = candidate.hardConstraints.minWords;
  const maxWords = candidate.hardConstraints.maxWords;
  const sigma =
    minWords == null || maxWords == null ? null : Math.max(50, (maxWords - minWords) / 3.0);
  const score =
    sigma === null || optWords == null
      ? 0
      : Number(Math.exp(-(wordDiff ** 2) / (2 * sigma ** 2)).toFixed(4));

  let rationale =
    optWords == null
      ? 'Kelime kapasitesi ölçülmedi; karşılaştırma yapılamıyor.'
      : `İdeal kelime kapasitesi (${optWords}) ile tam uyumlu.`;
  if (optWords != null && score < 0.8) {
    rationale = `Kelime sayısı (${manuscript.wordCount}) optimum değerden (${optWords}) sapma gösteriyor.`;
  }

  return {
    optWords,
    wordDiff,
    breakdown: {
      score,
      weight: 0.25,
      optimalWords: optWords ?? null,
      manuscriptWords: manuscript.wordCount,
      rationale,
    },
  };
}

function scoreImageFit(
  candidate: ProvenanceRichLayoutArchetype,
  manuscript: ArchetypeRetrievalRequest['manuscriptMetrics']
): ImageFitBreakdown {
  const slotsAvailable = candidate.slots.filter(
    (s) => s.role === 'hero-image' || s.role === 'secondary-image' || s.role === 'thumbnail'
  ).length;
  const score =
    slotsAvailable === manuscript.imageCount
      ? 1.0
      : Number(Math.max(0, 1.0 - 0.30 * Math.abs(manuscript.imageCount - slotsAvailable)).toFixed(4));
  const rationale =
    slotsAvailable === manuscript.imageCount
      ? `Görsel slotları (${slotsAvailable}) sağlanan görsellerle (${manuscript.imageCount}) birebir eşleşiyor.`
      : `Mevcut ${slotsAvailable} görsel slotu, makaledeki ${manuscript.imageCount} görsel ile kısmen uyumlu.`;

  return {
    score,
    weight: 0.20,
    slotsAvailable,
    imagesProvided: manuscript.imageCount,
    rationale,
  };
}

function evaluateStructuralCheck(
  required: boolean,
  satisfied: boolean,
  unverified = false
): { passed: number; total: number } {
  if (!required) return { passed: 0, total: 0 };
  if (satisfied) return { passed: 1, total: 1 };
  if (unverified) return { passed: 0.5, total: 1 };
  return { passed: 0, total: 1 };
}

function buildStructuralRationale(unverifiedLabels: string[], structScore: number): string {
  if (unverifiedLabels.length > 0) {
    return `Arketipte ${unverifiedLabels.join(' ve ')} desteği doğrulanmamış (unverified); tasarımcı incelemesi gerekir.`;
  }
  if (structScore >= 0.9) {
    return 'Tüm yapısal öğeler (başlık, spot, imza, dipnot) arketip slotlarıyla tam karşılanıyor.';
  }
  return 'Bazı yapısal öğeler için arketipte özel slot bulunmuyor.';
}

function scoreStructuralFit(
  candidate: ProvenanceRichLayoutArchetype,
  manuscript: ArchetypeRetrievalRequest['manuscriptMetrics']
): {
  breakdown: StructuralFitBreakdown;
  tableSupportUnverified: boolean;
  footnoteSupportUnverified: boolean;
} {
  const tableSupportUnverified =
    manuscript.tableCount > 0 && candidate.hardConstraints.supportsTables == null;
  const footnoteSupportUnverified =
    manuscript.footnoteCount > 0 && candidate.hardConstraints.supportsFootnotes == null;

  const checks = [
    evaluateStructuralCheck(manuscript.hasSubtitle, hasCandidateSlot(candidate, 'subtitle')),
    evaluateStructuralCheck(manuscript.hasByline, hasCandidateSlot(candidate, 'byline')),
    evaluateStructuralCheck(manuscript.pullquoteCount > 0, hasCandidateSlot(candidate, 'pullquote')),
    evaluateStructuralCheck(
      manuscript.tableCount > 0,
      hasCandidateSlot(candidate, 'table-zone') || candidate.hardConstraints.supportsTables === true,
      tableSupportUnverified
    ),
    evaluateStructuralCheck(
      manuscript.footnoteCount > 0,
      hasCandidateSlot(candidate, 'footnote-zone'),
      footnoteSupportUnverified
    ),
  ];

  const totalStructChecks = checks.reduce((sum, item) => sum + item.total, 0);
  const structChecks = checks.reduce((sum, item) => sum + item.passed, 0);
  const score =
    totalStructChecks > 0 ? Number((structChecks / totalStructChecks).toFixed(4)) : 1.0;

  const unverifiedLabels: string[] = [];
  if (tableSupportUnverified) unverifiedLabels.push('tablo');
  if (footnoteSupportUnverified) unverifiedLabels.push('dipnot');

  return {
    tableSupportUnverified,
    footnoteSupportUnverified,
    breakdown: {
      score,
      weight: 0.15,
      rationale: buildStructuralRationale(unverifiedLabels, score),
    },
  };
}

function scorePageBudgetFit(archetypePages: number, budgetPages: number): PageBudgetFitBreakdown {
  const pageDiff = Math.abs(archetypePages - budgetPages);
  const score =
    pageDiff === 0 ? 1.0 : Number(Math.max(0, 1.0 - 0.5 * pageDiff).toFixed(4));
  const rationale =
    pageDiff === 0
      ? `Hedeflenen ${budgetPages} sayfa bütçesi ile tam örtüşüyor.`
      : `Hedef ${budgetPages} sayfa iken arketip ${archetypePages} sayfa yayılımı öngörüyor.`;

  return {
    score,
    weight: 0.10,
    archetypePages,
    budgetPages,
    rationale,
  };
}

function buildSuggestedAdjustments(params: {
  manuscript: ArchetypeRetrievalRequest['manuscriptMetrics'];
  optWords: number | null | undefined;
  wordDiff: number;
  imageSlots: number;
  tableSupportUnverified: boolean;
  footnoteSupportUnverified: boolean;
}): string[] {
  const { manuscript, optWords, wordDiff, imageSlots, tableSupportUnverified, footnoteSupportUnverified } = params;
  const adjustments: string[] = [];

  if (optWords != null && wordDiff > 150) {
    adjustments.push(
      `Yazı uzunluğu ${wordDiff} kelime fazlalık içeriyor; gövde puntosunu 0.5pt küçültme veya metin kısaltma önerilir.`
    );
  } else if (optWords != null && wordDiff < -150) {
    adjustments.push(`Yazı ${Math.abs(wordDiff)} kelime eksik; görsel büyütme veya spot ekleme önerilir.`);
  }
  if (manuscript.imageCount > imageSlots) {
    adjustments.push(
      `${manuscript.imageCount - imageSlots} adet görsel için ek yan sütun çerçevesi açılması gerekir.`
    );
  }
  if (tableSupportUnverified) {
    adjustments.push(
      `İnceleme uyarısı: Makalede ${manuscript.tableCount} tablo bulunuyor ancak arketipin tablo desteği doğrulanmamış (unverified); tablo yerleşimi tasarımcı tarafından doğrulanmalıdır.`
    );
  }
  if (footnoteSupportUnverified) {
    adjustments.push(
      `İnceleme uyarısı: Makalede ${manuscript.footnoteCount} dipnot bulunuyor ancak arketipin dipnot desteği doğrulanmamış (unverified); dipnot alanı tasarımcı tarafından doğrulanmalıdır.`
    );
  }

  return adjustments;
}

export function scoreCandidateArchetype(
  candidate: ProvenanceRichLayoutArchetype,
  request: ArchetypeRetrievalRequest,
  rank = 1
): ScoredCandidateArchetype {
  const manuscript = request.manuscriptMetrics;
  const targetBudget = request.editorialPreferences.targetPageBudget;
  const budgetPages = Array.isArray(targetBudget) ? targetBudget[0] : targetBudget;

  const roleFit = scoreRoleFit(candidate.contentRole, request.editorialContentRole);
  const { breakdown: wordCountFit, optWords, wordDiff } = scoreWordCountFit(candidate, manuscript);
  const imageFit = scoreImageFit(candidate, manuscript);
  const {
    breakdown: structuralFit,
    tableSupportUnverified,
    footnoteSupportUnverified,
  } = scoreStructuralFit(candidate, manuscript);
  const pageBudgetFit = scorePageBudgetFit(candidate.pageCount, budgetPages);

  const overallScore = Number(
    (
      roleFit.weight * roleFit.score +
      wordCountFit.weight * wordCountFit.score +
      imageFit.weight * imageFit.score +
      structuralFit.weight * structuralFit.score +
      pageBudgetFit.weight * pageBudgetFit.score
    ).toFixed(4)
  );

  const suggestedAdjustments = buildSuggestedAdjustments({
    manuscript,
    optWords,
    wordDiff,
    imageSlots: imageFit.slotsAvailable,
    tableSupportUnverified,
    footnoteSupportUnverified,
  });

  const unverifiedCapabilityPenalty =
    (tableSupportUnverified ? 0.85 : 1.0) * (footnoteSupportUnverified ? 0.85 : 1.0);

  return {
    rank,
    archetypeId: candidate.archetypeId,
    label: candidate.label,
    overallScore,
    confidence: Number(
      Math.min(
        1.0,
        overallScore * (candidate.provenance.measurementConfidence ?? 0) * unverifiedCapabilityPenalty
      ).toFixed(4)
    ),
    factorBreakdown: {
      roleFit,
      wordCountFit,
      imageFit,
      structuralFit,
      pageBudgetFit,
    },
    provenance: candidate.provenance,
    suggestedAdjustments,
  };
}
