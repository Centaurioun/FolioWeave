import {
  type ArchetypeRetrievalRequest,
  type ProvenanceRichLayoutArchetype,
  type NoMatchDiagnosticReason,
} from '../../../contracts/src/index.ts';

export interface HardFilterEvaluation {
  passed: boolean;
  reason?: NoMatchDiagnosticReason;
}

export function evaluateHardConstraints(
  candidate: ProvenanceRichLayoutArchetype,
  request: ArchetypeRetrievalRequest
): HardFilterEvaluation {
  if (candidate.provenance.measurementConfidence === null || candidate.status !== 'approved' || candidate.provenance.reviewLifecycleStatus !== 'approved') {
    return { passed: false, reason: { code: 'HARD_CONSTRAINT_VIOLATION', message: 'Arketip ölçümleri onaylı ve doğrulanmış değil; yalnızca inceleme adayı olarak tutuldu.', candidateArchetypeId: candidate.archetypeId, disqualificationDetail: 'unverified measurement provenance' } };
  }
  // 1. Era Match
  if (candidate.designEraId !== request.targetDesignEraId) {
    return {
      passed: false,
      reason: {
        code: 'HARD_CONSTRAINT_VIOLATION',
        message: `Dönem uyuşmazlığı: Arketip "${candidate.designEraId}" dönemine ait, talep edilen dönem "${request.targetDesignEraId}".`,
        candidateArchetypeId: candidate.archetypeId,
        disqualificationDetail: `cross_era: ${candidate.designEraId} !== ${request.targetDesignEraId}`,
      },
    };
  }

  // 2. Page Budget Match
  const targetBudget = request.editorialPreferences.targetPageBudget;
  const allowFlex = request.editorialPreferences.allowPageBudgetFlexibility;
  if (!allowFlex) {
    const minPages = Array.isArray(targetBudget) ? targetBudget[0] : targetBudget;
    const maxPages = Array.isArray(targetBudget) ? targetBudget[1] : targetBudget;
    if (candidate.pageCount < minPages || candidate.pageCount > maxPages) {
      return {
        passed: false,
        reason: {
          code: 'PAGE_BUDGET_MISMATCH',
          message: `Sayfa bütçesi uyuşmazlığı: Talep [${minPages}-${maxPages}] sayfa, arketip ${candidate.pageCount} sayfa.`,
          candidateArchetypeId: candidate.archetypeId,
          disqualificationDetail: `pageCount: ${candidate.pageCount} not in [${minPages}, ${maxPages}]`,
        },
      };
    }
  }

  // 3. Table Support
  if (request.manuscriptMetrics.tableCount > 0 && candidate.hardConstraints.supportsTables === false) {
    return {
      passed: false,
      reason: {
        code: 'TABLES_UNSUPPORTED_IN_ERA',
        message: `Tablo desteklenmiyor: Makalede ${request.manuscriptMetrics.tableCount} tablo var, arketip tablo alanı barındırmıyor.`,
        candidateArchetypeId: candidate.archetypeId,
        disqualificationDetail: `tableCount: ${request.manuscriptMetrics.tableCount} > 0`,
      },
    };
  }

  // 4. Footnote Support
  if (request.manuscriptMetrics.footnoteCount > 0 && candidate.hardConstraints.supportsFootnotes === false) {
    return {
      passed: false,
      reason: {
        code: 'FOOTNOTES_UNSUPPORTED_IN_ERA',
        message: `Yoğun dipnot desteklenmiyor: Makalede ${request.manuscriptMetrics.footnoteCount} dipnot var, arketip dipnot alanı barındırmıyor.`,
        candidateArchetypeId: candidate.archetypeId,
        disqualificationDetail: `footnoteCount: ${request.manuscriptMetrics.footnoteCount} > 8`,
      },
    };
  }

  // 5. Word Overset Threshold (> 125% of maxWords)
  const words = request.manuscriptMetrics.wordCount;
  if (candidate.hardConstraints.maxWords == null || candidate.hardConstraints.minWords == null || candidate.softConstraints.optimalWords == null) {
    return { passed: false, reason: { code: 'HARD_CONSTRAINT_VIOLATION', message: 'Kelime kapasitesi kaynağa dayalı olarak ölçülmedi; planlama eşleşmesi yapılmadı.', candidateArchetypeId: candidate.archetypeId, disqualificationDetail: 'word capacity unknown' } };
  }
  if (request.manuscriptMetrics.tableCount > 0 && candidate.hardConstraints.supportsTables == null) {
    return { passed: false, reason: { code: 'HARD_CONSTRAINT_VIOLATION', message: 'Tablo desteği doğrulanmadı; eşleşme yapılmadı.', candidateArchetypeId: candidate.archetypeId, disqualificationDetail: 'table support unknown' } };
  }
  if (request.manuscriptMetrics.footnoteCount > 0 && candidate.hardConstraints.supportsFootnotes == null) {
    return { passed: false, reason: { code: 'HARD_CONSTRAINT_VIOLATION', message: 'Dipnot desteği doğrulanmadı; eşleşme yapılmadı.', candidateArchetypeId: candidate.archetypeId, disqualificationDetail: 'footnote support unknown' } };
  }
  if (words > candidate.hardConstraints.maxWords * 1.25) {
    return {
      passed: false,
      reason: {
        code: 'WORD_OVERSET_EXCESSIVE',
        message: `Aşırı taşma (overset): Makale ${words} kelime, arketip azami kapasitesi ${candidate.hardConstraints.maxWords} kelime (üst sınır: ${Math.round(candidate.hardConstraints.maxWords * 1.25)}).`,
        candidateArchetypeId: candidate.archetypeId,
        disqualificationDetail: `wordCount: ${words} > ${Math.round(candidate.hardConstraints.maxWords * 1.25)}`,
      },
    };
  }

  // 6. Word Underset Threshold (< 50% of minWords)
  if (words < candidate.hardConstraints.minWords * 0.5) {
    return {
      passed: false,
      reason: {
        code: 'WORD_UNDERSET_EXCESSIVE',
        message: `Yetersiz hacim (underset): Makale ${words} kelime, arketip asgari kapasitesi ${candidate.hardConstraints.minWords} kelime (alt sınır: ${Math.round(candidate.hardConstraints.minWords * 0.5)}).`,
        candidateArchetypeId: candidate.archetypeId,
        disqualificationDetail: `wordCount: ${words} < ${Math.round(candidate.hardConstraints.minWords * 0.5)}`,
      },
    };
  }

  // 7. Image Slot Deficit
  const images = request.manuscriptMetrics.imageCount;
  if (images > candidate.hardConstraints.maxImages + 1) {
    return {
      passed: false,
      reason: {
        code: 'IMAGE_SLOT_DEFICIT',
        message: `Görsel alanı yetersiz: Makalede ${images} görsel var, arketip azami ${candidate.hardConstraints.maxImages} görsel kabul edebiliyor.`,
        candidateArchetypeId: candidate.archetypeId,
        disqualificationDetail: `imageCount: ${images} > ${candidate.hardConstraints.maxImages + 1}`,
      },
    };
  }

  return { passed: true };
}
