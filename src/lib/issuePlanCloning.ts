import {
  IssueSectionConstraintSchema,
  type IssuePlanArticleItem,
  type IssueSectionConstraint,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

export interface CreateIssuePlanRequestPayload {
  projectId: string;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  articles: IssuePlanArticleItem[];
  sectionConstraints?: IssueSectionConstraint[];
}

export interface SanitizedSectionConstraintsResult {
  constraints: IssueSectionConstraint[];
  errors: string[];
  warnings: string[];
}

/**
 * Projects each section constraint onto the strict IssueSectionConstraintSchema shape
 * (omitting undefined or extra properties) and validates budget, parity, and ordering rules
 * before submitting to POST /api/issue-plans.
 */
export function sanitizeClonedSectionConstraints(
  sourceConstraints: readonly IssueSectionConstraint[] | undefined,
  targetPageBudget: number
): SanitizedSectionConstraintsResult {
  if (!sourceConstraints || sourceConstraints.length === 0) {
    return { constraints: [], errors: [], warnings: [] };
  }

  const sanitized: IssueSectionConstraint[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const seenIds = new Set<string>();
  const seenOrders = new Set<number>();
  let minimumCommittedPages = 0;

  for (let index = 0; index < sourceConstraints.length; index++) {
    const raw = sourceConstraints[index];
    const sectionId = typeof raw.sectionId === 'string' ? raw.sectionId.trim().normalize('NFC') : '';
    const sectionLabel = typeof raw.sectionLabel === 'string' ? raw.sectionLabel.trim().normalize('NFC') : '';

    if (!sectionId || !sectionLabel) {
      errors.push(`${index + 1}. bölümde geçerli kimlik (sectionId) ve etiket (sectionLabel) zorunludur.`);
      continue;
    }

    const candidate: IssueSectionConstraint = {
      sectionId,
      sectionLabel,
      ...(raw.sectionRole !== undefined ? { sectionRole: raw.sectionRole } : {}),
      ...(raw.orderIndex !== undefined ? { orderIndex: raw.orderIndex } : {}),
      ...(raw.locked !== undefined ? { locked: raw.locked } : {}),
      ...(raw.lockedStartPage !== undefined ? { lockedStartPage: raw.lockedStartPage } : {}),
      ...(raw.startPageParity !== undefined ? { startPageParity: raw.startPageParity } : {}),
      ...(raw.fixedPageCount !== undefined ? { fixedPageCount: raw.fixedPageCount } : {}),
      ...(raw.minPageBudget !== undefined ? { minPageBudget: raw.minPageBudget } : {}),
      ...(raw.maxPageBudget !== undefined ? { maxPageBudget: raw.maxPageBudget } : {}),
    };

    const parsed = IssueSectionConstraintSchema.strict().safeParse(candidate);
    if (!parsed.success) {
      errors.push(`${sectionLabel}: bölüm kısıtı şema doğrulamasından geçemedi.`);
      continue;
    }

    const section = parsed.data;
    if (seenIds.has(section.sectionId)) {
      errors.push(`Bölüm kimliği tekrar ediyor: ${section.sectionId}`);
    }
    seenIds.add(section.sectionId);

    if (section.orderIndex !== undefined) {
      if (seenOrders.has(section.orderIndex)) {
        errors.push(`${section.orderIndex}. bölüm sırası birden fazla kez kullanılmış.`);
      }
      seenOrders.add(section.orderIndex);
    }

    if (
      section.minPageBudget !== undefined &&
      section.maxPageBudget !== undefined &&
      section.minPageBudget > section.maxPageBudget
    ) {
      errors.push(`${section.sectionLabel}: en düşük sayfa bütçesi en yüksek bütçeyi aşamaz.`);
    }

    if (
      section.fixedPageCount !== undefined &&
      ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) ||
        (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))
    ) {
      errors.push(`${section.sectionLabel}: sabit sayfa sayısı en düşük/en yüksek bütçe aralığıyla çelişiyor.`);
    }

    const minimum = section.fixedPageCount ?? section.minPageBudget ?? 0;
    minimumCommittedPages += minimum;
    if (minimum > targetPageBudget) {
      errors.push(`${section.sectionLabel}: sabit/en düşük bölüm bütçesi hedef sayı bütçesini (${targetPageBudget} s.) aşıyor.`);
    }

    if (section.lockedStartPage !== undefined) {
      if (section.lockedStartPage > targetPageBudget) {
        errors.push(`${section.sectionLabel}: sabit başlangıç sayfası (${section.lockedStartPage}) hedef sayı bütçesinin (${targetPageBudget} s.) dışında.`);
      }
      if (section.startPageParity && section.startPageParity !== 'any') {
        const isRecto = section.lockedStartPage % 2 === 1;
        if ((section.startPageParity === 'recto') !== isRecto) {
          errors.push(`${section.sectionLabel}: sabit başlangıç sayfası recto/verso şartıyla çelişiyor.`);
        }
      }
    }

    sanitized.push(section);
  }

  if (minimumCommittedPages > targetPageBudget) {
    errors.push(
      `Kopyalanan bölümlerin toplam en düşük/sabit bütçesi (${minimumCommittedPages} s.) hedef sayı bütçesini (${targetPageBudget} s.) aşıyor.`
    );
  }

  const ordered = sanitized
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

  if (sanitized.length > 0 && errors.length === 0) {
    warnings.push(
      `${sanitized.length} bölüm kısıtı makalesiz olarak kopyalanacak. Bir sonraki kayıttan önce her kısıtlı bölüme en az bir makale atamanız gerekir.`
    );
  }

  return {
    constraints: sanitized,
    errors: [...new Set(errors)],
    warnings,
  };
}

export type BuildCreateIssuePlanResult =
  | { ok: true; payload: CreateIssuePlanRequestPayload; warnings: string[] }
  | { ok: false; error: string };

export function buildCreateIssuePlanPayload(input: {
  projectId: string;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  cloneSourcePlan?: VersionedIssuePlan | null;
}): BuildCreateIssuePlanResult {
  const projectId = input.projectId.trim();
  const issueTitle = input.issueTitle.trim().normalize('NFC');
  const issueNumber = input.issueNumber.trim().normalize('NFC');
  const targetPageBudget = Math.trunc(Number(input.targetPageBudget));

  if (!projectId) {
    return { ok: false, error: 'Geçerli bir yayın projesi seçilmeden sayı planı oluşturulamaz.' };
  }
  if (!issueTitle) {
    return { ok: false, error: 'Yeni sayı planı için sayı başlığı zorunludur.' };
  }
  if (!issueNumber) {
    return { ok: false, error: 'Yeni sayı planı için sayı numarası zorunludur.' };
  }
  if (!Number.isInteger(targetPageBudget) || targetPageBudget <= 0) {
    return { ok: false, error: 'Hedef sayfa bütçesi pozitif bir tam sayı olmalıdır.' };
  }

  if (!input.cloneSourcePlan) {
    return {
      ok: true,
      payload: {
        projectId,
        issueTitle,
        issueNumber,
        targetPageBudget,
        articles: [],
      },
      warnings: [],
    };
  }

  const sanitized = sanitizeClonedSectionConstraints(
    input.cloneSourcePlan.sectionConstraints,
    targetPageBudget
  );
  if (sanitized.errors.length > 0) {
    return {
      ok: false,
      error: sanitized.errors[0],
    };
  }

  return {
    ok: true,
    payload: {
      projectId,
      issueTitle,
      issueNumber,
      targetPageBudget,
      articles: [],
      ...(sanitized.constraints.length > 0 ? { sectionConstraints: sanitized.constraints } : {}),
    },
    warnings: sanitized.warnings,
  };
}

export function validateIssuePlanSectionsDraft(
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[],
  targetPageBudget: number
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
    if (section.fixedPageCount !== undefined && ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) || (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))) {
      errors.push(`${section.sectionLabel}: sabit sayfa sayısı en düşük/en yüksek bütçe aralığıyla çelişiyor.`);
    }
    minimumCommittedPages += section.fixedPageCount ?? section.minPageBudget ?? 0;
    if (section.lockedStartPage !== undefined && section.lockedStartPage > targetPageBudget) {
      errors.push(`${section.sectionLabel}: sabit başlangıç sayfası sayı bütçesinin dışında.`);
    }
    if (section.lockedStartPage !== undefined && section.startPageParity && section.startPageParity !== 'any') {
      const isRecto = section.lockedStartPage % 2 === 1;
      if ((section.startPageParity === 'recto') !== isRecto) errors.push(`${section.sectionLabel}: sabit başlangıç sayfası recto/verso şartıyla çelişiyor.`);
    }
  }
  if (minimumCommittedPages > targetPageBudget) errors.push('Bölümlerin sabit/en düşük bütçeleri sayı için ayrılan toplam sayfa bütçesini aşıyor.');
  const ordered = sectionConstraints.map((section, index) => ({ section, order: section.orderIndex ?? index })).sort((a, b) => a.order - b.order);
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1].section;
    const current = ordered[index].section;
    if (previous.lockedStartPage !== undefined && current.lockedStartPage !== undefined && current.lockedStartPage < previous.lockedStartPage + (previous.fixedPageCount ?? 1)) {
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
