import type {
  AlternativeIssuePlanProposal,
  IssuePlanArticleItem,
  PlannedSectionSummary,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';

export interface ArticleDiffRow {
  articleId: string;
  title: string;
  draftItem?: IssuePlanArticleItem;
  candidateItem?: IssuePlanArticleItem;
  isDeferred: boolean;
  positionDelta: number | null;
  minPageDelta: number | null;
  maxPageDelta: number | null;
  sectionChanged: boolean;
  hasAnyChange: boolean;
  bindingPreserved: boolean | null;
}

export interface TextPresentation {
  text: string;
  className: string;
}

export interface BadgePresentation {
  label: string;
  className: string;
}

export function formatSignedDelta(delta: number): string {
  if (delta === 0) return '0';
  return delta > 0 ? `+${delta}` : `${delta}`;
}

export function formatParityLabel(parity: PlannedSectionSummary['startPageParity']): string {
  if (parity === 'recto') return 'Recto (Tek)';
  if (parity === 'verso') return 'Verso (Çift)';
  return 'Serbest';
}

export function formatBindingLabel(item?: IssuePlanArticleItem): string {
  if (!item?.targetStoryId) return 'Bağlı değil';
  return `${item.targetStoryId} (${item.bindingStatus})`;
}

function formatSectionBudgetConstraint(sec: PlannedSectionSummary): string | null {
  if (sec.minPageBudget === undefined && sec.maxPageBudget === undefined) return null;
  const minText = sec.minPageBudget ?? '–';
  const maxText = sec.maxPageBudget ?? '–';
  return `Bütçe: ${minText}..${maxText} s.`;
}

export function formatSectionConstraints(sec: PlannedSectionSummary): string {
  const parts: string[] = [];
  if (sec.locked) parts.push('Kilitli');
  if (sec.lockedStartPage !== undefined) parts.push(`Başlangıç: s.${sec.lockedStartPage}`);
  if (sec.fixedPageCount !== undefined) parts.push(`Sabit: ${sec.fixedPageCount} s.`);
  const budgetText = formatSectionBudgetConstraint(sec);
  if (budgetText) parts.push(budgetText);
  return parts.length > 0 ? parts.join(' · ') : 'Standart';
}

export function getBudgetFitPresentation(candidate: AlternativeIssuePlanProposal): BadgePresentation {
  if (candidate.fitsTargetBudgetAtMax) {
    return { label: 'Min/Max Uygun', className: 'text-[#137A3B]' };
  }
  if (candidate.fitsTargetBudgetAtMin) {
    return { label: 'Min Uygun (Max Riskli)', className: 'text-[#B45309]' };
  }
  return { label: 'Bütçeyi Aşıyor', className: 'text-[#DC2626]' };
}

export function getDiffRowClassName(row: ArticleDiffRow): string {
  if (row.isDeferred) return 'bg-[#FFFBEB]/70';
  if (row.hasAnyChange) return 'bg-[#FBF9F5]/80';
  return '';
}

export function getPositionDeltaPresentation(row: ArticleDiffRow): TextPresentation {
  if (row.isDeferred) {
    return { text: '—', className: 'text-[#92400E]' };
  }
  if (row.positionDelta === 0) {
    return { text: '0', className: 'text-[#625C56]' };
  }
  if (row.positionDelta !== null) {
    return { text: formatSignedDelta(row.positionDelta), className: 'font-semibold text-[#9A3412]' };
  }
  return { text: 'Yeni', className: 'text-[#137A3B]' };
}

export function getPageDeltaPresentation(row: ArticleDiffRow): TextPresentation {
  if (row.isDeferred) {
    return { text: '—', className: 'text-[#92400E]' };
  }
  if (row.minPageDelta === 0 && row.maxPageDelta === 0) {
    return { text: '0 / 0', className: 'text-[#625C56]' };
  }
  if (row.minPageDelta !== null && row.maxPageDelta !== null) {
    return {
      text: `min ${formatSignedDelta(row.minPageDelta)} / max ${formatSignedDelta(row.maxPageDelta)}`,
      className: 'font-semibold text-[#9A3412]',
    };
  }
  return { text: '—', className: 'text-[#625C56]' };
}

export function formatBindingSummary(row: ArticleDiffRow): string {
  if (row.bindingPreserved === true) {
    return `IDML bağ korundu: ${formatBindingLabel(row.candidateItem)}`;
  }
  if (row.draftItem?.targetStoryId && row.isDeferred) {
    return `Ertelenen bağ: ${formatBindingLabel(row.draftItem)}`;
  }
  return formatBindingLabel(row.candidateItem ?? row.draftItem);
}

export function getDiffRowStatusBadge(row: ArticleDiffRow): BadgePresentation {
  if (row.isDeferred) {
    return { label: 'Ertelendi', className: 'bg-[#FEF3C7] text-[#92400E] font-semibold' };
  }
  if (row.hasAnyChange) {
    return { label: 'Güncellendi', className: 'bg-[#FFEDD5] text-[#9A3412] font-semibold' };
  }
  return { label: 'Değişmedi', className: 'bg-[#F3EFE6] text-[#57534E]' };
}

function collectOrderedArticleIds(
  draftItems: readonly IssuePlanArticleItem[],
  candidateArticles: readonly IssuePlanArticleItem[]
): string[] {
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const appendUnique = (items: readonly IssuePlanArticleItem[]) => {
    for (const item of items) {
      if (!seen.has(item.articleId)) {
        seen.add(item.articleId);
        orderedIds.push(item.articleId);
      }
    }
  };
  appendUnique(draftItems);
  appendUnique(candidateArticles);
  return orderedIds;
}

function isSectionChanged(
  draftItem?: IssuePlanArticleItem,
  candidateItem?: IssuePlanArticleItem
): boolean {
  if (!draftItem || !candidateItem) return false;
  return (
    draftItem.sectionLabel !== candidateItem.sectionLabel ||
    (draftItem.sectionId ?? '') !== (candidateItem.sectionId ?? '')
  );
}

function computeBindingPreserved(
  draftItem?: IssuePlanArticleItem,
  candidateItem?: IssuePlanArticleItem
): boolean | null {
  if (!draftItem?.targetStoryId || !candidateItem) return null;
  return (
    draftItem.targetIssueFileId === candidateItem.targetIssueFileId &&
    draftItem.targetStoryId === candidateItem.targetStoryId
  );
}

interface BuildArticleDiffRowInput {
  articleId: string;
  draftItem?: IssuePlanArticleItem;
  candidateItem?: IssuePlanArticleItem;
  deferredSet: ReadonlySet<string>;
  articleById: ReadonlyMap<string, StructuredArticle>;
}

interface ArticleDeltas {
  positionDelta: number | null;
  minPageDelta: number | null;
  maxPageDelta: number | null;
}

function computeArticleDeltas(
  draftItem?: IssuePlanArticleItem,
  candidateItem?: IssuePlanArticleItem
): ArticleDeltas {
  if (!draftItem || !candidateItem) {
    return { positionDelta: null, minPageDelta: null, maxPageDelta: null };
  }
  return {
    positionDelta: candidateItem.position - draftItem.position,
    minPageDelta: candidateItem.estimatedPages.min - draftItem.estimatedPages.min,
    maxPageDelta: candidateItem.estimatedPages.max - draftItem.estimatedPages.max,
  };
}

function hasAnyDiffChange(
  isDeferred: boolean,
  hasDraftItem: boolean,
  deltas: ArticleDeltas,
  sectionChanged: boolean
): boolean {
  if (isDeferred || !hasDraftItem || sectionChanged) return true;
  return (
    deltas.positionDelta !== 0 ||
    deltas.minPageDelta !== 0 ||
    deltas.maxPageDelta !== 0
  );
}

function buildArticleDiffRow(input: BuildArticleDiffRowInput): ArticleDiffRow {
  const { articleId, draftItem, candidateItem, deferredSet, articleById } = input;
  const isDeferred = deferredSet.has(articleId) || (Boolean(draftItem) && !candidateItem);
  const deltas = computeArticleDeltas(draftItem, candidateItem);
  const sectionChanged = isSectionChanged(draftItem, candidateItem);
  const hasAnyChange = hasAnyDiffChange(isDeferred, Boolean(draftItem), deltas, sectionChanged);

  return {
    articleId,
    title: articleById.get(articleId)?.title ?? articleId,
    draftItem,
    candidateItem,
    isDeferred,
    positionDelta: deltas.positionDelta,
    minPageDelta: deltas.minPageDelta,
    maxPageDelta: deltas.maxPageDelta,
    sectionChanged,
    hasAnyChange,
    bindingPreserved: computeBindingPreserved(draftItem, candidateItem),
  };
}

export function buildArticleDiffRows(
  draftItems: readonly IssuePlanArticleItem[],
  selectedCandidate: AlternativeIssuePlanProposal | null,
  articleById: ReadonlyMap<string, StructuredArticle>
): ArticleDiffRow[] {
  if (!selectedCandidate) return [];
  const draftById = new Map(draftItems.map((item) => [item.articleId, item]));
  const candidateById = new Map(
    selectedCandidate.plan.articles.map((item) => [item.articleId, item])
  );
  const deferredSet = new Set(selectedCandidate.deferredArticleIds);
  const orderedIds = collectOrderedArticleIds(draftItems, selectedCandidate.plan.articles);

  return orderedIds.map((articleId) =>
    buildArticleDiffRow({
      articleId,
      draftItem: draftById.get(articleId),
      candidateItem: candidateById.get(articleId),
      deferredSet,
      articleById,
    })
  );
}
