import type {
  ArticleSummary,
  IdmlInspectionReport,
  IdmlInspectionReportSummary,
  IdmlStoryRecord,
  IdmlTextFrameRecord,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';

export type PendingReviewedTransition =
  | {
      kind: 'remove-section';
      sectionId: string;
      targetSectionId: string;
    }
  | {
      kind: 'reassign-membership';
      articleId: string;
      targetSectionId: string;
    };

export interface ChangedArticleMembership {
  articleId: string;
  title: string;
  fromSectionId: string | null;
  toSectionId: string | null;
}

export interface PendingTransitionSummary {
  nextSectionConstraints: IssueSectionConstraint[];
  nextArticles: IssuePlanArticleItem[];
  affectedSectionIds: string[];
  emptyRemainingSections: IssueSectionConstraint[];
  changedArticles: ChangedArticleMembership[];
}

export type OptionalSectionNumberField =
  | 'lockedStartPage'
  | 'fixedPageCount'
  | 'minPageBudget'
  | 'maxPageBudget';

export interface ResolvedStoryNavigation {
  report: IdmlInspectionReport | undefined;
  story: IdmlStoryRecord | undefined;
  confirmable: boolean;
  targetFrame: IdmlTextFrameRecord | undefined;
  targetSpreadId: string | undefined;
}

function isFixedPageCountOutOfRange(section: IssueSectionConstraint): boolean {
  if (section.fixedPageCount === undefined) return false;
  if (section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) {
    return true;
  }
  return section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget;
}

function hasStartPageParityMismatch(section: IssueSectionConstraint): boolean {
  if (section.lockedStartPage === undefined) return false;
  if (!section.startPageParity || section.startPageParity === 'any') return false;
  const isRecto = section.lockedStartPage % 2 === 1;
  return (section.startPageParity === 'recto') !== isRecto;
}

function validateSingleSectionConstraint(
  section: IssueSectionConstraint,
  targetPageBudget: number,
  ids: Set<string>,
  orders: Set<number>
): string[] {
  const errors: string[] = [];
  if (ids.has(section.sectionId)) {
    errors.push(`Bölüm kimliği tekrar ediyor: ${section.sectionId}`);
  }
  ids.add(section.sectionId);
  if (section.orderIndex !== undefined) {
    if (orders.has(section.orderIndex)) {
      errors.push(`${section.orderIndex}. bölüm sırası birden fazla kez kullanılmış.`);
    }
    orders.add(section.orderIndex);
  }
  if (
    section.minPageBudget !== undefined &&
    section.maxPageBudget !== undefined &&
    section.minPageBudget > section.maxPageBudget
  ) {
    errors.push(`${section.sectionLabel}: en düşük sayfa bütçesi en yüksek bütçeyi aşamaz.`);
  }
  if (isFixedPageCountOutOfRange(section)) {
    errors.push(
      `${section.sectionLabel}: sabit sayfa sayısı en düşük/en yüksek bütçe aralığıyla çelişiyor.`
    );
  }
  if (section.lockedStartPage !== undefined && section.lockedStartPage > targetPageBudget) {
    errors.push(`${section.sectionLabel}: sabit başlangıç sayfası sayı bütçesinin dışında.`);
  }
  if (hasStartPageParityMismatch(section)) {
    errors.push(`${section.sectionLabel}: sabit başlangıç sayfası recto/verso şartıyla çelişiyor.`);
  }
  return errors;
}

function validateOrderedSectionStartPages(
  sectionConstraints: readonly IssueSectionConstraint[]
): string[] {
  const errors: string[] = [];
  const ordered = sectionConstraints
    .map((section, index) => ({ section, order: section.orderIndex ?? index }))
    .sort((a, b) => a.order - b.order);
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1].section;
    const current = ordered[index].section;
    if (previous.lockedStartPage === undefined || current.lockedStartPage === undefined) continue;
    if (current.lockedStartPage < previous.lockedStartPage + (previous.fixedPageCount ?? 1)) {
      errors.push(`${current.sectionLabel}: sabit başlangıç sayfası bölüm sırasıyla çelişiyor.`);
    }
  }
  return errors;
}

function validateArticleSectionLinks(
  items: readonly IssuePlanArticleItem[],
  sectionConstraints: readonly IssueSectionConstraint[],
  ids: ReadonlySet<string>
): string[] {
  const errors: string[] = [];
  for (const item of items) {
    if (item.sectionId && !ids.has(item.sectionId)) {
      errors.push(`${item.articleId}: bilinmeyen bölüm kimliği ${item.sectionId}.`);
    }
    if (
      !item.sectionId &&
      sectionConstraints.some((section) => section.sectionLabel === item.sectionLabel)
    ) {
      errors.push(`${item.articleId}: kısıtlı bölüm etiketinde kalıcı bölüm kimliği seçilmelidir.`);
    }
  }
  return errors;
}

function validateNonEmptySections(
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[]
): string[] {
  const errors: string[] = [];
  for (const section of sectionConstraints) {
    if (!items.some((item) => item.sectionId === section.sectionId)) {
      errors.push(
        `${section.sectionLabel}: kısıtlı bölümün en az bir üyesi olmalıdır; bölüm kimliği ve kısıtlar korunur.`
      );
    }
  }
  return errors;
}

export function validateSectionConstraints(
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[],
  targetPageBudget: number
): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const orders = new Set<number>();
  let minimumCommittedPages = 0;

  for (const section of sectionConstraints) {
    errors.push(...validateSingleSectionConstraint(section, targetPageBudget, ids, orders));
    minimumCommittedPages += section.fixedPageCount ?? section.minPageBudget ?? 0;
  }

  if (minimumCommittedPages > targetPageBudget) {
    errors.push('Bölümlerin sabit/en düşük bütçeleri sayı için ayrılan toplam sayfa bütçesini aşıyor.');
  }

  errors.push(...validateOrderedSectionStartPages(sectionConstraints));
  errors.push(...validateArticleSectionLinks(items, sectionConstraints, ids));
  errors.push(...validateNonEmptySections(sectionConstraints, items));

  return [...new Set(errors)];
}

function applyDestinationToArticle(
  item: IssuePlanArticleItem,
  destination: IssueSectionConstraint | undefined
): IssuePlanArticleItem {
  if (destination) {
    return { ...item, sectionId: destination.sectionId, sectionLabel: destination.sectionLabel };
  }
  const { sectionId: _removed, ...rest } = item;
  return rest;
}

function applyPendingTransition(
  pendingTransition: PendingReviewedTransition,
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[]
): {
  nextSectionConstraints: IssueSectionConstraint[];
  nextArticles: IssuePlanArticleItem[];
} {
  const destination = pendingTransition.targetSectionId
    ? sectionConstraints.find((s) => s.sectionId === pendingTransition.targetSectionId)
    : undefined;

  if (pendingTransition.kind === 'remove-section') {
    return {
      nextSectionConstraints: sectionConstraints.filter(
        (s) => s.sectionId !== pendingTransition.sectionId
      ),
      nextArticles: items.map((item) =>
        item.sectionId === pendingTransition.sectionId
          ? applyDestinationToArticle(item, destination)
          : item
      ),
    };
  }

  return {
    nextSectionConstraints: [...sectionConstraints],
    nextArticles: items.map((item) =>
      item.articleId === pendingTransition.articleId
        ? applyDestinationToArticle(item, destination)
        : item
    ),
  };
}

function hasSectionMembershipChanged(
  sectionId: string,
  baseArticles: readonly IssuePlanArticleItem[],
  nextArticles: readonly IssuePlanArticleItem[]
): boolean {
  const beforeMembers = baseArticles
    .filter((a) => a.sectionId === sectionId)
    .map((a) => a.articleId)
    .sort();
  const afterMembers = nextArticles
    .filter((a) => a.sectionId === sectionId)
    .map((a) => a.articleId)
    .sort();
  if (beforeMembers.length !== afterMembers.length) return true;
  return beforeMembers.some((id, index) => id !== afterMembers[index]);
}

function collectAffectedSectionIds(
  baseConstraints: readonly IssueSectionConstraint[],
  nextSectionConstraints: readonly IssueSectionConstraint[],
  baseArticles: readonly IssuePlanArticleItem[],
  nextArticles: readonly IssuePlanArticleItem[]
): string[] {
  const nextSectionIdSet = new Set(nextSectionConstraints.map((s) => s.sectionId));
  const affected: string[] = [];
  for (const prev of baseConstraints) {
    if (
      !nextSectionIdSet.has(prev.sectionId) ||
      hasSectionMembershipChanged(prev.sectionId, baseArticles, nextArticles)
    ) {
      affected.push(prev.sectionId);
    }
  }
  return [...new Set(affected)].sort();
}

function collectChangedArticles(
  items: readonly IssuePlanArticleItem[],
  nextArticles: readonly IssuePlanArticleItem[],
  articleById: ReadonlyMap<string, StructuredArticle | ArticleSummary>
): ChangedArticleMembership[] {
  return nextArticles
    .filter((nextItem) => {
      const beforeItem = items.find((i) => i.articleId === nextItem.articleId);
      return beforeItem?.sectionId !== nextItem.sectionId;
    })
    .map((nextItem) => ({
      articleId: nextItem.articleId,
      title: articleById.get(nextItem.articleId)?.title ?? nextItem.articleId,
      fromSectionId: items.find((i) => i.articleId === nextItem.articleId)?.sectionId ?? null,
      toSectionId: nextItem.sectionId ?? null,
    }));
}

export function computePendingTransitionPreview(
  pendingTransition: PendingReviewedTransition | null,
  baselinePlan: VersionedIssuePlan | null,
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[],
  articleById: ReadonlyMap<string, StructuredArticle | ArticleSummary>
): PendingTransitionSummary | null {
  if (!pendingTransition || !baselinePlan) return null;
  const baseConstraints = baselinePlan.sectionConstraints ?? [];
  const baseArticles = baselinePlan.articles;
  const { nextSectionConstraints, nextArticles } = applyPendingTransition(
    pendingTransition,
    sectionConstraints,
    items
  );
  const affectedSectionIds = collectAffectedSectionIds(
    baseConstraints,
    nextSectionConstraints,
    baseArticles,
    nextArticles
  );
  const emptyRemainingSections = nextSectionConstraints.filter(
    (section) => !nextArticles.some((article) => article.sectionId === section.sectionId)
  );
  const changedArticles = collectChangedArticles(items, nextArticles, articleById);

  return {
    nextSectionConstraints,
    nextArticles,
    affectedSectionIds,
    emptyRemainingSections,
    changedArticles,
  };
}

function isConfirmableStory(story: IdmlStoryRecord | undefined): boolean {
  return (
    story?.isActive === true &&
    story.storyContext === 'document-active' &&
    story.editSafety === 'safe-editable'
  );
}

function hasSpread(report: IdmlInspectionReport | undefined, spreadId: string): boolean {
  return Boolean(report?.spreads.some((spread) => spread.spreadId === spreadId));
}

function findTargetFrame(
  report: IdmlInspectionReport | undefined,
  story: IdmlStoryRecord | undefined
): IdmlTextFrameRecord | undefined {
  if (!report || !story) return undefined;
  return story.referencedByFrameIds
    .map((frameId) => report.textFrames.find((frame) => frame.frameId === frameId))
    .find((frame) => Boolean(frame && hasSpread(report, frame.spreadId)));
}

export function resolveStoryNavigationTarget(
  targetIssueFileId: string,
  targetStoryId: string,
  idmlReports: Record<string, IdmlInspectionReport | IdmlInspectionReportSummary>
): ResolvedStoryNavigation {
  const rawReport = idmlReports[targetIssueFileId];
  const report = rawReport && 'stories' in rawReport ? rawReport : undefined;
  const story = report?.stories.find((candidate) => candidate.storyId === targetStoryId);
  const confirmable = isConfirmableStory(story);
  const targetFrame = findTargetFrame(report, story);
  const targetSpreadId =
    targetFrame?.spreadId ??
    story?.referencedOnSpreadIds.find((spreadId) => hasSpread(report, spreadId));

  return {
    report,
    story,
    confirmable,
    targetFrame,
    targetSpreadId,
  };
}
