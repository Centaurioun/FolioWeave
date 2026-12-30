import type {
  IssuePlanArticleItem,
  IssueSectionConstraint,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

function hasInvertedPageBudget(section: IssueSectionConstraint): boolean {
  if (section.minPageBudget === undefined) return false;
  if (section.maxPageBudget === undefined) return false;
  return section.minPageBudget > section.maxPageBudget;
}

function isFixedPageCountOutOfRange(section: IssueSectionConstraint): boolean {
  const fixed = section.fixedPageCount;
  if (fixed === undefined) return false;
  if (section.minPageBudget !== undefined && fixed < section.minPageBudget) return true;
  return section.maxPageBudget !== undefined && fixed > section.maxPageBudget;
}

function hasStartPageParityMismatch(section: IssueSectionConstraint): boolean {
  if (section.lockedStartPage === undefined) return false;
  if (!section.startPageParity || section.startPageParity === 'any') return false;
  const isRecto = section.lockedStartPage % 2 === 1;
  return (section.startPageParity === 'recto') !== isRecto;
}

function hasStartOrderConflict(
  previous: IssueSectionConstraint,
  current: IssueSectionConstraint,
): boolean {
  if (previous.lockedStartPage === undefined) return false;
  if (current.lockedStartPage === undefined) return false;
  return current.lockedStartPage < previous.lockedStartPage + (previous.fixedPageCount ?? 1);
}

function collectSectionIdentityErrors(
  section: IssueSectionConstraint,
  ids: Set<string>,
  orders: Set<number>,
  errors: string[],
): void {
  if (ids.has(section.sectionId)) {
    errors.push(`Bölüm kimliği tekrar ediyor: ${section.sectionId}`);
  }
  ids.add(section.sectionId);
  if (section.orderIndex === undefined) return;
  if (orders.has(section.orderIndex)) {
    errors.push(`${section.orderIndex}. bölüm sırası birden fazla kez kullanılmış.`);
  }
  orders.add(section.orderIndex);
}

function collectSectionBudgetAndStartErrors(
  section: IssueSectionConstraint,
  targetPageBudget: number,
  errors: string[],
): void {
  if (hasInvertedPageBudget(section)) {
    errors.push(`${section.sectionLabel}: en düşük sayfa bütçesi en yüksek bütçeyi aşamaz.`);
  }
  if (isFixedPageCountOutOfRange(section)) {
    errors.push(`${section.sectionLabel}: sabit sayfa sayısı en düşük/en yüksek bütçe aralığıyla çelişiyor.`);
  }
  if (section.lockedStartPage !== undefined && section.lockedStartPage > targetPageBudget) {
    errors.push(`${section.sectionLabel}: sabit başlangıç sayfası sayı bütçesinin dışında.`);
  }
  if (hasStartPageParityMismatch(section)) {
    errors.push(`${section.sectionLabel}: sabit başlangıç sayfası recto/verso şartıyla çelişiyor.`);
  }
}

function collectSectionOrderErrors(
  sectionConstraints: readonly IssueSectionConstraint[],
  errors: string[],
): void {
  const ordered = sectionConstraints
    .map((section, index) => ({ section, order: section.orderIndex ?? index }))
    .sort((a, b) => a.order - b.order);
  for (let index = 1; index < ordered.length; index++) {
    const current = ordered[index].section;
    if (hasStartOrderConflict(ordered[index - 1].section, current)) {
      errors.push(`${current.sectionLabel}: sabit başlangıç sayfası bölüm sırasıyla çelişiyor.`);
    }
  }
}

function collectItemSectionErrors(
  item: IssuePlanArticleItem,
  ids: ReadonlySet<string>,
  constrainedLabels: ReadonlySet<string>,
  errors: string[],
): void {
  if (item.sectionId && !ids.has(item.sectionId)) {
    errors.push(`${item.articleId}: bilinmeyen bölüm kimliği ${item.sectionId}.`);
  }
  if (!item.sectionId && constrainedLabels.has(item.sectionLabel)) {
    errors.push(`${item.articleId}: kısıtlı bölüm etiketinde kalıcı bölüm kimliği seçilmelidir.`);
  }
}

function collectEmptySectionErrors(
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[],
  errors: string[],
): void {
  const assignedSectionIds = new Set(items.map((item) => item.sectionId).filter(Boolean));
  for (const section of sectionConstraints) {
    if (!assignedSectionIds.has(section.sectionId)) {
      errors.push(`${section.sectionLabel}: kısıtlı bölümün en az bir üyesi olmalıdır; bölüm kimliği ve kısıtlar korunur.`);
    }
  }
}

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
    collectSectionIdentityErrors(section, ids, orders, errors);
    collectSectionBudgetAndStartErrors(section, targetPageBudget, errors);
    minimumCommittedPages += section.fixedPageCount ?? section.minPageBudget ?? 0;
  }
  if (minimumCommittedPages > targetPageBudget) {
    errors.push('Bölümlerin sabit/en düşük bütçeleri sayı için ayrılan toplam sayfa bütçesini aşıyor.');
  }
  collectSectionOrderErrors(sectionConstraints, errors);
  const constrainedLabels = new Set(sectionConstraints.map((section) => section.sectionLabel));
  for (const item of items) {
    collectItemSectionErrors(item, ids, constrainedLabels, errors);
  }
  collectEmptySectionErrors(sectionConstraints, items, errors);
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
