import type {
  IdmlInspectionReport,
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
    if (
      section.fixedPageCount !== undefined &&
      ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) ||
        (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))
    ) {
      errors.push(
        `${section.sectionLabel}: sabit sayfa sayısı en düşük/en yüksek bütçe aralığıyla çelişiyor.`
      );
    }
    minimumCommittedPages += section.fixedPageCount ?? section.minPageBudget ?? 0;
    if (section.lockedStartPage !== undefined && section.lockedStartPage > targetPageBudget) {
      errors.push(`${section.sectionLabel}: sabit başlangıç sayfası sayı bütçesinin dışında.`);
    }
    if (
      section.lockedStartPage !== undefined &&
      section.startPageParity &&
      section.startPageParity !== 'any'
    ) {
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

  for (const section of sectionConstraints) {
    if (!items.some((item) => item.sectionId === section.sectionId)) {
      errors.push(
        `${section.sectionLabel}: kısıtlı bölümün en az bir üyesi olmalıdır; bölüm kimliği ve kısıtlar korunur.`
      );
    }
  }

  return [...new Set(errors)];
}

export function computePendingTransitionPreview(
  pendingTransition: PendingReviewedTransition | null,
  baselinePlan: VersionedIssuePlan | null,
  sectionConstraints: readonly IssueSectionConstraint[],
  items: readonly IssuePlanArticleItem[],
  articleById: ReadonlyMap<string, StructuredArticle>
): PendingTransitionSummary | null {
  if (!pendingTransition || !baselinePlan) return null;
  const baseConstraints = baselinePlan.sectionConstraints ?? [];
  const baseArticles = baselinePlan.articles;

  let nextSectionConstraints: IssueSectionConstraint[] = [...sectionConstraints];
  let nextArticles: IssuePlanArticleItem[] = [...items];

  if (pendingTransition.kind === 'remove-section') {
    const destination = pendingTransition.targetSectionId
      ? sectionConstraints.find((s) => s.sectionId === pendingTransition.targetSectionId)
      : undefined;
    nextSectionConstraints = sectionConstraints.filter(
      (s) => s.sectionId !== pendingTransition.sectionId
    );
    nextArticles = items.map((item) => {
      if (item.sectionId !== pendingTransition.sectionId) return item;
      if (destination) {
        return { ...item, sectionId: destination.sectionId, sectionLabel: destination.sectionLabel };
      }
      const { sectionId: _removed, ...rest } = item;
      return rest;
    });
  } else {
    const destination = pendingTransition.targetSectionId
      ? sectionConstraints.find((s) => s.sectionId === pendingTransition.targetSectionId)
      : undefined;
    nextArticles = items.map((item) => {
      if (item.articleId !== pendingTransition.articleId) return item;
      if (destination) {
        return { ...item, sectionId: destination.sectionId, sectionLabel: destination.sectionLabel };
      }
      const { sectionId: _removed, ...rest } = item;
      return rest;
    });
  }

  const nextSectionIdSet = new Set(nextSectionConstraints.map((s) => s.sectionId));
  const affectedSectionIds: string[] = [];
  for (const prev of baseConstraints) {
    if (!nextSectionIdSet.has(prev.sectionId)) {
      affectedSectionIds.push(prev.sectionId);
      continue;
    }
    const beforeMembers = baseArticles
      .filter((a) => a.sectionId === prev.sectionId)
      .map((a) => a.articleId)
      .sort();
    const afterMembers = nextArticles
      .filter((a) => a.sectionId === prev.sectionId)
      .map((a) => a.articleId)
      .sort();
    if (
      beforeMembers.length !== afterMembers.length ||
      beforeMembers.some((id, i) => id !== afterMembers[i])
    ) {
      affectedSectionIds.push(prev.sectionId);
    }
  }

  const emptyRemainingSections = nextSectionConstraints.filter(
    (section) => !nextArticles.some((article) => article.sectionId === section.sectionId)
  );
  const changedArticles = nextArticles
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

  return {
    nextSectionConstraints,
    nextArticles,
    affectedSectionIds: [...new Set(affectedSectionIds)].sort(),
    emptyRemainingSections,
    changedArticles,
  };
}

export function resolveStoryNavigationTarget(
  targetIssueFileId: string,
  targetStoryId: string,
  idmlReports: Record<string, IdmlInspectionReport>
): ResolvedStoryNavigation {
  const report = idmlReports[targetIssueFileId];
  const story = report?.stories.find((candidate) => candidate.storyId === targetStoryId);
  const confirmable =
    story?.isActive === true &&
    story.storyContext === 'document-active' &&
    story.editSafety === 'safe-editable';
  const targetFrame = story?.referencedByFrameIds
    .map((frameId) => report?.textFrames.find((frame) => frame.frameId === frameId))
    .find((frame) => Boolean(frame && report?.spreads.some((spread) => spread.spreadId === frame.spreadId)));
  const targetSpreadId =
    targetFrame?.spreadId ??
    story?.referencedOnSpreadIds.find((spreadId) =>
      report?.spreads.some((spread) => spread.spreadId === spreadId)
    );

  return {
    report,
    story,
    confirmable,
    targetFrame,
    targetSpreadId,
  };
}
