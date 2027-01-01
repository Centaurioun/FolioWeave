import {
  type AlternativeIssuePlanProposal,
  type BudgetValidationAndOptimizationReport,
  BudgetValidationAndOptimizationReportSchema,
  type ConstraintDiagnostic,
  type ConstraintViolationCode,
  type EditorialSectionRole,
  type IdmlInspectionReport,
  type IssuePlanArticleItem,
  type IssueSectionConstraint,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  type PlannedSectionSummary,
  SCHEMA_VERSION,
  type SectionStartPageParity,
  type VersionedIssuePlan,
} from '../../contracts/src/index.ts';
import type { DesignDnaProvider } from './design-dna-adapter.ts';
import { UNASSIGNED_ARCHETYPE_ID } from './index.ts';
import { assertOfflinePageFitHonesty } from './page-fit.ts';
import { type ExistingArticleBinding, assertBindingContinuity } from './binding-continuity.ts';
export type { ExistingArticleBinding } from './binding-continuity.ts';

export interface BudgetOptimizationInput {
  plan: VersionedIssuePlan;
  placements: readonly PlannedArticlePlacement[];
  sectionConstraints?: readonly IssueSectionConstraint[];
  sectionConstraintsUseStableIds?: boolean;
  lockedArticles?: readonly LockedArticleConstraint[];
  existingBindingsByArticleId?: ReadonlyMap<string, ExistingArticleBinding>;
  knownArticleIds?: ReadonlySet<string>;
  requireAllKnownArticles?: boolean;
  knownArchetypeIds?: ReadonlySet<string>;
  inspectedIdmlByFileId?: ReadonlyMap<string, IdmlInspectionReport>;
  designDnaProvider?: DesignDnaProvider;
  targetDesignEraId?: string;
  expectedVersion?: number;
  humanApprovalGranted?: boolean;
}

export function computeParityPadding(
  currentPage: number,
  requiredParity: SectionStartPageParity
): number {
  if (requiredParity === 'any') return 0;
  const isOdd = currentPage % 2 === 1;
  if (requiredParity === 'recto') {
    return isOdd ? 0 : 1;
  }
  // requiredParity === 'verso'
  return isOdd ? 1 : 0;
}

function alignCursorForConstraint(
  cursorMin: number,
  cursorMax: number,
  constraint?: { lockedStartPage?: number; startPageParity?: SectionStartPageParity }
): { cursorMin: number; cursorMax: number; padding: number } {
  if (constraint?.lockedStartPage !== undefined && constraint.lockedStartPage >= cursorMin) {
    const padding = constraint.lockedStartPage - cursorMin;
    return {
      cursorMin: constraint.lockedStartPage,
      cursorMax: Math.max(cursorMax, constraint.lockedStartPage),
      padding,
    };
  }
  if (constraint?.startPageParity && constraint.startPageParity !== 'any') {
    const padding = computeParityPadding(cursorMin, constraint.startPageParity);
    return {
      cursorMin: cursorMin + padding,
      cursorMax: cursorMax + padding,
      padding,
    };
  }
  return { cursorMin, cursorMax, padding: 0 };
}

function findPlannedSection(
  sections: readonly PlannedSectionSummary[],
  sec: IssueSectionConstraint,
  useStableIds: boolean
): PlannedSectionSummary | undefined {
  return sections.find(
    (s) => s.sectionId === sec.sectionId || (!useStableIds && s.sectionLabel === sec.sectionLabel)
  );
}

/**
 * Recomputes cumulative page intervals (`startPageMin`, `endPageMin`, `startPageMax`, `endPageMax`)
 * and section summaries deterministically from an ordered list of placements and section constraints.
 */
export function computePlacementSchedule(
  placements: readonly PlannedArticlePlacement[],
  sectionConstraints: readonly IssueSectionConstraint[] = [],
  lockedArticles: readonly LockedArticleConstraint[] = [],
  sectionConstraintsUseStableIds = false
): {
  scheduledPlacements: PlannedArticlePlacement[];
  sections: PlannedSectionSummary[];
  totalMinPages: number;
  totalMaxPages: number;
  totalParityPaddingPages: number;
} {
  const sectionConstraintById = new Map<string, IssueSectionConstraint>();
  for (const sc of sectionConstraints) {
    if (sectionConstraintById.has(sc.sectionId)) throw new Error(`DUPLICATE_SECTION_ID: ${sc.sectionId}`);
    sectionConstraintById.set(sc.sectionId, sc);
  }
  if (sectionConstraintsUseStableIds) {
    for (const constraint of sectionConstraints) {
      if (!placements.some((placement) => placement.sectionId === constraint.sectionId)) {
        throw new Error(`UNKNOWN_SECTION_MEMBERSHIP: Persisted section ${constraint.sectionId} has no scheduled article.`);
      }
    }
  }

  const lockedArticleMap = new Map<string, LockedArticleConstraint>();
  for (const la of lockedArticles) {
    lockedArticleMap.set(la.articleId, la);
  }

  let cursorMin = 1;
  let cursorMax = 1;
  let totalParityPaddingPages = 0;

  const scheduledPlacements: PlannedArticlePlacement[] = [];
  const sectionGroups = new Map<
    string,
    {
      sectionId: string;
      sectionLabel: string;
      sectionRole: EditorialSectionRole;
      orderIndex: number;
      placements: PlannedArticlePlacement[];
      constraint?: IssueSectionConstraint;
    }
  >();

  let currentSectionKey: string | null = null;
  let sectionOrderCounter = 0;

  for (let idx = 0; idx < placements.length; idx++) {
    const item = placements[idx];
    const constraint =
      sectionConstraintById.get(item.sectionId) ??
      (!sectionConstraintsUseStableIds
        ? sectionConstraints.find((candidate) => candidate.sectionLabel === item.sectionLabel)
        : undefined);
    const articleLock = lockedArticleMap.get(item.articleId);
    const isFirstInSection = item.sectionId !== currentSectionKey;

    let paddingBefore = 0;
    if (isFirstInSection) {
      currentSectionKey = item.sectionId;
      const aligned = alignCursorForConstraint(cursorMin, cursorMax, constraint);
      cursorMin = aligned.cursorMin;
      cursorMax = aligned.cursorMax;
      paddingBefore += aligned.padding;
    }

    const articleAligned = alignCursorForConstraint(cursorMin, cursorMax, articleLock);
    cursorMin = articleAligned.cursorMin;
    cursorMax = articleAligned.cursorMax;
    paddingBefore += articleAligned.padding;

    totalParityPaddingPages += paddingBefore;

    const minPages = articleLock?.fixedPageCount ?? item.estimatedPages.min;
    const maxPages = articleLock?.fixedPageCount ?? item.estimatedPages.max;

    const startPageMin = cursorMin;
    const endPageMin = startPageMin + minPages - 1;
    const startPageMax = cursorMax;
    const endPageMax = startPageMax + maxPages - 1;

    const scheduled: PlannedArticlePlacement = {
      ...item,
      position: idx + 1,
      startPageMin,
      endPageMin,
      startPageMax,
      endPageMax,
      parityPaddingBeforeMin: paddingBefore,
      estimatedPages: {
        ...item.estimatedPages,
        min: minPages,
        max: Math.max(minPages, maxPages),
        source: 'heuristic-unmeasured',
      },
    };
    scheduledPlacements.push(scheduled);

    let group = sectionGroups.get(item.sectionId);
    if (!group) {
      group = {
        sectionId: item.sectionId,
        sectionLabel: item.sectionLabel,
        sectionRole: item.sectionRole,
        orderIndex: constraint?.orderIndex ?? sectionOrderCounter++,
        placements: [],
        constraint,
      };
      sectionGroups.set(item.sectionId, group);
    }
    group.placements.push(scheduled);

    cursorMin = endPageMin + 1;
    cursorMax = endPageMax + 1;

    // If this was the last article in a fixedPageCount section and the section used fewer pages than fixedPageCount,
    // advance cursorMin/cursorMax to the end of the fixed section allocation.
    const nextItem = placements[idx + 1];
    const isLastInSection = !nextItem || nextItem.sectionId !== item.sectionId;
    if (isLastInSection && constraint?.fixedPageCount !== undefined && group.placements.length > 0) {
      const secStartMin = group.placements[0].startPageMin;
      const fixedEndPage = secStartMin + constraint.fixedPageCount - 1;
      if (fixedEndPage >= cursorMin) {
        cursorMin = fixedEndPage + 1;
      }
      if (fixedEndPage >= cursorMax) {
        cursorMax = fixedEndPage + 1;
      }
    }
  }

  const sections: PlannedSectionSummary[] = Array.from(sectionGroups.values()).map((g) => {
    const first = g.placements[0];
    const last = g.placements[g.placements.length - 1];
    const rawMinPages = g.placements.reduce((s, p) => s + p.estimatedPages.min, 0);
    const rawMaxPages = g.placements.reduce((s, p) => s + p.estimatedPages.max, 0);
    const secPadding = g.placements.reduce((s, p) => s + p.parityPaddingBeforeMin, 0);
    const effectiveMinPages =
      g.constraint?.fixedPageCount !== undefined
        ? Math.max(rawMinPages, g.constraint.fixedPageCount)
        : rawMinPages;
    const effectiveMaxPages =
      g.constraint?.fixedPageCount !== undefined
        ? Math.max(rawMaxPages, g.constraint.fixedPageCount)
        : rawMaxPages;

    return {
      sectionId: g.sectionId,
      sectionLabel: g.sectionLabel,
      sectionRole: g.sectionRole,
      orderIndex: g.orderIndex,
      articleIds: g.placements.map((p) => p.articleId),
      startPageMin: first.startPageMin,
      endPageMin: Math.max(last.endPageMin, first.startPageMin + effectiveMinPages - 1),
      startPageMax: first.startPageMax,
      endPageMax: Math.max(last.endPageMax, first.startPageMax + effectiveMaxPages - 1),
      estimatedMinPages: effectiveMinPages,
      estimatedMaxPages: effectiveMaxPages,
      parityPaddingPages: secPadding,
      locked: Boolean(g.constraint?.locked),
      ...(g.constraint?.lockedStartPage !== undefined
        ? { lockedStartPage: g.constraint.lockedStartPage }
        : {}),
      ...(g.constraint?.fixedPageCount !== undefined
        ? { fixedPageCount: g.constraint.fixedPageCount }
        : {}),
      ...(g.constraint?.minPageBudget !== undefined
        ? { minPageBudget: g.constraint.minPageBudget }
        : {}),
      ...(g.constraint?.maxPageBudget !== undefined
        ? { maxPageBudget: g.constraint.maxPageBudget }
        : {}),
      startPageParity: g.constraint?.startPageParity ?? 'any',
    };
  });

  const totalMinPages = scheduledPlacements.length > 0 ? cursorMin - 1 : 0;
  const totalMaxPages = scheduledPlacements.length > 0 ? cursorMax - 1 : 0;

  return {
    scheduledPlacements,
    sections,
    totalMinPages,
    totalMaxPages,
    totalParityPaddingPages,
  };
}

function assertValidIdmlStoryBinding(
  item: IssuePlanArticleItem,
  inspectedIdmlByFileId: ReadonlyMap<string, IdmlInspectionReport>
): void {
  if (!item.targetIssueFileId || !item.targetStoryId) return;
  const report = inspectedIdmlByFileId.get(item.targetIssueFileId);
  if (!report) {
    throw new Error(
      `BILINMEYEN_HEDEF_IDML: "${item.targetIssueFileId}" kimlikli IDML denetim raporu bulunamadı.`
    );
  }
  const story = report.stories.find((s) => s.storyId === item.targetStoryId);
  if (!story) {
    throw new Error(
      `BILINMEYEN_HEDEF_OYKU: "${item.targetStoryId}" öyküsü "${report.fileName}" arşivinde mevcut değil.`
    );
  }
  if (story.storyContext === 'master-spread-only') {
    throw new Error(
      `MASTER_SPREAD_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde yalnızca kalıp sayfada (MasterSpread) yer alıyor; belge makalesi bağlanamaz.`
    );
  }
  if (!story.isActive) {
    throw new Error(
      `YETIM_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde hiçbir görünür TextFrame tarafından referans alınmıyor (yetim öykü).`
    );
  }
  if (story.editSafety === 'unsupported-read-only') {
    throw new Error(
      `DESTEKLENMEYEN_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde desteklenmeyen yapı (${story.unsupportedConstructs.join(', ') || 'bozuk zincir'}) içerdiği için güvenli düzenlenebilir değil.`
    );
  }
}

function validateLockedSectionConstraints(
  sectionConstraints: readonly IssueSectionConstraint[],
  targetPageBudget: number,
  diagnostics: ConstraintDiagnostic[]
): void {
  const seenSectionOrders = new Map<number, string>();
  const lockedIntervals: Array<{ sectionId: string; start: number; end: number }> = [];

  for (const sec of sectionConstraints) {
    if (
      sec.minPageBudget !== undefined &&
      sec.maxPageBudget !== undefined &&
      sec.minPageBudget > sec.maxPageBudget
    ) {
      diagnostics.push({
        code: 'INVALID_PAGE_RANGE',
        severity: 'error',
        message: `GECERSIZ_BOLUM_SAYFA_ARALIGI: "${sec.sectionLabel}" bölümünde minPageBudget (${sec.minPageBudget}) > maxPageBudget (${sec.maxPageBudget}).`,
        affectedArticleIds: [],
        affectedSectionIds: [sec.sectionId],
      });
    }

    if (sec.locked && sec.orderIndex !== undefined) {
      const prevSec = seenSectionOrders.get(sec.orderIndex);
      if (prevSec && prevSec !== sec.sectionId) {
        diagnostics.push({
          code: 'CONFLICTING_LOCKED_SECTIONS',
          severity: 'error',
          message: `CAKISAN_KILITLI_BOLUMLER: "${prevSec}" ve "${sec.sectionId}" bölümleri aynı sıra numarasına (${sec.orderIndex}) kilitlenmiş.`,
          affectedArticleIds: [],
          affectedSectionIds: [prevSec, sec.sectionId],
        });
      }
      seenSectionOrders.set(sec.orderIndex, sec.sectionId);
    }

    if (sec.lockedStartPage === undefined) continue;

    if (sec.lockedStartPage < 1 || sec.lockedStartPage > targetPageBudget) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_OUT_OF_BOUNDS',
        severity: 'error',
        message: `HEDEF_BUTCE_DISI_BASLANGIC_SAYFASI: "${sec.sectionLabel}" bölümü başlangıç sayfası (${sec.lockedStartPage}), hedef sayı bütçesi (1..${targetPageBudget}) dışında.`,
        affectedArticleIds: [],
        affectedSectionIds: [sec.sectionId],
      });
    }

    if (sec.startPageParity === 'recto' && sec.lockedStartPage % 2 === 0) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_PARITY_CONFLICT',
        severity: 'error',
        message: `TEK_CIFT_SAYFA_CAKISMASI: "${sec.sectionLabel}" bölümü recto (tek sayfa) olarak işaretlenmiş ancak çift sayfaya (${sec.lockedStartPage}) kilitlenmiş.`,
        affectedArticleIds: [],
        affectedSectionIds: [sec.sectionId],
      });
    } else if (sec.startPageParity === 'verso' && sec.lockedStartPage % 2 === 1) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_PARITY_CONFLICT',
        severity: 'error',
        message: `TEK_CIFT_SAYFA_CAKISMASI: "${sec.sectionLabel}" bölümü verso (çift sayfa) olarak işaretlenmiş ancak tek sayfaya (${sec.lockedStartPage}) kilitlenmiş.`,
        affectedArticleIds: [],
        affectedSectionIds: [sec.sectionId],
      });
    }

    const span = sec.fixedPageCount ?? sec.minPageBudget ?? 1;
    const start = sec.lockedStartPage;
    const end = start + span - 1;
    for (const existing of lockedIntervals) {
      if (start <= existing.end && end >= existing.start) {
        diagnostics.push({
          code: 'CONFLICTING_LOCKED_SECTIONS',
          severity: 'error',
          message: `CAKISAN_KILITLI_BOLUMLER: "${existing.sectionId}" (${existing.start}..${existing.end}) ile "${sec.sectionId}" (${start}..${end}) sayfa aralıkları çakışıyor.`,
          affectedArticleIds: [],
          affectedSectionIds: [existing.sectionId, sec.sectionId],
        });
      }
    }
    lockedIntervals.push({ sectionId: sec.sectionId, start, end });
  }
}

function validateLockedArticleConstraints(
  lockedArticles: readonly LockedArticleConstraint[],
  articleCount: number,
  targetPageBudget: number,
  diagnostics: ConstraintDiagnostic[]
): void {
  const seenLockedPositions = new Map<number, string>();
  const seenLockedStartPages = new Map<number, string>();

  for (const la of lockedArticles) {
    if (la.lockedPosition !== undefined) {
      if (la.lockedPosition < 1 || la.lockedPosition > articleCount) {
        diagnostics.push({
          code: 'LOCKED_POSITION_OUT_OF_BOUNDS',
          severity: 'error',
          message: `Kilitli makale sırası sayı kapsamı dışında: ${la.lockedPosition}.`,
          affectedArticleIds: [la.articleId],
          affectedSectionIds: [],
        });
      }
      const other = seenLockedPositions.get(la.lockedPosition);
      if (other && other !== la.articleId) {
        diagnostics.push({
          code: 'CONFLICTING_LOCKED_ARTICLES',
          severity: 'error',
          message: `CAKISAN_KILITLI_MAKALELER: "${other}" ve "${la.articleId}" aynı sıraya (#${la.lockedPosition}) kilitlenmiş.`,
          affectedArticleIds: [other, la.articleId],
          affectedSectionIds: [],
        });
      }
      seenLockedPositions.set(la.lockedPosition, la.articleId);
    }

    if (la.lockedStartPage === undefined) continue;

    if (la.lockedStartPage < 1 || la.lockedStartPage > targetPageBudget) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_OUT_OF_BOUNDS',
        severity: 'error',
        message: `HEDEF_BUTCE_DISI_BASLANGIC_SAYFASI: "${la.articleId}" makalesi başlangıç sayfası (${la.lockedStartPage}), hedef bütçe (${targetPageBudget}) dışında.`,
        affectedArticleIds: [la.articleId],
        affectedSectionIds: [],
      });
    }
    if (la.startPageParity === 'recto' && la.lockedStartPage % 2 === 0) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_PARITY_CONFLICT',
        severity: 'error',
        message: `TEK_CIFT_SAYFA_CAKISMASI: "${la.articleId}" makalesi recto (tek sayfa) istemine rağmen çift sayfaya (${la.lockedStartPage}) kilitlenmiş.`,
        affectedArticleIds: [la.articleId],
        affectedSectionIds: [],
      });
    } else if (la.startPageParity === 'verso' && la.lockedStartPage % 2 === 1) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_PARITY_CONFLICT',
        severity: 'error',
        message: `TEK_CIFT_SAYFA_CAKISMASI: "${la.articleId}" makalesi verso (çift sayfa) istemine rağmen tek sayfaya (${la.lockedStartPage}) kilitlenmiş.`,
        affectedArticleIds: [la.articleId],
        affectedSectionIds: [],
      });
    }
    const otherPage = seenLockedStartPages.get(la.lockedStartPage);
    if (otherPage && otherPage !== la.articleId) {
      diagnostics.push({
        code: 'CONFLICTING_LOCKED_ARTICLES',
        severity: 'error',
        message: `CAKISAN_KILITLI_MAKALELER: "${otherPage}" ve "${la.articleId}" aynı başlangıç sayfasına (s. ${la.lockedStartPage}) kilitlenmiş.`,
        affectedArticleIds: [otherPage, la.articleId],
        affectedSectionIds: [],
      });
    }
    seenLockedStartPages.set(la.lockedStartPage, la.articleId);
  }
}

function validateScheduledConstraints(
  sectionConstraints: readonly IssueSectionConstraint[],
  lockedArticles: readonly LockedArticleConstraint[],
  sections: readonly PlannedSectionSummary[],
  scheduledPlacements: readonly PlannedArticlePlacement[],
  useStableIds: boolean,
  diagnostics: ConstraintDiagnostic[]
): void {
  // Section constraints apply to the complete heuristic range; no native fit is implied.
  for (const sec of sectionConstraints) {
    const planned = findPlannedSection(sections, sec, useStableIds);
    const min = planned?.estimatedMinPages ?? 0;
    const max = planned?.estimatedMaxPages ?? 0;
    if (
      (sec.minPageBudget !== undefined && min < sec.minPageBudget) ||
      (sec.maxPageBudget !== undefined && max > sec.maxPageBudget)
    ) {
      diagnostics.push({
        code: 'SECTION_PAGE_BUDGET_VIOLATION',
        severity: 'error',
        message: `Bölümün sezgisel ${min}..${max} sayfa aralığı belirtilen ${sec.minPageBudget ?? 0}..${sec.maxPageBudget ?? '∞'} bütçesini karşılamıyor.`,
        affectedArticleIds: planned?.articleIds ?? [],
        affectedSectionIds: [sec.sectionId],
      });
    }
  }

  for (const sec of sectionConstraints) {
    const plannedSec = findPlannedSection(sections, sec, useStableIds);
    if (sec.lockedStartPage !== undefined && plannedSec && plannedSec.startPageMin > sec.lockedStartPage) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_PRECEDING_OVERFLOW',
        severity: 'error',
        message: `ONCEKI_BOLUM_TASMASI: "${sec.sectionLabel}" bölümü s. ${sec.lockedStartPage}'de başlamalıydı ancak önceki bölümler en az s. ${plannedSec.startPageMin - 1}'e kadar uzanıyor.`,
        affectedArticleIds: plannedSec.articleIds,
        affectedSectionIds: [sec.sectionId],
      });
    }
    if (sec.fixedPageCount !== undefined && plannedSec) {
      const rawArticleMin = scheduledPlacements
        .filter((p) => p.sectionId === plannedSec.sectionId)
        .reduce((s, p) => s + p.estimatedPages.min, 0);
      if (rawArticleMin > sec.fixedPageCount) {
        diagnostics.push({
          code: 'FIXED_SECTION_EXCEEDS_CAPACITY',
          severity: 'error',
          message: `SABIT_BOLUM_KAPASITE_ASIMI: "${sec.sectionLabel}" bölümü sabit ${sec.fixedPageCount} sayfa olarak sınırlandırılmış ancak içindeki makaleler en az ${rawArticleMin} sayfa gerektiriyor.`,
          affectedArticleIds: plannedSec.articleIds,
          affectedSectionIds: [sec.sectionId],
        });
      }
    }
  }

  for (const la of lockedArticles) {
    if (la.lockedStartPage === undefined) continue;
    const p = scheduledPlacements.find((item) => item.articleId === la.articleId);
    if (p && p.startPageMin > la.lockedStartPage) {
      diagnostics.push({
        code: 'LOCKED_START_PAGE_PRECEDING_OVERFLOW',
        severity: 'error',
        message: `ONCEKI_MAKALE_TASMASI: "${la.articleId}" makalesi s. ${la.lockedStartPage}'de başlamalıydı ancak önceki içerik s. ${p.startPageMin - 1}'e kadar sürüyor.`,
        affectedArticleIds: [la.articleId],
        affectedSectionIds: [p.sectionId],
      });
    }
  }
}

function toAlternativePlanArticles(
  input: BudgetOptimizationInput,
  scheduledPlacements: readonly PlannedArticlePlacement[],
  lockedArticles: readonly LockedArticleConstraint[],
  persistedSectionIds: ReadonlyMap<string, string>,
  forceReviewRequired: boolean
): IssuePlanArticleItem[] {
  const existingPlanArticleById = new Map(
    input.plan.articles.map((item) => [item.articleId, item] as const)
  );
  const lockedArticleById = new Map(
    lockedArticles.map((lock) => [lock.articleId, lock] as const)
  );

  return scheduledPlacements.map((p) => {
    const sourceItem = existingPlanArticleById.get(p.articleId);
    const existingBinding = input.existingBindingsByArticleId?.get(p.articleId);
    const lock = lockedArticleById.get(p.articleId);

    const targetIssueFileId =
      lock?.targetIssueFileId !== undefined
        ? lock.targetIssueFileId
        : sourceItem?.targetIssueFileId !== undefined
        ? sourceItem.targetIssueFileId
        : existingBinding?.targetIssueFileId;
    const targetStoryId =
      lock?.targetStoryId !== undefined
        ? lock.targetStoryId
        : sourceItem?.targetStoryId !== undefined
        ? sourceItem.targetStoryId
        : existingBinding?.targetStoryId;
    const target = { targetIssueFileId, targetStoryId };
    assertBindingContinuity(sourceItem, target);
    assertBindingContinuity(existingBinding, target);
    const bindingStatus =
      sourceItem?.bindingStatus ?? existingBinding?.bindingStatus ?? p.bindingStatus;
    const notes =
      existingBinding?.notes !== undefined && existingBinding.notes.trim().length > 0
        ? existingBinding.notes
        : sourceItem?.notes !== undefined && sourceItem.notes.trim().length > 0
        ? sourceItem.notes
        : p.notes;

    return {
      articleId: p.articleId,
      position: p.position,
      sectionLabel: p.sectionLabel,
      ...(persistedSectionIds.has(p.articleId) ? { sectionId: persistedSectionIds.get(p.articleId)! } : {}),
      archetypeCandidates: p.archetypeCandidates,
      estimatedPages: p.estimatedPages,
      ...(targetIssueFileId !== undefined ? { targetIssueFileId } : {}),
      ...(targetStoryId !== undefined ? { targetStoryId } : {}),
      bindingStatus,
      locked: p.locked,
      reviewRequired: forceReviewRequired ? true : p.reviewRequired,
      notes,
    };
  });
}

function buildCompactAlternativePlan(
  input: BudgetOptimizationInput,
  sectionConstraints: readonly IssueSectionConstraint[],
  lockedArticles: readonly LockedArticleConstraint[],
  persistedSectionIds: ReadonlyMap<string, string>,
  totalMaxPages: number
): AlternativeIssuePlanProposal {
  const compactPlacementsSource: PlannedArticlePlacement[] = input.placements.map((p) => {
    if (p.locked) return p;
    return {
      ...p,
      estimatedPages: {
        ...p.estimatedPages,
        min: p.estimatedPages.min,
        max: p.estimatedPages.min,
        source: 'heuristic-unmeasured',
        rationale: `${p.estimatedPages.rationale ?? ''} [Sıkıştırılmış alt-sınır adayı: max=${p.estimatedPages.min} s.]`.trim(),
      },
      reviewRequired: true,
    };
  });
  const compactSchedule = computePlacementSchedule(
    compactPlacementsSource,
    sectionConstraints,
    lockedArticles,
    Boolean(input.sectionConstraintsUseStableIds)
  );
  const compactPlan: VersionedIssuePlan = {
    ...input.plan,
    planId: `${input.plan.planId}-alt-compact`,
    status: 'proposed',
    nativeLayoutVerified: false,
    articles: toAlternativePlanArticles(
      input,
      compactSchedule.scheduledPlacements,
      lockedArticles,
      persistedSectionIds,
      false
    ),
  };
  const compactResolved: ConstraintViolationCode[] = [];
  if (
    totalMaxPages > input.plan.targetPageBudget &&
    compactSchedule.totalMaxPages <= input.plan.targetPageBudget
  ) {
    compactResolved.push('HEURISTIC_MAX_EXCEEDS_BUDGET');
  }
  return {
    candidateId: `${input.plan.planId}-alt-compact`,
    strategy: 'compact-minimum-pages',
    label: 'Sıkıştırılmış Alt-Sınır Planı (Compact Minimum-Page Plan)',
    explanation: `Kilitsiz makaleleri sezgisel alt sayfa sınırına (${compactSchedule.totalMinPages} s.) sabitleyerek üst sınır taşma riskini (${totalMaxPages} s. -> ${compactSchedule.totalMaxPages} s.) azaltır.`,
    tradeoffs: [
      'Görsel yoğunluğu veya alt başlık boşlukları daraltılabilir.',
      'Yerel InDesign dizgisinde metin taşması (overset) kontrolü zorunludur.',
    ],
    resolvedViolationCodes: compactResolved,
    deferredArticleIds: [],
    totalMinPages: compactSchedule.totalMinPages,
    totalMaxPages: compactSchedule.totalMaxPages,
    fitsTargetBudgetAtMin: compactSchedule.totalMinPages <= input.plan.targetPageBudget,
    fitsTargetBudgetAtMax: compactSchedule.totalMaxPages <= input.plan.targetPageBudget,
    plan: compactPlan,
    placements: compactSchedule.scheduledPlacements,
    sections: compactSchedule.sections,
  };
}

function buildDeferOverflowAlternativePlan(
  input: BudgetOptimizationInput,
  sectionConstraints: readonly IssueSectionConstraint[],
  lockedArticles: readonly LockedArticleConstraint[],
  persistedSectionIds: ReadonlyMap<string, string>,
  totalMinPages: number
): AlternativeIssuePlanProposal | null {
  const keptPlacements: PlannedArticlePlacement[] = [];
  const deferredIds: string[] = [];
  const useStableIds = Boolean(input.sectionConstraintsUseStableIds);

  const isMandatoryPlacement = (p: PlannedArticlePlacement): boolean => {
    const secConstraint = sectionConstraints.find(
      (s) => s.sectionId === p.sectionId || (!useStableIds && s.sectionLabel === p.sectionLabel)
    );
    return (
      p.locked ||
      Boolean(secConstraint?.locked) ||
      p.sectionRole === 'contents' ||
      p.sectionRole === 'editorial' ||
      p.sectionRole === 'colophon'
    );
  };

  const mandatoryMinPages = input.placements
    .filter(isMandatoryPlacement)
    .reduce((sum, p) => sum + p.estimatedPages.min, 0);

  let optionalRunningMin = 0;
  const optionalBudget = Math.max(0, input.plan.targetPageBudget - mandatoryMinPages);

  for (const p of input.placements) {
    if (isMandatoryPlacement(p)) {
      keptPlacements.push(p);
    } else if (optionalRunningMin + p.estimatedPages.min <= optionalBudget) {
      keptPlacements.push(p);
      optionalRunningMin += p.estimatedPages.min;
    } else {
      deferredIds.push(p.articleId);
    }
  }

  const wouldOrphanPersistedSection =
    useStableIds &&
    sectionConstraints.some(
      (constraint) => !keptPlacements.some((placement) => placement.sectionId === constraint.sectionId)
    );
  if (deferredIds.length === 0 || keptPlacements.length === 0 || wouldOrphanPersistedSection) {
    return null;
  }

  const deferSchedule = computePlacementSchedule(
    keptPlacements,
    sectionConstraints,
    lockedArticles,
    useStableIds
  );
  const deferPlan: VersionedIssuePlan = {
    ...input.plan,
    planId: `${input.plan.planId}-alt-defer-overflow`,
    status: 'proposed',
    nativeLayoutVerified: false,
    articles: toAlternativePlanArticles(
      input,
      deferSchedule.scheduledPlacements,
      lockedArticles,
      persistedSectionIds,
      true
    ),
  };
  const resolvedByDefer: ConstraintViolationCode[] = [];
  if (deferSchedule.totalMinPages <= input.plan.targetPageBudget) {
    resolvedByDefer.push('OVERSUBSCRIBED_PAGE_BUDGET');
  }
  if (deferSchedule.totalMaxPages <= input.plan.targetPageBudget) {
    resolvedByDefer.push('HEURISTIC_MAX_EXCEEDS_BUDGET');
  }
  return {
    candidateId: `${input.plan.planId}-alt-defer-overflow`,
    strategy: 'defer-unlocked-overflow',
    label: 'Bütçe Korumalı Erteleme Planı (Defer Unlocked Overflow Plan)',
    explanation: `Hedef ${input.plan.targetPageBudget} sayfa bütçesini korumak için kilitsiz ${deferredIds.length} makaleyi (${deferredIds.join(', ')}) sonraki sayı aday havuzuna erteler; toplam alt sınırı ${totalMinPages} sayfadan ${deferSchedule.totalMinPages} sayfaya düşürür.`,
    tradeoffs: [
      `Ertelenen kilitsiz makaleler: ${deferredIds.join(', ')}.`,
      'Kilitli makaleler ve kilitli bölümler korundu.',
    ],
    resolvedViolationCodes: resolvedByDefer,
    deferredArticleIds: deferredIds,
    totalMinPages: deferSchedule.totalMinPages,
    totalMaxPages: deferSchedule.totalMaxPages,
    fitsTargetBudgetAtMin: deferSchedule.totalMinPages <= input.plan.targetPageBudget,
    fitsTargetBudgetAtMax: deferSchedule.totalMaxPages <= input.plan.targetPageBudget,
    plan: deferPlan,
    placements: deferSchedule.scheduledPlacements,
    sections: deferSchedule.sections,
  };
}

export function validateAndOptimizeIssueBudget(
  input: BudgetOptimizationInput
): BudgetValidationAndOptimizationReport {
  const diagnostics: ConstraintDiagnostic[] = [];
  const warnings: string[] = [];
  const sectionConstraints = input.sectionConstraints ?? [];
  const lockedArticles = input.lockedArticles ?? [];
  const useStableIds = Boolean(input.sectionConstraintsUseStableIds);

  // 1. Check optimistic concurrency version lock if expectedVersion is provided
  if (input.expectedVersion !== undefined && input.expectedVersion !== input.plan.version) {
    diagnostics.push({
      code: 'STALE_PLAN_VERSION',
      severity: 'error',
      message: `SURUM_CAKISMASI: Beklenen plan sürümü (v${input.expectedVersion}) ile mevcut plan sürümü (v${input.plan.version}) uyuşmuyor.`,
      affectedArticleIds: [],
      affectedSectionIds: [],
    });
  }

  // 2. Check human approval boundary
  if (input.plan.status === 'approved' && !input.humanApprovalGranted) {
    diagnostics.push({
      code: 'HUMAN_APPROVAL_REQUIRED_FOR_PLAN',
      severity: 'error',
      message:
        'İnsan onayı (humanApprovalGranted) olmadan sayı planı doğrudan "approved" durumuna geçirilemez.',
      affectedArticleIds: input.plan.articles.filter((a) => a.reviewRequired).map((a) => a.articleId),
      affectedSectionIds: [],
    });
  }

  // 3. Check duplicate or unknown or missing article IDs & invalid page ranges
  const seenArticleIds = new Set<string>();
  for (const item of input.plan.articles) {
    if (seenArticleIds.has(item.articleId)) {
      diagnostics.push({
        code: 'DUPLICATE_ARTICLE_ID',
        severity: 'error',
        message: `TEKRARLANAN_MAKALE: "${item.articleId}" sayı planında birden fazla kez yer alıyor.`,
        affectedArticleIds: [item.articleId],
        affectedSectionIds: [],
      });
    }
    seenArticleIds.add(item.articleId);

    if (input.knownArticleIds && !input.knownArticleIds.has(item.articleId)) {
      diagnostics.push({
        code: 'UNKNOWN_ARTICLE_ID',
        severity: 'error',
        message: `BILINMEYEN_MAKALE_REFERANSI: "${item.articleId}" projede kayıtlı değil.`,
        affectedArticleIds: [item.articleId],
        affectedSectionIds: [],
      });
    }

    if (
      item.estimatedPages.min < 1 ||
      item.estimatedPages.max < 1 ||
      item.estimatedPages.min > item.estimatedPages.max
    ) {
      diagnostics.push({
        code: 'INVALID_PAGE_RANGE',
        severity: 'error',
        message: `GECERSIZ_SAYFA_ARALIGI: "${item.articleId}" için min (${item.estimatedPages.min}) > max (${item.estimatedPages.max}).`,
        affectedArticleIds: [item.articleId],
        affectedSectionIds: [],
      });
    }

    assertOfflinePageFitHonesty({
      estimatedPages: {
        min: 1,
        max: 1,
        source: item.estimatedPages.source,
      },
      nativeLayoutVerified: input.plan.nativeLayoutVerified,
    });

    // Check optional IDML Story binding (AGENTS.md Invariant #3 Self="uc29" Guard)
    if (input.inspectedIdmlByFileId) {
      assertValidIdmlStoryBinding(item, input.inspectedIdmlByFileId);
    }

    // Check archetypes against knownArchetypeIds and DesignDnaProvider era barrier
    for (const archId of item.archetypeCandidates) {
      if (archId === UNASSIGNED_ARCHETYPE_ID) continue;
      if (input.knownArchetypeIds && !input.knownArchetypeIds.has(archId)) {
        diagnostics.push({
          code: 'MISSING_OR_UNSUPPORTED_ARCHETYPE',
          severity: 'error',
          message: `BILINMEYEN_ARKETIP_ADAYI: "${item.articleId}" için belirtilen "${archId}" arketipi kayıtlı değil.`,
          affectedArticleIds: [item.articleId],
          affectedSectionIds: [],
        });
      }
      if (input.designDnaProvider && input.designDnaProvider.isAvailable() && input.targetDesignEraId) {
        try {
          input.designDnaProvider.assertEraCompatibility(input.targetDesignEraId, [archId]);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isCrossEra = msg.includes('CROSS_ERA_CONTAMINATION_PREVENTED');
          diagnostics.push({
            code: isCrossEra
              ? 'CROSS_ERA_CONTAMINATION_PREVENTED'
              : 'MISSING_OR_UNSUPPORTED_ARCHETYPE',
            severity: 'error',
            message: msg,
            affectedArticleIds: [item.articleId],
            affectedSectionIds: [],
          });
        }
      }
    }
  }

  if (input.knownArticleIds && input.requireAllKnownArticles) {
    for (const knownId of input.knownArticleIds) {
      if (!seenArticleIds.has(knownId)) {
        diagnostics.push({
          code: 'MISSING_KNOWN_ARTICLE',
          severity: 'error',
          message: `EKSIK_MAKALE: Projede bulunan "${knownId}" makalesi tam sayı planına dahil edilmemiş.`,
          affectedArticleIds: [knownId],
          affectedSectionIds: [],
        });
      }
    }
  }

  // 4 & 5. Validate locked section and article constraints for internal conflicts
  validateLockedSectionConstraints(sectionConstraints, input.plan.targetPageBudget, diagnostics);
  validateLockedArticleConstraints(
    lockedArticles,
    input.plan.articles.length,
    input.plan.targetPageBudget,
    diagnostics
  );

  // 6. Compute schedule and check section/page overflows
  const { scheduledPlacements, sections, totalMinPages, totalMaxPages, totalParityPaddingPages } =
    computePlacementSchedule(input.placements, sectionConstraints, lockedArticles, useStableIds);

  validateScheduledConstraints(
    sectionConstraints,
    lockedArticles,
    sections,
    scheduledPlacements,
    useStableIds,
    diagnostics
  );

  // 7. Check overall targetPageBudget
  if (totalMinPages > input.plan.targetPageBudget) {
    diagnostics.push({
      code: 'OVERSUBSCRIBED_PAGE_BUDGET',
      severity: 'error',
      message: `SAYFA_BUTCESI_ASIMI: Sezgisel minimum sayfa toplamı (${totalMinPages} s.), hedef sayı bütçesini (${input.plan.targetPageBudget} s.) ${totalMinPages - input.plan.targetPageBudget} sayfa aşıyor.`,
      affectedArticleIds: scheduledPlacements.filter((p) => !p.locked).map((p) => p.articleId),
      affectedSectionIds: sections.map((s) => s.sectionId),
    });
    warnings.push(
      `Sezgisel en düşük sayfa toplamı (${totalMinPages} s.), hedef sayı bütçesini (${input.plan.targetPageBudget} s.) aşıyor.`
    );
  } else if (totalMaxPages > input.plan.targetPageBudget) {
    diagnostics.push({
      code: 'HEURISTIC_MAX_EXCEEDS_BUDGET',
      severity: 'warning',
      message: `SEZGISEL_UST_SINIR_RISKI: Sezgisel maksimum sayfa toplamı (${totalMaxPages} s.), hedef sayı bütçesini (${input.plan.targetPageBudget} s.) aşabilir (en düşük toplam: ${totalMinPages} s.).`,
      affectedArticleIds: scheduledPlacements
        .filter((p) => p.estimatedPages.max > p.estimatedPages.min)
        .map((p) => p.articleId),
      affectedSectionIds: [],
    });
    warnings.push(
      `Sezgisel üst sayfa sınırı (${totalMaxPages} s.), hedef sayı bütçesini (${input.plan.targetPageBudget} s.) aşabilir.`
    );
  }

  // 8. Generate deterministic alternative candidate plans with explanations
  const persistedSectionIds = new Map(
    input.plan.articles
      .filter((item) => item.sectionId !== undefined)
      .map((item) => [item.articleId, item.sectionId!] as const)
  );
  const alternativePlans: AlternativeIssuePlanProposal[] = [
    buildCompactAlternativePlan(
      input,
      sectionConstraints,
      lockedArticles,
      persistedSectionIds,
      totalMaxPages
    ),
  ];

  if (totalMinPages > input.plan.targetPageBudget) {
    const deferProposal = buildDeferOverflowAlternativePlan(
      input,
      sectionConstraints,
      lockedArticles,
      persistedSectionIds,
      totalMinPages
    );
    if (deferProposal) {
      alternativePlans.push(deferProposal);
    }
  }

  const hasErrorDiagnostics = diagnostics.some((d) => d.severity === 'error');

  return BudgetValidationAndOptimizationReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    valid: !hasErrorDiagnostics,
    feasible: !hasErrorDiagnostics && totalMinPages <= input.plan.targetPageBudget,
    targetPageBudget: input.plan.targetPageBudget,
    totalMinPages,
    totalMaxPages,
    totalParityPaddingPages,
    remainingMinBudgetPages: input.plan.targetPageBudget - totalMinPages,
    remainingMaxBudgetPages: input.plan.targetPageBudget - totalMaxPages,
    evidenceClassification: 'heuristic-unmeasured',
    nativeLayoutVerified: false,
    diagnostics,
    warnings,
    alternativePlans,
  });
}
