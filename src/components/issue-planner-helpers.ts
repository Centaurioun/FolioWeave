import type {
  IssuePlanArticleItem,
  IssueSectionConstraint,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

export function validateIssueSectionConstraints(
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[],
  targetPageBudget: number,
): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const orders = new Set<number>();
  let minimumCommittedPages = 0;
  for (const section of sectionConstraints) {
    if (ids.has(section.sectionId)) errors.push(`Bölüm kimliği tekrar ediyor: ${section.sectionId}`);
    ids.add(section.sectionId);
    if (section.orderIndex !== undefined) {
      if (orders.has(section.orderIndex)) errors.push(`${section.orderIndex}. bölüm sırası birden fazla kez kullanılmış.`);
      orders.add(section.orderIndex);
    }
    if (section.minPageBudget !== undefined && section.maxPageBudget !== undefined && section.minPageBudget > section.maxPageBudget) {
      errors.push(`${section.sectionLabel}: en düşük sayfa bütçesi en yüksek bütçeyi aşamaz.`);
    }
    if (
      section.fixedPageCount !== undefined &&
      ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) ||
        (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))
    ) {
      errors.push(`${section.sectionLabel}: sabit sayfa sayısı en düşük/en yüksek bütçe aralığıyla çelişiyor.`);
    }
    minimumCommittedPages += section.fixedPageCount ?? section.minPageBudget ?? 0;
    if (section.lockedStartPage !== undefined && section.lockedStartPage > targetPageBudget) {
      errors.push(`${section.sectionLabel}: sabit başlangıç sayfası sayı bütçesinin dışında.`);
    }
    if (section.lockedStartPage !== undefined && section.startPageParity && section.startPageParity !== 'any') {
      const isRecto = section.lockedStartPage % 2 === 1;
      if ((section.startPageParity === 'recto') !== isRecto) {
        errors.push(`${section.sectionLabel}: sabit başlangıç sayfası recto/verso şartıyla çelişiyor.`);
      }
    }
  }
  if (minimumCommittedPages > targetPageBudget) {
    errors.push('Bölümlerin sabit/en düşük bütçeleri sayı için ayrılan toplam sayfa bütçesini aşıyor.');
  }
  const ordered = sectionConstraints
    .map((section, index) => ({ section, order: section.orderIndex ?? index }))
    .sort((a, b) => a.order - b.order);
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1].section;
    const current = ordered[index].section;
    if (
      previous.lockedStartPage !== undefined &&
      current.lockedStartPage !== undefined &&
      current.lockedStartPage < previous.lockedStartPage + (previous.fixedPageCount ?? 1)
    ) {
      errors.push(`${current.sectionLabel}: sabit başlangıç sayfası bölüm sırasıyla çelişiyor.`);
    }
  }
  for (const item of items) {
    if (item.sectionId && !ids.has(item.sectionId)) errors.push(`${item.articleId}: bilinmeyen bölüm kimliği ${item.sectionId}.`);
    if (!item.sectionId && sectionConstraints.some((section) => section.sectionLabel === item.sectionLabel)) {
      errors.push(`${item.articleId}: kısıtlı bölüm etiketinde kalıcı bölüm kimliği seçilmelidir.`);
    }
  }
  for (const section of sectionConstraints) {
    if (!items.some((item) => item.sectionId === section.sectionId)) {
      errors.push(`${section.sectionLabel}: kısıtlı bölümün en az bir üyesi olmalıdır; bölüm kimliği ve kısıtlar korunur.`);
    }
  }
  return [...new Set(errors)];
}

export function computeNextIssueNumber(plans: readonly VersionedIssuePlan[]): string {
  let maxNumber = 0;
  for (const plan of plans) {
    const parsed = Number.parseInt(plan.issueNumber, 10);
    if (Number.isInteger(parsed) && parsed > maxNumber) {
      maxNumber = parsed;
    }
  }
  return String(maxNumber + 1);
}
