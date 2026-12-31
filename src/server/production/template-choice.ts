type Candidate = { storyId: string; score: number; confidence: number };
type Row<T extends Candidate> = {
  position: number;
  protectedItem: boolean;
  roleReview: boolean;
  options: T[];
};

const CHOICE_REASON_EXPLANATION: Readonly<Record<string, string>> = {
  preserved: 'Korunmuş veya önceden atanmış makale; otomatik eşleştirme değiştirilmedi.',
  'role-review': 'İçerik rolü inceleme bekliyor; otomatik hikaye ataması bekletildi.',
  'no-eligible-story': 'Güven eşiği (>= 0.5) üzerinde uygun aktif/görünür öykü bulunamadı.',
  'equal-score': 'Birden fazla öykü eşit en yüksek skoru aldı; editör seçimi gerekiyor.',
  'story-conflict': 'Aynı öykü birden fazla makale için en iyi aday oldu; çakışma editör kararına bırakıldı.',
  unique: 'Tekil, çakışmasız aktif/görünür öykü adayı deterministik olarak eşleştirildi.',
};

/** Decide simultaneously. Article order must not decide who gets a contested Story. */
export function resolveTemplateChoices<T extends Candidate>(rows: Row<T>[]) {
  const claims = new Map<string, Set<number>>();
  const ranked = rows.map(({ options, ...item }) => {
    const eligible = options.filter((o) => o.confidence >= 0.5 && Number.isFinite(o.score));
    const best = eligible.reduce((score, o) => Math.max(score, o.score), -Infinity);
    const leaders = eligible.filter((o) => o.score === best);
    if (!item.protectedItem && !item.roleReview) {
      for (const option of leaders) {
        const positions = claims.get(option.storyId) ?? new Set<number>();
        positions.add(item.position);
        claims.set(option.storyId, positions);
      }
    }
    return { item, leaders };
  });
  return ranked.map(({ item, leaders }) => {
    const first = leaders[0];
    const reason = item.protectedItem
      ? 'preserved'
      : item.roleReview
        ? 'role-review'
        : !first
          ? 'no-eligible-story'
          : leaders.length > 1
            ? 'equal-score'
            : claims.get(first.storyId)?.size !== 1
              ? 'story-conflict'
              : 'unique';
    return {
      ...item,
      reason,
      explanation: CHOICE_REASON_EXPLANATION[reason] ?? reason,
      match: reason === 'unique' ? first : null,
      alternativeCount: leaders.length,
      alternatives: leaders.slice(0, 3),
    };
  });
}
